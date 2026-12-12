import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { restoreClip, trashClip } from '../src/clips/trash.js';
import { clips, userNotices } from '../src/db/schema.js';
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
    expect((await get(`/media/${id}.jpg`)).statusCode).toBe(404);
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
