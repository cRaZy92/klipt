import { afterEach, describe, expect, it } from "vitest";
import { setLang } from "./i18n.svelte";
import { dropLinkLabel } from "./dropLinks";

const link = (over: Partial<Parameters<typeof dropLinkLabel>[0]> = {}) => ({
  kind: "single" as const,
  maxClips: 1,
  clipsReceived: 0,
  state: "open" as const,
  ...over,
});

afterEach(() => setLang("en"));

describe("dropLinkLabel", () => {
  it("says how many clips and whether it still takes them", () => {
    setLang("en");
    expect(dropLinkLabel(link())).toBe("1 clip · open");
    expect(dropLinkLabel(link({ kind: "multi", maxClips: 5, clipsReceived: 2 }))).toBe("2 of 5 clips · open");
    expect(dropLinkLabel(link({ clipsReceived: 1, state: "used" }))).toBe("1 clip · used up");
    expect(dropLinkLabel(link({ state: "expired" }))).toBe("1 clip · expired");
    expect(dropLinkLabel(link({ state: "off" }))).toBe("1 clip · turned off");
  });

  it("speaks Slovak", () => {
    setLang("sk");
    expect(dropLinkLabel(link())).toBe("1 klip · otvorený");
    expect(dropLinkLabel(link({ kind: "multi", maxClips: 5, clipsReceived: 2 }))).toBe("2 z 5 klipov · otvorený");
  });
});
