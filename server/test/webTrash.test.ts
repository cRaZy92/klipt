import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clips } from '../src/db/schema.js';
import { befriendAll, createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

let t: TestApp;
let a: { id: string; h: Record<string, string> };
let b: { id: string; h: Record<string, string> };
let seq = 0;

async function mk(name: string) {
  const u = await createUser(t.db, { username: name });
  await befriendAll(t.db);
  return { id: u.id, h: (await sessionFor(t.db, u.id)).headers };
}

async function addClip(userId: string, extra: Partial<typeof clips.$inferInsert> = {}) {
  seq++;
  const id = `clip${String(seq).padStart(8, '0')}`;
  await t.db.insert(clips).values({ id, userId, title: `Clip ${seq}`, durationMs: 1000, width: 320, height: 240, sizeBytes: 10, visibility: 'public', ...extra });
  const dir = join(t.dataDir, 'clips');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${id}.mp4`), 'x');
  return id;
}

const get = (url: string, h: Record<string, string> = {}) => t.app.inject({ method: 'GET', url, headers: h });
const del = (id: string, h: Record<string, string>) => t.app.inject({ method: 'DELETE', url: `/api/clips/${id}`, headers: h });

beforeEach(async () => {
  seq = 0;
  t = await makeTestApp();
  a = await mk('alice');
  b = await mk('bob');
});
afterEach(() => t.close());

describe('Recently deleted on the website', () => {
  it('My clips links to it only when something is in the trash', async () => {
    const x = await addClip(a.id);
    expect((await get('/me', a.h)).body).not.toContain('href="/me/deleted"');
    await del(x, a.h);
    const body = (await get('/me', a.h)).body;
    expect(body).toContain('href="/me/deleted"');
    expect(body).toContain('Recently deleted (1)');
  });

  it('lists trashed clips with days left, Restore and Delete forever', async () => {
    const x = await addClip(a.id, { title: 'Ace on Mirage', gameName: 'CS2' });
    await del(x, a.h);
    const body = (await get('/me/deleted', a.h)).body;
    expect(body).toContain('Ace on Mirage');
    expect(body).toContain('30 days left');
    expect(body).toContain('data-action="trash-restore"');
    expect(body).toContain('data-action="trash-forever"');
    expect(body).toContain('data-action="trash-empty"');
  });

  it('warns when 3 days or fewer are left', async () => {
    const x = await addClip(a.id, { deletedAt: new Date(Date.now() - 28 * 24 * 60 * 60 * 1000) });
    const body = (await get('/me/deleted', a.h)).body;
    expect(body).toContain(x);
    expect(body).toMatch(/class="[^"]*days-left warn[^"]*"[^>]*>2 days left/);
  });

  it('filters by kind and search', async () => {
    const shot = await addClip(a.id, { title: 'Sunset', kind: 'screenshot' });
    const clip = await addClip(a.id, { title: 'Clutch' });
    for (const id of [shot, clip]) await del(id, a.h);
    const shots = (await get('/me/deleted?kind=screenshot', a.h)).body;
    expect(shots).toContain('Sunset');
    expect(shots).not.toContain('Clutch');
    const found = (await get('/me/deleted?q=clut', a.h)).body;
    expect(found).toContain('Clutch');
    expect(found).not.toContain('Sunset');
  });

  it('shows the empty state, and sends logged-out visitors to log in', async () => {
    expect((await get('/me/deleted', a.h)).body).toContain('Nothing deleted in the last 30 days.');
    expect((await get('/me/deleted')).headers.location).toBe('/login?next=%2Fme%2Fdeleted');
  });

  it("the clip's link tells its owner it's in Recently deleted; everyone else gets not found", async () => {
    const x = await addClip(a.id, { title: 'Ace on Mirage' });
    await del(x, a.h);
    const own = await get(`/c/${x}`, a.h);
    expect(own.statusCode).toBe(200);
    expect(own.body).toContain('This clip is in Recently deleted');
    expect(own.body).toContain('data-action="trash-restore"');
    expect(own.body).not.toContain('<video');
    expect((await get(`/c/${x}`, b.h)).statusCode).toBe(404);
    expect((await get(`/c/${x}`)).statusCode).toBe(404);
  });

  it('the delete confirm talks about Recently deleted', async () => {
    const js = (await get('/static/app.js')).body;
    expect(js).toContain("Move to Recently deleted? It's removed for good after 30 days.");
  });
});
