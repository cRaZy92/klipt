import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { slimDetectable, versionOf } from '../src/games/detectable.js';
import { createGamesStore } from '../src/games/store.js';
import { makeTestApp, type TestApp } from './helpers.js';

describe('slimDetectable', () => {
  it('keeps exe patterns, lower-cased with / separators, drops launchers and > patterns', () => {
    const out = slimDetectable([
      {
        id: '1',
        name: 'CS2',
        icon_hash: 'ab',
        third_party_skus: [{ distributor: 'xbox', id: 'X1' }, { distributor: 'steam', id: '730' }],
        executables: [
          { name: 'Win64\\CS2.exe', os: 'win32', is_launcher: false },
          { name: '>javaw.exe', os: 'win32', is_launcher: false },
          { name: 'launcher.exe', os: 'win32', is_launcher: true },
        ],
      },
      { id: '2', name: 'NoExe', icon_hash: null, third_party_skus: [], executables: [] },
      { id: '3', name: 'OnlyLauncher', icon_hash: null, third_party_skus: [], executables: [{ name: 'l.exe', is_launcher: true }] },
    ]);
    expect(out).toEqual([{ n: 'CS2', d: '1', i: 'ab', s: 730, x: ['win64/cs2.exe'] }]);
  });

  it('returns null for something that is not a list', () => {
    expect(slimDetectable({ message: 'x' })).toBeNull();
    expect(slimDetectable(null)).toBeNull();
  });

  it('ignores a non-numeric steam sku and skips malformed entries', () => {
    const out = slimDetectable([
      { id: '1', name: 'A', icon_hash: null, third_party_skus: [{ distributor: 'steam', id: 'abc' }], executables: [{ name: 'a.exe' }] },
      { id: 5, name: 'Bad id', executables: [{ name: 'b.exe' }] },
      { id: '6', name: '', executables: [{ name: 'c.exe' }] },
      'junk',
      { id: '7', name: 'NoList', executables: 'x' },
    ]);
    expect(out).toEqual([{ n: 'A', d: '1', i: null, s: null, x: ['a.exe'] }]);
  });
});

describe('versionOf', () => {
  it('is stable for equal content and changes otherwise', () => {
    expect(versionOf('[1]')).toBe(versionOf('[1]'));
    expect(versionOf('[1]')).not.toBe(versionOf('[2]'));
    expect(versionOf('[1]')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('games store', () => {
  const RAW = [
    { id: '10', name: 'Counter-Strike 2', icon_hash: 'aa', third_party_skus: [{ distributor: 'steam', id: '730' }], executables: [{ name: 'win64/cs2.exe' }] },
    { id: '11', name: 'VALORANT', icon_hash: 'bb', third_party_skus: [], executables: [{ name: 'valorant.exe' }] },
  ];
  const ok = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'klipt-games-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('pulls the list, writes it, and a restarted store loads the same version', async () => {
    const store = createGamesStore({ dir, fetch: async () => ok(RAW, { etag: 'W/"e1"' }) });
    await store.refresh();
    const v = store.current()?.version;
    expect(v).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.parse(gunzipSync(store.current()!.gzip).toString())).toHaveLength(2);
    const again = createGamesStore({ dir, fetch: async () => Promise.reject(new Error('offline')) });
    await again.load();
    expect(again.current()?.version).toBe(v);
  });

  it('asks Discord with the stored etag and keeps the list on 304', async () => {
    const fetch = vi.fn(async (_u: string, _i?: RequestInit) => ok(RAW, { etag: 'W/"e1"', 'last-modified': 'Tue, 01 Dec 2026 10:03:38 GMT' }));
    const store = createGamesStore({ dir, fetch });
    await store.refresh();
    const v = store.current()?.version;
    fetch.mockImplementationOnce(async () => new Response(null, { status: 304 }));
    await store.refresh();
    const headers = new Headers(fetch.mock.calls[1]?.[1]?.headers);
    expect(headers.get('if-none-match')).toBe('W/"e1"');
    expect(headers.get('if-modified-since')).toBe('Tue, 01 Dec 2026 10:03:38 GMT');
    expect(fetch.mock.calls[1]?.[0]).toBe('https://discord.com/api/v9/applications/detectable');
    expect(store.current()?.version).toBe(v);
  });

  it('keeps the list on errors and on a reply that is not a list', async () => {
    const replies = [new Response('busy', { status: 500 }), ok({ message: 'rate limited' }), null];
    const store = createGamesStore({ dir, fetch: async () => ok(RAW) });
    await store.refresh();
    const v = store.current()?.version;
    for (const r of replies) {
      const s = createGamesStore({ dir, fetch: async () => (r ? r : Promise.reject(new Error('offline'))) });
      await s.load();
      await s.refresh();
      expect(s.current()?.version).toBe(v);
    }
  });

  it('finds games by Steam id and by name ignoring case', async () => {
    const store = createGamesStore({ dir, fetch: async () => ok(RAW) });
    await store.refresh();
    expect(store.bySteamId(730)?.n).toBe('Counter-Strike 2');
    expect(store.byName('counter-strike 2')?.d).toBe('10');
    expect(store.byName('valorant')?.d).toBe('11');
    expect(store.byName('nope')).toBeUndefined();
  });

  it('finds a name written with different spaces or punctuation', async () => {
    const store = createGamesStore({ dir, fetch: async () => ok([...RAW, { id: '12', name: 'Counter-Strike: Global Offensive', executables: [{ name: 'csgo.exe' }] }]) });
    await store.refresh();
    expect(store.byName('Counter-Strike:Global Offensive')?.d).toBe('12');
    expect(store.byName('counter strike global offensive')?.d).toBe('12');
    expect(store.byName('Counter-Strike')).toBeUndefined();
  });

  it('finds a name with numbers for Roman numerals or without the edition', async () => {
    const games = [
      { id: '20', name: 'Grand Theft Auto V Legacy', executables: [{ name: 'gta5.exe' }] },
      { id: '21', name: 'Grand Theft Auto V Enhanced', third_party_skus: [{ distributor: 'steam', id: '3240220' }], executables: [{ name: 'gta5_enhanced.exe' }] },
      { id: '22', name: 'Grand Theft Auto: Vice City', executables: [{ name: 'gta-vc.exe' }] },
      { id: '23', name: 'Battlefield V', executables: [{ name: 'bfv.exe' }] },
      { id: '24', name: 'Call of Duty: Modern Warfare 2', executables: [{ name: 'mw2.exe' }] },
      { id: '28', name: 'Call of Duty: Modern Warfare II', executables: [{ name: 'mwii.exe' }] },
      { id: '25', name: 'Age of Empires II: Definitive Edition', executables: [{ name: 'aoe2de.exe' }] },
      { id: '26', name: 'Age of Empires III: Definitive Edition', executables: [{ name: 'aoe3de.exe' }] },
      { id: '27', name: 'Grand Theft Auto V', executables: [{ name: 'nope.exe' }] },
    ];
    const store = createGamesStore({ dir, fetch: async () => ok([...RAW, ...games.slice(0, -1)]) });
    await store.refresh();
    // Either GTA V edition is the same game; the one on Steam wins.
    expect(store.byName('Grand Theft Auto 5')?.d).toBe('21');
    expect(store.byName('Grand Theft Auto V')?.d).toBe('21');
    expect(store.byName('Battlefield 5')?.d).toBe('23');
    // Exact spellings come before Roman numerals: these are two different games.
    expect(store.byName('Call of Duty: Modern Warfare 2')?.d).toBe('24');
    expect(store.byName('Call of Duty: Modern Warfare II')?.d).toBe('28');
    expect(store.byName('Age of Empires II')?.d).toBe('25');
    expect(store.byName('Age of Empires 3')?.d).toBe('26');
    expect(store.byName('Modern Warfare II')).toBeUndefined();
    expect(store.byName('Grand Theft Auto')).toBeUndefined();

    // An exact name beats an edition-less one.
    const exact = createGamesStore({ dir: `${dir}-exact`, fetch: async () => ok([...RAW, ...games]) });
    await exact.refresh();
    expect(exact.byName('Grand Theft Auto V')?.d).toBe('27');
  });
});

describe('GET /api/games/detectable', () => {
  let t: TestApp;
  afterEach(async () => {
    await t.close();
  });

  it('is 503 before there is a list', async () => {
    t = await makeTestApp({ fetch: async () => Promise.reject(new Error('offline')) });
    expect((await t.app.inject({ method: 'GET', url: '/api/games/detectable' })).statusCode).toBe(503);
  });

  it('serves the gzip list with an etag, and 304 for the same version', async () => {
    t = await makeTestApp({
      fetch: async () =>
        new Response(JSON.stringify([{ id: '1', name: 'A', third_party_skus: [], executables: [{ name: 'a.exe' }] }]), { status: 200 }),
    });
    await t.app.games.refresh();
    const res = await t.app.inject({ method: 'GET', url: '/api/games/detectable' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    const etag = res.headers.etag as string;
    expect(etag).toBe(`"${t.app.games.current()!.version}"`);
    expect(JSON.parse(gunzipSync(res.rawPayload).toString())).toEqual([{ n: 'A', d: '1', i: null, s: null, x: ['a.exe'] }]);
    const again = await t.app.inject({ method: 'GET', url: '/api/games/detectable', headers: { 'if-none-match': etag } });
    expect(again.statusCode).toBe(304);
  });
});
