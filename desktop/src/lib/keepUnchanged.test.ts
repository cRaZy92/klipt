import { describe, expect, it } from "vitest";
import { keepUnchanged, sameData } from "./keepUnchanged";

describe("sameData", () => {
  it("compares nested data", () => {
    expect(sameData({ a: 1, b: [1, { c: null }] }, { b: [1, { c: null }], a: 1 })).toBe(true);
    expect(sameData({ a: 1, b: [1, { c: null }] }, { a: 1, b: [1, { c: 0 }] })).toBe(false);
    expect(sameData({ a: undefined }, { b: undefined })).toBe(false);
    expect(sameData([1, 2], { 0: 1, 1: 2 })).toBe(false);
    expect(sameData(null, {})).toBe(false);
  });
});

describe("keepUnchanged", () => {
  const id = (x: { id: string }) => x.id;

  it("keeps the old object for an entry that didn't change", () => {
    const a = { id: "a", n: 1 };
    const b = { id: "b", n: 1 };
    const next = [{ id: "a", n: 1 }, { id: "b", n: 2 }];
    const kept = keepUnchanged([a, b], next, id);
    expect(kept[0]).toBe(a);
    expect(kept[1]).toBe(next[1]);
  });

  it("gives back the old list when nothing changed", () => {
    const prev = [{ id: "a" }, { id: "b" }];
    expect(keepUnchanged(prev, [{ id: "a" }, { id: "b" }], id)).toBe(prev);
  });

  it("a new order, entry or removal is a new list", () => {
    const prev = [{ id: "a" }, { id: "b" }];
    const swapped = keepUnchanged(prev, [{ id: "b" }, { id: "a" }], id);
    expect(swapped).not.toBe(prev);
    expect(swapped).toEqual([prev[1], prev[0]]);
    expect(swapped[0]).toBe(prev[1]);
    expect(keepUnchanged(prev, [{ id: "a" }], id)).toEqual([prev[0]]);
    expect(keepUnchanged(prev, [...prev.map((p) => ({ ...p })), { id: "c" }], id)).toHaveLength(3);
  });

  it("takes the new list when there was none", () => {
    const next = [{ id: "a" }];
    expect(keepUnchanged(null, next, id)).toBe(next);
  });
});
