import { describe, expect, it } from "vitest";
import { placeDropdown, suggest, typeahead } from "./dropdown";

const viewport = { width: 1000, height: 800 };

describe("placeDropdown", () => {
  it("hangs below the field, as wide as it", () => {
    const p = placeDropdown({ top: 100, bottom: 136, left: 50, width: 200 }, 240, viewport);
    expect(p).toEqual({ left: 50, top: 140, bottom: null, minWidth: 200, maxHeight: 652, up: false });
  });

  it("opens upwards when the list doesn't fit below but fits better above", () => {
    const p = placeDropdown({ top: 700, bottom: 736, left: 50, width: 200 }, 240, viewport);
    expect(p.up).toBe(true);
    expect(p.top).toBeNull();
    expect(p.bottom).toBe(800 - 700 + 4);
    expect(p.maxHeight).toBe(700 - 4 - 8);
  });

  it("stays below when there's more room there, even if the list must scroll", () => {
    const p = placeDropdown({ top: 300, bottom: 336, left: 50, width: 200 }, 2000, viewport);
    expect(p.up).toBe(false);
    expect(p.maxHeight).toBe(800 - 336 - 4 - 8);
  });

  it("keeps the list inside the window on the right", () => {
    const p = placeDropdown({ top: 100, bottom: 136, left: 900, width: 200 }, 100, viewport);
    expect(p.left).toBe(1000 - 8 - 200);
    expect(p.minWidth).toBe(200);
  });

  it("never starts left of the window's margin", () => {
    expect(placeDropdown({ top: 0, bottom: 36, left: -40, width: 100 }, 100, viewport).left).toBe(8);
  });
});

describe("typeahead", () => {
  const labels = ["Apex Legends", "Counter-Strike 2", "Cyberpunk 2077", "Valorant"];

  it("finds the first label starting with what was typed, ignoring case", () => {
    expect(typeahead(labels, "cy", 0)).toBe(2);
    expect(typeahead(labels, "VAL", 0)).toBe(3);
  });

  it("cycles through labels sharing a first letter when one letter is typed again", () => {
    expect(typeahead(labels, "c", 0)).toBe(1);
    expect(typeahead(labels, "c", 1)).toBe(2);
    expect(typeahead(labels, "c", 2)).toBe(1);
  });

  it("returns null when nothing matches", () => {
    expect(typeahead(labels, "z", 0)).toBeNull();
    expect(typeahead([], "a", -1)).toBeNull();
  });
});

describe("suggest", () => {
  const names = ["Apex Legends", "Counter-Strike 2", "Rocket League", "League of Legends"];

  it("lists everything for an empty query", () => {
    expect(suggest(names, "  ")).toEqual(names);
  });

  it("puts names that start with the query before ones that only contain it", () => {
    expect(suggest(names, "leag")).toEqual(["League of Legends", "Rocket League"]);
  });

  it("hides a name that is already typed out exactly", () => {
    expect(suggest(names, "apex legends")).toEqual([]);
  });

  it("caps the list", () => {
    expect(suggest(names, "", 2)).toEqual(["Apex Legends", "Counter-Strike 2"]);
  });
});
