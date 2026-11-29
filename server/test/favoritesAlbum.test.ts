import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { clipFavorites, clips, users } from '../src/db/schema.js';
import { makeFriends } from '../src/friends/repo.js';
import { createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

let t: TestApp;
const id: Record<string, string> = {};
const h: Record<string, Record<string, string>> = {};

beforeEach(async () => {
  t = await makeTestApp();
  for (const name of ['alice', 'bob', 'carol', 'stranger']) {
    const u = await createUser(t.db, { username: name });
    id[name] = u.id;
    h[name] = (await sessionFor(t.db, u.id)).headers;
  }
  await makeFriends(t.db, id.alice!, id.bob!);
  await makeFriends(t.db, id.alice!, id.carol!);
  const clip = (cid: string, owner: string, visibility: 'link' | 'friends' | 'public') =>
    t.db.insert(clips).values({ id: cid, userId: id[owner]!, title: cid, visibility, durationMs: 1000, width: 1, height: 1, sizeBytes: 1 });
  await clip('bobFriends01', 'bob', 'friends');
  await clip('bobPublic001', 'bob', 'public');
  await clip('carolLink001', 'carol', 'link');
  // Alice starred them in this order (the last one first in her album).
  let at = Date.parse('2026-11-20T10:00:00Z');
  for (const clipId of ['bobFriends01', 'carolLink001', 'bobPublic001']) {
    await t.db.insert(clipFavorites).values({ clipId, userId: id.alice!, createdAt: new Date((at += 60_000)) });
  }
});
afterEach(() => t.close());

const album = (viewer: string | null, username = 'alice') =>
  t.app.inject({ url: `/api/users/${username}/favorites`, headers: viewer ? h[viewer] : {} });
const ids = async (viewer: string | null) => ((await album(viewer)).json().clips as { id: string }[]).map((c) => c.id);

describe('the built-in Favorites album', () => {
  it('lists only what each viewer may see, last starred first', async () => {
    const own = (await album('alice')).json();
    expect(own).toMatchObject({ id: 'favorites', builtIn: true, title: 'Favorites', clipCount: 3, owner: { username: 'alice' } });
    expect(own.clips.map((c: { id: string }) => c.id)).toEqual(['bobPublic001', 'carolLink001', 'bobFriends01']);
    // Bob is Alice's friend: his own Friends clip yes, Carol's link-only clip no.
    expect(await ids('bob')).toEqual(['bobPublic001', 'bobFriends01']);
    // Carol isn't Bob's friend: only his public clip, and her own link-only one.
    expect(await ids('carol')).toEqual(['bobPublic001', 'carolLink001']);
  });

  it("follows the profile's visibility and the owner's switch", async () => {
    // Alice's profile is Friends only: strangers and logged-out visitors don't get the album.
    expect((await album('stranger')).statusCode).toBe(404);
    expect((await album(null)).statusCode).toBe(404);
    await t.db.update(users).set({ profileVisibility: 'public' }).where(eq(users.id, id.alice!));
    expect(await ids(null)).toEqual(['bobPublic001']);

    const off = await t.app.inject({ method: 'PATCH', url: '/api/me', headers: h.alice, payload: { showFavorites: false } });
    expect(off.json()).toMatchObject({ showFavorites: false });
    expect((await album('bob')).statusCode).toBe(404);
    // Still there for yourself.
    expect((await album('alice')).statusCode).toBe(200);
  });

  it('shows on the profile and as a page', async () => {
    const profile = (await t.app.inject({ url: '/api/users/alice/profile', headers: h.bob })).json();
    expect(profile.favorites).toEqual({ count: 2, coverUrl: 'http://localhost/media/bobPublic001.jpg', url: 'http://localhost/u/alice/favorites' });
    const page = await t.app.inject({ url: '/u/alice', headers: h.bob });
    expect(page.body).toContain('href="/u/alice/favorites"');
    const albumPage = await t.app.inject({ url: '/u/alice/favorites?c=bobFriends01', headers: h.bob });
    expect(albumPage.statusCode).toBe(200);
    expect(albumPage.body).toContain('Favorites · made by Klipt');
    expect(albumPage.body).not.toContain('data-action="album-rename"');
    expect(albumPage.body).toContain('src="http://localhost/media/bobFriends01.mp4"');
    const albums = await t.app.inject({ url: '/albums', headers: h.alice });
    expect(albums.body).toContain('href="/u/alice/favorites"');
  });
});
