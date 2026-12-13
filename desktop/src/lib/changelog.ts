// The patch notes in desktop/CHANGELOG.md, bundled into the app: shown after an update and from
// Settings → About. Sections are `## X.Y.Z — YYYY-MM-DD` with `### New` / `### Fixed` lists;
// `## Next` (not released yet) is left out.
import raw from "../../CHANGELOG.md?raw";

export interface ChangelogGroup {
  title: string;
  items: string[];
}

export interface ChangelogEntry {
  version: string;
  /** YYYY-MM-DD, or null when the heading has none. */
  date: string | null;
  groups: ChangelogGroup[];
}

const VERSION_HEADING = /^## (\d+\.\d+\.\d+)(?:\s+[—–-]\s+(\d{4}-\d{2}-\d{2}))?\s*$/;

/** The released versions in `text`, newest first (the file's order). */
export function parseChangelog(text: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  let entry: ChangelogEntry | null = null;
  let group: ChangelogGroup | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      const m = VERSION_HEADING.exec(line);
      entry = m ? { version: m[1]!, date: m[2] ?? null, groups: [] } : null;
      if (entry) entries.push(entry);
      group = null;
    } else if (!entry) {
      continue;
    } else if (line.startsWith("### ")) {
      group = { title: line.slice(4).trim(), items: [] };
      entry.groups.push(group);
    } else if (/^\s*[-*] /.test(line)) {
      if (!group) entry.groups.push((group = { title: "", items: [] }));
      group.items.push(line.replace(/^\s*[-*] /, "").trim());
    } else if (line.trim() && group?.items.length) {
      // A wrapped line of the item above.
      group.items[group.items.length - 1] += ` ${line.trim()}`;
    }
  }
  for (const e of entries) e.groups = e.groups.filter((g) => g.items.length > 0);
  return entries;
}

export const CHANGELOG: ChangelogEntry[] = parseChangelog(raw);

/**
 * [major, minor, patch, pre-release number, commits past the release]. A release's pre-release
 * number is Infinity; a Linux package built past a release (X.Y.Z+rN.g<commit>) counts N commits.
 */
function parts(v: string): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z-]+\.(\d+))?(?:\+(?:r(\d+))?[0-9A-Za-z.-]*)?$/.exec(v);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? Infinity : Number(m[4]), Number(m[5] ?? 0)];
}

/**
 * a < b → negative, equal → 0; anything that isn't X.Y.Z sorts first. A dev build (X.Y.Z-dev.N)
 * sorts before the release X.Y.Z, and by N among its kind; a build of main (X.Y.Z+rN…) after it.
 */
export function compareVersions(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}

/**
 * What to show when Klipt opens: the notes of versions after the one last seen, up to `current`.
 * Nothing on a fresh install (`seen` null and the first-start setup not done yet) or when `seen`
 * is `current`. `seen` null on a set-up install means it updated from before notes existed: the
 * current version's notes only.
 */
export function notesToShow(
  entries: ChangelogEntry[],
  current: string,
  seen: string | null,
  onboarded: boolean,
): ChangelogEntry[] {
  if (seen === current || (seen === null && !onboarded)) return [];
  // Never seen, or a version this can't read: only the current version's notes.
  if (seen === null || !parts(seen)) return entries.filter((e) => e.version === current);
  return entries.filter((e) => compareVersions(e.version, seen) > 0 && compareVersions(e.version, current) <= 0);
}

const SEEN_KEY = "klipt.notesSeen";

/** The version whose notes were last shown (per PC, in the window's storage). */
export function seenVersion(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
}

export function markSeen(version: string): void {
  try {
    localStorage.setItem(SEEN_KEY, version);
  } catch {
    // No storage: the notes may show again next time.
  }
}
