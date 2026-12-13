# Update channel: Stable / Dev

## Why

The owner wants to try fixes on their own PCs (Linux, and Windows on a dual boot) before cutting a
release, without hand-installing workflow artifacts. Only the owner uses Dev for now; friends stay
on Stable and must never see the switch or be moved off Stable by it.

## What it is

A setting with two values:

- **Stable** (default): updates to the newest release, exactly as today.
- **Dev**: updates to the newest build of `main`.

Goals: one switch, same update banner and "Check for updates" as today, works on Windows and Linux.

Non-goals: per-user channels on the server, more than two channels, dev builds for friends, macOS.

Anti-goals: a friend ending up on a dev build; Stable users seeing any change in behaviour; a dev
build that Stable later refuses to leave.

## Approaches

- **A. In-app switch on both systems, CI publishes signed dev builds** (picked): what was asked
  for; Windows is where the owner tests, so it has to work there.
- B. Switch on Linux only, Windows dev builds installed by hand from Actions: cheap, misses Windows.
- C. No switch, only a dev feed installed by hand: no app work, but no switch.

## Design

### Who sees it

Settings → About (next to "Check for updates"), shown only when the signed-in account `isAdmin`.
The value is stored in the app's settings (`update_channel: "stable" | "dev"`, default `stable`;
older settings files without it read as `stable`). Signing out or a non-admin account doesn't reset
it (only the owner can ever set it); a non-admin never sees it and it stays `stable` for them.

### Windows: the dev feed (CI)

`.github/workflows/desktop-windows.yml`, on a push to `main` (not a tag):

- Version: the release version in `tauri.conf.json` is `X.Y.Z`; the dev build is
  `X.Y.(Z+1)-dev.<github.run_number>`, e.g. `1.15.2-dev.412`. That sorts above `1.15.1` and below
  the real `1.15.2`, and `run_number` only grows, so each dev build is newer than the last, and
  releasing `1.15.2` naturally updates dev users to it. Passed with `--config {"version": ...}`
  like the Linux package does.
- Signed with the same updater key as releases (`createUpdaterArtifacts`), so the app accepts it.
- Published to one rolling GitHub pre-release, tag `dev` (moved to the built commit, never marked
  latest), its assets replaced each time: the setup `.exe` and a `latest.json` pointing at it.
  Feed URL: `https://github.com/cRaZy92/klipt/releases/download/dev/latest.json`.
- The stable feed (`releases/latest/download/latest.json`) is untouched: a pre-release is never
  "latest".
- The workflow still runs only when `desktop/**` (or its own file) changes, so "newest dev build"
  means the newest commit that changed the app.

To verify on the first CI run: that NSIS accepts the `-dev.N` pre-release version (MSI wouldn't;
only NSIS is built). If it doesn't, fall back to `X.Y.(Z+1)-dev.N` only in `latest.json` and a
numeric-safe bundle version, noted in the plan.

### Windows: the app

`update.rs` builds the updater per check instead of the fixed config endpoint:

- Stable: the configured endpoint, default "only newer" comparison (today's behaviour).
- Dev: the dev feed URL, default "only newer" comparison.
- Right after switching **Dev → Stable**, one check runs with a comparison that accepts any
  version different from the running one, so a `1.15.2-dev.N` build is offered `1.15.1` (the
  banner says "Switch to the stable version 1.15.1" instead of "Update"). Periodic checks never
  downgrade.
- Switching **Stable → Dev** runs a check at once.

### Linux

- `update.sh` takes an optional channel argument: `dev` builds `main` (`KLIPT_REF=branch=main`),
  anything else keeps building the newest release tag as today.
- The update command the banner shows becomes `sh -c "$(curl …/update.sh)" klipt-update dev` on
  Dev, unchanged on Stable.
- The check: Stable as today (the newest release has commits this build lacks). Dev: `main` has
  commits this build lacks (`compare/<commit>...main`, `ahead_by > 0`); the banner shows
  `main (abc1234)`. Right after Dev → Stable: offer the release whenever this build isn't exactly
  the release's commit (the downgrade), once, like Windows.
- Unstamped builds (`pnpm tauri dev`, unpackaged) still never check.

### Text

New strings in both catalogs (EN, SK with tykanie): the setting's label and two options, a line
under it ("Dev builds come from the newest commit and may be broken."), and the
"Switch to the stable version {version}" banner/button text.

## Decided by the builder (Claude's calls)

- Placement in About and admin-only visibility (keeps it away from friends).
- Dev builds don't show the "What's new" pop-up after updating (they'd repeat `## Next`); release
  versions still do. If that's awkward to separate, showing it is acceptable.
- Tests: the version-string helper for CI, the channel-aware Linux check (wiremock, like the
  existing tests), settings default/back-compat, and the downgrade-once rule.
