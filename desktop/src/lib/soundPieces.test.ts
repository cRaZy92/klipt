import { describe, expect, it } from "vitest";
import { PIECE_MS, piecesAhead, SoundPieces } from "./soundPieces";

const HOUR = 3_600_000;
const whole = [{ start: 0, end: HOUR }];

describe("piecesAhead", () => {
  it("is the piece under the playhead, and the next one shortly before it's needed", () => {
    expect(piecesAhead(0, whole)).toEqual([0]);
    expect(piecesAhead(10_000, whole)).toEqual([0]);
    expect(piecesAhead(20_000, whole)).toEqual([0, 1]);
    expect(piecesAhead(1_800_000, whole)).toEqual([60]);
  });

  it("follows the kept parts, not the clock", () => {
    const ranges = [
      { start: 0, end: 5_000 },
      { start: 600_000, end: 604_000 },
      { start: 1_200_000, end: HOUR },
    ];
    expect(piecesAhead(2_000, ranges)).toEqual([0, 20, 40]);
    // In a removed part, playback starts at the next kept one.
    expect(piecesAhead(300_000, ranges)).toEqual([20, 40]);
    expect(piecesAhead(2_000, [{ start: 0, end: 3_000 }])).toEqual([0]);
    expect(piecesAhead(0, [])).toEqual([]);
  });

  it("stays few with many short parts far apart", () => {
    const ranges = Array.from({ length: 50 }, (_, i) => ({ start: i * 60_000, end: i * 60_000 + 100 }));
    expect(piecesAhead(0, ranges)).toEqual([0, 2, 4, 6]);
  });
});

describe("SoundPieces", () => {
  const settle = () => new Promise((r) => setTimeout(r));

  function loader() {
    const asked: number[] = [];
    const dropped: number[] = [];
    let done: (ok: boolean) => void = () => {};
    const pieces = new SoundPieces(
      (piece) => {
        asked.push(piece);
        return new Promise((resolve, reject) => (done = (ok) => (ok ? resolve() : reject(new Error("no")))));
      },
      (piece) => dropped.push(piece),
    );
    const finish = async (ok = true) => {
      done(ok);
      await settle();
    };
    return { pieces, asked, dropped, finish };
  }

  it("loads one at a time, and then what is wanted by that time", async () => {
    const { pieces, asked, finish } = loader();
    pieces.want(20_000, whole);
    pieces.want(20_100, whole);
    expect(asked).toEqual([0]);
    // The playhead was moved meanwhile: piece 1 isn't needed any more.
    pieces.want(1_800_000, whole);
    await finish();
    expect(asked).toEqual([0, 60]);
    await finish();
    pieces.want(1_801_000, whole);
    pieces.want(0, whole);
    await settle();
    expect(asked).toEqual([0, 60]);
  });

  it("doesn't ask again for one that failed", async () => {
    const { pieces, asked, finish } = loader();
    pieces.want(0, whole);
    await finish(false);
    pieces.want(100, whole);
    await settle();
    expect(asked).toEqual([0]);
  });

  it("keeps a few, never dropping one that plays now", async () => {
    const { pieces, dropped, finish } = loader();
    for (const piece of [0, 10, 20, 30]) {
      pieces.want(piece * PIECE_MS, whole);
      await finish();
    }
    expect(dropped).toEqual([]);
    // Back at the first: the one loaded next pushes out the oldest of the others.
    pieces.want(20_000, whole);
    await finish();
    expect(dropped).toEqual([10]);
  });

  it("stops", async () => {
    const { pieces, asked, dropped, finish } = loader();
    pieces.want(20_000, whole);
    pieces.stop();
    await finish();
    pieces.want(HOUR / 2, whole);
    expect(asked).toEqual([0]);
    expect(dropped).toEqual([]);
  });
});
