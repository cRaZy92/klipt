import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { loadConfig } from '../src/config.js';
import { clips, feedback, friendships, invites, moderationItems, uploads, userNotices, users } from '../src/db/schema.js';
import { createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

const CLIP = 'abcdefghijkl';

async function addClip(t: TestApp, userId: string, id = CLIP, title = 'Ace') {
  await t.db.insert(clips).values({ id, userId, title, durationMs: 1000, width: 1, height: 1, sizeBytes: 1, visibility: 'link' });
  const dir = join(t.dataDir, 'clips');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${id}.mp4`), 'v');
  await writeFile(join(dir, `${id}.jpg`), 't');
}

const exists = (p: string) => stat(p).then(() => true, () => false);

describe('account deletion', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await makeTestApp();
  });
  afterEach(() => t.close());

  it('deletes the account, its clips, files, picture, uploads and referral links', async () => {
    const admin = await createUser(t.db, { username: 'root', isAdmin: true });
    const alice = await createUser(t.db, { username: 'alice' });
    const bob = await createUser(t.db, { username: 'bob' });
    const { headers } = await sessionFor(t.db, alice.id);
    await addClip(t, alice.id);
    await mkdir(join(t.dataDir, 'avatars'), { recursive: true });
    await writeFile(join(t.dataDir, 'avatars', `${alice.id}.jpg`), 'a');
    await mkdir(join(t.dataDir, 'tus'), { recursive: true });
    await writeFile(join(t.dataDir, 'tus', 'up1'), 'x');
    await t.db.insert(uploads).values({ id: 'up1', userId: alice.id, sizeBytes: 1 } as typeof uploads.$inferInsert);
    await t.db.insert(friendships).values({ userA: alice.id < bob.id ? alice.id : bob.id, userB: alice.id < bob.id ? bob.id : alice.id, requestedBy: alice.id, status: 'accepted' });
    // A used referral link both ways: made by alice (goes), used by alice (stays, without her).
    await t.db.insert(invites).values({ code: 'mine', createdBy: alice.id, expiresAt: new Date(Date.now() + 1e6), usedBy: bob.id });
    await t.db.insert(invites).values({ code: 'bobs', createdBy: bob.id, expiresAt: new Date(Date.now() + 1e6), usedBy: alice.id });
    await t.db.insert(feedback).values({ userId: alice.id, kind: 'bug', message: 'hi', source: 'web' });
    // A report alice sent stays, anonymous.
    await t.db.insert(moderationItems).values({ kind: 'report', subjectId: bob.id, reporterId: alice.id, reason: 'spam' });

    let res = await t.app.inject({ method: 'DELETE', url: '/api/me', headers, payload: { password: 'wrong' } });
    expect(res.json().error).toBe('wrong_password');

    res = await t.app.inject({ method: 'DELETE', url: '/api/me', headers, payload: { password: 'password123' } });
    expect(res.statusCode).toBe(204);
    expect(await t.db.select().from(users).where(eq(users.id, alice.id))).toHaveLength(0);
    expect(await t.db.select().from(clips)).toHaveLength(0);
    expect(await t.db.select().from(friendships)).toHaveLength(0);
    expect(await t.db.select().from(feedback)).toHaveLength(0);
    expect((await t.db.select().from(invites)).map((i) => [i.code, i.usedBy])).toEqual([['bobs', null]]);
    const [report] = await t.db.select().from(moderationItems);
    expect(report!.reporterId).toBeNull();
    expect(await exists(join(t.dataDir, 'clips', `${CLIP}.mp4`))).toBe(false);
    expect(await exists(join(t.dataDir, 'clips', `${CLIP}.jpg`))).toBe(false);
    expect(await exists(join(t.dataDir, 'avatars', `${alice.id}.jpg`))).toBe(false);
    expect(await exists(join(t.dataDir, 'tus', 'up1'))).toBe(false);
    // The session is gone with it.
    expect((await t.app.inject({ method: 'GET', url: '/api/me', headers })).statusCode).toBe(401);
    expect(admin).toBeTruthy();
  });

  it("won't delete the only admin", async () => {
    const root = await createUser(t.db, { username: 'root', isAdmin: true });
    const { headers } = await sessionFor(t.db, root.id);
    let res = await t.app.inject({ method: 'DELETE', url: '/api/me', headers, payload: { password: 'password123' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('last_admin');
    expect((await t.app.inject({ method: 'GET', url: '/account', headers })).body).toContain("You're the only admin");
    await createUser(t.db, { username: 'root2', isAdmin: true });
    res = await t.app.inject({ method: 'DELETE', url: '/api/me', headers, payload: { password: 'password123' } });
    expect(res.statusCode).toBe(204);
  });
});

describe('data export', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await makeTestApp();
  });
  afterEach(() => t.close());

  it('gives a JSON file with the account, clips and friends, and no secrets', async () => {
    const alice = await createUser(t.db, { username: 'alice' });
    const bob = await createUser(t.db, { username: 'bob' });
    await addClip(t, alice.id);
    await t.db.insert(friendships).values({ userA: alice.id < bob.id ? alice.id : bob.id, userB: alice.id < bob.id ? bob.id : alice.id, requestedBy: bob.id, status: 'accepted' });
    const { headers } = await sessionFor(t.db, alice.id, 'desktop');
    const label = '11111111-1111-4111-8111-111111111111';
    await t.app.inject({ method: 'PUT', url: `/api/labels/${label}`, headers, payload: { name: 'used', color: 'green' } });
    await t.app.inject({ method: 'PUT', url: `/api/clips/${CLIP}/labels`, headers, payload: { labels: [label] } });
    const res = await t.app.inject({ method: 'GET', url: '/api/me/export', headers });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="klipt-alice-\d{4}-\d\d-\d\d\.json"$/);
    const data = res.json();
    expect(data.account).toMatchObject({ username: 'alice', isAdmin: false });
    expect(data.clips).toEqual([expect.objectContaining({ id: CLIP, title: 'Ace', fileUrl: `http://localhost/media/${CLIP}.mp4` })]);
    expect(data.friends).toEqual([expect.objectContaining({ username: 'bob', status: 'accepted', askedByYou: false })]);
    expect(data.signedInDevices).toHaveLength(1);
    expect(data.labels).toEqual([{ id: '11111111-1111-4111-8111-111111111111', name: 'used', color: 'green', createdAt: expect.any(String), clipIds: [CLIP] }]);
    expect(res.body).not.toContain('argon2');
    expect(res.body).not.toMatch(/tokenHash|passwordHash|codeHash/);
    expect((await t.app.inject({ method: 'GET', url: '/api/me/export' })).statusCode).toBe(401);
  });
});

describe('terms at sign-up', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await makeTestApp();
  });
  afterEach(() => t.close());

  it('records agreeing, refuses false, and still lets older apps (no field) sign up', async () => {
    let res = await t.app.inject({ method: 'POST', url: '/api/register', payload: { username: 'nope', password: 'password123', acceptTerms: false } });
    expect(res.json().error).toBe('terms_required');
    res = await t.app.inject({ method: 'POST', url: '/api/register', payload: { username: 'agrees', password: 'password123', acceptTerms: true } });
    expect(res.statusCode).toBe(200);
    res = await t.app.inject({ method: 'POST', url: '/api/register', payload: { username: 'oldapp', password: 'password123', client: 'desktop' } });
    expect(res.statusCode).toBe(200);
    const rows = await t.db.select({ username: users.username, at: users.termsAcceptedAt }).from(users);
    expect(rows.find((r) => r.username === 'agrees')!.at).toBeInstanceOf(Date);
    expect(rows.find((r) => r.username === 'oldapp')!.at).toBeNull();
  });

  it('shows the terms box on the sign-up page and the legal pages with the operator', async () => {
    await t.close();
    const config = loadConfig({ BASE_URL: 'http://localhost', DATABASE_URL: 'pglite://memory', OPERATOR_NAME: 'Jane Doe', CONTACT_EMAIL: 'jane@example.com' });
    expect(config.operator).toEqual({ name: 'Jane Doe', email: 'jane@example.com' });
    t = await makeTestApp();
    expect((await t.app.inject({ method: 'GET', url: '/signup' })).body).toContain('name="acceptTerms"');
    const privacy = await t.app.inject({ method: 'GET', url: '/privacy' });
    expect(privacy.statusCode).toBe(200);
    expect(privacy.body).toContain('the person who runs this Klipt server');
    expect(privacy.body).toContain('href="/terms"');
    expect((await t.app.inject({ method: 'GET', url: '/terms' })).statusCode).toBe(200);
  });
});

describe('statements of reasons', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await makeTestApp();
  });
  afterEach(() => t.close());

  it('tells the owner when an admin hides or deletes their clip, once', async () => {
    const root = await createUser(t.db, { username: 'root', isAdmin: true });
    const alice = await createUser(t.db, { username: 'alice' });
    const bob = await createUser(t.db, { username: 'bob' });
    const admin = (await sessionFor(t.db, root.id)).headers;
    const mine = (await sessionFor(t.db, alice.id)).headers;
    await addClip(t, alice.id);
    await t.app.inject({ method: 'POST', url: '/api/reports', headers: (await sessionFor(t.db, bob.id)).headers, payload: { clipId: CLIP, reason: 'hateful' } });
    const [item] = await t.db.select().from(moderationItems);
    expect((await t.app.inject({ method: 'POST', url: `/api/admin/queue/${item!.id}`, headers: admin, payload: { action: 'hide' } })).statusCode).toBe(204);

    expect((await t.app.inject({ method: 'GET', url: '/api/me', headers: mine })).json().notices).toBe(1);
    expect((await t.app.inject({ method: 'GET', url: '/', headers: mine })).body).toContain('An admin took action');
    const list = (await t.app.inject({ method: 'GET', url: '/api/me/notices', headers: mine })).json();
    expect(list).toEqual([expect.objectContaining({ kind: 'clip_hidden', clipId: CLIP, clipTitle: 'Ace', reason: 'hateful', isNew: true })]);
    expect((await t.app.inject({ method: 'GET', url: '/api/me', headers: mine })).json().notices).toBe(0);
    expect((await t.app.inject({ method: 'GET', url: '/api/me/notices', headers: mine })).json()[0].isNew).toBe(false);

    expect((await t.app.inject({ method: 'DELETE', url: `/api/clips/${CLIP}`, headers: admin })).statusCode).toBe(204);
    const after = (await t.app.inject({ method: 'GET', url: '/account', headers: mine })).body;
    expect(after).toContain('An admin deleted “Ace” for breaking the terms.');
    expect(after).toContain('An admin hid “Ace” for hate or harassment.');
  });

  it('says why at login when the account was disabled (still a 401)', async () => {
    const root = await createUser(t.db, { username: 'root', isAdmin: true });
    const alice = await createUser(t.db, { username: 'alice' });
    const admin = (await sessionFor(t.db, root.id)).headers;
    await t.app.inject({ method: 'PATCH', url: `/api/admin/users/${alice.id}`, headers: admin, payload: { disabled: true } });
    expect(await t.db.select().from(userNotices)).toHaveLength(1);
    let res = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'wrong1234', client: 'web' } });
    expect(res.json()).toEqual({ error: 'invalid_credentials' });
    res = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'password123', client: 'desktop' } });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'account_disabled', message: 'An admin disabled your account for breaking the terms.' });
  });
});

describe('reports from visitors', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await makeTestApp();
  });
  afterEach(() => t.close());

  it('takes a clip report without a login, with a contact, but not a profile report', async () => {
    const alice = await createUser(t.db, { username: 'alice' });
    await addClip(t, alice.id);
    expect((await t.app.inject({ method: 'GET', url: `/c/${CLIP}` })).body).toContain('name="contact"');
    let res = await t.app.inject({ method: 'POST', url: '/api/reports', payload: { clipId: CLIP, reason: 'other', message: 'illegal', contact: 'me@example.com' } });
    expect(res.statusCode).toBe(201);
    res = await t.app.inject({ method: 'POST', url: '/api/reports', payload: { clipId: CLIP, reason: 'spam' } });
    expect(res.statusCode).toBe(201);
    res = await t.app.inject({ method: 'POST', url: '/api/reports', payload: { username: 'alice', reason: 'spam' } });
    expect(res.statusCode).toBe(401);
    const items = await t.db.select().from(moderationItems);
    expect(items.map((i) => i.reporterContact).sort()).toEqual(['me@example.com', null]);
    const root = await createUser(t.db, { username: 'root', isAdmin: true });
    const queue = (await t.app.inject({ method: 'GET', url: '/api/admin/queue', headers: (await sessionFor(t.db, root.id)).headers })).json();
    expect(queue.map((q: { reporterContact: string | null }) => q.reporterContact)).toContain('me@example.com');
  });
});
