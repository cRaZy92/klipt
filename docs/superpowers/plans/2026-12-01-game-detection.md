# Game detection from Discord's list + game icons — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect any game in Discord's detectable list on Windows and Linux, keep the list fresh through the Klipt server, and show round game icons on chips and clip cards (app + website).

**Architecture:** The server pulls Discord's list every 6 h, slims it, stores it under `<DATA_DIR>/games/` and serves it at `GET /api/games/detectable` with an ETag. The desktop app ships a bundled gzip copy, keeps a saved copy in `<app data>/`, refreshes against the server, and matches process paths locally as step 4 of `identify_exe_path`. Icons come from the server's `GET /game-icon` (302 to Steam's `.ico` or Discord's PNG).

**Tech Stack:** Fastify + vitest (server), Rust + Tauri 2 (desktop core), Svelte 5 + vitest (desktop UI), Kita HTML JSX (website).

**Spec:** `docs/superpowers/specs/2026-12-01-game-detection-design.md`

## Global Constraints

- Discord source: `https://discord.com/api/v9/applications/detectable`; send a generic `User-Agent: Klipt` (no personal details).
- Server refresh every 6 h and at start; 304 or any error keeps the current list.
- Slim entry shape exactly `{ n, d, i, s, x }` (name, discordId, iconHash|null, steamAppId|null, lower-cased `/`-separated exe patterns); skip `is_launcher` and `>`-prefixed patterns; drop entries with no pattern left.
- Version = sha256 hex of the slim JSON (first 16 chars); identical content ⇒ identical version.
- `/api/games/detectable`: public, `ETag: "<version>"`, `If-None-Match` match ⇒ 304, gzip, 503 when no list.
- Steam icon: `https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/<appId>/<clienticon>.ico`, hash from `https://api.steamcmd.net/v1/info/<appId>` → `data[appId].common.clienticon`. Discord icon: `https://cdn.discordapp.com/app-icons/<d>/<i>.png?size=64`.
- Steam icon cache: found 7 days, missing/error 1 h; steamcmd.net lookups one at a time.
- Desktop refresh at launch and every 6 h.
- Match order: Steam path → manual mappings → `known_games.json` → Discord list.
- Old desktop apps must keep working (new endpoints only); `/steam-art/:appId` stays.
- Web/app parity: chip + card changes land on both.
- Never run prettier. Windows code is checked by CI only.

## Review Focus

1. Huge/odd process paths (spaces, unicode, `Z:\` Wine paths, mixed separators) → normalized the same way as patterns; pinned in Task 4 tests.
2. A bare pattern (`eurotrucks2.exe`) must not match `foo-eurotrucks2.exe`; the match is on whole path components; pinned in Task 4.
3. Corrupt/partial saved list on disk → bundled copy is used, no panic; pinned in Task 4.
4. `/game-icon` with a name containing `&`, quotes or unicode (URL-encoded by the client) → still resolves; pinned in Task 3 and Task 6.
5. Discord returns 200 with junk (not an array) → list kept, version unchanged; pinned in Task 1/2.

---

### Task 1: Server — slim list builder

**Files:**
- Create: `server/src/games/detectable.ts`
- Test: `server/test/detectable.test.ts`

**Interfaces:**
- Produces: `export interface SlimGame { n: string; d: string; i: string | null; s: number | null; x: string[] }`; `export function slimDetectable(raw: unknown): SlimGame[] | null` (null when `raw` isn't an array); `export function versionOf(json: string): string`.

- [ ] **Step 1: Write the failing tests**

```ts
it('keeps exe patterns, lower-cased with / separators, drops launchers and > patterns', () => {
  const out = slimDetectable([
    { id: '1', name: 'CS2', icon_hash: 'ab', third_party_skus: [{ distributor: 'steam', id: '730' }],
      executables: [{ name: 'Win64\\CS2.exe', os: 'win32', is_launcher: false }, { name: '>javaw.exe', os: 'win32', is_launcher: false },
                    { name: 'launcher.exe', os: 'win32', is_launcher: true }] },
    { id: '2', name: 'NoExe', icon_hash: null, third_party_skus: [], executables: [] },
  ]);
  expect(out).toEqual([{ n: 'CS2', d: '1', i: 'ab', s: 730, x: ['win64/cs2.exe'] }]);
});
it('returns null for a non-array', () => expect(slimDetectable({ message: 'x' })).toBeNull());
it('ignores a non-numeric steam sku', () => { /* sku id 'abc' → s: null */ });
it('version is stable for equal content and changes otherwise', () => {
  expect(versionOf('[1]')).toBe(versionOf('[1]'));
  expect(versionOf('[1]')).not.toBe(versionOf('[2]'));
  expect(versionOf('[1]')).toMatch(/^[0-9a-f]{16}$/);
});
```

- [ ] **Step 2:** `cd server && pnpm vitest run test/detectable.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement in `server/src/games/detectable.ts` (node `crypto` sha256). Entries with malformed fields are skipped, never thrown on.
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** `git commit -m "feat(server): slim Discord's detectable games list"`

### Task 2: Server — refresher, storage and `GET /api/games/detectable`

**Files:**
- Create: `server/src/games/store.ts`, `server/src/games/routes.ts`
- Modify: `server/src/app.ts` (decorate `games`, register `gameRoutes` before `webRoutes`; `AppDeps.fetch?: typeof fetch` for tests), `server/src/main.ts` (call `app.games.refresh()` at start and every 6 h; clear on shutdown)
- Test: `server/test/detectable.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: `createGamesStore(opts: { dir: string; fetch?: Fetch; log?: (msg: string) => void }): GamesStore` with `load(): Promise<void>` (reads `<dir>/detectable.json` + `<dir>/detectable.meta.json` `{ version, etag, lastModified }`), `refresh(): Promise<void>`, `current(): { version: string; gzip: Buffer; games: SlimGame[] } | null`, `bySteamId(id: number): SlimGame | undefined`, `byName(name: string): SlimGame | undefined` (case-insensitive). `app.games: GamesStore`, dir = `<DATA_DIR>/games`.

- [ ] **Step 1: Failing tests** (fetch stubbed via `vi.fn`):
  - first refresh with 200 → `current().version` set, files written; a new store on the same dir after `load()` has the same version (survives restart);
  - second refresh sends `If-None-Match` with the stored etag; reply 304 → version unchanged;
  - reply 500, network error, or 200 with `{"message":"x"}` → version unchanged;
  - `GET /api/games/detectable` → 200, `etag: "<version>"`, `content-encoding: gzip`, body gunzips to the slim JSON; with `if-none-match: "<version>"` → 304; with no list → 503;
  - `byName('counter-strike 2')` finds `Counter-Strike 2`.
- [ ] **Step 2:** `pnpm vitest run test/detectable.test.ts` → FAIL.
- [ ] **Step 3:** Implement. Writes are atomic (temp + rename). Keep the gzip buffer in memory (`zlib.gzipSync` once per change). Route: `cache-control: public, max-age=300`.
- [ ] **Step 4:** Same → PASS; `pnpm typecheck` clean.
- [ ] **Step 5:** `git commit -m "feat(server): pull Discord's game list every 6 h and serve it to the app"`

### Task 3: Server — `GET /game-icon`

**Files:**
- Create: `server/src/games/icons.ts`
- Modify: `server/src/games/routes.ts`
- Test: `server/test/gameIcon.test.ts`

**Interfaces:**
- Consumes: `GamesStore` (Task 2), `parseAppId` from `server/src/web/steamArt.ts`.
- Produces: `createGameIcons(opts: { dir: string; games: GamesStore; db: Db; fetch?: Fetch; now?: () => number }): (q: { steam: number | null; name: string | null }) => Promise<string | null>`. Route `GET /game-icon?steam=<id>&name=<name>` → 302 to the URL (`cache-control: public, max-age=86400`) or 404 (`max-age=600`).

- [ ] **Step 1: Failing tests:**
  - steam id in the list + steamcmd reply `{ data: { "730": { common: { clienticon: "324b…" } } } }` → Steam `.ico` URL; second call doesn't fetch again;
  - steamcmd fails → Discord icon of the entry with `s === 730`;
  - no steam id, `name=VALORANT` → Discord URL for the `VALORANT` entry; `name` with `&`/unicode (`Tom Clancy's Rainbow Six® Siege`) resolves when in the list;
  - steam id neither in the list nor in `clips.steam_app_id`, and name unknown → 404 and **no fetch made**;
  - steam id only in the clips table → Steam lookup allowed;
  - cache persists to `<dir>/steam-icons.json` and a new instance reuses it; missing entries expire after 1 h (`now` stub).
- [ ] **Step 2:** `pnpm vitest run test/gameIcon.test.ts` → FAIL.
- [ ] **Step 3:** Implement; serialize steamcmd lookups with a promise chain; only accept a `clienticon` matching `/^[0-9a-f]{40}$/`.
- [ ] **Step 4:** PASS; typecheck clean.
- [ ] **Step 5:** `git commit -m "feat(server): /game-icon redirects to the Steam or Discord icon"`

### Task 4: Desktop — the Discord table (load, refresh, match)

**Files:**
- Create: `desktop/src-tauri/src/games/discord.rs`, `desktop/src-tauri/src/games/detectable.json.gz`, `server/scripts/bundle-detectable.ts`
- Modify: `desktop/src-tauri/src/games/mod.rs` (`pub mod discord;`), `desktop/src-tauri/Cargo.toml` (`flate2`), `server/package.json` (script `"bundle-detectable": "tsx scripts/bundle-detectable.ts"`)
- Test: inside `discord.rs`

**Interfaces:**
- Consumes: slim JSON shape (Task 1).
- Produces:
  - `pub struct DiscordGame { pub name: String, pub steam_app_id: Option<u32> }`
  - `pub struct Table` with `pub fn parse(json: &[u8]) -> Option<Table>` and `pub fn match_path(&self, path: &str) -> Option<&DiscordGame>`
  - `pub fn init(data_dir: &Path)` (saved `<data_dir>/detectable.json` if it parses, else bundled), `pub fn current() -> Arc<Table>`, `pub fn version() -> Option<String>`
  - `pub async fn refresh(data_dir: &Path, server: &str) -> Result<bool>` (true when a new list was installed)

- [ ] **Step 1: Bundled copy.** `server/scripts/bundle-detectable.ts` fetches Discord's list, runs `slimDetectable`, writes gzip to `desktop/src-tauri/src/games/detectable.json.gz` and its version to `detectable.version` next to it. Run `pnpm --filter @klipt/server bundle-detectable`; expect a ~0.6 MB file.
- [ ] **Step 2: Failing tests:**

```rust
fn t() -> Table { Table::parse(br#"[{"n":"CS2","d":"1","i":null,"s":730,"x":["win64/cs2.exe"]},
  {"n":"ETS2","d":"2","i":null,"s":227300,"x":["eurotrucks2.exe"]}]"#).unwrap() }
#[test] fn suffix_needs_the_folder() {
    assert_eq!(t().match_path(r"C:\Games\CS2\game\bin\WIN64\cs2.exe").unwrap().steam_app_id, Some(730));
    assert!(t().match_path(r"C:\Games\cs2.exe").is_none());
}
#[test] fn bare_name_matches_a_whole_component_only() {
    assert!(t().match_path(r"Z:\home\a\Games\ETS2\eurotrucks2.exe").is_some());
    assert!(t().match_path("/x/foo-eurotrucks2.exe").is_none());
}
#[test] fn bad_saved_file_falls_back_to_bundled() { /* write "{oops" as detectable.json, init → current() non-empty */ }
#[test] fn bundled_copy_parses_and_knows_cs2() { /* Table from include_bytes!("detectable.json.gz") matches "…/win64/cs2.exe" */ }
```

- [ ] **Step 3:** `cd desktop/src-tauri && cargo test games::discord` → FAIL.
- [ ] **Step 4:** Implement. Normalize a path by lower-casing and turning `\` into `/`. Index by the last component, so a lookup is a hash get plus a few `ends_with("/" + pattern)` checks. A pattern equal to the whole path also matches. Hold the table as `static TABLE: RwLock<Arc<Table>>`. `refresh` does a plain reqwest GET of `<server>/api/games/detectable` with `If-None-Match: "<version>"` and a 30 s timeout. On 200 it parses, writes `detectable.json` and `detectable.version` atomically, then swaps the table. On 304 or an error it changes nothing.
- [ ] **Step 5:** PASS.
- [ ] **Step 6:** `git commit -m "feat(desktop): Discord game list — bundled copy, saved copy, matching"`

### Task 5: Desktop — use the list in detection (Windows + Linux) and keep it fresh

**Files:**
- Modify: `desktop/src-tauri/src/games/mod.rs` (`identify_exe_path` order; Linux `detect_platform`/`running_platform`), `desktop/src-tauri/src/games/proc_linux.rs` (new `find_listed_game`), `desktop/src-tauri/src/lib.rs` (call `games::discord::init(&data_dir)` in setup; spawn the refresh loop: at launch, then every 6 h; server = logged-in `auth.server_url`, else `commands::default_server()`)
- Test: `games/mod.rs`, `games/proc_linux.rs`

**Interfaces:**
- Consumes: Task 4.
- Produces: `proc_linux::find_listed_game(table: &Table) -> Option<(String /*exe*/, DiscordGame)>`; `identify_exe_path` keeps its signature.

- [ ] **Step 1: Failing tests** (install a test table through a `#[cfg(test)] discord::set_for_test(Table)` helper):
  - `mappings::set(dir, "cs2.exe", "Mine")` → `identify_exe_path(r"C:\g\win64\cs2.exe", &[], dir)` = "Mine" (mappings now beat known + list);
  - `r"C:\Riot\VALORANT-Win64-Shipping.exe"` still yields "Valorant" (known beats the list's "VALORANT");
  - a list match whose `s` is in `manifests` takes the manifest's name; otherwise the list's name and `steam_app_id = s`;
  - a list entry with `s = 3419430` (Bongo Cat) → None;
  - Linux: `listed_exe(argv0 = r"Z:\home\a\Games\ETS2\eurotrucks2.exe", exe_link = Some("/usr/bin/wine64-preloader"))` returns the Windows path; a wrapper-only process returns None.
- [ ] **Step 2:** `cargo test games::` → FAIL.
- [ ] **Step 3:** Implement. Linux: `detect_platform` falls back to `find_listed_game` when there's no Steam game, and `running_platform` = Steam scan `||` listed scan. The listed scan skips our own process tree. It tries argv0 when it ends in `.exe` and isn't under `\windows\`, otherwise `/proc/<pid>/exe`. Wrapper names are excluded. The biggest resident match wins.
- [ ] **Step 4:** PASS; `cargo build` clean (Windows via CI).
- [ ] **Step 5:** `git commit -m "feat(desktop): detect games from Discord's list on Windows and Linux"`

### Task 6: Desktop UI — icons on chips and cards

**Files:**
- Create: `desktop/src/lib/gameIcon.ts`, `desktop/src/components/GameIcon.svelte`
- Modify: `desktop/src/lib/me.svelte.ts` (add `server: string | null`, set from `account.serverUrl`), `desktop/src/App.svelte:94`, `desktop/src/components/GameFilter.svelte`, `desktop/src/components/FeedCard.svelte`, `desktop/src/components/ClipCard.svelte:307-309`, `desktop/src/components/OnlineClipCard.svelte:154-156`, `desktop/CHANGELOG.md` (`## Next` → `### New`: "Klipt recognises thousands more games (Discord's game list), also outside Steam on Linux." and "Games show their icon in filters and on clips.")
- Test: `desktop/src/lib/gameIcon.test.ts`

**Interfaces:**
- Produces: `gameIconUrl(server: string | null, name: string | null, steamAppId: number | null): string | null`. It returns null when `server` or `name` is missing, and otherwise ``${server}/game-icon?steam=<id>&name=<encoded>``, leaving out `steam` when it's null. `GameIcon.svelte` props: `{ name, steamAppId, size: string, onfail?: () => void }`. It renders a round `<img>` (`object-fit: cover`) and on error renders nothing and calls `onfail`.

- [ ] **Step 1: Failing test** for `gameIconUrl`: `(null, "CS2", 730)` → null; `("https://k.x", "Tom & Jerry®", null)` → `https://k.x/game-icon?name=Tom+%26+Jerry%C2%AE`; with id → `steam=730&name=…`.
- [ ] **Step 2:** `cd desktop && pnpm vitest run src/lib/gameIcon.test.ts` → FAIL.
- [ ] **Step 3:** Implement the helper and component, then wire them in:
  - **GameFilter** (chips and "+N more" rows): an icon 1.5rem round in place of the dot. The dot returns on failure, tracked per game name.
  - **FeedCard**, option J: remove `.game-tag` from the thumbnail. When the clip has a game, the lead spot is a 38px `GameIcon` with the owner's `Avatar` at 20px as a bottom-right badge, with a 2.5px ring in the card background colour and no frame. The meta line becomes `owner · game`. If there's no game or the icon fails, show today's 32px avatar alone. Clicks and `use:userHover` stay as they are today.
  - **ClipCard / OnlineClipCard**: a 1rem `GameIcon` in place of `.game-dot`, with the dot on failure.
- [ ] **Step 4:** `pnpm vitest run` and `pnpm check` (svelte-check) clean.
- [ ] **Step 5:** `git commit -m "feat(desktop): game icons on filters and clip cards"`

### Task 7: Website — icons on chips and cards

**Files:**
- Modify: `server/src/web/components.tsx` (`GameFilter` chip: `<img class="chip-icon" src={gameIconPath(g)} …>` in place of `chip-art`; `ClipCard`: J layout), `server/public/app.css` (`.chip-icon` 22px round; `.card-lead` 38px icon + `.card-lead .avatar` 20px badge with `box-shadow: 0 0 0 2.5px var(--bg)`; drop `.chip-art`), `server/public/app.js` (on `img.chip-icon`/`img.lead-icon` error, swap in the fallback: remove the icon so the CSS shows the plain avatar)
- Test: `server/test/webComponents.test.ts` (create if absent)

**Interfaces:**
- Produces: `gameIconPath(g: { gameName: string; steamAppId: number | null }): string` → `/game-icon?steam=…&name=…` (same encoding as Task 6).

- [ ] **Step 1: Failing tests:** chips render `/game-icon?steam=730&name=Counter-Strike+2`; a card with a game renders the lead icon plus an avatar badge, and the meta reads `<owner> · <game>`; a card without a game renders only the avatar.
- [ ] **Step 2:** `cd server && pnpm vitest run test/webComponents.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Full `pnpm test` in `server` and `desktop`, plus `cargo test` in `desktop/src-tauri` → all PASS.
- [ ] **Step 5:** `git commit -m "feat(web): game icons on chips and clip cards"`
