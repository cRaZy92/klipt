import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { purgeTrash, restoreClip, trashClip } from '../src/clips/trash.js';
import { clipFavorites, clipReactions, clips, clipTags, userNotices } from '../src/db/schema.js';
import { createAlbum, reorderAlbum } from '../src/albums/repo.js';
import { serverStats } from '../src/achievements/stats.js';
import { getActivity, getGameShares } from '../src/admin/queries.js';
import { HiddenClips } from '../src/safety/hidden.js';
import { befriendAll, createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

let t: TestApp;
let a: { id: string; h: Record<string, string> };
let b: { id: string; h: Record<string, string> };
let admin: { id: string; h: Record<string, string> };
let seq = 0;

async function mk(name: string, opts: { isAdmin?: boolean } = {}) {
  const u = await createUser(t.db, { username: name, ...opts });
  await befriendAll(t.db);
  return { id: u.id, h: (await sessionFor(t.db, u.id)).headers };
}

async function addClip(userId: string, extra: Partial<typeof clips.$inferInsert> = {}) {
  seq++;
  const id = `clip${String(seq).padStart(8, '0')}`;
  await t.db.insert(clips).values({
    id,
    userId,
    title: `Clip ${seq}`,
    durationMs: 1000,
    width: 320,
    height: 240,
    sizeBytes: 10,
    visibility: 'public',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
    ...extra,
  });
  const dir = join(t.dataDir, 'clips');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${id}.mp4`), 'x');
  await writeFile(join(dir, `${id}.jpg`), 'x');
  return id;
}

const row = async (id: string) => (await t.db.select().from(clips).where(eq(clips.id, id)))[0];
const get = (url: string, h: Record<string, string> = {}) => t.app.inject({ method: 'GET', url, headers: h });
const del = (id: string, h: Record<string, string>) => t.app.inject({ method: 'DELETE', url: `/api/clips/${id}`, headers: h });

async function setup(opts: { transcode?: boolean } = {}) {
  seq = 0;
  t = await makeTestApp(opts);
  a = await mk('alice');
  b = await mk('bob');
  admin = await mk('root', { isAdmin: true });
}

describe('deleting your clip moves it to the trash', () => {
  beforeEach(() => setup());
  afterEach(() => t.close());

  it('owner delete: 204, files kept, GET 404, /media 404, not in your list', async () => {
    const id = await addClip(a.id);
    expect((await del(id, a.h)).statusCode).toBe(204);
    expect(existsSync(join(t.dataDir, 'clips', `${id}.mp4`))).toBe(true);
    expect((await row(id))?.deletedAt).not.toBeNull();
    expect((await get(`/api/clips/${id}`, a.h)).statusCode).toBe(404);
    expect((await get(`/media/${id}.mp4`)).statusCode).toBe(404);
    const mine = (await get('/api/clips?scope=mine', a.h)).json() as { items: { id: string }[] };
    expect(mine.items.map((c) => c.id)).not.toContain(id);
  });

  it("admin deleting someone else's clip removes it for good and leaves a notice", async () => {
    const id = await addClip(a.id);
    expect((await del(id, admin.h)).statusCode).toBe(204);
    expect(existsSync(join(t.dataDir, 'clips', `${id}.mp4`))).toBe(false);
    expect(await row(id)).toBeUndefined();
    const notices = await t.db.select().from(userNotices).where(eq(userNotices.userId, a.id));
    expect(notices.map((n) => n.kind)).toEqual(['clip_deleted']);
  });

  it('deleting twice keeps the first deletion time', async () => {
    const id = await addClip(a.id);
    await trashClip(t.app, (await row(id))!);
    const first = (await row(id))!.deletedAt;
    await new Promise((r) => setTimeout(r, 5));
    await trashClip(t.app, (await row(id))!);
    expect((await row(id))!.deletedAt).toEqual(first);
  });

  it('restore clears the deletion and serves the media again', async () => {
    const id = await addClip(a.id);
    await trashClip(t.app, (await row(id))!);
    await restoreClip(t.app, (await row(id))!);
    expect((await row(id))!.deletedAt).toBeNull();
    expect((await get(`/media/${id}.mp4`)).statusCode).toBe(200);
    expect((await get(`/api/clips/${id}`, a.h)).statusCode).toBe(200);
  });

  it('a running compression goes back to the queue on delete', async () => {
    const id = await addClip(a.id, { transcodeState: 'running' });
    await trashClip(t.app, (await row(id))!);
    expect((await row(id))!.transcodeState).toBe('queued');
  });

  it('HiddenClips.load picks up trashed clips', async () => {
    const id = await addClip(a.id);
    await trashClip(t.app, (await row(id))!);
    const fresh = new HiddenClips();
    await fresh.load(t.db);
    expect(fresh.has(id)).toBe(true);
    fresh.set(id, false); // unhiding doesn't bring back a trashed clip
    expect(fresh.has(id)).toBe(true);
  });
});

describe('compression and the trash', () => {
  beforeEach(() => setup({ transcode: true }));
  afterEach(() => t.close());

  it('a trashed clip is never claimed; after restore it is', async () => {
    const id = await addClip(a.id);
    await trashClip(t.app, (await row(id))!);
    await t.db.update(clips).set({ transcodeState: 'queued' }).where(eq(clips.id, id));
    t.app.transcoder.kick();
    await t.app.transcoder.idle();
    expect((await row(id))!.transcodeState).toBe('queued');
    await restoreClip(t.app, (await row(id))!);
    await t.app.transcoder.idle();
    expect((await row(id))!.transcodeState).not.toBe('queued');
  });
});

describe('delete forever', () => {
  beforeEach(() => setup());
  afterEach(() => t.close());

  const forever = (id: string, h: Record<string, string>) => t.app.inject({ method: 'DELETE', url: `/api/clips/${id}?forever=1`, headers: h });

  it('removes a clip in your trash with its files', async () => {
    const id = await addClip(a.id);
    await del(id, a.h);
    expect((await forever(id, a.h)).statusCode).toBe(204);
    expect(await row(id)).toBeUndefined();
    expect(existsSync(join(t.dataDir, 'clips', `${id}.mp4`))).toBe(false);
  });

  it('refuses a live clip (409) and someone else\'s trashed clip (404)', async () => {
    const id = await addClip(a.id);
    const res = await forever(id, a.h);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('not_in_trash');
    await del(id, a.h);
    expect((await forever(id, b.h)).statusCode).toBe(404);
    expect(await row(id)).toBeDefined();
  });
});

describe('deleted clips are gone', () => {
  beforeEach(() => setup());
  afterEach(() => t.close());

  it('from every list, page and count, but storage still counts them', async () => {
    const x = await addClip(a.id, { gameName: 'CS2', sizeBytes: 100, title: 'Gone clip' });
    const y = await addClip(a.id, { gameName: 'CS2', sizeBytes: 10, title: 'Kept clip' });
    const albumId = await createAlbum(t.db, a.id, 'Best', [x, y]);
    await t.db.insert(clipTags).values({ clipId: x, userId: b.id });
    await t.db.insert(clipFavorites).values({ clipId: x, userId: b.id });
    await t.db.insert(clipReactions).values({ clipId: x, userId: b.id, emoji: '💀' });
    await trashClip(t.app, (await row(x))!);

    const ids = async (url: string, h: Record<string, string>) =>
      ((await get(url, h)).json() as { items: { id: string }[] }).items.map((c) => c.id);
    expect(await ids('/api/clips?scope=feed', b.h)).toEqual([y]);
    expect(await ids('/api/clips?scope=user&username=alice', b.h)).toEqual([y]);
    expect(await ids('/api/clips?scope=feed&with=me', b.h)).toEqual([]);
    expect(await ids('/api/clips?scope=feed&favorites=1', b.h)).toEqual([]);

    const games = (await get('/api/games?scope=feed', b.h)).json() as { gameName: string; count: number }[];
    expect(games.find((g) => g.gameName === 'CS2')?.count).toBe(1);

    const album = (await get(`/api/albums/${albumId}`, b.h)).json() as { clips: { id: string }[]; clipCount: number };
    expect(album.clips.map((c) => c.id)).toEqual([y]);
    expect(album.clipCount).toBe(1);

    const favs = (await get('/api/users/bob/favorites', b.h)).json() as { clips: { id: string }[]; clipCount: number };
    expect(favs.clips).toEqual([]);
    expect(favs.clipCount).toBe(0);

    const profile = (await get('/api/users/alice/profile', b.h)).json() as { stats: { clips: number } };
    expect(profile.stats.clips).toBe(1);

    const share = await get(`/c/${y}`, b.h);
    expect(share.body).not.toContain(x);

    expect((await get(`/api/clips/${x}/reactors`, a.h)).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'PUT', url: `/api/clips/${x}/reaction`, headers: b.h, payload: { emoji: '😂' } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: `/api/clips/${x}/view`, headers: b.h })).statusCode).toBe(404);
    expect((await get(`/c/${x}`, b.h)).statusCode).toBe(404);

    const zip = await get('/api/me/clips.zip', a.h);
    expect(zip.rawPayload.toString('latin1')).not.toContain('Gone clip');
    expect(zip.rawPayload.toString('latin1')).toContain('Kept clip');
    // The data export lists everything still held, the trash included.
    expect(JSON.stringify((await get('/api/me/export', a.h)).json())).toContain('Gone clip');

    const storage = (await get('/api/me/storage', a.h)).json() as { clips: number; bytes: number };
    expect(storage.clips).toBe(1);
    expect(storage.bytes).toBe(110);

    const stats = (await get('/api/admin/stats', admin.h)).json() as { clips: number; storageBytes: number };
    expect(stats.clips).toBe(1);
    expect(stats.storageBytes).toBe(110);
    const users = (await get('/api/admin/users', admin.h)).json() as { username: string; clipCount: number; storageBytes: number }[];
    const alice = users.find((u) => u.username === 'alice')!;
    expect(alice.clipCount).toBe(1);
    expect(alice.storageBytes).toBe(110);

    expect((await serverStats(t.db, a.id)).uploads).toBe(1);
    expect((await serverStats(t.db, b.id)).taggedIn).toBe(0);
    expect(await getGameShares(t.db)).toEqual([{ gameName: 'CS2', clips: 1 }]);
    expect((await getActivity(t.db, new Date(Date.UTC(2026, 0, 5)))).reduce((n, w) => n + w.clips, 0)).toBe(1);
  });
});

describe('reports about a clip in the trash', () => {
  beforeEach(() => setup());
  afterEach(() => t.close());

  it('the admin can still delete it for good', async () => {
    const id = await addClip(a.id);
    await t.app.inject({ method: 'POST', url: '/api/reports', headers: b.h, payload: { clipId: id, reason: 'spam' } });
    await del(id, a.h);
    const items = (await get('/api/admin/queue', admin.h)).json() as { id: string }[];
    const res = await t.app.inject({ method: 'POST', url: `/api/admin/queue/${items[0]!.id}`, headers: admin.h, payload: { action: 'delete' } });
    expect(res.statusCode).toBe(204);
    expect(await row(id)).toBeUndefined();
  });
});

describe('Recently deleted API', () => {
  beforeEach(() => setup());
  afterEach(() => t.close());

  type TrashItem = { id: string; title: string; deletedAt: string; purgeAt: string; shareUrl: string };
  const trash = async (h: Record<string, string>) => ((await get('/api/me/trash', h)).json() as { items: TrashItem[] }).items;
  const restore = (id: string, h: Record<string, string>) => t.app.inject({ method: 'POST', url: `/api/clips/${id}/restore`, headers: h });

  it('lists only your trash, newest first, with purgeAt 30 days after deletedAt', async () => {
    const x = await addClip(a.id);
    const y = await addClip(a.id);
    const z = await addClip(b.id);
    await del(x, a.h);
    await new Promise((r) => setTimeout(r, 5));
    await del(y, a.h);
    await del(z, b.h);
    const items = await trash(a.h);
    expect(items.map((i) => i.id)).toEqual([y, x]);
    expect(Date.parse(items[0]!.purgeAt) - Date.parse(items[0]!.deletedAt)).toBe(30 * 24 * 60 * 60 * 1000);
    expect((await get('/api/me/trash')).statusCode).toBe(401);
  });

  it('restore brings back the same link; nobody else can restore it', async () => {
    const x = await addClip(a.id);
    await del(x, a.h);
    expect((await restore(x, b.h)).statusCode).toBe(404);
    const res = await restore(x, a.h);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: x, shareUrl: `http://localhost/c/${x}` });
    expect(await trash(a.h)).toEqual([]);
    expect((await get(`/c/${x}`, b.h)).statusCode).toBe(200);
    expect((await restore(x, a.h)).statusCode).toBe(404); // not in the trash any more
  });

  it('empty trash removes all of your trashed clips', async () => {
    const x = await addClip(a.id);
    const y = await addClip(a.id);
    const keep = await addClip(a.id);
    const other = await addClip(b.id);
    for (const id of [x, y]) await del(id, a.h);
    await del(other, b.h);
    const res = await t.app.inject({ method: 'DELETE', url: '/api/me/trash', headers: a.h });
    expect(res.json()).toEqual({ removed: 2 });
    expect(await row(x)).toBeUndefined();
    expect(existsSync(join(t.dataDir, 'clips', `${y}.mp4`))).toBe(false);
    expect(await row(keep)).toBeDefined();
    expect(await row(other)).toBeDefined();
  });

  it('purgeTrash removes clips deleted over 30 days ago and keeps newer ones', async () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const old = await addClip(a.id, { deletedAt: new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000) });
    const recent = await addClip(a.id, { deletedAt: new Date(now.getTime() - 29 * 24 * 60 * 60 * 1000) });
    const live = await addClip(a.id);
    expect(await purgeTrash(t.app, now)).toBe(1);
    expect(await row(old)).toBeUndefined();
    expect(existsSync(join(t.dataDir, 'clips', `${old}.mp4`))).toBe(false);
    expect(await row(recent)).toBeDefined();
    expect(await row(live)).toBeDefined();
  });

  it('an older app (no x-klipt-api) deleting gets 204 and the clip lands in the trash', async () => {
    const x = await addClip(a.id);
    const desk = await sessionFor(t.db, a.id, 'desktop');
    expect((await del(x, desk.headers)).statusCode).toBe(204);
    expect((await trash(a.h)).map((i) => i.id)).toEqual([x]);
  });
});

describe('review fixes', () => {
  beforeEach(() => setup());
  afterEach(() => t.close());

  it("a trashed clip's thumbnail still loads (for the trash lists), its video doesn't; a hidden one's thumbnail doesn't", async () => {
    const x = await addClip(a.id);
    await del(x, a.h);
    expect((await get(`/media/${x}.jpg`)).statusCode).toBe(200);
    expect((await get(`/media/${x}.mp4`)).statusCode).toBe(404);
    const y = await addClip(a.id);
    await t.db.update(clips).set({ hiddenAt: new Date() }).where(eq(clips.id, y));
    t.app.hiddenClips.set(y, true);
    expect((await get(`/media/${y}.jpg`)).statusCode).toBe(404);
  });

  it('reordering an album works while one of its clips is in the trash', async () => {
    const x = await addClip(a.id);
    const y = await addClip(a.id);
    const z = await addClip(b.id);
    const albumId = await createAlbum(t.db, a.id, 'Mix', [x, y, z]);
    await del(z, b.h);
    expect(await reorderAlbum(t.db, albumId, [y, x])).toBe(true);
    const album = (await get(`/api/albums/${albumId}`, a.h)).json() as { clips: { id: string }[] };
    expect(album.clips.map((c) => c.id)).toEqual([y, x]);
    // Restored, it comes back at the end.
    await t.app.inject({ method: 'POST', url: `/api/clips/${z}/restore`, headers: b.h });
    const again = (await get(`/api/albums/${albumId}`, a.h)).json() as { clips: { id: string }[] };
    expect(again.clips.map((c) => c.id)).toEqual([y, x, z]);
  });
});
