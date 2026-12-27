// The sound of a long recording takes a while to load whole. Until then the editor plays it from
// short pieces, loaded around the playhead: this decides which, and loads them one at a time.

import { schedule } from "./playSchedule";
import type { TrimRange } from "./trim";

/** How long a piece is (`PIECE_MS` in the core's `editor.rs`). */
export const PIECE_MS = 30_000;
/** Recordings longer than this play from pieces at first; a shorter one's sound is there at once. */
export const LONG_MS = 3 * 60_000;
/** The sound this far ahead of the playhead is loaded before it gets there. */
const AHEAD_MS = 15_000;
/** The most pieces kept: 30 s of one track take 11 MB. */
const KEEP = 4;

/**
 * The pieces that play from `ms` on during the next `AHEAD_MS` of the kept parts `ranges`, soonest
 * first (at most `KEEP`: many short parts can lie far apart).
 */
export function piecesAhead(ms: number, ranges: TrimRange[]): number[] {
  const pieces: number[] = [];
  for (const { at, from, to } of schedule(ms, ranges)) {
    const left = AHEAD_MS - at * 1000;
    if (left <= 0) break;
    const last = Math.floor(Math.max(from, Math.min(to, from + left) - 1) / PIECE_MS);
    for (let piece = Math.floor(from / PIECE_MS); piece <= last; piece++) {
      if (!pieces.includes(piece)) pieces.push(piece);
      if (pieces.length === KEEP) return pieces;
    }
  }
  return pieces;
}

export class SoundPieces {
  /** Loaded, the one used longest ago first. */
  private have: number[] = [];
  private failed = new Set<number>();
  private wanted: number[] = [];
  private loading = false;
  private stopped = false;

  /** `load` gets a piece and hands it to the engine; `drop` takes it away again. */
  constructor(
    private load: (piece: number) => Promise<void>,
    private drop: (piece: number) => void,
  ) {}

  /** The playhead is at `ms`: loads what plays from there, unless it's there already. */
  want(ms: number, ranges: TrimRange[]) {
    this.wanted = piecesAhead(ms, ranges);
    void this.next();
  }

  /** The whole sound is there (or the editor closed): loads nothing more. */
  stop() {
    this.stopped = true;
  }

  private async next() {
    if (this.loading) return;
    this.loading = true;
    for (;;) {
      const piece = this.stopped ? undefined : this.wanted.find((p) => !this.have.includes(p) && !this.failed.has(p));
      if (piece === undefined) break;
      try {
        await this.load(piece);
        this.have.push(piece);
      } catch {
        // Silent there until the whole sound is loaded.
        this.failed.add(piece);
      }
      // The ones needed now go last, so the others are dropped first.
      this.have = [...this.have.filter((p) => !this.wanted.includes(p)), ...this.have.filter((p) => this.wanted.includes(p))];
      while (!this.stopped && this.have.length > KEEP) this.drop(this.have.shift()!);
    }
    this.loading = false;
  }
}
