import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';
import { deleteAccount, exportAccount } from '../src/users/account.js';
import { eq } from 'drizzle-orm';
import { users } from '../src/db/schema.js';

let t: TestApp;
let a: { id: string; h: Record<string, string> };
let b: { id: string; h: Record<string, string> };

async function mk(name: string) {
  const u = await createUser(t.db, { username: name });
  return { id: u.id, h: (await sessionFor(t.db, u.id)).headers };
}

/** An animated GIF made by ffmpeg, `seconds` long. */
async function gif(seconds = 2, size = '320x180'): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'klipt-gif-'));
  const path = join(dir, 'g.gif');
  execFileSync(process.env.FFMPEG_PATH ?? 'ffmpeg', [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=10:duration=${seconds}`, '-loop', '0', path,
  ]);
  return readFile(path);
}

const post = (h: Record<string, string>, body: Buffer | string, title = 'bro what', type = 'image/gif') =>
  t.app.inject({ method: 'POST', url: `/api/gifs?title=${encodeURIComponent(title)}`, headers: { ...h, 'content-type': type }, payload: body });

beforeEach(async () => {
  t = await makeTestApp();
  a = await mk('alice');
  b = await mk('bob');
});
afterEach(() => t.close());

describe('GIFs', () => {
  it('stores a GIF and serves it to anyone at /media/<id>.gif', async () => {
    const res = await post(a.h, await gif());
    expect(res.statusCode).toBe(201);
    const made = res.json();
    expect(made).toMatchObject({ title: 'bro what', width: 320, height: 180 });
    expect(made.durationMs).toBeGreaterThan(1500);
    expect(made.url).toBe(`http://localhost/media/${made.id}.gif`);
    const img = await t.app.inject({ method: 'GET', url: `/media/${made.id}.gif` });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/gif');
    expect(img.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('lists only your own GIFs, newest first', async () => {
    const first = (await post(a.h, await gif(1), 'one')).json();
    const second = (await post(a.h, await gif(1), 'two')).json();
    await post(b.h, await gif(1), 'bobs');
    const mine = (await t.app.inject({ method: 'GET', url: '/api/gifs', headers: a.h })).json();
    expect(mine.map((g: { id: string }) => g.id)).toEqual([second.id, first.id]);
    expect((await t.app.inject({ method: 'GET', url: '/api/gifs' })).statusCode).toBe(401);
  });

  it('refuses what is not a GIF, and GIFs over 10 seconds', async () => {
    expect((await post(a.h, Buffer.from('GIF89a nonsense'))).json().error).toBe('not_a_gif');
    expect((await post(a.h, 'hello', 'x', 'text/plain')).statusCode).toBe(400);
    const long = await post(a.h, await gif(12));
    expect(long.statusCode).toBe(422);
    expect(long.json().error).toBe('gif_too_long');
    // A small file can claim a picture far too big to show: refused by its size, not its bytes.
    const huge = await post(a.h, await gif(0.2, '4000x16'));
    expect(huge.statusCode).toBe(422);
    expect(huge.json().error).toBe('gif_too_big');
    expect((await t.app.inject({ method: 'GET', url: '/api/gifs', headers: a.h })).json()).toEqual([]);
  });

  it('only the owner deletes a GIF, and its file goes with it', async () => {
    const made = (await post(a.h, await gif(1))).json();
    expect((await t.app.inject({ method: 'DELETE', url: `/api/gifs/${made.id}`, headers: b.h })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'DELETE', url: `/api/gifs/${made.id}`, headers: a.h })).statusCode).toBe(204);
    expect(existsSync(join(t.dataDir, 'gifs', `${made.id}.gif`))).toBe(false);
    expect((await t.app.inject({ method: 'GET', url: `/media/${made.id}.gif` })).statusCode).toBe(404);
  });

  it('is in the data export and goes when the account is deleted', async () => {
    const made = (await post(a.h, await gif(1))).json();
    const data = await exportAccount(t.db, a.id, 'http://localhost');
    expect(data?.gifs).toEqual([expect.objectContaining({ id: made.id, fileUrl: made.url })]);
    await deleteAccount(t.app, a.id);
    expect(existsSync(join(t.dataDir, 'gifs', `${made.id}.gif`))).toBe(false);
  });
});

describe('GIFs for admins and storage', () => {
  it('count in your storage, the admin stats and the admin user list', async () => {
    const made = (await post(a.h, await gif(1))).json();
    const storage = (await t.app.inject({ method: 'GET', url: '/api/me/storage', headers: a.h })).json();
    expect(storage).toEqual({ clips: 0, gifs: 1, bytes: made.sizeBytes, visitorClips: 0, visitorBytes: 0 });
    await t.db.update(users).set({ isAdmin: true }).where(eq(users.id, b.id));
    const stats = (await t.app.inject({ method: 'GET', url: '/api/admin/stats', headers: b.h })).json();
    expect(stats).toMatchObject({ gifs: 1, storageBytes: made.sizeBytes });
    const list = (await t.app.inject({ method: 'GET', url: '/api/admin/users', headers: b.h })).json();
    expect(list.find((u: { id: string }) => u.id === a.id)).toMatchObject({ clipCount: 0, gifCount: 1, storageBytes: made.sizeBytes });
  });

  it("lists everyone's GIFs to admins, who may delete one (its owner is told)", async () => {
    const made = (await post(a.h, await gif(1), 'rude')).json();
    expect((await t.app.inject({ method: 'GET', url: '/api/admin/gifs', headers: b.h })).statusCode).toBe(403);
    await t.db.update(users).set({ isAdmin: true }).where(eq(users.id, b.id));
    const gifsList = (await t.app.inject({ method: 'GET', url: '/api/admin/gifs', headers: b.h })).json();
    expect(gifsList).toEqual([expect.objectContaining({ id: made.id, title: 'rude', owner: { username: 'alice', displayName: 'alice' } })]);
    const page = await t.app.inject({ method: 'GET', url: '/admin', headers: b.h });
    expect(page.body).toContain(`data-gif-id="${made.id}"`);
    expect((await t.app.inject({ method: 'DELETE', url: `/api/gifs/${made.id}`, headers: b.h })).statusCode).toBe(204);
    const notices = (await t.app.inject({ method: 'GET', url: '/api/me/notices', headers: a.h })).json();
    expect(notices[0]).toMatchObject({ kind: 'clip_deleted', clipTitle: 'GIF: rude' });
  });
});
