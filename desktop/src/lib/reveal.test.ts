import { describe, expect, it } from "vitest";
import { takeGroups } from "./reveal";

const groups = [
  { key: "today", items: [1, 2, 3] },
  { key: "yesterday", items: [4, 5] },
  { key: "older", items: [6, 7, 8, 9] },
];

describe("takeGroups", () => {
  it("keeps whole groups that fit", () => {
    expect(takeGroups(groups, 5)).toEqual(groups.slice(0, 2));
  });

  it("cuts the group the limit falls in", () => {
    expect(takeGroups(groups, 4)).toEqual([groups[0], { key: "yesterday", items: [4] }]);
  });

  it("returns everything when the limit is past the end", () => {
    expect(takeGroups(groups, 100)).toEqual(groups);
  });

  it("returns nothing for a zero limit", () => {
    expect(takeGroups(groups, 0)).toEqual([]);
  });

  it("keeps the same group objects when they're whole, so keyed lists don't redraw", () => {
    expect(takeGroups(groups, 9)[1]).toBe(groups[1]);
  });
});
