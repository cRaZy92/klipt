import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { clips } from '../src/db/schema.js';
import { createGameIcons } from '../src/games/icons.js';
import { createGamesStore, type GamesStore } from '../src/games/store.js';
import { createUser, makeTestApp, type TestApp } from './helpers.js';

const CS2_ICON = '324b323045b09bace182f928f4104dfcd93cb7f3';
const STEAM_CS2 = `https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/730/${CS2_ICON}.ico`;
const RAW = [
  { id: '10', name: 'Counter-Strike 2', icon_hash: 'aaaa', third_party_skus: [{ distributor: 'steam', id: '730' }], executables: [{ name: 'win64/cs2.exe' }] },
  { id: '11', name: 'VALORANT', icon_hash: 'bbbb', third_party_skus: [], executables: [{ name: 'valorant.exe' }] },
  { id: '12', name: "Tom Clancy's Rainbow Six® Siege & Co", icon_hash: 'cccc', third_party_skus: [], executables: [{ name: 'r6.exe' }] },
];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const steamcmd = (appId: number, clienticon: string) => json({ data: { [appId]: { common: { clienticon } } }, status: 'success' });

const iconFn = (icons: ReturnType<typeof createGameIcons>) => async (q: { steam: number | null; name: string | null }) =>
  (await icons.iconFor(q)).url;

let t: TestApp;
let games: GamesStore;
let seq = 0;

async function addClip(steamAppId: number | null, gameName: string) {
  const u = await createUser(t.db, { username: `u${++seq}` });
  await t.db.insert(clips).values({
    id: `clip${String(seq).padStart(8, '0')}`, userId: u.id, title: 'c', durationMs: 1, width: 1, height: 1, sizeBytes: 1,
    gameName, steamAppId,
  });
}

beforeEach(async () => {
  t = await makeTestApp();
  games = createGamesStore({ dir: `${t.dataDir}/games`, fetch: async () => json(RAW) });
  await games.refresh();
});
afterEach(async () => {
  await t.close();
});

describe('createGameIcons', () => {
  it('gives the Steam icon and caches the lookup', async () => {
    const fetch = vi.fn(async (_u: string) => steamcmd(730, CS2_ICON));
    const icon = iconFn(createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch }));
    expect(await icon({ steam: 730, name: null })).toBe(STEAM_CS2);
    expect(await icon({ steam: 730, name: null })).toBe(STEAM_CS2);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.steamcmd.net/v1/info/730');
  });

  it("falls back to Discord's icon when steamcmd fails or has no icon", async () => {
    for (const reply of [() => Promise.reject(new Error('down')), async () => steamcmd(730, 'not-a-hash')]) {
      const icon = iconFn(createGameIcons({ dir: `${t.dataDir}/games-${seq++}`, games, db: t.db, fetch: reply }));
      expect(await icon({ steam: 730, name: null })).toBe('https://cdn.discordapp.com/app-icons/10/aaaa.png?size=64');
    }
  });

  it("finds non-Steam games by name, odd characters included", async () => {
    const fetch = vi.fn(async () => json({}));
    const icon = iconFn(createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch }));
    expect(await icon({ steam: null, name: 'Valorant' })).toBe('https://cdn.discordapp.com/app-icons/11/bbbb.png?size=64');
    expect(await icon({ steam: null, name: "Tom Clancy's Rainbow Six® Siege & Co" })).toBe('https://cdn.discordapp.com/app-icons/12/cccc.png?size=64');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses a known alias for names the list lacks or names differently', async () => {
    const fetch = vi.fn(async () => steamcmd(633460, CS2_ICON));
    const icon = iconFn(createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch }));
    expect(await icon({ steam: null, name: 'Tannenberg' })).toBe(
      `https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/633460/${CS2_ICON}.ico`,
    );
    // An alias to another list name: Valorant stands in for a real one here.
    const aliased = iconFn(createGameIcons({ dir: `${t.dataDir}/games-a`, games, db: t.db, fetch, aliases: { 'Valorant Beta': { name: 'VALORANT' } } }));
    expect(await aliased({ steam: null, name: 'valorant beta' })).toBe('https://cdn.discordapp.com/app-icons/11/bbbb.png?size=64');
  });

  it('never asks Steam about ids that are neither in the list nor on a clip', async () => {
    const fetch = vi.fn(async () => steamcmd(999, CS2_ICON));
    const icon = iconFn(createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch }));
    expect(await icon({ steam: 999, name: 'Nope' })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('asks Steam about an id that is only on a clip', async () => {
    await addClip(555, 'Indie');
    const fetch = vi.fn(async () => steamcmd(555, CS2_ICON));
    const icon = iconFn(createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch }));
    expect(await icon({ steam: 555, name: 'Indie' })).toBe(`https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/555/${CS2_ICON}.ico`);
  });

  it('keeps found icons across restarts and retries missing ones after an hour', async () => {
    let now = 1_000_000;
    const fetch = vi.fn(async () => steamcmd(730, CS2_ICON));
    const first = iconFn(createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch, now: () => now }));
    await first({ steam: 730, name: null });
    const second = iconFn(createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch, now: () => now }));
    expect(await second({ steam: 730, name: null })).toBe(STEAM_CS2);
    expect(fetch).toHaveBeenCalledTimes(1);

    const down = vi.fn(async () => Promise.reject(new Error('down')));
    const third = iconFn(createGameIcons({ dir: `${t.dataDir}/games-x`, games, db: t.db, fetch: down, now: () => now }));
    await third({ steam: 730, name: null });
    await third({ steam: 730, name: null });
    expect(down).toHaveBeenCalledTimes(1);
    now += 61 * 60 * 1000;
    await third({ steam: 730, name: null });
    expect(down).toHaveBeenCalledTimes(2);
  });
});

describe('slow Steam lookups', () => {
  it('share one lookup between concurrent requests for the same game', async () => {
    const fetch = vi.fn(async () => steamcmd(730, CS2_ICON));
    const icons = createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch });
    const [a, b] = await Promise.all([icons.iconFor({ steam: 730, name: null }), icons.iconFor({ steam: 730, name: null })]);
    expect(a.url).toBe(STEAM_CS2);
    expect(b.url).toBe(STEAM_CS2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("answer with Discord's icon for now instead of waiting, and fill the cache later", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = vi.fn(async () => {
      await gate;
      return steamcmd(730, CS2_ICON);
    });
    const icons = createGameIcons({ dir: `${t.dataDir}/games`, games, db: t.db, fetch, waitMs: 20 });
    const first = await icons.iconFor({ steam: 730, name: null });
    expect(first).toEqual({ url: 'https://cdn.discordapp.com/app-icons/10/aaaa.png?size=64', temporary: true });
    release();
    await vi.waitFor(async () => expect((await icons.iconFor({ steam: 730, name: null })).url).toBe(STEAM_CS2));
    expect((await icons.iconFor({ steam: 730, name: null })).temporary).toBe(false);
  });
});

describe('GET /game-icon', () => {
  it('redirects to the icon, or 404s', async () => {
    await t.close();
    t = await makeTestApp({
      fetch: async (url: string) => (url.includes('discord.com') ? json(RAW) : Promise.reject(new Error('down'))),
    });
    await t.app.games.refresh();
    const hit = await t.app.inject({ method: 'GET', url: '/game-icon?name=VALORANT' });
    expect(hit.statusCode).toBe(302);
    expect(hit.headers.location).toBe('https://cdn.discordapp.com/app-icons/11/bbbb.png?size=64');
    const encoded = await t.app.inject({ method: 'GET', url: `/game-icon?${new URLSearchParams({ name: "Tom Clancy's Rainbow Six® Siege & Co" })}` });
    expect(encoded.statusCode).toBe(302);
    expect((await t.app.inject({ method: 'GET', url: '/game-icon?steam=abc&name=Nope' })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: '/game-icon' })).statusCode).toBe(404);
  });
});

describe('clips.steam_app_id', () => {
  it('is indexed, as the public /game-icon looks clips up by it', async () => {
    const res = await t.db.execute(sql`select indexname from pg_indexes where tablename = 'clips' and indexdef like '%steam_app_id%'`);
    expect((res as unknown as { rows: unknown[] }).rows.length).toBe(1);
  });
});
