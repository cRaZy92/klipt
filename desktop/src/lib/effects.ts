// Meme effects in the editor: placing them on the Effects lane and the time they add.
import type { EffectAt, EffectMode, EffectView } from "./api";
import type { TrimRange } from "./trim";

/** The most effects a clip can have (effects.rs MAX_EFFECTS). */
export const MAX_EFFECTS = 100;

/** Whether `ms` is a moment an effect can sit at: in a kept part, or right at a kept part's end. */
export function atKeptMoment(ms: number, kept: TrimRange[]): boolean {
  return kept.some((k) => ms >= k.start && ms <= k.end);
}

/** Sorted by time; effects at the same moment keep their order (drawn on top in order). */
function sorted(effects: EffectAt[]): EffectAt[] {
  return effects
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.atMs - b.e.atMs || a.i - b.i)
    .map(({ e }) => e);
}

/** Adds effect `effectId` at `ms` (rounded); null when that moment isn't kept or there are too many. */
export function addEffectAt(effects: EffectAt[], effectId: string, ms: number, kept: TrimRange[]): EffectAt[] | null {
  const at = Math.round(ms);
  if (!atKeptMoment(at, kept) || effects.length >= MAX_EFFECTS) return null;
  // After the others at the same moment.
  return sorted([...effects, { effectId, atMs: at }]);
}

/** The nearest moment to `ms` an effect can sit at. */
export function nearestKept(ms: number, kept: TrimRange[]): number {
  let best = ms;
  let dist = Infinity;
  for (const k of kept) {
    const c = Math.min(k.end, Math.max(k.start, ms));
    if (Math.abs(c - ms) < dist) {
      dist = Math.abs(c - ms);
      best = c;
    }
  }
  return Math.round(best);
}

/** Effect `i` moved to `ms` (kept inside the kept parts). Its index after sorting comes back too. */
export function moveEffect(effects: EffectAt[], i: number, ms: number, kept: TrimRange[]): { effects: EffectAt[]; index: number } {
  if (!effects[i] || kept.length === 0) return { effects, index: i };
  const at = nearestKept(ms, kept);
  if (at === effects[i].atMs) return { effects, index: i };
  const moved = { ...effects[i], atMs: at };
  const next = sorted(effects.map((e, j) => (j === i ? moved : e)));
  return { effects: next, index: next.indexOf(moved) };
}

export function removeEffect(effects: EffectAt[], i: number): EffectAt[] {
  return effects.filter((_, j) => j !== i);
}

export function sameEffects(a: EffectAt[], b: EffectAt[]): boolean {
  return a.length === b.length && a.every((e, i) => e.effectId === b[i].effectId && e.atMs === b[i].atMs);
}

/** How an effect changes the clip's length: freezes and replacements add their length. */
export function addedMs(def: { clip: EffectMode; durationMs: number } | undefined): number {
  return def && def.clip !== "play" ? def.durationMs : 0;
}

/** An effect as it plays: placed, found in the pack and at a kept moment. */
export interface PlacedEffect {
  /** Its index in the clip's effects. */
  index: number;
  atMs: number;
  def: EffectView;
}

/** The effects that play (and get exported): known to the pack and at a kept moment, in order. */
export function playingEffects(effects: EffectAt[], pack: Map<string, EffectView>, kept: TrimRange[]): PlacedEffect[] {
  const out: PlacedEffect[] = [];
  effects.forEach((e, index) => {
    const def = pack.get(e.effectId);
    if (def && atKeptMoment(e.atMs, kept)) out.push({ index, atMs: e.atMs, def });
  });
  return out;
}

/** The time the playing effects add to the export. */
export function totalAdded(playing: PlacedEffect[]): number {
  return playing.reduce((sum, p) => sum + addedMs(p.def), 0);
}

/** The time freezes and replacements before `ms` add (in the export, `ms` comes that much later). */
export function addedBefore(playing: PlacedEffect[], ms: number): number {
  return playing.filter((p) => p.atMs < ms).reduce((sum, p) => sum + addedMs(p.def), 0);
}

/**
 * The time readout at file time `ms`: the effects' added time counts, like in the export. `holdMs`
 * is how far the freeze or replacement on the playhead has played (0 when none is).
 */
export function readoutMs(playing: PlacedEffect[], ms: number, holdMs: number): number {
  return ms + addedBefore(playing, ms) + holdMs;
}

/**
 * The freezes or replacements the playhead reached going from `from` to `to` while playing:
 * those at or after `from` (inclusive only on `first`, the first look after playback started)
 * and up to `to`, not played yet in this run.
 */
export function reached(playing: PlacedEffect[], from: number, to: number, first: boolean, done: Set<number>): PlacedEffect[] {
  return playing.filter((p) => !done.has(p.index) && (first ? p.atMs >= from : p.atMs > from) && p.atMs <= to);
}

/** "120 MB" style size for the Download button. */
export function packSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}
