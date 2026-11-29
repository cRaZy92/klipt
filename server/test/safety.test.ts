import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { clips, clipTags, invites, users } from '../src/db/schema.js';
import { makeFriends } from '../src/friends/repo.js';
import { createUser, makeFixtureVideo, makeTestApp, sessionFor, tusUpload, type TestApp } from './helpers.js';

let t: TestApp;
const id: Record<string, string> = {};
const h: Record<string, Record<string, string>> = {};

const clip = (owner: string, cid: string, visibility: 'link' | 'friends' | 'public' = 'friends') =>
  t.db.insert(clips).values({ id: cid, userId: id[owner]!, title: `${owner} clip`, visibility, durationMs: 1000, width: 1, height: 1, sizeBytes: 1 });
const feedIds = async (viewer: string) => {
  const res = await t.app.inject({ url: '/api/clips?scope=feed', headers: h[viewer] });
  return (res.json() as { items: { id: string }[] }).items.map((c) => c.id).sort();
};
const queue = async () => (await t.app.inject({ url: '/api/admin/queue', headers: h.admin })).json() as Record<string, any>[];
const act = (itemId: string, action: string) =>
  t.app.inject({ method: 'POST', url: `/api/admin/queue/${itemId}`, headers: h.admin, payload: { action } });

beforeEach(async () => {
  t = await makeTestApp();
  for (const [name, isAdmin] of [['admin', true], ['alice', false], ['bob', false], ['carol', false]] as const) {
    const u = await createUser(t.db, { username: name, isAdmin });
    id[name] = u.id;
    h[name] = (await sessionFor(t.db, u.id)).headers;
  }
  await makeFriends(t.db, id.alice!, id.bob!);
  await makeFriends(t.db, id.alice!, id.carol!);
});
afterEach(() => t.close());

describe('reports and the admin queue', () => {
  it('files a report once per reporter while it is open, never about yourself', async () => {
    await clip('bob', 'bobclip00001');
    const send = (who: string, payload: object) => t.app.inject({ method: 'POST', url: '/api/reports', headers: h[who], payload });
    expect((await send('alice', { clipId: 'bobclip00001', reason: 'spam' })).statusCode).toBe(201);
    expect((await send('alice', { clipId: 'bobclip00001', reason: 'hateful', message: 'slurs at 0:12' })).statusCode).toBe(201);
    expect((await send('carol', { username: 'bob', reason: 'other' })).statusCode).toBe(201);
    expect((await send('bob', { clipId: 'bobclip00001', reason: 'spam' })).json()).toMatchObject({ error: 'self' });
    expect((await send('alice', { reason: 'spam' })).statusCode).toBe(400);
    expect((await send('alice', { clipId: 'missing00001', reason: 'spam' })).statusCode).toBe(404);
    expect((await t.app.inject({ url: '/api/admin/queue', headers: h.alice })).statusCode).toBe(403);

    const items = await queue();
    expect(items).toHaveLength(2);
    const clipReport = items.find((i) => i.clip)!;
    expect(clipReport).toMatchObject({ kind: 'report', reason: 'hateful', message: 'slurs at 0:12', subject: { username: 'bob' }, reporter: { username: 'alice' } });
    expect(items.find((i) => !i.clip)).toMatchObject({ reason: 'other', subject: { username: 'bob' } });
    // The admin's nav shows how many wait.
    expect((await t.app.inject({ url: '/', headers: h.admin })).body).toContain('title="Waiting in the queue">2<');
  });

  it('hiding a clip leaves it to its owner and admins, media included', async () => {
    await clip('bob', 'bobclip00001');
    await writeFile(join(t.dataDir, 'clips', 'bobclip00001.mp4'), 'video');
    await t.app.inject({ method: 'POST', url: '/api/reports', headers: h.alice, payload: { clipId: 'bobclip00001', reason: 'sexual' } });
    const [item] = await queue();
    expect((await act(item!.id, 'hide')).statusCode).toBe(204);

    expect(await feedIds('alice')).toEqual([]);
    expect(await feedIds('bob')).toEqual(['bobclip00001']);
    expect((await t.app.inject({ url: '/c/bobclip00001', headers: h.alice })).statusCode).toBe(404);
    expect((await t.app.inject({ url: '/api/clips/bobclip00001', headers: h.alice })).statusCode).toBe(404);
    const own = await t.app.inject({ url: '/c/bobclip00001', headers: h.bob });
    expect(own.statusCode).toBe(200);
    expect(own.body).toContain('An admin hid this clip');
    expect((await t.app.inject({ url: '/c/bobclip00001', headers: h.admin })).body).toContain('data-action="admin-hide" data-hidden="true"');
    expect((await t.app.inject({ url: '/media/bobclip00001.mp4' })).statusCode).toBe(404);
    expect((await queue())[0]).toMatchObject({ resolution: 'hidden', clip: { hidden: true } });

    expect((await t.app.inject({ method: 'PATCH', url: '/api/admin/clips/bobclip00001', headers: h.admin, payload: { hidden: false } })).statusCode).toBe(204);
    expect(await feedIds('alice')).toEqual(['bobclip00001']);
    expect((await t.app.inject({ url: '/media/bobclip00001.mp4' })).statusCode).toBe(200);
  });

  it('deletes the clip or disables the user, and can dismiss and reopen', async () => {
    await clip('bob', 'bobclip00001');
    await clip('carol', 'carolclip001');
    await t.app.inject({ method: 'POST', url: '/api/reports', headers: h.alice, payload: { clipId: 'bobclip00001', reason: 'violent' } });
    await t.app.inject({ method: 'POST', url: '/api/reports', headers: h.alice, payload: { clipId: 'carolclip001', reason: 'spam' } });
    const items = await queue();
    const bobItem = items.find((i) => i.subject.username === 'bob')!;
    const carolItem = items.find((i) => i.subject.username === 'carol')!;

    expect((await act(bobItem.id, 'delete')).statusCode).toBe(204);
    expect(await t.db.select().from(clips).where(eq(clips.id, 'bobclip00001'))).toEqual([]);
    expect((await queue()).find((i) => i.id === bobItem.id)).toMatchObject({ resolution: 'deleted', clip: null });

    expect((await act(carolItem.id, 'dismiss')).statusCode).toBe(204);
    expect((await act(carolItem.id, 'reopen')).statusCode).toBe(204);
    expect((await act(carolItem.id, 'disable')).statusCode).toBe(204);
    const [carol] = await t.db.select().from(users).where(eq(users.id, id.carol!));
    expect(carol!.disabledAt).not.toBeNull();
    expect((await t.app.inject({ url: '/api/me', headers: h.carol })).statusCode).toBe(401);
    expect((await queue()).find((i) => i.id === carolItem.id)).toMatchObject({ resolution: 'disabled', subject: { disabled: true } });
  });
});

describe('big uploads', () => {
  it("lands a non-admin's big upload in the queue, not an admin's", async () => {
    const big = await makeTestApp({ bigUploadMb: 0.001 });
    try {
      const fx = await readFile(await makeFixtureVideo(await mkdtemp(join(tmpdir(), 'klipt-fx-'))));
      for (const [name, isAdmin] of [['boss', true], ['newbie', false]] as const) {
        const u = await createUser(big.db, { username: name, isAdmin });
        const s = await sessionFor(big.db, u.id, 'desktop');
        const { uploadId } = await tusUpload(big.app, s.token, fx);
        const res = await big.app.inject({ method: 'POST', url: '/api/clips', headers: s.headers, payload: { uploadId, title: `${name} clip` } });
        expect(res.statusCode).toBe(201);
      }
      const boss = (await big.db.select().from(users).where(eq(users.username, 'boss')))[0]!;
      const adminHeaders = (await sessionFor(big.db, boss.id)).headers;
      const items = (await big.app.inject({ url: '/api/admin/queue', headers: adminHeaders })).json() as Record<string, any>[];
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ kind: 'big_upload', subject: { username: 'newbie' }, clip: { title: 'newbie clip' } });
      expect(items[0]!.sizeBytes).toBeGreaterThan(1000);
    } finally {
      await big.close();
    }
  });
});

describe('blocking', () => {
  it('ends the friendship, hides clips both ways, drops tags and refuses re-friending', async () => {
    await clip('bob', 'bobclip00001', 'public');
    await clip('alice', 'aliceclip001', 'public');
    await t.db.insert(clipTags).values({ clipId: 'bobclip00001', userId: id.alice! });
    expect((await t.app.inject({ method: 'POST', url: '/api/blocks/Bob', headers: h.alice })).statusCode).toBe(204);

    const friends = (await t.app.inject({ url: '/api/friends', headers: h.alice })).json();
    expect(friends.friends.map((f: { username: string }) => f.username)).toEqual(['carol']);
    expect(await t.db.select().from(clipTags)).toEqual([]);
    expect(await feedIds('alice')).toEqual(['aliceclip001']);
    const bobsProfile = await t.app.inject({ url: '/api/clips?scope=user&username=alice', headers: h.bob });
    expect(bobsProfile.json().items).toEqual([]);

    const again = await t.app.inject({ method: 'POST', url: '/api/friends/bob', headers: h.alice });
    expect(again.json()).toMatchObject({ error: 'you_blocked' });
    expect((await t.app.inject({ method: 'POST', url: '/api/friends/alice', headers: h.bob })).statusCode).toBe(404);

    // Bob's referral link doesn't make them friends either.
    await t.db.insert(invites).values({ code: 'bobref', createdBy: id.bob!, expiresAt: new Date(Date.now() + 86400000) });
    expect((await t.app.inject({ method: 'POST', url: '/api/referrals/bobref/accept', headers: h.alice })).statusCode).toBe(400);

    expect((await t.app.inject({ url: '/api/blocks', headers: h.alice })).json()).toMatchObject([{ username: 'bob' }]);
    const profile = await t.app.inject({ url: '/u/bob', headers: h.alice });
    expect(profile.body).toContain('data-action="unblock"');

    expect((await t.app.inject({ method: 'DELETE', url: '/api/blocks/bob', headers: h.alice })).statusCode).toBe(204);
    expect(await feedIds('alice')).toEqual(['aliceclip001']);
    expect((await t.app.inject({ method: 'POST', url: '/api/friends/bob', headers: h.alice })).json()).toEqual({ state: 'outgoing' });
  });
});

describe('recovery codes', () => {
  it('sign-up hands out codes; one sets a new password once', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/register', payload: { username: 'dave', password: 'password123' } });
    expect(res.statusCode).toBe(200);
    const codes = res.json().recoveryCodes as string[];
    expect(codes).toHaveLength(8);
    expect(codes[0]).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);

    const recover = (code: string, username = 'dave') =>
      t.app.inject({ method: 'POST', url: '/api/password-recovery', payload: { username, code, newPassword: 'brand-new-pass' } });
    expect((await recover(codes[0]!, 'bob')).json()).toMatchObject({ error: 'invalid_recovery' });
    expect((await recover('aaaaa-aaaaa')).statusCode).toBe(400);
    const ok = await recover(` ${codes[0]!.toUpperCase().replace('-', '')} `);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ username: 'dave', codesLeft: 7 });
    expect(ok.cookies.some((c) => c.name === 'klipt_session')).toBe(true);
    expect((await recover(codes[0]!)).statusCode).toBe(400);
    const login = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'dave', password: 'brand-new-pass', client: 'web' } });
    expect(login.statusCode).toBe(200);
  });

  it('makes a new set with the password; the old set stops working', async () => {
    const left = () => t.app.inject({ url: '/api/me/recovery-codes', headers: h.alice });
    expect((await left()).json()).toEqual({ left: 0 });
    const make = (password: string) => t.app.inject({ method: 'POST', url: '/api/me/recovery-codes', headers: h.alice, payload: { password } });
    expect((await make('wrong-password')).json()).toMatchObject({ error: 'wrong_password' });
    const first = (await make('password123')).json().codes as string[];
    const second = (await make('password123')).json().codes as string[];
    expect((await left()).json()).toEqual({ left: 8 });
    const recover = (code: string) =>
      t.app.inject({ method: 'POST', url: '/api/password-recovery', payload: { username: 'alice', code, newPassword: 'brand-new-pass' } });
    expect((await recover(first[0]!)).statusCode).toBe(400);
    expect((await recover(second[0]!)).statusCode).toBe(200);
  });
});

describe('pages', () => {
  it('renders the queue, the forgot page, the account sections and the report menu', async () => {
    await clip('bob', 'bobclip00001');
    await t.app.inject({ method: 'POST', url: '/api/reports', headers: h.alice, payload: { clipId: 'bobclip00001', reason: 'spam', message: 'buy <b>gold</b>' } });
    const admin = await t.app.inject({ url: '/admin', headers: h.admin });
    expect(admin.statusCode).toBe(200);
    expect(admin.body).toContain('data-do="hide"');
    expect(admin.body).toContain('buy &lt;b&gt;gold&lt;/b&gt;');
    expect((await t.app.inject({ url: '/forgot' })).body).toContain('data-form="recover"');
    expect((await t.app.inject({ url: '/login' })).body).toContain('href="/forgot"');
    const account = await t.app.inject({ url: '/account', headers: h.alice });
    expect(account.body).toContain('data-form="recovery-codes"');
    expect(account.body).toContain('Nobody. Block someone');
    const share = await t.app.inject({ url: '/c/bobclip00001', headers: h.alice });
    expect(share.body).toContain('data-action="report-open"');
    expect((await t.app.inject({ url: '/c/bobclip00001', headers: h.bob })).body).not.toContain('data-action="report-open"');
    expect((await t.app.inject({ url: '/u/bob', headers: h.alice })).body).toContain('data-action="block"');
  });
});

describe('the desktop app signing up and recovering', () => {
  it('gets a token instead of a cookie', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/register',
      payload: { username: 'appuser', password: 'password123', client: 'desktop', deviceName: 'Gaming PC' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(res.cookies.some((c) => c.name === 'klipt_session')).toBe(false);
    expect(body).toMatchObject({ me: { username: 'appuser' } });
    expect(body.recoveryCodes).toHaveLength(8);
    expect((await t.app.inject({ url: '/api/me', headers: { authorization: `Bearer ${body.token}` } })).statusCode).toBe(200);

    const rec = await t.app.inject({
      method: 'POST',
      url: '/api/password-recovery',
      payload: { username: 'appuser', code: body.recoveryCodes[0], newPassword: 'another-pass', client: 'desktop' },
    });
    expect(rec.statusCode).toBe(200);
    expect(rec.json()).toMatchObject({ me: { username: 'appuser' }, codesLeft: 7 });
    // The old token is signed out, the new one works.
    expect((await t.app.inject({ url: '/api/me', headers: { authorization: `Bearer ${body.token}` } })).statusCode).toBe(401);
    expect((await t.app.inject({ url: '/api/me', headers: { authorization: `Bearer ${rec.json().token}` } })).statusCode).toBe(200);
  });
});
