import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clips } from '../src/db/schema.js';
import { serverStats } from '../src/achievements/stats.js';
import { clipArchiveEntries } from '../src/users/account.js';
import { readFile } from 'node:fs/promises';
import { befriendAll, createUser, makeFixtureVideo, makeTestApp, sessionFor, tusUpload, type TestApp } from './helpers.js';

let t: TestApp;
let alice: Awaited<ReturnType<typeof createUser>>;
let aliceWeb: Record<string, string>;
let aliceOldApp: Record<string, string>;
let bobWeb: Record<string, string>;
const VISITOR = 'visitor00001';
const OWN = 'ownclip00001';

beforeEach(async () => {
  t = await makeTestApp();
  alice = await createUser(t.db, { username: 'alice' });
  const bob = await createUser(t.db, { username: 'bob' });
  await befriendAll(t.db);
  aliceWeb = (await sessionFor(t.db, alice.id)).headers;
  aliceOldApp = (await sessionFor(t.db, alice.id, 'desktop')).headers;
  bobWeb = (await sessionFor(t.db, bob.id)).headers;
  const base = { userId: alice.id, durationMs: 2000, width: 320, height: 240, gameName: null };
  await t.db.insert(clips).values([
    { ...base, id: OWN, title: 'Mine', sizeBytes: 1000, visibility: 'friends' },
    { ...base, id: VISITOR, title: 'From Peter', sizeBytes: 5000, visibility: 'link', visitor: true },
  ]);
  await writeFile(join(t.dataDir, 'clips', `${VISITOR}.mp4`), 'x').catch(async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(t.dataDir, 'clips'), { recursive: true });
    await writeFile(join(t.dataDir, 'clips', `${VISITOR}.mp4`), 'x');
  });
});
afterEach(() => t.close());

const ids = (res: { json(): unknown }) => (res.json() as { items: { id: string }[] }).items.map((c) => c.id);

describe('visitor clips stay out of lists', () => {
  it('My clips leaves them out, for an older app too', async () => {
    for (const headers of [aliceWeb, aliceOldApp]) {
      const res = await t.app.inject({ method: 'GET', url: '/api/clips?scope=mine', headers });
      expect(res.statusCode).toBe(200);
      expect(ids(res)).toEqual([OWN]);
    }
  });

  it('profiles, profile stats and game lists leave them out', async () => {
    const profile = await t.app.inject({ method: 'GET', url: '/api/clips?scope=user&username=alice', headers: aliceWeb });
    expect(ids(profile)).toEqual([OWN]);
    const stats = await t.app.inject({ method: 'GET', url: '/api/users/alice/profile', headers: aliceWeb });
    expect(stats.json().stats.clips).toBe(1);
    const games = await t.app.inject({ method: 'GET', url: '/api/games?scope=mine', headers: aliceWeb });
    expect(games.statusCode).toBe(200);
    expect(JSON.stringify(games.json())).not.toContain('"count":2');
  });

  it('storage counts them apart', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/me/storage', headers: aliceWeb });
    expect(res.json()).toMatchObject({ clips: 1, bytes: 1000, visitorClips: 1, visitorBytes: 5000 });
  });

  it("badges and the zip download don't count them", async () => {
    expect((await serverStats(t.db, alice.id)).anyUploads).toBe(1);
    const entries = await clipArchiveEntries(t.db, t.dataDir, alice.id);
    expect(entries.some((e) => e.path.includes(VISITOR))).toBe(false);
  });

  it('the clip itself says it is a visitor clip', async () => {
    const res = await t.app.inject({ method: 'GET', url: `/api/clips/${VISITOR}`, headers: aliceWeb });
    expect(res.json().visitor).toBe(true);
    const own = await t.app.inject({ method: 'GET', url: `/api/clips/${OWN}`, headers: aliceWeb });
    expect(own.json().visitor).toBeUndefined();
  });
});

describe('visitor clips can only be renamed or deleted', () => {
  const refused = (res: { statusCode: number; json(): unknown }) => {
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'visitor_clip' });
  };

  it('rename works; visibility, tags and game are refused', async () => {
    const ok = await t.app.inject({ method: 'PATCH', url: `/api/clips/${VISITOR}`, headers: aliceWeb, payload: { title: 'Peter’s ace' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().title).toBe('Peter’s ace');
    refused(await t.app.inject({ method: 'PATCH', url: `/api/clips/${VISITOR}`, headers: aliceWeb, payload: { visibility: 'public' } }));
    refused(await t.app.inject({ method: 'PATCH', url: `/api/clips/${VISITOR}`, headers: aliceWeb, payload: { tagged: [] } }));
    refused(await t.app.inject({ method: 'PATCH', url: `/api/clips/${VISITOR}`, headers: aliceWeb, payload: { gameName: 'Doom' } }));
  });

  it('favorites, labels, albums and thumbnails are refused', async () => {
    refused(await t.app.inject({ method: 'PUT', url: `/api/clips/${VISITOR}/favorite`, headers: bobWeb }));
    refused(await t.app.inject({ method: 'PUT', url: `/api/clips/${VISITOR}/favorite`, headers: aliceWeb }));
    refused(await t.app.inject({ method: 'PUT', url: `/api/clips/${VISITOR}/labels`, headers: aliceWeb, payload: { labels: [] } }));
    const album = (await t.app.inject({ method: 'POST', url: '/api/albums', headers: aliceWeb, payload: { title: 'A' } })).json().id;
    refused(await t.app.inject({ method: 'PUT', url: `/api/albums/${album}/clips/${VISITOR}`, headers: aliceWeb }));
    const dir = await mkdtemp(join(tmpdir(), 'klipt-png-'));
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    await writeFile(join(dir, 'x.png'), png);
    refused(
      await t.app.inject({ method: 'PUT', url: `/api/clips/${VISITOR}/thumbnail`, headers: { ...aliceWeb, 'content-type': 'image/png' }, payload: png }),
    );
  });

  it("an upload can't replace a visitor clip's video", async () => {
    const { token } = await sessionFor(t.db, alice.id, 'desktop');
    const dir = await mkdtemp(join(tmpdir(), 'klipt-fx-'));
    const { uploadId } = await tusUpload(t.app, token, await readFile(await makeFixtureVideo(dir)));
    const res = await t.app.inject({ method: 'POST', url: '/api/clips', headers: { authorization: `Bearer ${token}` }, payload: { uploadId, title: 'x', replaces: VISITOR } });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'replace_missing' });
  });

  it('delete works', async () => {
    const res = await t.app.inject({ method: 'DELETE', url: `/api/clips/${VISITOR}`, headers: aliceWeb });
    expect(res.statusCode).toBe(204);
  });
});
