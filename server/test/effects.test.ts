import { crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { safeZipName } from '../src/effects/zip.js';
import { createUser, makeTestApp, sessionFor, type TestApp } from './helpers.js';

/** A zip with every file stored (no compression). */
function zip(files: Record<string, Buffer | string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const n = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(n.length, 28);
    dir.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(dir, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const manifest = (effects: unknown[]) => JSON.stringify({ version: 1, effects });
const tbc = { id: 'to-be-continued', name: 'To be continued', clip: 'freeze', durationMs: 3200, overlay: 'overlay.webm', sound: 'sound.m4a', tint: 'sepia' };
const boom = { id: 'vine-boom', name: 'Vine boom', clip: 'play', durationMs: 900, sound: 'sound.m4a' };
const goodPack = () =>
  zip({
    'effects.json': manifest([tbc, boom]),
    'to-be-continued/overlay.webm': 'webm',
    'to-be-continued/sound.m4a': 'aac',
    'vine-boom/sound.m4a': 'boom',
  });

let t: TestApp;
let admin: Record<string, string>;
let user: Record<string, string>;

beforeEach(async () => {
  t = await makeTestApp();
  const a = await createUser(t.db, { username: 'boss', isAdmin: true });
  const u = await createUser(t.db, { username: 'pleb' });
  admin = (await sessionFor(t.db, a.id)).headers;
  user = (await sessionFor(t.db, u.id)).headers;
});
afterEach(() => t.close());

const upload = (h: Record<string, string>, body: Buffer, type = 'application/zip') =>
  t.app.inject({ method: 'PUT', url: '/api/admin/effects', headers: { ...h, 'content-type': type }, payload: body });

describe('effects pack', () => {
  it('has no pack at first', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/effects', headers: user })).statusCode).toBe(204);
    expect((await t.app.inject({ method: 'GET', url: '/api/effects/pack.zip', headers: user })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: '/api/effects' })).statusCode).toBe(401);
  });

  it('the admin uploads a pack, users list it and download it in parts', async () => {
    const body = goodPack();
    const res = await upload(admin, body);
    expect(res.statusCode).toBe(200);
    const info = res.json();
    expect(info).toMatchObject({ size: body.length, count: 2, effects: [{ id: 'to-be-continued', name: 'To be continued' }, { id: 'vine-boom', name: 'Vine boom' }] });
    expect(info.hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await t.app.inject({ method: 'GET', url: '/api/effects', headers: user })).json()).toEqual(info);
    const whole = await t.app.inject({ method: 'GET', url: '/api/effects/pack.zip', headers: user });
    expect(whole.statusCode).toBe(200);
    expect(whole.rawPayload.equals(body)).toBe(true);
    const part = await t.app.inject({ method: 'GET', url: '/api/effects/pack.zip', headers: { ...user, range: 'bytes=10-' } });
    expect(part.statusCode).toBe(206);
    expect(part.rawPayload.equals(body.subarray(10))).toBe(true);
  });

  it('a new pack replaces the old one, and the admin can remove it', async () => {
    const first = (await upload(admin, goodPack())).json();
    const second = (await upload(admin, zip({ 'effects.json': manifest([boom]), 'vine-boom/sound.m4a': 'other' }), 'application/x-zip-compressed')).json();
    expect(second.hash).not.toBe(first.hash);
    expect((await t.app.inject({ method: 'GET', url: '/api/effects', headers: user })).json().count).toBe(1);
    expect((await t.app.inject({ method: 'DELETE', url: '/api/admin/effects', headers: admin })).statusCode).toBe(204);
    expect((await t.app.inject({ method: 'GET', url: '/api/effects', headers: user })).statusCode).toBe(204);
  });

  it('only admins upload or remove', async () => {
    expect((await upload(user, goodPack())).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'DELETE', url: '/api/admin/effects', headers: user })).statusCode).toBe(403);
  });

  it('refuses bad packs and keeps the old one', async () => {
    await upload(admin, goodPack());
    const bad = [
      Buffer.from('not a zip at all, sorry'),
      zip({ 'readme.txt': 'hi' }),
      zip({ 'effects.json': '{nope' }),
      zip({ 'effects.json': manifest([tbc]) }), // files missing
      zip({ 'effects.json': manifest([boom, boom]), 'vine-boom/sound.m4a': 'x' }),
      zip({ 'effects.json': manifest([{ ...boom, clip: 'replace' }]), 'vine-boom/sound.m4a': 'x' }),
      zip({ 'effects.json': manifest([{ ...boom, tint: 'sepia' }]), 'vine-boom/sound.m4a': 'x' }),
      zip({ 'effects.json': manifest([{ ...boom, sound: '../../etc/passwd' }]) }),
      zip({ 'effects.json': manifest([boom]), 'vine-boom/sound.m4a': 'x', '../evil': 'x' }),
    ];
    for (const body of bad) {
      const res = await upload(admin, body);
      expect(res.statusCode, res.body).toBe(422);
    }
    expect((await upload(admin, Buffer.alloc(0))).statusCode).toBe(400);
    expect([400, 415]).toContain((await upload(admin, goodPack(), 'text/plain')).statusCode);
    expect((await t.app.inject({ method: 'GET', url: '/api/effects', headers: user })).json().count).toBe(2);
  });

  it('knows which zip names are safe', () => {
    for (const ok of ['effects.json', 'a/b.webm', 'a/']) expect(safeZipName(ok), ok).toBe(true);
    for (const bad of ['/etc/x', '../x', 'a/../../x', 'a\\b', 'C:/x', 'a//b', './x', '']) expect(safeZipName(bad), bad).toBe(false);
  });
});
