import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
