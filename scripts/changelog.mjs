#!/usr/bin/env node
// desktop/CHANGELOG.md: the patch notes the app shows after an update. Sections are
// `## Next` (being written) or `## X.Y.Z — YYYY-MM-DD`, with `### New` / `### Fixed` lists.
//
//   node scripts/changelog.mjs section X.Y.Z   prints that version's notes (CI's release notes)
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHANGELOG = join(dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'CHANGELOG.md');

/** The heading line that starts a section (`## Next`, `## 1.2.3 — 2026-11-29`). */
const HEADING = /^## (.+)$/gm;

/** `{ title, start, end, body }` for every `## ` section, in order. */
function sections(text) {
  const found = [...text.matchAll(HEADING)];
  return found.map((m, i) => {
    const end = i + 1 < found.length ? found[i + 1].index : text.length;
    return { title: m[1].trim(), start: m.index, end, body: text.slice(m.index + m[0].length, end).trim() };
  });
}

/** The notes of `version` (no heading), or null when there's no section for it. */
export function sectionFor(text, version) {
  const s = sections(text).find((x) => x.title.split(/\s/)[0] === version);
  return s ? s.body : null;
}

/** Whether the `## Next` section lists anything. */
export function nextHasEntries(text) {
  const s = sections(text).find((x) => x.title === 'Next');
  return !!s && /^\s*[-*] \S/m.test(s.body);
}

/**
 * Turns `## Next` into `## <version> — <date>` and puts an empty `## Next` (with New and Fixed
 * headings) above it. Throws when there's no Next section or it lists nothing.
 */
export function release(text, version, date) {
  const s = sections(text).find((x) => x.title === 'Next');
  if (!s) throw new Error('desktop/CHANGELOG.md has no "## Next" section');
  if (!nextHasEntries(text)) throw new Error('desktop/CHANGELOG.md: "## Next" lists nothing; write what changed for users first');
  // Headings left without a list (e.g. no fixes this time) are dropped.
  const body = s.body
    .split(/^(?=### )/m)
    .filter((block) => !block.startsWith('### ') || /^\s*[-*] \S/m.test(block))
    .map((block) => block.trim())
    .join('\n\n');
  const fresh = '## Next\n\n### New\n\n### Fixed\n\n';
  return `${text.slice(0, s.start)}${fresh}## ${version} — ${date}\n\n${body}\n\n${text.slice(s.end).replace(/^\n+/, '')}`.replace(/\n+$/, '\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, version] = process.argv.slice(2);
  if (cmd !== 'section' || !version) {
    console.error('usage: node scripts/changelog.mjs section X.Y.Z');
    process.exit(2);
  }
  const notes = sectionFor(readFileSync(CHANGELOG, 'utf8'), version);
  if (notes === null) {
    console.error(`changelog: no section for ${version}`);
    process.exit(1);
  }
  console.log(notes);
}
