/**
 * The server's copy of Discord's game list: pulled from Discord (main.ts does it at start and
 * every 6 h), slimmed, kept on disk so a restart doesn't need Discord, served to the app.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { slimDetectable, versionOf, type SlimGame } from './detectable.js';

export const DISCORD_DETECTABLE = 'https://discord.com/api/v9/applications/detectable';
const TIMEOUT_MS = 60_000;
const LIST_FILE = 'detectable.json';
const META_FILE = 'detectable.meta.json';

const ROMAN = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii', 'xiii', 'xiv', 'xv', 'xvi', 'xvii', 'xviii', 'xix', 'xx'];

/** A name for lookups: letters and digits only, so "Counter-Strike:Global Offensive" (as some
 * clips were tagged) finds "Counter-Strike: Global Offensive". */
export function nameKey(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** nameKey with small numbers as Roman numerals, so "Grand Theft Auto 5" finds "Grand Theft Auto V".
 * Only a fallback: "Modern Warfare 2" and "Modern Warfare II" are different games. */
function numberedKey(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((w) => (/^\d+$/.test(w) && Number(w) > 0 && Number(w) < ROMAN.length ? ROMAN[Number(w)] : w))
    .join('');
}

/** Edition words at the end of a name: "Grand Theft Auto V Legacy" → "Grand Theft Auto V". */
const EDITION =
  /[\s:\-–(]+(legacy|enhanced|remastered|remake|definitive edition|game of the year edition|goty edition|goty|complete edition|anniversary edition|deluxe edition|standard edition|director'?s cut)\)?\s*$/i;

export function withoutEdition(name: string): string {
  let prev = name;
  for (;;) {
    const next = prev.replace(EDITION, '');
    if (next === prev) return next;
    prev = next;
  }
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

interface Meta {
  version: string;
  etag: string | null;
  lastModified: string | null;
}

export interface GamesStore {
  /** Reads the copy saved by an earlier run, if any. */
  load(): Promise<void>;
  /** Asks Discord for a newer list. Any failure keeps the current one. */
  refresh(): Promise<void>;
  current(): { version: string; gzip: Buffer; games: SlimGame[] } | null;
  bySteamId(id: number): SlimGame | undefined;
  /** The name ignoring case, spaces and punctuation; else with numbers as Roman numerals; else
   * without its edition ("Legacy", "Definitive Edition"…). */
  byName(name: string): SlimGame | undefined;
}

export function createGamesStore(opts: { dir: string; fetch?: Fetch; log?: (msg: string) => void }): GamesStore {
  const fetchFn: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const log = opts.log ?? (() => {});
  let state: { version: string; gzip: Buffer; games: SlimGame[] } | null = null;
  let meta: Meta | null = null;
  let steam = new Map<number, SlimGame>();
  let names = new Map<string, SlimGame>();
  let numbered = new Map<string, SlimGame>();
  let editionless = new Map<string, SlimGame>();

  function install(json: string, games: SlimGame[], m: Meta) {
    state = { version: m.version, gzip: gzipSync(json), games };
    meta = m;
    steam = new Map();
    names = new Map();
    numbered = new Map();
    editionless = new Map();
    for (const g of games) {
      if (g.s !== null && !steam.has(g.s)) steam.set(g.s, g);
      const key = nameKey(g.n);
      if (key && !names.has(key)) names.set(key, g);
      const num = numberedKey(g.n);
      if (num && !numbered.has(num)) numbered.set(num, g);
      // Editions of one game share an icon: prefer the one on Steam (it gets Steam's icon).
      const bare = numberedKey(withoutEdition(g.n));
      const had = editionless.get(bare);
      if (bare && (!had || (had.s === null && g.s !== null))) editionless.set(bare, g);
    }
  }

  function byName(name: string): SlimGame | undefined {
    const key = nameKey(name);
    if (!key) return undefined;
    const num = numberedKey(name);
    return names.get(key) ?? numbered.get(num) ?? editionless.get(num) ?? editionless.get(numberedKey(withoutEdition(name)));
  }

  async function writeAtomic(name: string, data: string) {
    const path = join(opts.dir, name);
    await writeFile(`${path}.tmp`, data);
    await rename(`${path}.tmp`, path);
  }

  return {
    async load() {
      try {
        const [json, metaJson] = await Promise.all([
          readFile(join(opts.dir, LIST_FILE), 'utf8'),
          readFile(join(opts.dir, META_FILE), 'utf8'),
        ]);
        const games: unknown = JSON.parse(json);
        const m = JSON.parse(metaJson) as Meta;
        // The version is the file's hash, so a damaged or half-written file is ignored.
        if (Array.isArray(games) && versionOf(json) === m.version) install(json, games as SlimGame[], m);
      } catch {
        // Nothing saved yet, or unreadable: the next refresh fetches it.
      }
    },

    async refresh() {
      try {
        const headers: Record<string, string> = { 'user-agent': 'Klipt', accept: 'application/json' };
        if (state && meta?.etag) headers['if-none-match'] = meta.etag;
        if (state && meta?.lastModified) headers['if-modified-since'] = meta.lastModified;
        const res = await fetchFn(DISCORD_DETECTABLE, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.status === 304) return;
        if (!res.ok) {
          log(`Discord's game list: HTTP ${res.status}`);
          return;
        }
        const games = slimDetectable(await res.json());
        if (!games || games.length === 0) {
          log("Discord's game list: not a list");
          return;
        }
        const json = JSON.stringify(games);
        const m: Meta = { version: versionOf(json), etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified') };
        const changed = m.version !== state?.version;
        if (changed) {
          await mkdir(opts.dir, { recursive: true });
          await writeAtomic(LIST_FILE, json);
        }
        await mkdir(opts.dir, { recursive: true });
        await writeAtomic(META_FILE, JSON.stringify(m));
        if (changed) {
          install(json, games, m);
          log(`Discord's game list: ${games.length} games, version ${m.version}`);
        } else {
          meta = m;
        }
      } catch (err) {
        log(`Discord's game list: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    current: () => state,
    bySteamId: (id) => steam.get(id),
    byName,
  };
}
