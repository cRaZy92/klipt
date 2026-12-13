import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { dropUploads, users } from '../src/db/schema.js';
import { cleanupIdleDropUploads } from '../src/drops/repo.js';
import { createUser, listenOrigin, makeTestApp, senderToken, sessionFor, tusDropUpload, type TestApp } from './helpers.js';

let t: TestApp;
let alice: Record<string, string>;
let bob: Record<string, string>;
let admin: Record<string, string>;
const bytes = Buffer.alloc(300_000, 7);

beforeEach(async () => {
  t = await makeTestApp();
  alice = (await sessionFor(t.db, (await createUser(t.db, { username: 'alice' })).id)).headers;
  bob = (await sessionFor(t.db, (await createUser(t.db, { username: 'bob' })).id)).headers;
  admin = (await sessionFor(t.db, (await createUser(t.db, { username: 'root', isAdmin: true })).id)).headers;
});
afterEach(() => t.close());

const make = (payload: Record<string, unknown>, headers = alice) => t.app.inject({ method: 'POST', url: '/api/drops', headers, payload });
const info = (code: string) => t.app.inject({ method: 'GET', url: `/api/drops/code/${code}` });

describe('making drop links', () => {
  it('a single link: one clip, open 7 days, at /d/<code>', async () => {
    const res = await make({ kind: 'single', note: 'for Peter' });
    expect(res.statusCode).toBe(201);
    const link = res.json();
    expect(link).toMatchObject({ kind: 'single', maxClips: 1, clipsReceived: 0, state: 'open', note: 'for Peter', clips: [] });
    expect(link.url).toBe(`http://localhost/d/${link.code}`);
    expect(link.code).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(Date.parse(link.expiresAt) - Date.parse(link.createdAt)).toBe(7 * 24 * 3600 * 1000);
  });

  it('a multi link takes 2 to 10 clips within 24 h', async () => {
    const ok = (await make({ kind: 'multi', maxClips: 5 })).json();
    expect(ok).toMatchObject({ kind: 'multi', maxClips: 5 });
    expect(Date.parse(ok.expiresAt) - Date.parse(ok.createdAt)).toBe(24 * 3600 * 1000);
    expect((await make({ kind: 'multi', maxClips: 11 })).statusCode).toBe(400);
    expect((await make({ kind: 'multi', maxClips: 1 })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'POST', url: '/api/drops', payload: { kind: 'single' } })).statusCode).toBe(401);
  });

  it('at most 10 open links', async () => {
    for (let i = 0; i < 10; i++) expect((await make({ kind: 'single' })).statusCode).toBe(201);
    const res = await make({ kind: 'single' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'too_many_drop_links' });
  });

  it('at most 10 open links, also when asked for many at once', async () => {
    const codes = (await Promise.all(Array.from({ length: 15 }, () => make({ kind: 'single' })))).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(10);
    expect(codes.filter((c) => c === 409)).toHaveLength(5);
  });

  it('lists your links only', async () => {
    await make({ kind: 'single' });
    await make({ kind: 'single' }, bob);
    expect((await t.app.inject({ method: 'GET', url: '/api/drops', headers: alice })).json()).toHaveLength(1);
  });

  it('anyone can see who a link is for', async () => {
    const { code } = (await make({ kind: 'single' })).json();
    expect((await info(code)).json()).toEqual({ makerName: 'alice', open: true, remaining: 1, maxClips: 1 });
    expect((await info('nope-nope-nope-nope-nope')).statusCode).toBe(404);
  });

  it('the maker or an admin turns a link off', async () => {
    const { id, code } = (await make({ kind: 'single' })).json();
    expect((await t.app.inject({ method: 'POST', url: `/api/drops/${id}/off`, headers: bob })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'POST', url: `/api/drops/${id}/off`, headers: admin })).statusCode).toBe(204);
    expect((await info(code)).json()).toMatchObject({ open: false });
    expect((await tusDropUpload(t.app, code, senderToken(), bytes)).status).toBe(410);
    const again = (await make({ kind: 'single' })).json();
    expect((await t.app.inject({ method: 'POST', url: `/api/drops/${again.id}/off`, headers: alice })).statusCode).toBe(204);
  });

  it("a disabled maker's links take nothing", async () => {
    const { code } = (await make({ kind: 'single' })).json();
    await t.db.update(users).set({ disabledAt: new Date() }).where(eq(users.username, 'alice'));
    expect((await info(code)).json()).toMatchObject({ open: false });
    expect((await tusDropUpload(t.app, code, senderToken(), bytes)).status).toBe(410);
  });
});

describe('uploading through a drop link', () => {
  it('works without an account, and a single link takes one upload', async () => {
    const { code } = (await make({ kind: 'single' })).json();
    const up = await tusDropUpload(t.app, code, senderToken(), bytes, { chunkSize: 100_000 });
    expect(up.status).toBe(201);
    const [row] = await t.db.select().from(dropUploads).where(eq(dropUploads.uploadId, up.uploadId));
    expect(row).toMatchObject({ state: 'uploading' });
    expect((await info(code)).json()).toMatchObject({ open: true, remaining: 0 });
    expect((await tusDropUpload(t.app, code, senderToken(2), bytes)).status).toBe(410);
  });

  it('parallel uploads never take more slots than the link has', async () => {
    const { code } = (await make({ kind: 'multi', maxClips: 3 })).json();
    const origin = await listenOrigin(t.app);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fetch(`${origin}/api/uploads`, {
          method: 'POST',
          headers: { 'x-klipt-drop': code, 'x-klipt-drop-sender': senderToken(i), 'tus-resumable': '1.0.0', 'upload-length': '10' },
        }).then((r) => r.status),
      ),
    );
    expect(results.filter((s) => s === 201)).toHaveLength(3);
  });

  it('only the sender can go on with an upload, and can resume it', async () => {
    const { code } = (await make({ kind: 'single' })).json();
    const up = await tusDropUpload(t.app, code, senderToken(), bytes, { chunkSize: 100_000, stopAfterChunks: 1 });
    const tus = (token: string, method = 'HEAD') =>
      fetch(up.url, { method, headers: { 'x-klipt-drop': code, 'x-klipt-drop-sender': token, 'tus-resumable': '1.0.0' } });
    expect((await tus(senderToken(9))).status).toBe(404);
    const head = await tus(senderToken());
    expect(head.status).toBe(200);
    expect(head.headers.get('upload-offset')).toBe('100000');
    // Without any login or drop code: nothing.
    expect((await fetch(up.url, { method: 'HEAD', headers: { 'tus-resumable': '1.0.0' } })).status).toBe(401);
  });

  it('refuses a sender token that looks wrong', async () => {
    const { code } = (await make({ kind: 'single' })).json();
    expect((await tusDropUpload(t.app, code, 'short', bytes)).status).toBe(400);
  });

  it('an upload idle for an hour gives its slot back', async () => {
    const { code } = (await make({ kind: 'single' })).json();
    const up = await tusDropUpload(t.app, code, senderToken(), bytes, { chunkSize: 100_000, stopAfterChunks: 1 });
    expect(existsSync(join(t.dataDir, 'tus', up.uploadId))).toBe(true);
    const later = new Date(Date.now() + 61 * 60 * 1000);
    expect(await cleanupIdleDropUploads(t.db, t.dataDir, later)).toBe(1);
    expect(existsSync(join(t.dataDir, 'tus', up.uploadId))).toBe(false);
    expect((await tusDropUpload(t.app, code, senderToken(2), bytes)).status).toBe(201);
  });
});
