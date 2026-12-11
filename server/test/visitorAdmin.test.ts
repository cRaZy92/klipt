import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { clips, dropLinks } from '../src/db/schema.js';
import { deleteAccount } from '../src/users/account.js';
import { createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

let t: TestApp;
let alice: Awaited<ReturnType<typeof createUser>>;
const VISITOR = 'visitor00001';

beforeEach(async () => {
  t = await makeTestApp();
  alice = await createUser(t.db, { username: 'alice' });
});
afterEach(() => t.close());

async function visitorClipOf(userId: string) {
  const [link] = await t.db
    .insert(dropLinks)
    .values({ code: 'c'.repeat(24), userId, kind: 'single', maxClips: 1, clipsReceived: 1, expiresAt: new Date(Date.now() + 86400000) })
    .returning();
  await t.db.insert(clips).values({ id: VISITOR, userId, title: 'From Peter', durationMs: 1000, width: 320, height: 240, sizeBytes: 5000, visibility: 'link', visitor: true, dropLinkId: link!.id });
  await mkdir(join(t.dataDir, 'clips'), { recursive: true });
  await writeFile(join(t.dataDir, 'clips', `${VISITOR}.mp4`), 'x');
  return link!;
}

describe("the maker's account is deleted", () => {
  it('visitor clips move to the oldest active admin and keep working', async () => {
    const root = await createUser(t.db, { username: 'root', isAdmin: true });
    await createUser(t.db, { username: 'root2', isAdmin: true });
    await visitorClipOf(alice.id);
    await deleteAccount(t.app, alice.id);
    const [clip] = await t.db.select().from(clips).where(eq(clips.id, VISITOR));
    expect(clip).toMatchObject({ userId: root.id, visitor: true, dropLinkId: null });
    expect(existsSync(join(t.dataDir, 'clips', `${VISITOR}.mp4`))).toBe(true);
  });

  it('with no other admin they go with the account', async () => {
    await visitorClipOf(alice.id);
    await deleteAccount(t.app, alice.id);
    expect(await t.db.select().from(clips)).toHaveLength(0);
  });
});

describe('admin visitor clip list', () => {
  it('lists every visitor clip with whose link it came through', async () => {
    const root = await createUser(t.db, { username: 'root', isAdmin: true });
    const link = await visitorClipOf(alice.id);
    const h = (await sessionFor(t.db, root.id)).headers;
    const res = await t.app.inject({ method: 'GET', url: '/api/admin/visitor-clips', headers: h });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      expect.objectContaining({ id: VISITOR, title: 'From Peter', sizeBytes: 5000, views: 0, hidden: false, maker: { username: 'alice', displayName: 'alice' }, dropLinkId: link.id, shareUrl: `http://localhost/c/${VISITOR}` }),
    ]);
    const aliceH = (await sessionFor(t.db, alice.id)).headers;
    expect((await t.app.inject({ method: 'GET', url: '/api/admin/visitor-clips', headers: aliceH })).statusCode).toBe(403);
  });

  it("doesn't count them in the maker's clips on the admin user list", async () => {
    const root = await createUser(t.db, { username: 'root', isAdmin: true });
    await visitorClipOf(alice.id);
    const h = (await sessionFor(t.db, root.id)).headers;
    const users = (await t.app.inject({ method: 'GET', url: '/api/admin/users', headers: h })).json() as { username: string; clipCount: number }[];
    expect(users.find((u) => u.username === 'alice')!.clipCount).toBe(0);
  });

  it('the admin page shows them', async () => {
    const root = await createUser(t.db, { username: 'root', isAdmin: true });
    await visitorClipOf(alice.id);
    const res = await t.app.inject({ method: 'GET', url: '/admin', headers: (await sessionFor(t.db, root.id)).headers });
    expect(res.body).toContain('Visitor clips');
    expect(res.body).toContain('From Peter');
  });
});
