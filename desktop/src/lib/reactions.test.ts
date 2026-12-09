import { describe, expect, it } from "vitest";
import { pick } from "./reactions";

describe("picking a reaction", () => {
  it("adds your pick", () => {
    expect(pick({ counts: { "💀": 2 }, mine: null }, "💀")).toEqual({ counts: { "💀": 3 }, mine: "💀" });
  });

  it("takes it back when you pick it again", () => {
    expect(pick({ counts: { "💀": 3 }, mine: "💀" }, "💀")).toEqual({ counts: { "💀": 2 }, mine: null });
  });

  it("moves it to another emoji, dropping emptied counts", () => {
    expect(pick({ counts: { "💀": 1 }, mine: "💀" }, "😂")).toEqual({ counts: { "😂": 1 }, mine: "😂" });
  });
});
