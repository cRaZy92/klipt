import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clips } from '../src/db/schema.js';
import { createUser, makeTestApp, sessionFor, type TestApp, befriendAll } from './helpers.js';

let t: TestApp;
let alice: Record<string, string>;
let bob: Record<string, string>;

const L1 = '11111111-1111-4111-8111-111111111111';
const L2 = '22222222-2222-4222-8222-222222222222';
const L3 = '33333333-3333-4333-8333-333333333333';

beforeEach(async () => {
  t = await makeTestApp();
  const a = await createUser(t.db, { username: 'alice' });
  const b = await createUser(t.db, { username: 'bob' });
  await befriendAll(t.db);
  alice = (await sessionFor(t.db, a.id)).headers;
  bob = (await sessionFor(t.db, b.id, 'desktop')).headers;
  for (const [id, userId] of [['bobClip00001', b.id], ['bobClip00002', b.id], ['aliceClip001', a.id]] as const) {
    await t.db.insert(clips).values({ id, userId, title: id, visibility: 'friends', durationMs: 1000, width: 1, height: 1, sizeBytes: 1 });
  }
});
afterEach(() => t.close());

const putLabel = (id: string, body: unknown, h = bob) => t.app.inject({ method: 'PUT', url: `/api/labels/${id}`, headers: h, payload: body as object });
const listLabels = async (h = bob) => (await t.app.inject({ url: '/api/labels', headers: h })).json() as { id: string; name: string; color: string }[];
const setClipLabels = (id: string, labels: string[], h = bob) => t.app.inject({ method: 'PUT', url: `/api/clips/${id}/labels`, headers: h, payload: { labels } });
const clipLabels = async (id: string, h = bob) => (await t.app.inject({ url: `/api/clips/${id}`, headers: h })).json().labels as string[] | undefined;

describe('labels', () => {
  it('creates, renames, lists and deletes your labels', async () => {
    const made = await putLabel(L1, { name: '  used ', color: 'green' });
    expect(made.statusCode).toBe(200);
    expect(made.json()).toEqual({ id: L1, name: 'used', color: 'green' });
    expect((await putLabel(L2, { name: 'needs edit', color: 'red' })).statusCode).toBe(200);
    expect((await putLabel(L1, { name: 'used up', color: 'blue' })).statusCode).toBe(200);
    expect(await listLabels()).toEqual([
      { id: L1, name: 'used up', color: 'blue' },
      { id: L2, name: 'needs edit', color: 'red' },
    ]);
    expect(await listLabels(alice)).toEqual([]);
    expect((await t.app.inject({ method: 'DELETE', url: `/api/labels/${L1}`, headers: bob })).statusCode).toBe(204);
    // Already gone: still fine.
    expect((await t.app.inject({ method: 'DELETE', url: `/api/labels/${L1}`, headers: bob })).statusCode).toBe(204);
    expect((await listLabels()).map((l) => l.id)).toEqual([L2]);
  });

  it("refuses bad input and someone else's label id", async () => {
    expect((await putLabel(L1, { name: 'x', color: 'gold' })).statusCode).toBe(400);
    expect((await putLabel(L1, { name: '   ', color: 'red' })).statusCode).toBe(400);
    expect((await putLabel(L1, { name: 'x'.repeat(33), color: 'red' })).statusCode).toBe(400);
    expect((await putLabel('not-a-uuid', { name: 'x', color: 'red' })).statusCode).toBe(400);
    await putLabel(L1, { name: 'mine', color: 'red' }, alice);
    expect((await putLabel(L1, { name: 'stolen', color: 'red' })).statusCode).toBe(404);
    // Deleting it from bob's account leaves alice's alone.
    await t.app.inject({ method: 'DELETE', url: `/api/labels/${L1}`, headers: bob });
    expect((await listLabels(alice)).map((l) => l.name)).toEqual(['mine']);
    expect((await t.app.inject({ url: '/api/labels' })).statusCode).toBe(401);
  });

  it("puts labels on your own clips; friends never see them", async () => {
    await putLabel(L1, { name: 'used', color: 'green' });
    await putLabel(L2, { name: 'needs edit', color: 'red' });
    await putLabel(L3, { name: 'hers', color: 'red' }, alice);
    // alice's label id is ignored.
    expect((await setClipLabels('bobClip00001', [L2, L1, L3, L1])).statusCode).toBe(204);
    expect(await clipLabels('bobClip00001')).toEqual([L1, L2]);
    expect(await clipLabels('bobClip00002')).toEqual([]);

    const mine = (await t.app.inject({ url: '/api/clips?scope=mine', headers: bob })).json().items as { id: string; labels?: string[] }[];
    expect(mine.find((c) => c.id === 'bobClip00001')?.labels).toEqual([L1, L2]);

    const feed = (await t.app.inject({ url: '/api/clips?scope=feed', headers: alice })).json().items as Record<string, unknown>[];
    const seen = feed.find((c) => c.id === 'bobClip00001')!;
    expect(seen).toBeDefined();
    expect('labels' in seen).toBe(false);
    expect(await clipLabels('bobClip00001', alice)).toBeUndefined();

    expect((await setClipLabels('aliceClip001', [L1])).statusCode).toBe(403);
    expect((await setClipLabels('nope00000000', [L1])).statusCode).toBe(404);

    // Deleting a label takes it off the clips.
    await t.app.inject({ method: 'DELETE', url: `/api/labels/${L1}`, headers: bob });
    expect(await clipLabels('bobClip00001')).toEqual([L2]);
    // An empty list clears them.
    expect((await setClipLabels('bobClip00001', [])).statusCode).toBe(204);
    expect(await clipLabels('bobClip00001')).toEqual([]);
  });

  it('takes the same change sent many times at once', async () => {
    expect((await putLabel(L1, { name: 'a', color: 'green' })).statusCode).toBe(200);
    const codes = (await Promise.all(Array.from({ length: 10 }, (_, i) => setClipLabels('bobClip00001', i % 2 ? [L1] : [])))).map((r) => r.statusCode);
    expect(codes.every((c) => c === 204)).toBe(true);
    expect((await setClipLabels('bobClip00001', [L1])).statusCode).toBe(204);
    expect(await clipLabels('bobClip00001')).toEqual([L1]);
  });
});
