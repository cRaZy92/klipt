import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clips, dropLinks, users } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

let t: TestApp;
let alice: Awaited<ReturnType<typeof createUser>>;
let aliceH: Record<string, string>;

beforeEach(async () => {
  t = await makeTestApp();
  alice = await createUser(t.db, { username: 'alice' });
  aliceH = (await sessionFor(t.db, alice.id)).headers;
});
afterEach(() => t.close());

const makeLink = async (payload: Record<string, unknown> = { kind: 'single' }) =>
  (await t.app.inject({ method: 'POST', url: '/api/drops', headers: aliceH, payload })).json() as { id: string; code: string };

describe('the drop page', () => {
  it('an open link asks for a video, logged out', async () => {
    const { code } = await makeLink();
    const res = await t.app.inject({ method: 'GET', url: `/d/${code}` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<strong>alice</strong> wants to see your clip');
    expect(res.body).toContain('Drag a video here or pick a file');
    expect(res.body).toContain('/static/drop.js');
    expect(res.body).toContain(`data-code="${code}"`);
  });

  it('a used link says so and who to ask', async () => {
    const { id, code } = await makeLink();
    await t.db.update(dropLinks).set({ clipsReceived: 1 }).where(eq(dropLinks.id, id));
    const res = await t.app.inject({ method: 'GET', url: `/d/${code}` });
    expect(res.body).toContain("This drop link doesn't take clips anymore.");
    expect(res.body).toContain('Ask alice for a new one.');
    // Clips already sent from this browser are still listed by the page's script.
    expect(res.body).toContain('/static/drop.js');
  });

  it('an unknown link names nobody', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/d/nope-nope-nope-nope-nope' });
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain("This drop link doesn't take clips anymore.");
    expect(res.body).not.toContain('Ask ');
  });
});

describe('a visitor clip on its share page', () => {
  it('says who it was sent to', async () => {
    await t.db.update(users).set({ displayName: 'Alice A' }).where(eq(users.id, alice.id));
    await t.db.insert(clips).values({ id: 'visitor00001', userId: alice.id, title: 'From Peter', durationMs: 1000, width: 320, height: 240, sizeBytes: 5000, visibility: 'link', visitor: true });
    const res = await t.app.inject({ method: 'GET', url: '/c/visitor00001' });
    expect(res.body).toContain('Sent to <strong>Alice A</strong> via drop link');
    expect(res.body).not.toContain('class="share-owner"');
  });
});

describe('My clips', () => {
  it('offers a drop link', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/me', headers: aliceH });
    expect(res.body).toContain('data-action="drop-link-new"');
    expect(res.body).toContain('New drop link');
  });

  it('lists your drop links with the clips that came through', async () => {
    const { id } = await makeLink({ kind: 'multi', maxClips: 3, note: 'for Peter' });
    await t.db.insert(clips).values({ id: 'visitor00002', userId: alice.id, title: 'Peter ace', durationMs: 1000, width: 320, height: 240, sizeBytes: 5000, visibility: 'link', visitor: true, dropLinkId: id });
    await t.db.update(dropLinks).set({ clipsReceived: 1 }).where(eq(dropLinks.id, id));
    const res = await t.app.inject({ method: 'GET', url: '/me', headers: aliceH });
    expect(res.body).toContain('for Peter');
    expect(res.body).toContain('1 of 3 clips');
    expect(res.body).toContain('Peter ace');
    expect(res.body).toContain('data-action="drop-link-off"');
  });
});
