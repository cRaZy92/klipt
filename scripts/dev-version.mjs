#!/usr/bin/env node
// The version of a Dev channel build (.github/workflows/desktop-windows.yml): the next patch after
// the current release, as a pre-release numbered by the CI run, e.g. 1.15.1 + run 412 →
// 1.15.2-dev.412. It sorts after 1.15.1 and before the real 1.15.2, and each run after the last.
//
//   node scripts/dev-version.mjs <X.Y.Z> <run number>
import { fileURLToPath } from 'node:url';

export function devVersion(release, run) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(release);
  if (!m) throw new Error(`release version ${release} isn't X.Y.Z`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}-dev.${run}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [release, run] = process.argv.slice(2);
  if (!release || !/^\d+$/.test(run ?? '')) {
    console.error('usage: node scripts/dev-version.mjs <X.Y.Z> <run number>');
    process.exit(1);
  }
  console.log(devVersion(release, Number(run)));
}
