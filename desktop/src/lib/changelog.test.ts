import { describe, expect, it } from "vitest";
import { CHANGELOG, compareVersions, notesToShow, parseChangelog } from "./changelog";

const TEXT = `# What's new

Intro with a \`## Next\` mention.

## Next

### New

- Not released yet.

## 1.3.0 — 2026-11-29

### New

- A thing that wraps
  onto a second line.
- Another thing.

### Fixed

## 1.2.2 — 2026-11-28

- No group heading.
`;

describe("parseChangelog", () => {
  it("reads released versions, joins wrapped items, drops Next and empty groups", () => {
    expect(parseChangelog(TEXT)).toEqual([
      { version: "1.3.0", date: "2026-11-29", groups: [{ title: "New", items: ["A thing that wraps onto a second line.", "Another thing."] }] },
      { version: "1.2.2", date: "2026-11-28", groups: [{ title: "", items: ["No group heading."] }] },
    ]);
  });

  it("parses the bundled CHANGELOG.md", () => {
    expect(CHANGELOG.length).toBeGreaterThan(0);
    for (const e of CHANGELOG) {
      expect(e.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(e.groups.every((g) => g.items.length > 0)).toBe(true);
    }
  });
});

describe("notesToShow", () => {
  const entries = parseChangelog(TEXT);
  const versions = (seen: string | null, onboarded = true, current = "1.3.0") =>
    notesToShow(entries, current, seen, onboarded).map((e) => e.version);

  it("shows the versions since the one last seen", () => {
    expect(versions("1.2.1")).toEqual(["1.3.0", "1.2.2"]);
    expect(versions("1.2.2")).toEqual(["1.3.0"]);
    expect(versions("1.3.0")).toEqual([]);
    expect(versions("1.2.1", true, "1.2.2")).toEqual(["1.2.2"]);
  });

  it("shows nothing on a fresh install, the current notes after an update from before notes", () => {
    expect(versions(null, false)).toEqual([]);
    expect(versions(null, true)).toEqual(["1.3.0"]);
    expect(versions(null, true, "9.9.9")).toEqual([]);
  });

  it("compares versions by number", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.2.2", "1.2.2")).toBe(0);
  });
});

describe("dev builds", () => {
  const entry = (version: string) => ({ version, date: null, groups: [] });
  const entries = [entry("1.15.2"), entry("1.15.1")];

  it("orders a dev build before its release", () => {
    expect(compareVersions("1.15.2-dev.412", "1.15.2")).toBeLessThan(0);
    expect(compareVersions("1.15.2-dev.412", "1.15.1")).toBeGreaterThan(0);
    expect(compareVersions("1.15.2-dev.413", "1.15.2-dev.412")).toBeGreaterThan(0);
  });

  it("shows a release's notes after its dev builds", () => {
    expect(notesToShow(entries, "1.15.2", "1.15.2-dev.412", true).map((e) => e.version)).toEqual(["1.15.2"]);
  });

  it("shows no notes for a dev build", () => {
    expect(notesToShow(entries, "1.15.2-dev.412", "1.15.1", true)).toEqual([]);
  });
});

describe("Linux builds past a release", () => {
  const entry = (version: string) => ({ version, date: null, groups: [] });
  const entries = [entry("1.15.2"), entry("1.15.1"), entry("1.15.0"), entry("1.14.0")];

  it("orders a build of main after its release and before the next", () => {
    expect(compareVersions("1.15.1+r5.gabc1234", "1.15.1")).toBeGreaterThan(0);
    expect(compareVersions("1.15.1+r5.gabc1234", "1.15.2")).toBeLessThan(0);
    expect(compareVersions("1.15.1+r6.gdef5678", "1.15.1+r5.gabc1234")).toBeGreaterThan(0);
  });

  it("shows only the new release's notes after a build of main", () => {
    expect(notesToShow(entries, "1.15.2", "1.15.1+r5.gabc1234", true).map((e) => e.version)).toEqual(["1.15.2"]);
  });

  it("shows only the current notes when the last seen version can't be read", () => {
    expect(notesToShow(entries, "1.15.2", "something odd", true).map((e) => e.version)).toEqual(["1.15.2"]);
  });
});
