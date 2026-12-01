/**
 * Round game icons for chips and clip cards: Steam's app icon (the desktop-shortcut `.ico`, up to
 * 256×256) when the game is on Steam, else Discord's icon from its game list.
 *
 * Steam's store API doesn't give the icon, so its hash comes from api.steamcmd.net (a mirror of
 * Steam's app data). Lookups are cached in memory and on disk, and only made for Steam ids that
 * are in Discord's list or on a clip, so strangers can't make the server query arbitrary ids.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { clips } from '../db/schema.js';
import { GAME_ALIASES, type GameAlias } from './aliases.js';
import type { SlimGame } from './detectable.js';
import { nameKey, type Fetch, type GamesStore } from './store.js';

const STEAMCMD = 'https://api.steamcmd.net/v1/info/';
const FOUND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MISSING_TTL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 8000;
const CACHE_FILE = 'steam-icons.json';
/** How long a request waits for a Steam lookup before answering with Discord's icon for now. */
const WAIT_MS = 1500;
/** Lookups waiting beyond this many aren't started; they're retried on a later request. */
const MAX_QUEUED = 50;

type Entry = { hash: string | null; expires: number };

export function steamIconUrl(appId: number, hash: string): string {
  return `https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/${appId}/${hash}.ico`;
}

function discordIconUrl(g: SlimGame | undefined): string | null {
  return g?.i ? `https://cdn.discordapp.com/app-icons/${g.d}/${g.i}.png?size=64` : null;
}

export function createGameIcons(opts: {
  dir: string;
  games: GamesStore;
  db: Db;
  fetch?: Fetch;
  now?: () => number;
  waitMs?: number;
  aliases?: Record<string, GameAlias>;
}) {
  const fetchFn: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;
  let cache: Map<number, Entry> | null = null;
  // One steamcmd.net request at a time.
  let queue: Promise<unknown> = Promise.resolve();
  let queued = 0;
  const inFlight = new Map<number, Promise<string | null>>();
  const waitMs = opts.waitMs ?? WAIT_MS;
  const aliases = new Map(Object.entries(opts.aliases ?? GAME_ALIASES).map(([name, a]) => [nameKey(name), a]));

  async function loadCache(): Promise<Map<number, Entry>> {
    if (cache) return cache;
    const map = new Map<number, Entry>();
    try {
      const saved = JSON.parse(await readFile(join(opts.dir, CACHE_FILE), 'utf8')) as Record<string, Entry>;
      for (const [id, e] of Object.entries(saved)) if (e.hash) map.set(Number(id), e);
    } catch {
      // No cache yet.
    }
    cache ??= map;
    return cache;
  }

  async function saveCache(map: Map<number, Entry>) {
    // Only found icons are kept on disk; misses are retried after a restart anyway.
    const found = Object.fromEntries([...map].filter(([, e]) => e.hash));
    await mkdir(opts.dir, { recursive: true });
    const path = join(opts.dir, CACHE_FILE);
    await writeFile(`${path}.tmp`, JSON.stringify(found));
    await rename(`${path}.tmp`, path);
  }

  async function lookup(appId: number): Promise<string | null> {
    try {
      const res = await fetchFn(`${STEAMCMD}${appId}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: Record<string, { common?: { clienticon?: unknown } }> };
      const hash = body?.data?.[String(appId)]?.common?.clienticon;
      return typeof hash === 'string' && /^[0-9a-f]{40}$/.test(hash) ? hash : null;
    } catch {
      return null;
    }
  }

  /** The cached hash; `undefined` while not known yet (a lookup may be under way). */
  async function steamHash(appId: number): Promise<string | null | undefined> {
    const map = await loadCache();
    const hit = map.get(appId);
    if (hit && hit.expires > now()) return hit.hash;
    let run = inFlight.get(appId);
    if (!run) {
      if (queued >= MAX_QUEUED) return undefined;
      queued++;
      run = queue
        .then(() => lookup(appId))
        .then(async (hash) => {
          map.set(appId, { hash, expires: now() + (hash ? FOUND_TTL_MS : MISSING_TTL_MS) });
          if (hash) await saveCache(map).catch(() => {});
          return hash;
        })
        .finally(() => {
          queued--;
          inFlight.delete(appId);
        });
      inFlight.set(appId, run);
      queue = run.catch(() => null);
    }
    // Don't hold the picture up (and the browser's connections to this server) behind a slow
    // steamcmd.net: answer now and let the lookup fill the cache for the next request.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), waitMs)));
    try {
      return await Promise.race([run, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function onAClip(appId: number): Promise<boolean> {
    const rows = await opts.db.select({ id: clips.id }).from(clips).where(eq(clips.steamAppId, appId)).limit(1);
    return rows.length > 0;
  }

  /**
   * The icon's URL, or null when the game has none (the client shows its coloured dot).
   * `temporary`: the Steam icon isn't known yet, so this answer shouldn't be cached for long.
   */
  async function iconFor(q: { steam: number | null; name: string | null }): Promise<{ url: string | null; temporary: boolean }> {
    let temporary = false;
    if (q.steam !== null) {
      const listed = opts.games.bySteamId(q.steam);
      if (listed || (await onAClip(q.steam))) {
        const hash = await steamHash(q.steam);
        if (hash) return { url: steamIconUrl(q.steam, hash), temporary: false };
        temporary = hash === undefined;
        const discord = discordIconUrl(listed);
        if (discord) return { url: discord, temporary };
      }
    }
    if (!q.name) return { url: null, temporary };
    // Our own table first: it also corrects names the list's rules would match wrongly.
    const alias = aliases.get(nameKey(q.name));
    if (alias && 'name' in alias) return { url: discordIconUrl(opts.games.byName(alias.name)), temporary };
    if (alias) {
      // Our own table, so Steam may be asked about it.
      const hash = await steamHash(alias.steam);
      if (hash) return { url: steamIconUrl(alias.steam, hash), temporary };
      return { url: null, temporary: temporary || hash === undefined };
    }
    return { url: discordIconUrl(opts.games.byName(q.name)), temporary };
  }

  return { iconFor };
}
