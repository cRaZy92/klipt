import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Clip, TagGuest } from '@klipt/shared';
import { clips, tagGuests } from '../src/db/schema.js';
import { befriendAll, createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

let t: TestApp;
let a: { id: string; h: Record<string, string> };
let b: { id: string; h: Record<string, string> };
let seq = 0;

async function mk(name: string, friends = true) {
  const u = await createUser(t.db, { username: name });
  if (friends) await befriendAll(t.db);
  return { id: u.id, h: (await sessionFor(t.db, u.id)).headers };
}

async function addClip(userId: string) {
  seq++;
  const id = `clip${String(seq).padStart(8, '0')}`;
  await t.db.insert(clips).values({ id, userId, title: `Clip ${seq}`, durationMs: 1000, width: 320, height: 240, sizeBytes: 10, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)) });
  return id;
}

const patch = (id: string, body: object, h = a.h) => t.app.inject({ method: 'PATCH', url: `/api/clips/${id}`, headers: h, payload: body });
const clip = async (id: string, h = a.h) => (await t.app.inject({ url: `/api/clips/${id}`, headers: h })).json() as Clip;
const guests = async (h = a.h) => (await t.app.inject({ url: '/api/guests', headers: h })).json() as TagGuest[];
const withMe = async (h: Record<string, string>) =>
  ((await t.app.inject({ url: '/api/clips?scope=feed&with=me', headers: h })).json() as { items: Clip[] }).items.map((c) => c.id);

beforeEach(async () => {
  seq = 0;
  t = await makeTestApp();
  a = await mk('alice');
  b = await mk('bob');
});
afterEach(() => t.close());

describe('tagging people who are not on Klipt', () => {
  it('the owner tags names next to friends; each name is one guest, whatever its case', async () => {
    const one = await addClip(a.id);
    const two = await addClip(a.id);
    const res = await patch(one, { tagged: ['bob'], guests: ['  Erik ', 'erik', 'Zoe  Smith'] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ tagged: ['bob'], taggedGuests: ['Erik', 'Zoe Smith'] });
    await patch(two, { guests: ['ERIK'] });
    // Same guest: the first spelling stays.
    expect((await clip(two)).taggedGuests).toEqual(['Erik']);
    // Friends' tags stay when only guests are sent, and the other way round.
    expect((await clip(one)).tagged).toEqual(['bob']);
    await patch(one, { tagged: [] });
    expect((await clip(one)).taggedGuests).toEqual(['Erik', 'Zoe Smith']);
    expect(await guests()).toMatchObject([
      { name: 'Erik', clips: 2, invite: null },
      { name: 'Zoe Smith', clips: 1, invite: null },
    ]);
    // Anyone who can see the clip sees the names.
    expect((await clip(one, b.h)).taggedGuests).toEqual(['Erik', 'Zoe Smith']);
  });

  it('refuses empty or long names and other people\'s clips', async () => {
    const id = await addClip(a.id);
    expect((await patch(id, { guests: ['  '] })).json()).toMatchObject({ error: 'invalid_guest_name' });
    expect((await patch(id, { guests: ['x'.repeat(41)] })).json()).toMatchObject({ error: 'invalid_guest_name' });
    expect((await patch(id, { guests: ['Erik'] }, b.h)).statusCode).toBe(403);
    // A bad friend name changes nothing, guests included.
    expect((await patch(id, { tagged: ['nobody'], guests: ['Erik'] })).statusCode).toBe(400);
    expect((await clip(id)).taggedGuests).toEqual([]);
  });

  it('a guest untagged from every clip leaves the list', async () => {
    const id = await addClip(a.id);
    await patch(id, { guests: ['Erik'] });
    await patch(id, { guests: [] });
    expect(await guests()).toEqual([]);
    expect(await t.db.select().from(tagGuests)).toEqual([]);
  });

  it("guests are their owner's own: others can't see, link or remove them", async () => {
    const id = await addClip(a.id);
    await patch(id, { guests: ['Erik'] });
    const [erik] = await guests();
    expect(await guests(b.h)).toEqual([]);
    expect((await t.app.inject({ method: 'DELETE', url: `/api/guests/${erik!.id}`, headers: b.h })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: `/api/guests/${erik!.id}/link`, headers: b.h, payload: { username: 'bob' } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: '/api/referrals', headers: b.h, payload: { guestId: erik!.id } })).statusCode).toBe(404);
  });

  it('renames a guest, but not onto another guest', async () => {
    const id = await addClip(a.id);
    await patch(id, { guests: ['Erik', 'Zoe'] });
    const [erik] = await guests();
    const rename = (name: string) => t.app.inject({ method: 'PATCH', url: `/api/guests/${erik!.id}`, headers: a.h, payload: { name } });
    expect((await rename('zoe')).statusCode).toBe(409);
    expect((await rename('Erik K.')).json()).toEqual({ id: erik!.id, name: 'Erik K.' });
    expect((await clip(id)).taggedGuests).toEqual(['Erik K.', 'Zoe']);
  });

  it('removing a guest takes the name off every clip', async () => {
    const one = await addClip(a.id);
    const two = await addClip(a.id);
    await patch(one, { guests: ['Erik'] });
    await patch(two, { guests: ['Erik', 'Zoe'] });
    const [erik] = await guests();
    expect((await t.app.inject({ method: 'DELETE', url: `/api/guests/${erik!.id}`, headers: a.h })).statusCode).toBe(204);
    expect((await clip(one)).taggedGuests).toEqual([]);
    expect((await clip(two)).taggedGuests).toEqual(['Zoe']);
  });
});

describe('linking a guest to their account', () => {
  it('turns every tag of the name into a tag of the friend, who then finds the clips under "I\'m in it"', async () => {
    const one = await addClip(a.id);
    const two = await addClip(a.id);
    const three = await addClip(a.id);
    await patch(one, { guests: ['Erik'] });
    await patch(two, { guests: ['Erik', 'Zoe'] });
    // Already tagged in this one: no double tag.
    await patch(three, { tagged: ['erik_k'], guests: ['Erik'] }).then((r) => expect(r.statusCode).toBe(400));
    const erik = await mk('erik_k');
    await patch(three, { tagged: ['erik_k'], guests: ['Erik'] });
    expect(await withMe(erik.h)).toEqual([three]);

    const [guest] = await guests();
    const res = await t.app.inject({ method: 'POST', url: `/api/guests/${guest!.id}/link`, headers: a.h, payload: { username: 'Erik_K' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ clips: 3 });
    expect(await withMe(erik.h)).toEqual([three, two, one]);
    expect((await clip(two)).tagged).toEqual(['erik_k']);
    expect((await clip(two)).taggedGuests).toEqual(['Zoe']);
    expect((await guests()).map((g) => g.name)).toEqual(['Zoe']);
  });

  it('only links to a friend, never to yourself', async () => {
    const id = await addClip(a.id);
    await patch(id, { guests: ['Erik'] });
    const [guest] = await guests();
    await mk('stranger', false);
    const link = (username: string) => t.app.inject({ method: 'POST', url: `/api/guests/${guest!.id}/link`, headers: a.h, payload: { username } });
    expect((await link('stranger')).json()).toMatchObject({ error: 'unknown_user' });
    expect((await link('nobody')).json()).toMatchObject({ error: 'unknown_user' });
    expect((await link('alice')).json()).toMatchObject({ error: 'self' });
    expect((await clip(id)).taggedGuests).toEqual(['Erik']);
  });

  it('an invite link made for a guest hands their tags to whoever signs up with it', async () => {
    const one = await addClip(a.id);
    const two = await addClip(a.id);
    await patch(one, { guests: ['Erik'] });
    await patch(two, { guests: ['Erik'] });
    const [guest] = await guests();
    const made = await t.app.inject({ method: 'POST', url: '/api/referrals', headers: a.h, payload: { guestId: guest!.id } });
    expect(made.statusCode).toBe(200);
    const { code } = made.json() as { code: string };
    expect((await guests())[0]!.invite).toMatchObject({ code, guestName: 'Erik' });
    const listed = (await t.app.inject({ url: '/api/referrals', headers: a.h })).json() as { code: string; guestName?: string }[];
    expect(listed).toMatchObject([{ code, guestName: 'Erik' }]);

    const res = await t.app.inject({ method: 'POST', url: '/api/register', payload: { username: 'erik', password: 'password123', inviteCode: code } });
    expect(res.statusCode).toBe(200);
    const cookie = `klipt_session=${res.cookies.find((c) => c.name === 'klipt_session')!.value}`;
    expect(await withMe({ cookie })).toEqual([two, one]);
    expect((await clip(one)).tagged).toEqual(['erik']);
    expect((await clip(one)).taggedGuests).toEqual([]);
    expect(await guests()).toEqual([]);
  });

  it('an untagged guest with a waiting invite stays listed', async () => {
    const id = await addClip(a.id);
    await patch(id, { guests: ['Erik'] });
    const [guest] = await guests();
    await t.app.inject({ method: 'POST', url: '/api/referrals', headers: a.h, payload: { guestId: guest!.id } });
    await patch(id, { guests: [] });
    expect(await guests()).toMatchObject([{ name: 'Erik', clips: 0 }]);
  });
});

describe('on the website', () => {
  it('the share page shows the names, escaped; Friends lists them with a way to link', async () => {
    const id = await addClip(a.id);
    await patch(id, { tagged: ['bob'], guests: ['<Erik>'] });
    const page = (await t.app.inject({ url: `/c/${id}`, headers: a.h })).body;
    expect(page).toContain('<span class="guest" title="Not on Klipt yet">&lt;Erik&gt;</span>');
    expect(page).toContain('data-tagged="bob, &lt;Erik&gt;"');
    const friends = (await t.app.inject({ url: '/friends', headers: a.h })).body;
    expect(friends).toContain('Tagged by name');
    expect(friends).toContain('data-guest-name="&lt;Erik&gt;"');
    expect(friends).toContain('<option value="bob">');
    // Nobody tagged by name: no section.
    expect((await t.app.inject({ url: '/friends', headers: b.h })).body).not.toContain('Tagged by name');
  });
});
