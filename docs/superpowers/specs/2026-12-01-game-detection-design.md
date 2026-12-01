# Game detection from Discord's list + game icons — design

Date: 2026-12-01. Status: approved by the owner ("just add detection that you think is missing").

## Why

Detection only knows Steam games (Linux: only Steam games, via `SteamAppId` in a process's
environment; Windows: Steam install path) plus 10 hand-listed exes and manual mappings. Clips of
anything else come out untagged, and "record only while a game runs" never starts for them. Game
chips show no art in the app and only a cropped Steam header on the website.

Discord publishes the exe → game list its own game detection uses
(`https://discord.com/api/v9/applications/detectable`): 25.5k games, 10.5k with executables,
20k with their Steam app id, nearly all with an icon.

## Goals

- Any game in Discord's list is detected on Windows and on Linux (Wine/Proton processes started
  outside Steam, e.g. Lutris/Heroic), for clip tagging and for "record only while a game runs".
- The list stays fresh without app releases: the server pulls it, the app asks the server.
- Game chips (app: My clips, Feed, Profile; website: same chips) show a round game icon:
  Steam app icon first, Discord icon as fallback, today's coloured dot when there's neither.
- Clip cards show the game icon too (owner picked demo option J, 2026-12-01): see "Clip cards".

## Non-goals

- Big game art (headers/covers). Nothing uses it today and no option looked good (owner,
  2026-12-01). The website's 54×26 header strip on chips is replaced by the round icon.
- Native Linux games outside Steam (Discord lists only 8 Linux exes): manual mappings stay the way.

## Anti-goals

- Renaming games on existing clips (would split the chips): "Valorant" must stay "Valorant".
- Sending the user's running processes to the server.
- Background tools counted as games (Bongo Cat, Wallpaper Engine, Lossless Scaling are in
  Discord's list too).
- Breaking older desktop apps (new endpoints only).

## Approaches considered

1. **Server pulls, app downloads a slim copy and matches locally** — chosen (owner's call). Works
   offline, nothing about local processes leaves the PC.
2. App sends process names to the server for matching — rejected: no detection offline, leaks
   running programs every few seconds.
3. Bundle the list into each release only — rejected: stale between releases.

Icons: Discord icon everywhere / Steam icon everywhere / Steam first with Discord fallback. Owner
picked **Steam icon first, Discord fallback, fully round** (demo option A + C).

## Design

### Server: the list

- Every 6 h (and at start), GET Discord's list with `If-None-Match`/`If-Modified-Since` from the
  last pull. On 200: build the slim list, store it and its version in `<DATA_DIR>/games/`
  (survives restarts; served from disk/memory). On 304 or any error: keep the current one.
  User-Agent is a generic client name (no personal details).
- Slim entry: `{ n: name, d: discordId, i: iconHash|null, s: steamAppId|null, x: [exe patterns] }`.
  Only entries with at least one usable exe pattern (non-launcher, not `>`-prefixed; lower-cased,
  `\` → `/`). ~1.9 MB JSON, ~630 KB gzipped.
- Version = hash of the slim JSON (so an unchanged list after Discord's own re-publish keeps
  its version).
- `GET /api/games/detectable` — public (no login: detection must update while logged out; the
  data is public). Responds with `ETag: "<version>"`, gzip; `If-None-Match` matching → 304.
  503 before the first successful pull when no stored copy exists.

### Server: icons

- `GET /game-icon?steam=<appId>&name=<game name>` → 302 to an image on Steam's or Discord's CDN,
  404 when there's none (the client shows the dot).
  - Steam icon: `clienticon` hash from `https://api.steamcmd.net/v1/info/<appId>`, image
    `https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/<appId>/<hash>.ico`
    (contains up to 256×256; verified for 730, 1422450, 1867240, 227300, 252950, 2357570;
    WebKitGTK `<img>` decodes it at 256×256 — checked 2026-12-01; WebView2/Chromium also does).
  - Discord icon: by Steam id, else by case-insensitive name, in the slim list →
    `https://cdn.discordapp.com/app-icons/<discordId>/<iconHash>.png?size=64`.
- Public (the app's `<img>` can't send a bearer token), but only answers for Steam ids / names
  that exist in the slim list or in the clips table, so strangers can't make the server query
  arbitrary ids. Resolved Steam icon hashes are cached (memory + `<DATA_DIR>/games/steam-icons.json`;
  found: 7 days, missing/error: 1 h); steamcmd.net lookups are serialized (one at a time).
  steamcmd.net down → Discord icon.
- `/steam-art/:appId` stays (older app versions don't use it, but old cached website pages may).

### App: keeping the list

- A copy of the slim list ships inside the app (generated at build time by a script that pulls
  from the live Klipt server or Discord directly; committed file, compressed). The app's saved copy
  lives at `<app data>/detectable.json` + its version.
- At launch and every 6 h: `GET <server>/api/games/detectable` with `If-None-Match: <version>`.
  200 → write atomically, swap the in-memory table. Errors are logged and ignored.
- Lookup table built once per load: key = last path component (exe file name) → list of
  `(pattern, entry)`, so matching a process is a hash lookup plus a few suffix checks.

### App: matching

`identify_exe_path` order becomes:

1. Steam install path → manifest (unchanged; idle apps → None).
2. **Manual mappings** (moved up: the user's own choice wins over any list).
3. `known_games.json` (unchanged, keeps existing names).
4. **Discord list**: the full process path (lower-case, `/` separators) matches an entry's pattern
   when it equals it or ends with `/` + pattern. Name: if the entry has a Steam id that is in the
   local Steam manifests, the manifest name (matches clips tagged by Steam detection); else
   Discord's name. `steam_app_id` = the entry's Steam id. Entries whose Steam id is an idle app
   → None.

Linux:

- `detect_platform`: Steam scan as today. If no Steam game, scan processes (skipping our own
  tree) for a Discord-list match using the Windows path in argv0 (`Z:\…\Game.exe` under Wine)
  or the `/proc/<pid>/exe` path; biggest resident match wins (same rule as the Steam scan).
- `running_platform`: Steam scan, then the same Discord scan.
- One `/proc` pass collects what both scans need, so the extra cost is a cmdline read per process.

Windows: `identify_exe_path` already gets full image paths (foreground for tagging, all processes
for "game running") — only the new step 4.

### Website + app chips

- Chip shows `<img src="<server>/game-icon?steam=…&name=…">`, 1.5rem, round (`border-radius: 50%`,
  `object-fit: cover`), in place of the dot; on load error the dot comes back. Same in the
  "+N more" menu rows.
- App: GameFilter.svelte (all three screens use it). Website: components.tsx chip, replacing
  `chip-art`.

### Clip cards

- **Feed cards** (app `FeedCard.svelte`, used by Feed and Profile) and **website cards**
  (`components.tsx` `ClipCard`), owner's choice J: the game tag on the thumbnail goes away; the
  avatar spot becomes a 38px round game icon with the owner's avatar as a 20px round badge on its
  bottom-right corner (2.5px ring in the card background; no avatar frame at that size). The meta
  line reads `<owner> · <game>`. Clicking the icon/badge opens the owner's profile, as the avatar
  does today; the hover card stays on the owner's name and badge. A clip with no game, or whose
  icon fails to load, shows today's 32px avatar alone.
- **My clips cards** (`ClipCard.svelte`, `OnlineClipCard.svelte`, no avatar — your own clips):
  the coloured dot before the game name becomes a 1rem round game icon; dot on load error.

## Constraints

- Old desktop apps: unaffected (new endpoints only). New app with an old server: list endpoint 404
  → bundled copy; icon 404 → dots.
- Web/app parity: chips change on both.
- Windows code can't be compiled locally — CI.

## Left to the builder

- Exact refresh jitter, file layout under `<DATA_DIR>/games/`, compression of the bundled copy
  (gzip via `flate2` is fine), how the in-memory table is shared (e.g. `RwLock<Arc<Table>>`).
- Whether the Linux Discord scan reuses `game_exe`'s wrapper list (it should skip wrappers).
- Tests: matching (suffix vs bare name, `>`/launcher skipped, idle Steam ids, manual mapping beats
  list, manifest name preferred), server refresh (304 keeps version, error keeps copy, version
  stable for identical content), `/api/games/detectable` 304, `/game-icon` refuses unknown ids.
