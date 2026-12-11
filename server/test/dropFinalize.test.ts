import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { clips, dropLinks, dropUploads } from '../src/db/schema.js';
import { createUser, makeFixtureVideo, makeTestApp, senderToken, sessionFor, tusDropUpload, type TestApp } from './helpers.js';

let t: TestApp;
let alice: Record<string, string>;
let fixtureDir: string;

beforeEach(async () => {
  t = await makeTestApp();
  alice = (await sessionFor(t.db, (await createUser(t.db, { username: 'alice' })).id)).headers;
  fixtureDir = await mkdtemp(join(tmpdir(), 'klipt-fx-'));
});
afterEach(() => t.close());

const link = async (payload: Record<string, unknown> = { kind: 'single' }) =>
  (await t.app.inject({ method: 'POST', url: '/api/drops', headers: alice, payload })).json() as { id: string; code: string };
const finish = (code: string, uploadId: string, token = senderToken(), payload: Record<string, unknown> = {}) =>
  t.app.inject({ method: 'POST', url: `/api/drops/${code}/clips`, headers: { 'x-klipt-drop-sender': token }, payload: { uploadId, title: 'Peter ace', ...payload } });
const status = (code: string, uploadId: string, token = senderToken()) =>
  t.app.inject({ method: 'GET', url: `/api/drops/${code}/uploads/${uploadId}`, headers: { 'x-klipt-drop-sender': token } });
const COULD_NOT_READ = "Klipt couldn't read this video. Try another file or export it as MP4.";

describe('finishing a drop upload', () => {
  it('an H.264 video becomes a visitor clip with its share link at once', async () => {
    const { id, code } = await link();
    const up = await tusDropUpload(t.app, code, senderToken(), await readFile(await makeFixtureVideo(fixtureDir)));
    const res = await finish(code, up.uploadId);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ uploadId: up.uploadId, state: 'ready', message: null });
    expect(body.shareUrl).toBe(`http://localhost/c/${body.clipId}`);
    const [clip] = await t.db.select().from(clips).where(eq(clips.id, body.clipId));
    expect(clip).toMatchObject({ visitor: true, visibility: 'link', gameName: null, dropLinkId: id, title: 'Peter ace' });
    expect(clip!.recordedAt).not.toBeNull();
    expect(existsSync(join(t.dataDir, 'clips', `${body.clipId}.jpg`))).toBe(true);
    expect(existsSync(join(t.dataDir, 'clips', `${body.clipId}.mp4`))).toBe(true);
    const [l] = await t.db.select().from(dropLinks).where(eq(dropLinks.id, id));
    expect(l!.clipsReceived).toBe(1);
    expect((await status(code, up.uploadId)).json()).toMatchObject({ state: 'ready', clipId: body.clipId });
  });

  it('finishing twice makes one clip', async () => {
    const { code } = await link();
    const up = await tusDropUpload(t.app, code, senderToken(), await readFile(await makeFixtureVideo(fixtureDir)));
    const [a, b] = await Promise.all([finish(code, up.uploadId), finish(code, up.uploadId)]);
    const again = await finish(code, up.uploadId);
    expect(again.json().clipId).toBeTruthy();
    for (const r of [a, b]) expect([200]).toContain(r.statusCode);
    expect(new Set([a.json().clipId, b.json().clipId, again.json().clipId].filter(Boolean)).size).toBe(1);
    expect(await t.db.select().from(clips)).toHaveLength(1);
  });

  it('a video that needs converting waits for it', async () => {
    const { code } = await link();
    const up = await tusDropUpload(t.app, code, senderToken(), await readFile(await makeFixtureVideo(fixtureDir, { codec: 'mpeg4' })));
    await t.app.dropConverter?.stop();
    const res = await finish(code, up.uploadId);
    expect(res.json()).toMatchObject({ state: 'preparing', shareUrl: null, clipId: null });
    expect(existsSync(join(t.dataDir, 'drops', `${up.uploadId}.src`))).toBe(true);
    expect(await t.db.select().from(clips)).toHaveLength(0);
  });

  it('a picture is refused', async () => {
    const { code } = await link();
    const png = join(fixtureDir, 'p.png');
    const { execFileSync } = await import('node:child_process');
    execFileSync(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:size=32x32', '-frames:v', '1', png]);
    const up = await tusDropUpload(t.app, code, senderToken(), await readFile(png));
    expect((await finish(code, up.uploadId)).json()).toMatchObject({ state: 'failed', message: 'Drop links take videos only.' });
  });

  it("a file that isn't a video fails and gives the slot back", async () => {
    const { code } = await link();
    const up = await tusDropUpload(t.app, code, senderToken(), Buffer.alloc(50_000, 3));
    const res = await finish(code, up.uploadId);
    expect(res.json()).toMatchObject({ state: 'failed', message: COULD_NOT_READ, shareUrl: null });
    expect(existsSync(join(t.dataDir, 'tus', up.uploadId))).toBe(false);
    expect((await tusDropUpload(t.app, code, senderToken(2), Buffer.alloc(10, 1))).status).toBe(201);
  });

  it("an unfinished upload can't be finished yet", async () => {
    const { code } = await link();
    const up = await tusDropUpload(t.app, code, senderToken(), Buffer.alloc(300_000, 3), { chunkSize: 100_000, stopAfterChunks: 1 });
    expect((await finish(code, up.uploadId)).statusCode).toBe(409);
    const [row] = await t.db.select().from(dropUploads).where(eq(dropUploads.uploadId, up.uploadId));
    expect(row!.state).toBe('uploading');
  });

  it("someone else's token sees nothing", async () => {
    const { code } = await link();
    const up = await tusDropUpload(t.app, code, senderToken(), Buffer.alloc(10, 3));
    expect((await status(code, up.uploadId, senderToken(5))).statusCode).toBe(404);
    expect((await finish(code, up.uploadId, senderToken(5))).statusCode).toBe(404);
  });
});
