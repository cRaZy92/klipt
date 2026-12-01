/**
 * Discord's list of games it detects (`/api/v9/applications/detectable`, ~13 MB) slimmed to what
 * the desktop app needs to recognise a running game and find its icon.
 */
import { createHash } from 'node:crypto';

/** One game: name, Discord app id, Discord icon hash, Steam app id, exe path patterns. */
export interface SlimGame {
  n: string;
  d: string;
  i: string | null;
  s: number | null;
  /** Lower-cased path endings with `/` separators, e.g. `win64/cs2.exe`. */
  x: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function steamId(skus: unknown): number | null {
  if (!Array.isArray(skus)) return null;
  for (const sku of skus) {
    if (isObj(sku) && sku.distributor === 'steam' && typeof sku.id === 'string' && /^[1-9]\d{0,9}$/.test(sku.id)) {
      const id = Number(sku.id);
      if (id <= 0xffffffff) return id;
    }
  }
  return null;
}

function patterns(exes: unknown): string[] {
  if (!Array.isArray(exes)) return [];
  const out: string[] = [];
  for (const exe of exes) {
    // Launchers start the game rather than being it; `>` entries match a launcher (java) that
    // runs many unrelated programs.
    if (!isObj(exe) || exe.is_launcher === true || typeof exe.name !== 'string') continue;
    const p = exe.name.trim().toLowerCase().replaceAll('\\', '/');
    if (p && !p.startsWith('>') && !out.includes(p)) out.push(p);
  }
  return out;
}

/** The slim list, or null when `raw` isn't a list (Discord sent an error). Bad entries are skipped. */
export function slimDetectable(raw: unknown): SlimGame[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SlimGame[] = [];
  for (const e of raw) {
    if (!isObj(e) || typeof e.id !== 'string' || typeof e.name !== 'string' || !e.name.trim()) continue;
    const x = patterns(e.executables);
    if (x.length === 0) continue;
    const icon = typeof e.icon_hash === 'string' && /^(a_)?[0-9a-f]{1,64}$/i.test(e.icon_hash) ? e.icon_hash : null;
    out.push({ n: e.name.trim(), d: e.id, i: icon, s: steamId(e.third_party_skus), x });
  }
  return out;
}

/** A short content hash: the same list always gets the same version. */
export function versionOf(json: string): string {
  return createHash('sha256').update(json).digest('hex').slice(0, 16);
}
