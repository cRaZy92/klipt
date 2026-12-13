import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clips, gifs } from '../src/db/schema.js';
import { createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

/** Reads a stored (uncompressed) zip through its central directory: name → contents, checking each CRC. */
function unzip(zip: Buffer): Map<string, { data: Buffer; date: number; time: number }> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBe(zip.length - 22);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const files = new Map<string, { data: Buffer; date: number; time: number }>();
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extra = zip.readUInt16LE(at + 30);
    const offset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    expect(zip.readUInt32LE(offset)).toBe(0x04034b50);
    expect(zip.readUInt32LE(offset + 14)).toBe(crc);
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    const data = zip.subarray(start, start + size);
    expect(crc32(data)).toBe(crc);
    files.set(name, { data, date: zip.readUInt16LE(at + 14), time: zip.readUInt16LE(at + 12) });
    at += 46 + nameLength + extra;
  }
  return files;
}

describe('download all my clips', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await makeTestApp();
  });
  afterEach(() => t.close());

  async function addClip(userId: string, id: string, values: Partial<typeof clips.$inferInsert>, file: string | null, body: string) {
    await t.db.insert(clips).values({ id, userId, title: 'Ace', durationMs: 1000, width: 1, height: 1, sizeBytes: 1, ...values });
    const dir = join(t.dataDir, 'clips');
    await mkdir(dir, { recursive: true });
    if (file) await writeFile(join(dir, file), body);
  }

  it('zips your clips, screenshots and GIFs in folders, oldest first, with readable names', async () => {
    const alice = await createUser(t.db, { username: 'alice' });
    const bob = await createUser(t.db, { username: 'bob' });
    const { headers } = await sessionFor(t.db, alice.id);
    await addClip(alice.id, 'aaaaaaaaaaa1', { title: 'Clutch: 1v4?', recordedAt: new Date('2026-12-01T10:00:00Z') }, 'aaaaaaaaaaa1.mp4', 'one');
    // Compressed: the current file is the newer version.
    await addClip(alice.id, 'aaaaaaaaaaa2', { title: 'Clutch: 1v4?', recordedAt: new Date('2026-12-01T12:00:00Z'), mediaVersion: 2 }, 'aaaaaaaaaaa2.v2.mp4', 'two');
    await addClip(alice.id, 'aaaaaaaaaaa3', { title: 'Ščerba 😂', kind: 'screenshot', recordedAt: new Date('2026-11-30T08:00:00Z') }, 'aaaaaaaaaaa3.png', 'png');
    await addClip(alice.id, 'aaaaaaaaaaa4', { title: 'Gone', recordedAt: new Date('2026-12-02T08:00:00Z') }, null, '');
    await addClip(bob.id, 'bbbbbbbbbbb1', { title: 'Not mine' }, 'bbbbbbbbbbb1.mp4', 'bob');
    await t.db.insert(gifs).values({ id: 'ggggggggggg1', userId: alice.id, title: 'Loop', width: 1, height: 1, durationMs: 1, sizeBytes: 3, createdAt: new Date('2026-12-03T08:00:00Z') });
    await mkdir(join(t.dataDir, 'gifs'), { recursive: true });
    await writeFile(join(t.dataDir, 'gifs', 'ggggggggggg1.gif'), 'gif');

    const res = await t.app.inject({ method: 'GET', url: '/api/me/clips.zip', headers });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="klipt-alice-clips-\d{4}-\d\d-\d\d\.zip"$/);
    expect(Number(res.headers['content-length'])).toBe(res.rawPayload.length);

    const files = unzip(res.rawPayload);
    expect([...files.keys()]).toEqual([
      'Clips/2026-12-01 Clutch_ 1v4_.mp4',
      'Clips/2026-12-01 Clutch_ 1v4_ (2).mp4',
      'Screenshots/2026-11-30 Ščerba 😂.png',
      'GIFs/2026-12-03 Loop.gif',
    ]);
    expect(files.get('Clips/2026-12-01 Clutch_ 1v4_ (2).mp4')!.data.toString()).toBe('two');
    expect(files.get('GIFs/2026-12-03 Loop.gif')!.data.toString()).toBe('gif');
    // 2026-12-01 as an MS-DOS date.
    expect(files.get('Clips/2026-12-01 Clutch_ 1v4_.mp4')!.date).toBe(((2026 - 1980) << 9) | (12 << 5) | 1);
  });

  it("names and dates files in Slovak time, where the site shows its dates", async () => {
    const alice = await createUser(t.db, { username: 'alice' });
    const { headers } = await sessionFor(t.db, alice.id);
    // 23:30 UTC on 1 Dec is 00:30 on 2 Dec in Slovakia.
    await addClip(alice.id, 'aaaaaaaaaaa5', { title: 'Late', recordedAt: new Date('2026-12-01T23:30:10Z') }, 'aaaaaaaaaaa5.mp4', 'late');
    const files = unzip((await t.app.inject({ method: 'GET', url: '/api/me/clips.zip', headers })).rawPayload);
    const late = files.get('Clips/2026-12-02 Late.mp4');
    expect(late).toBeDefined();
    expect(late!.date).toBe(((2026 - 1980) << 9) | (12 << 5) | 2);
    expect(late!.time).toBe((0 << 11) | (30 << 5) | (10 >> 1));
  });

  it('says so when there is nothing to download, and needs a login', async () => {
    const alice = await createUser(t.db, { username: 'alice' });
    const { headers } = await sessionFor(t.db, alice.id);
    const res = await t.app.inject({ method: 'GET', url: '/api/me/clips.zip', headers });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('no_clips');
    expect((await t.app.inject({ method: 'GET', url: '/api/me/clips.zip' })).statusCode).toBe(401);
  });
});
