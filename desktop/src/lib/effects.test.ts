import { describe, expect, it } from "vitest";
import type { EffectAt, EffectView } from "./api";
import {
  addEffectAt,
  addedBefore,
  atKeptMoment,
  moveEffect,
  nearestKept,
  packSize,
  playingEffects,
  reached,
  readoutMs,
  removeEffect,
  sameEffects,
  totalAdded,
} from "./effects";

const fx = (effectId: string, atMs: number): EffectAt => ({ effectId, atMs });
const def = (id: string, clip: EffectView["clip"], durationMs: number): EffectView => ({
  id,
  name: id,
  clip,
  durationMs,
  overlayUrl: null,
  videoUrl: null,
  soundUrl: null,
  thumbUrl: null,
});
const KEPT = [
  { start: 1000, end: 4000 },
  { start: 6000, end: 9000 },
];
const PACK = new Map([
  ["tbc", def("tbc", "freeze", 3000)],
  ["boom", def("boom", "play", 800)],
  ["swap", def("swap", "replace", 1500)],
]);

describe("placing effects", () => {
  it("adds at kept moments only, sorted, after others at the same moment", () => {
    expect(addEffectAt([fx("a", 3000)], "b", 1500.4, KEPT)).toEqual([fx("b", 1500), fx("a", 3000)]);
    expect(addEffectAt([fx("a", 3000)], "b", 3000, KEPT)).toEqual([fx("a", 3000), fx("b", 3000)]);
    expect(addEffectAt([], "b", 4000, KEPT)).toEqual([fx("b", 4000)]);
    expect(addEffectAt([], "b", 5000, KEPT)).toBeNull();
    expect(addEffectAt([], "b", 500, KEPT)).toBeNull();
    expect(atKeptMoment(9000, KEPT) && !atKeptMoment(9001, KEPT)).toBe(true);
  });

  it("moves into the nearest kept moment and keeps the order", () => {
    expect(nearestKept(4600, KEPT)).toBe(4000);
    expect(nearestKept(5600, KEPT)).toBe(6000);
    const list = [fx("a", 1000), fx("b", 2000)];
    expect(moveEffect(list, 0, 5600, KEPT)).toEqual({ effects: [fx("b", 2000), fx("a", 6000)], index: 1 });
    expect(moveEffect(list, 1, 2000, KEPT).effects).toBe(list);
    expect(removeEffect(list, 0)).toEqual([fx("b", 2000)]);
    expect(sameEffects(list, [fx("a", 1000), fx("b", 2000)])).toBe(true);
    expect(sameEffects(list, [fx("a", 1000)])).toBe(false);
  });
});

describe("the time effects add", () => {
  const effects = [fx("boom", 1500), fx("tbc", 2000), fx("gone", 2500), fx("swap", 5000), fx("swap", 7000)];
  const playing = playingEffects(effects, PACK, KEPT);

  it("counts freezes and replacements that play, not ones missing or cut out", () => {
    expect(playing.map((p) => p.index)).toEqual([0, 1, 4]);
    expect(totalAdded(playing)).toBe(4500);
    expect(addedBefore(playing, 2000)).toBe(0);
    expect(addedBefore(playing, 2001)).toBe(3000);
  });

  it("counts the effects' time in the time readout, running through a freeze", () => {
    expect(readoutMs(playing, 1000, 0)).toBe(1000);
    // On the freeze's pin: its time runs while it plays.
    expect(readoutMs(playing, 2000, 0)).toBe(2000);
    expect(readoutMs(playing, 2000, 1200)).toBe(3200);
    // Past it: its whole length counts.
    expect(readoutMs(playing, 2500, 0)).toBe(5500);
    expect(readoutMs(playing, 9000, 0)).toBe(13500);
  });

  it("finds the pins the playhead passed, once", () => {
    const done = new Set<number>();
    expect(reached(playing, 2000, 2100, true, done).map((p) => p.index)).toEqual([1]);
    expect(reached(playing, 2000, 2100, false, done)).toEqual([]);
    expect(reached(playing, 1400, 1600, false, done).map((p) => p.index)).toEqual([0]);
    done.add(1);
    expect(reached(playing, 1900, 2100, false, done)).toEqual([]);
  });

  it("writes pack sizes", () => {
    expect(packSize(120 * 1024 * 1024)).toBe("120 MB");
    expect(packSize(1.5 * 1024 ** 3)).toBe("1.5 GB");
  });
});
