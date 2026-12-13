# Update Channel (Stable / Dev) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An admin-only Stable/Dev switch in the desktop app; Dev updates to the newest `main` build on Windows (signed CI dev feed) and Linux (build `main`).

**Architecture:** A new `update_channel` setting drives `update.rs`. Channel logic that decides *what* to check (feed URL, downgrade allowed, Linux compare target, update command) lives in platform-neutral, unit-tested functions; the Windows and Linux `imp` modules only glue them to the updater / GitHub API. CI publishes a rolling `dev` pre-release from every app push to `main`.

**Tech Stack:** Rust (Tauri 2, tauri-plugin-updater, reqwest, wiremock tests), Svelte 5 + TS (vitest), GitHub Actions (pwsh, `gh`), POSIX sh.

**Spec:** `docs/superpowers/specs/2026-12-13-update-channel-design.md`

## Global Constraints

- Setting: `update_channel`, JSON `updateChannel`, values `"stable" | "dev"`, default `stable`; settings files without it load as `stable`.
- Visible only when the signed-in account `isAdmin`; placed in Settings → About next to "Check for updates".
- Dev feed URL: `https://github.com/cRaZy92/klipt/releases/download/dev/latest.json`. Stable feed stays the configured `releases/latest/download/latest.json`.
- Dev version: `X.Y.(Z+1)-dev.<github.run_number>` from `tauri.conf.json`'s `X.Y.Z`, e.g. `1.15.1` + run 412 → `1.15.2-dev.412`.
- Downgrade (accept any different version) only on the one check right after switching Dev → Stable; periodic checks never downgrade.
- Linux Dev update command: today's command followed by ` klipt-update dev`; Stable command unchanged.
- Linux Dev banner version: `main (<7-char sha>)`.
- New UI strings in `en.json` and `sk.json` (Slovak uses tykanie).
- Stable users: no behaviour change at all.
- Every task ends with `cargo test` (in `desktop/src-tauri`), `pnpm test` and `pnpm check` (in `desktop`) green.

## Review Focus

- A non-admin whose settings somehow hold `dev` (e.g. owner's PC, signed in as a friend): the check still follows the stored channel; the switch is hidden. Acceptable per spec; covered by the setting test only.
- Switching Dev → Stable while a dev update banner is showing: the stale banner must be cleared before the downgrade check announces (Task 3 test `switching_channel_forgets_the_announced_update`).
- Switching Dev → Stable, then back to Dev before the downgrade check runs: the leaving-dev flag must be cleared on → Dev (Task 3 test `switching_back_to_dev_cancels_the_downgrade`).
- After running a dev build, the real release `X.Y.(Z+1)` must still show its "What's new" (Task 5 test `a_release_after_its_dev_builds_shows_its_notes`).
- GitHub API failure on the Linux Dev check (rate limit, no network): same retry/backoff as today, no banner (Task 2 test `dev_check_errors_on_http_failure`).

---

### Task 1: The `update_channel` setting

**Files:**
- Modify: `desktop/src-tauri/src/settings.rs` (struct `Settings` ~l.54, `Default` ~l.157, tests ~l.463)
- Modify: `desktop/src/lib/api.ts` (the `Settings` type)

**Interfaces:**
- Produces: `pub enum UpdateChannel { #[default] Stable, Dev }` in `settings.rs`, derives `Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize`, `#[serde(rename_all = "camelCase")]`; field `pub update_channel: UpdateChannel` on `Settings`; TS `updateChannel: "stable" | "dev"` on `Settings`.

- [ ] **Step 1: Write the failing tests** in `settings.rs` tests:
  - `update_channel_defaults_to_stable`: `assert_eq!(Settings::default().update_channel, UpdateChannel::Stable)`.
  - `settings_without_update_channel_load_as_stable`: write a settings JSON lacking `updateChannel` to a tempdir, `Settings::load(dir).update_channel == Stable`.
  - `update_channel_round_trips`: set `Dev`, `save`, `load` → `Dev`; serialized JSON contains `"updateChannel":"dev"`.
- [ ] **Step 2:** `cargo test settings::` → FAIL (no `UpdateChannel`).
- [ ] **Step 3:** Add the enum and field (struct already has `#[serde(default)]`); add the TS field.
- [ ] **Step 4:** `cargo test settings::` → PASS; `pnpm check` → 0 errors.
- [ ] **Step 5:** Commit `feat(desktop): update channel setting (stable by default)`.

### Task 2: Channel-aware checks (platform-neutral core)

**Files:**
- Modify: `desktop/src-tauri/src/update.rs`

**Interfaces:**
- Consumes: `UpdateChannel` (Task 1).
- Produces (all `pub(crate)`, compiled on every platform, `#[allow(dead_code)]` where a platform doesn't use them):
  - `const DEV_FEED: &str = "https://github.com/cRaZy92/klipt/releases/download/dev/latest.json";`
  - `struct Feed { endpoint: Option<&'static str>, allow_downgrade: bool }` — `endpoint: None` = the configured (stable) endpoint.
  - `fn windows_feed(channel: UpdateChannel, leaving_dev: bool) -> Feed`
  - `fn linux_update_command(channel: UpdateChannel) -> String`
  - `async fn linux_check(api: &str, commit: &str, channel: UpdateChannel, leaving_dev: bool) -> Result<Option<String>, String>` replacing `newer_release` (keep `newer_release` as the Stable/not-leaving branch, or inline it).
  - `Available` gains `downgrade: bool` (serialized `downgrade`).

Rules for `linux_check`:
- Stable, not leaving: today's rule (`releases/latest` → `compare/{commit}...{tag}`, `ahead_by > 0` → `Some(tag without v)`).
- Stable, leaving dev: same compare; `status != "identical"` → `Some(tag without v)`.
- Dev: `GET {api}/commits/main` → `sha`; `compare/{commit}...main` `ahead_by > 0` → `Some(format!("main ({})", &sha[..7]))`.

- [ ] **Step 1: Write the failing tests** (wiremock, extend the existing `github()` helper with `status` and a `/commits/main` mock returning `{"sha":"0123456789abcdef"}` and `/compare/abc123...main`):
  - `windows_feed_picks_the_feed`: `(Stable,false)` → `endpoint None, allow_downgrade false`; `(Dev,false)` → `Some(DEV_FEED), false`; `(Stable,true)` → `None, true`; `(Dev,true)` → `Some(DEV_FEED), false`.
  - `linux_command_adds_dev`: Stable → `LINUX_UPDATE_COMMAND`; Dev → `format!("{LINUX_UPDATE_COMMAND} klipt-update dev")`.
  - `stable_leaving_dev_offers_the_release_when_not_identical`: status `"behind"`, ahead_by 0 → `Some("0.1.11")`; status `"identical"` → `None`.
  - `dev_reports_newer_main`: ahead_by 2 → `Some("main (0123456)")`; ahead_by 0 → `None`.
  - `dev_check_errors_on_http_failure`: `/commits/main` 403 → `Err`.
  - Existing tests keep passing against `linux_check(.., Stable, false)`.
  - `check_results_serialize_for_the_ui` unchanged; add `available_serializes_downgrade`: `Available{version:"1.15.1",command:None,downgrade:true}` → JSON has `"downgrade":true`.
- [ ] **Step 2:** `cargo test update::` → FAIL.
- [ ] **Step 3:** Implement. `Comparison` gains `status: String`.
- [ ] **Step 4:** `cargo test update::` → PASS.
- [ ] **Step 5:** Commit `feat(desktop): channel-aware update checks`.

### Task 3: Wire the channel into the periodic and manual checks; react to a switch

**Files:**
- Modify: `desktop/src-tauri/src/update.rs` (`imp` modules, `check_for_update`, `start`)
- Modify: `desktop/src-tauri/src/commands.rs` (`set_settings` ~l.286)

**Interfaces:**
- Consumes: Task 2 functions; `AppState.settings` (read with `lock(&app.state::<AppState>().settings).update_channel`, as `set_settings` does).
- Produces:
  - `pub struct LeavingDev(AtomicBool)` managed in `start`.
  - `pub fn channel_changed(app: &AppHandle, old: UpdateChannel, new: UpdateChannel)`: no-op if equal; sets `LeavingDev` to `old == Dev && new == Stable`; clears `Announced`; emits `update-cleared` (no payload); spawns one immediate check that announces like the periodic loop.
  - Each check reads the channel and **takes** (`swap(false)`) `LeavingDev`; a found update with `leaving_dev` is announced with `downgrade: true`.
  - Windows `imp::check(app, feed: Feed)`: `app.updater_builder()`, `.endpoints(vec![url.parse()?])` when `feed.endpoint` is `Some`, `.version_comparator(|current, remote| remote.version != current)` when `feed.allow_downgrade`, `.build()?.check()`. (Compiled only on Windows: keep it this thin; CI's Windows build compiles it.)
  - `set_settings` calls `crate::update::channel_changed(&app, old.update_channel, new.update_channel)` after the file is saved.

- [ ] **Step 1: Write the failing tests** (pure state, no network; factor the flag/announce bookkeeping into a small `fn note_channel_change(leaving: &LeavingDev, announced: &Announced, old, new)` that `channel_changed` calls):
  - `switching_dev_to_stable_arms_one_downgrade`: after `(Dev, Stable)`, `leaving.0.swap(false)` is `true`, then `false`.
  - `switching_back_to_dev_cancels_the_downgrade`: `(Dev,Stable)` then `(Stable,Dev)` → flag `false`.
  - `switching_channel_forgets_the_announced_update`: `announced` holds `Some(..)`; after any change it's `None`; after `(Stable,Stable)` it's untouched.
- [ ] **Step 2:** `cargo test update::` → FAIL.
- [ ] **Step 3:** Implement as above.
- [ ] **Step 4:** `cargo test` (whole crate) → PASS.
- [ ] **Step 5:** Commit `feat(desktop): the update check follows the channel; switching checks at once`.

### Task 4: `update.sh` builds `main` on Dev

**Files:**
- Modify: `packaging/aur/update.sh`

- [ ] **Step 1:** First argument `dev` → `ref=main`, `KLIPT_REF="branch=main"`, message `Klipt update: building main (dev)`; otherwise today's newest-tag logic unchanged. Clone with `--branch "$ref"`.
- [ ] **Step 2:** `sh -n packaging/aur/update.sh` → no output; `shellcheck packaging/aur/update.sh` if installed → clean.
- [ ] **Step 3:** Commit `feat(packaging): update.sh dev builds main`.

### Task 5: The switch, the banner, the strings, and release notes after dev builds

**Files:**
- Modify: `desktop/src/views/Settings.svelte` (About section near the "Check for updates" button ~l.1563)
- Modify: `desktop/src/App.svelte` (`update` state and banner ~l.171, ~l.568; pass `isAdmin` already available as `account.isAdmin`)
- Modify: `desktop/src/lib/api.ts` (`update-available` payload and `pendingUpdate` gain `downgrade: boolean`; add `"update-cleared": null` event)
- Modify: `desktop/src/lib/changelog.ts` (`compareVersions`), `desktop/src/lib/changelog.test.ts`
- Modify: `desktop/src/locales/en.json`, `desktop/src/locales/sk.json`

**Interfaces:**
- Consumes: `Settings.updateChannel` (Task 1), `downgrade` and `update-cleared` (Task 3). Settings is saved through the existing settings save path (same as other About/General toggles).

Strings (exact):
- `settings.updateChannel`: EN "Updates" / SK "Aktualizácie"
- `settings.updateChannelStable`: EN "Stable (releases)" / SK "Stabilné (vydania)"
- `settings.updateChannelDev`: EN "Dev (newest commit)" / SK "Vývojové (najnovší commit)"
- `settings.updateChannelHint`: EN "Dev builds come from the newest commit and may be broken." / SK "Vývojové verzie sú z najnovšieho commitu a môžu byť pokazené."
- `update.switchToStable`: EN "Switch to the stable version {version}" / SK "Prejsť na stabilnú verziu {version}"

- [ ] **Step 1: Write the failing tests** in `changelog.test.ts`:
  - `compareVersions orders a dev build before its release`: `compareVersions("1.15.2-dev.412", "1.15.2") < 0`, `> 0` against `"1.15.1"`, and `"1.15.2-dev.413" > "1.15.2-dev.412"`.
  - `a_release_after_its_dev_builds_shows_its_notes`: entries `[1.15.2, 1.15.1]`, `notesToShow(entries, "1.15.2", "1.15.2-dev.412", true)` → `[1.15.2]`.
  - `a_dev_build_shows_no_notes`: `notesToShow(entries, "1.15.2-dev.412", "1.15.1", true)` → `[]`.
- [ ] **Step 2:** `pnpm test changelog` → FAIL.
- [ ] **Step 3:** `compareVersions`: a version with a `-…` pre-release sorts below the same `X.Y.Z` without one; two pre-releases of the same `X.Y.Z` compare by their trailing number. UI: in About, `{#if account?.isAdmin}` a two-option select bound to `updateChannel` with the hint line under it, saved like the other settings; banner: when `update.downgrade`, text is `t("update.switchToStable", { version })` and the Linux/Windows buttons stay as they are; `update-cleared` sets `update = null`. Add the strings.
- [ ] **Step 4:** `pnpm test` and `pnpm check` → PASS / 0 errors.
- [ ] **Step 5:** Commit `feat(desktop): Stable/Dev switch for admins`.

### Task 6: CI publishes the dev feed

**Files:**
- Create: `scripts/dev-version.mjs`, `scripts/dev-version.test.mjs`
- Modify: `.github/workflows/desktop-windows.yml`

**Interfaces:**
- Produces: `export function devVersion(release: string, run: number): string`; CLI `node scripts/dev-version.mjs <X.Y.Z> <run>` prints it.

- [ ] **Step 1: Write the failing test** (`node:test`): `devVersion("1.15.1", 412) === "1.15.2-dev.412"`; `devVersion("2.0.9", 1) === "2.0.10-dev.1"`; throws on `"1.15"`.
- [ ] **Step 2:** `node --test scripts/dev-version.test.mjs` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `node --test scripts/dev-version.test.mjs` → PASS.
- [ ] **Step 5: Workflow.** For `github.event_name == 'push' && github.ref == 'refs/heads/main'`:
  - Replace the unsigned "Build the installer" step for that case (keep it for other non-tag runs) with a signed build: version from `devVersion(<tauri.conf.json version>, ${{ github.run_number }})` into `KLIPT_VERSION`; write `src-tauri/tauri.release.conf.json` with `{ "version": "<dev version>", "bundle": { "createUpdaterArtifacts": true } }`; `pnpm tauri build --config ...`; same signing env and missing-secret check as the release step.
  - Write `latest.json` like the release step, `notes` = `"Dev build of <short sha>"`, url `https://github.com/${{ github.repository }}/releases/download/dev/<exe name>`.
  - Publish (pwsh, `GH_TOKEN: ${{ github.token }}`): `gh release delete dev --yes --cleanup-tag` (ignore failure when absent), then `gh release create dev <setup.exe> <latest.json> --prerelease --latest=false --target ${{ github.sha }} --title "Klipt dev" --notes "Newest build of main (<short sha>). Not a release."`.
  - Leave tag runs exactly as they are.
- [ ] **Step 6:** `node -e "require('js-yaml')"` is not available — validate with `python3 -c "import yaml,sys;yaml.safe_load(open('.github/workflows/desktop-windows.yml'))"` → no error.
- [ ] **Step 7:** Commit `ci: publish a signed dev build of main for the Dev channel`.

### Task 7: Changelog and push

- [ ] **Step 1:** `desktop/CHANGELOG.md` under `## Next` → `### New`: "Admins can switch updates between Stable (releases) and Dev (the newest commit) in Settings → About."
- [ ] **Step 2:** Full verification: `cargo test`, `pnpm test`, `pnpm check`, `pnpm build` (desktop); server suite untouched.
- [ ] **Step 3:** Commit `docs: what's new, update channel`; push `main`. The push changes `desktop/**`, so the Windows workflow runs and publishes the first dev build; check that NSIS accepted the `-dev.N` version (spec's fallback if not).
