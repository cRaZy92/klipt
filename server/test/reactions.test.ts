import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { topReaction } from '@klipt/shared';
import { clipReactions, clips } from '../src/db/schema.js';
import { blockUser } from '../src/safety/blocks.js';
import { createUser, makeTestApp, sessionFor, type TestApp, befriendAll } from './helpers.js';

let t: TestApp;
let ids: Record<'alice' | 'bob' | 'carol', string>;
let alice: Record<string, string>;
let bob: Record<string, string>;

const CLIP = 'bobClip00001';
const VISITOR = 'a'.repeat(32);

beforeEach(async () => {
  t = await makeTestApp();
  const a = await createUser(t.db, { username: 'alice' });
  const b = await createUser(t.db, { username: 'bob' });
  const c = await createUser(t.db, { username: 'carol' });
  ids = { alice: a.id, bob: b.id, carol: c.id };
  await befriendAll(t.db);
  alice = (await sessionFor(t.db, a.id)).headers;
  bob = (await sessionFor(t.db, b.id, 'desktop')).headers;
  for (const id of [CLIP, 'bobClip00002']) {
    await t.db.insert(clips).values({ id, userId: b.id, title: id, visibility: 'friends', durationMs: 1000, width: 1, height: 1, sizeBytes: 1 });
  }
});
afterEach(() => t.close());

const getReactions = async (id: string, h: Record<string, string>) => (await t.app.inject({ url: `/api/clips/${id}`, headers: h })).json().reactions;

describe('topReaction', () => {
  it('picks the highest count, ties going to the earlier emoji', () => {
    expect(topReaction({})).toBeNull();
    expect(topReaction({ '😂': 2, '💀': 2, '🔥': 1 })).toEqual({ emoji: '💀', count: 2 });
    expect(topReaction({ '😐': 1, '🔥': 4 })).toEqual({ emoji: '🔥', count: 4 });
  });
});

describe('reading reactions', () => {
  beforeEach(async () => {
    await t.db.insert(clipReactions).values([
      { clipId: CLIP, userId: ids.alice, emoji: '💀' },
      { clipId: CLIP, userId: ids.carol, emoji: '💀' },
      { clipId: CLIP, visitorId: VISITOR, emoji: '😂' },
    ]);
  });

  it('counts every reaction and marks your own', async () => {
    expect(await getReactions(CLIP, alice)).toEqual({ counts: { '💀': 2, '😂': 1 }, mine: '💀' });
    expect(await getReactions(CLIP, bob)).toEqual({ counts: { '💀': 2, '😂': 1 }, mine: null });
  });

  it('has them in the feed too', async () => {
    const feed = (await t.app.inject({ url: '/api/clips?scope=feed', headers: alice })).json();
    const item = feed.items.find((c: { id: string }) => c.id === CLIP);
    expect(item.reactions).toEqual({ counts: { '💀': 2, '😂': 1 }, mine: '💀' });
  });

  it("leaves out users the owner blocked", async () => {
    await blockUser(t.db, ids.bob, ids.carol);
    expect((await getReactions(CLIP, alice)).counts).toEqual({ '💀': 1, '😂': 1 });
  });

  it('is empty on a clip nobody reacted to', async () => {
    expect(await getReactions('bobClip00002', alice)).toEqual({ counts: {}, mine: null });
  });
});

const react = (id: string, emoji: unknown, headers: Record<string, string> = {}) =>
  t.app.inject({ method: 'PUT', url: `/api/clips/${id}/reaction`, headers, payload: { emoji } as object });
const visitorCookie = (res: { headers: Record<string, unknown> }) => {
  const raw = [res.headers['set-cookie']].flat().find((c) => typeof c === 'string' && c.startsWith('klipt_rx=')) as string | undefined;
  return raw;
};

describe('setting a reaction', () => {
  it('picks, moves and takes back your reaction', async () => {
    let res = await react(CLIP, '💀', alice);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ counts: { '💀': 1 }, mine: '💀' });
    res = await react(CLIP, '😂', alice);
    expect(res.json()).toEqual({ counts: { '😂': 1 }, mine: '😂' });
    expect(await t.db.select().from(clipReactions)).toHaveLength(1);
    res = await react(CLIP, null, alice);
    expect(res.json()).toEqual({ counts: {}, mine: null });
    expect(await t.db.select().from(clipReactions)).toHaveLength(0);
  });

  it('refuses the owner, other emojis, missing and hidden clips', async () => {
    const own = await react(CLIP, '💀', bob);
    expect(own.statusCode).toBe(403);
    expect(own.json()).toEqual({ error: 'own_clip' });
    expect((await react(CLIP, '🤡', alice)).statusCode).toBe(400);
    expect((await react(CLIP, 'x', alice)).statusCode).toBe(400);
    expect((await react('nosuchclip01', '💀', alice)).statusCode).toBe(404);
    await t.db.update(clips).set({ hiddenAt: new Date() }).where(eq(clips.id, CLIP));
    expect((await react(CLIP, '💀', alice)).statusCode).toBe(404);
  });

  it('gives a logged-out visitor a cookie and keeps one reaction per browser', async () => {
    const first = await react(CLIP, '💀');
    expect(first.statusCode).toBe(200);
    const cookie = visitorCookie(first)!;
    expect(cookie).toMatch(/^klipt_rx=[0-9a-f]{32};/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    const pair = cookie.split(';')[0]!;
    const again = await react(CLIP, '🔥', { cookie: pair });
    expect(again.json()).toEqual({ counts: { '🔥': 1 }, mine: '🔥' });
    expect(visitorCookie(again)).toBeUndefined();
    expect(await t.db.select().from(clipReactions)).toHaveLength(1);
  });

  it('replaces a forged visitor cookie', async () => {
    const res = await react(CLIP, '💀', { cookie: 'klipt_rx=../x' });
    expect(res.statusCode).toBe(200);
    expect(visitorCookie(res)).toMatch(/^klipt_rx=[0-9a-f]{32};/);
    const rows = await t.db.select().from(clipReactions);
    expect(rows.map((r) => r.visitorId)).not.toContain('../x');
  });

  it('shows the owner who reacted', async () => {
    await react(CLIP, '💀', alice);
    await react(CLIP, '💀');
    const res = await t.app.inject({ url: `/api/clips/${CLIP}/reactors`, headers: bob });
    expect(res.statusCode).toBe(200);
    const list = res.json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ emoji: '💀', visitors: 1 });
    expect(list[0].users.map((u: { username: string }) => u.username)).toEqual(['alice']);
    expect((await t.app.inject({ url: `/api/clips/${CLIP}/reactors`, headers: alice })).statusCode).toBe(403);
  });

  it('drops the reactions of a deleted account', async () => {
    await react(CLIP, '💀', alice);
    expect((await t.app.inject({ method: 'DELETE', url: '/api/me', headers: alice, payload: { password: 'password123' } })).statusCode).toBeLessThan(300);
    expect((await getReactions(CLIP, bob)).counts).toEqual({});
  });

  it('puts your reactions in your data export', async () => {
    await react(CLIP, '💀', alice);
    const data = (await t.app.inject({ url: '/api/me/export', headers: alice })).json();
    expect(data.reactions).toEqual([{ clipId: CLIP, emoji: '💀', createdAt: expect.any(String) }]);
  });
});

describe('reaction follow-ups', () => {
  it('names the reaction cookie in the privacy policy', async () => {
    const body = (await t.app.inject({ url: '/privacy' })).body;
    expect(body).toContain('klipt_rx');
    expect(body).not.toContain('sets two cookies');
  });

  it("doesn't let a blocked user notice the block from their own reaction", async () => {
    await blockUser(t.db, ids.bob, ids.alice);
    const res = await react(CLIP, '💀', alice);
    expect(res.json()).toEqual({ counts: { '💀': 1 }, mine: '💀' });
    expect((await getReactions(CLIP, bob)).counts).toEqual({});
  });
});
