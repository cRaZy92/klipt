# Meme Effects Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An Effects lane in the desktop editor that places meme effects from a pack the admin uploads to the server: effects that play on top, freeze the frame or replace it. They're kept in exports, uploads, GIFs, parts and Combine.

**Architecture:** The pack is a zip (`effects.json` + files) made by a repo script from files that are never committed. The server stores one pack and serves it to logged-in users. The desktop downloads it on request into its data folder and serves its files to the web view through `MediaServer`. Each clip stores `effects: [{effectId, atMs}]` plus `effectsVolume`. The preview models freeze and replace as **inserts**: gaps in the play schedule where the clip is paused. The export becomes a segment list in `cut_args`.

**Tech Stack:** Tauri 2 (Rust) + Svelte 5 desktop, Fastify + Drizzle server, ffmpeg (libvpx-vp9 for alpha), vitest, cargo test.

**Spec:** `docs/superpowers/specs/2026-12-15-meme-effects-design.md`

## Global Constraints

- No copyrighted effect file is ever committed or bundled. `effects-src/`, `effects-pack.zip` and `*.effects.zip` go in `.gitignore` in Task 2.
- Every new user-facing string goes in `desktop/src/locales/en.json` **and** `sk.json`. Slovak uses tykanie. Server web pages follow the existing EN/SK pattern of `server/src/web`.
- Web/app parity: the admin upload and remove for the pack exist on the website admin page **and** in the app's Admin view.
- Old client compat: the server only adds endpoints. The new desktop treats `404` from `/api/effects` as "no pack".
- Dialogs stay minimal, with no extra help text.
- Pack cap: **1 GiB** (`MAX_PACK_BYTES = 1024 ** 3`). The server never buffers the pack in memory.
- Any effect forces a re-encode. Overlays are decoded with `-c:v libvpx-vp9` placed before their `-i`.
- An effect ends when its insert ends; there is no music carry-over.
- Stop only processes you started, by PID. Never pattern-kill.

## Review Focus

1. **A clip whose effect isn't in the pack** (an old pack, the pack removed, or never downloaded). The editor shows "Effect missing", and preview and export skip it without erroring. Tests in Tasks 7 and 9.
2. **A freeze at the very first kept frame or the last one, or right after a removed part.** The frozen frame must be the last frame shown before the pin, never a frame from a removed part. Tests in Tasks 7 and 9.
3. **Subtitles after an insert.** They shift by the inserted time in the export and in the preview. Tests in Tasks 7 and 9.
4. **A malicious or broken pack zip** (`../` paths, a missing file, a bad manifest, oversized). It's rejected with `400` and the old pack is kept. Test in Task 3.
5. **The pack changes while a friend's app has the old one.** The new pack downloads in the background, and the old folder is deleted only after the new one is fully unpacked. Test in Task 5.

---

### Task 1: Check transparent WebM in WebKitGTK and ffmpeg's libvpx

This task decides the overlay format for every later task.

**Files:**
- Create: `desktop/src-tauri/src/ffmpeg.rs` test `bundled_ffmpeg_decodes_vp9_alpha` (in the existing `tests` module)
- Modify: `docs/superpowers/specs/2026-12-15-meme-effects-design.md` (record the result under Approaches)

**Interfaces:**
- Produces: `OVERLAY_FORMAT` decision: `"webm-alpha"` (the expected result) or `"frames"` (fallback 2).

- [ ] **Step 1: Write a test that makes a 1 s VP9-alpha WebM with ffmpeg and decodes it with libvpx.** Make it from `color=c=red@0.5:s=64x64,format=yuva420p`, encoded with `-c:v libvpx-vp9 -pix_fmt yuva420p`. Decode one frame back to PNG with `-c:v libvpx-vp9` before `-i`, and assert that the PNG's alpha at (32,32) is about 128 (±10).
- [ ] **Step 2: Run it.** `cd desktop/src-tauri && cargo test bundled_ffmpeg_decodes_vp9_alpha`. Expected: PASS on Linux. Windows CI runs the same test against the BtbN GPL build.
- [ ] **Step 3: Check WebKitGTK in the scratchpad.** Use a python `gi` WebKit2 page that shows the WebM from Step 1 in a `<video>` over a green `<div>`, and take a screenshot. PASS means the green shows through. Delete the script afterwards; it is not committed.
- [ ] **Step 4: Record the result** in the spec's Approaches section ("Checked 2026-12-15: …"). If WebKitGTK fails, every later "overlay `<video>`" becomes a canvas drawing frames from `overlay/NNNN.webp`, and the pack builder writes frames instead of a WebM. Tell the owner before going on.
- [ ] **Step 5: Commit** the test and the spec note: `test(desktop): ffmpeg decodes VP9 alpha for effect overlays`.

### Task 2: Pack manifest (shared) and pack builder script

**Files:**
- Create: `packages/shared/src/effects.ts` (export from the package index)
- Test: `packages/shared/src/effects.test.ts` (or wherever shared's tests live; follow the package)
- Create: `scripts/effects-pack.mjs`
- Modify: `.gitignore`, root `package.json` (`"effects-pack": "node scripts/effects-pack.mjs"`, devDependency `yazl`)

**Interfaces:**
- Produces, in `@klipt/shared`:
  ```ts
  export type EffectClipMode = 'play' | 'freeze' | 'replace';
  export type EffectTint = 'sepia';
  export interface EffectDef {
    id: string;          // /^[a-z0-9][a-z0-9-]{0,39}$/
    name: string;        // 1–60 chars
    clip: EffectClipMode;
    durationMs: number;  // integer 100–30000
    thumb: string;       // file in the zip
    overlay?: string;    // VP9-alpha WebM, full frame
    video?: string;      // MP4 (H.264 + AAC), required for 'replace', not allowed otherwise
    sound?: string;      // .m4a / .opus
    tint?: EffectTint;   // 'freeze' only
  }
  export interface EffectsManifest { version: 1; effects: EffectDef[] }
  export const MAX_EFFECTS = 200;
  export const EFFECT_FILE = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
  /** The manifest, or a one-line reason it is wrong. Doesn't check that files exist. */
  export function checkManifest(json: unknown): EffectsManifest | string;
  ```

- [ ] **Step 1: Failing tests for `checkManifest`.**
  - A valid three-effect manifest (one each of play, freeze with `tint:'sepia'`, replace) is returned unchanged.
  - These return a string: duplicate ids; `version: 2`; `replace` without `video`; `play` with `video`; `tint` on `play`; `play` with neither `overlay` nor `sound`; a file `../x.webm`; a file `a/b/c.webm`; `durationMs: 50`; 201 effects.
- [ ] **Step 2: Run.** `pnpm --filter @klipt/shared test`. Expected: FAIL (no module).
- [ ] **Step 3: Implement `checkManifest`** by hand, without zod (shared has no deps).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Write `scripts/effects-pack.mjs <srcDir> <out.zip>`.**
  - Input is `<srcDir>/effects.src.json`, which is `{ effects: [...] }` in `EffectDef` shape plus source fields: `src` (a file), `start`/`end` seconds (optional), `greenScreen: true|false`, `similarity` (default 0.3).
  - For each effect, ffmpeg writes `<id>/overlay.webm` (with `chromakey=0x00FF00:<similarity>:0.1,format=yuva420p`, `-c:v libvpx-vp9 -pix_fmt yuva420p -b:v 0 -crf 32`, at most 1080 high), `<id>/video.mp4` (H.264 CRF 20 + AAC), `<id>/sound.m4a` (AAC 160k) and `<id>/thumb.webp` (320 wide, frame at 40%).
  - Sound and video audio go through `loudnorm=I=-16:TP=-1.5:LRA=11`.
  - `durationMs` is read from the output with ffprobe.
  - The script writes `effects.json`, checks it with `checkManifest`, and zips everything stored without compression (`yazl`, `compress: false`).
- [ ] **Step 6: Smoke-run the script on a lavfi-made source** (a green `color` background with `testsrc` boxes). Unzip it, and the manifest checks clean.
- [ ] **Step 7: Commit:** `feat: effects pack manifest and pack builder script`.

### Task 3: Server stores and serves the pack

**Files:**
- Create: `server/src/effects/routes.ts`, `server/src/effects/pack.ts`
- Modify: `server/src/app.ts` (register), `server/package.json` (dependency `yauzl` + `@types/yauzl`)
- Test: `server/test/effects.test.ts`

**Interfaces:**
- Consumes: `checkManifest`, `MAX_EFFECTS` from `@klipt/shared`.
- Produces (HTTP):
  - `PUT /api/admin/effects-pack`: admin only, body `application/zip` streamed to `<DATA_DIR>/effects/.upload-<rand>.zip`. Returns `200 PackInfo`, `400 {error:'invalid_pack', message}`, `413 {error:'pack_too_big'}` or `507 disk_full`.
  - `DELETE /api/admin/effects-pack`: admin only, `204`.
  - `GET /api/effects`: `requireUser`. Returns `200 PackInfo` or `204`.
  - `GET /api/effects/pack.zip`: `requireUser`. `sendFile` with Range, `cache-control: private, max-age=0`.
  - `PackInfo = { hash: string /*sha256 hex*/, size: number, count: number, uploadedAt: string, effects: { id: string; name: string }[] }`, added to `@klipt/shared`.
- In `pack.ts`: `readPackInfo(dataDir): Promise<PackInfo | null>` reads `effects/pack.json`. `installPack(dataDir, tmpZip): Promise<PackInfo>` validates, then renames into place: `pack.zip`, then `pack.json`, both via temp + rename.

- [ ] **Step 1: Failing tests** (build test zips in the test with `yazl`):
  - an admin uploads a valid pack, then `GET /api/effects` returns `count` 3, the right hash and names
  - `GET /api/effects/pack.zip` with `Range: bytes=0-9` returns `206` and 10 bytes
  - a non-admin `PUT` returns `403`, and a logged-out `GET /api/effects` returns `401`
  - no pack returns `204`
  - `DELETE` then returns `204` from `GET /api/effects`, and the files are gone
  - Rejected with `400` while the previous pack stays served: an entry `../evil`, a manifest naming a missing file, `checkManifest` failing, not a zip
  - a body over the cap returns `413`: test with the cap injected through `app.config` or a module constant override, e.g. 1 MiB, not by sending 1 GiB
- [ ] **Step 2: Run.** `pnpm --filter @klipt/server test effects`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use a content-type parser for `application/zip` that hands the raw stream through, piped to disk with a byte counter that aborts past `MAX_PACK_BYTES`. Check the whole zip with `yauzl` (every entry name matches `EFFECT_FILE` or is `effects.json`, and every manifest file is present). Hash while streaming. Call `app.disk.roomFor` before writing.
- [ ] **Step 4: Run.** Expected: PASS. Then run the whole server suite: `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(server): admin effects pack upload and download`.

### Task 4: Website admin panel for the pack

**Files:**
- Modify: `server/src/web/pages/admin.tsx` (an "Effects pack" panel next to the GIFs panel), the web client script that `admin.tsx` uses (the same file that reloads `/admin/transcodes`), the server's EN/SK web strings
- Test: `server/test/web.test.ts` (or `admin.test.ts`, whichever renders the admin page)

**Interfaces:**
- Consumes: `readPackInfo`, the endpoints from Task 3.

- [ ] **Step 1: Failing test.** The admin page shows "No effects pack" without a pack. With a pack it shows "3 effects · <size> · <date>" plus Upload and Remove buttons.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** A file input (`accept=".zip"`) sends `XMLHttpRequest PUT /api/admin/effects-pack` with upload progress in the panel, then reloads. Remove sends `DELETE`. A refusal shows the server's `message`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat(web): effects pack on the admin page`.

### Task 5: Desktop: get, keep and serve the pack (Rust)

**Files:**
- Create: `desktop/src-tauri/src/effects.rs`
- Modify: `desktop/src-tauri/Cargo.toml` (`zip`, default features off, `deflate` feature on), `lib.rs` (module + commands), `media_server.rs` only if `url_for` can't serve these paths as they are
- Test: inside `effects.rs`

**Interfaces:**
- Produces (Rust):
  ```rust
  pub struct LocalPack { pub hash: String, pub dir: PathBuf, pub manifest: EffectsManifest }
  pub fn local_pack(data_dir: &Path) -> Option<LocalPack>        // newest complete effects/<hash>/ with a valid effects.json
  pub fn unpack(zip: &Path, dest_root: &Path, hash: &str) -> Result<LocalPack> // to <hash>.tmp, then rename; then removes other <hash> dirs
  pub fn resolve(pack: &LocalPack, id: &str) -> Option<ResolvedEffect>
  pub struct ResolvedEffect { pub def: EffectDef, pub overlay: Option<PathBuf>, pub video: Option<PathBuf>, pub sound: Option<PathBuf> }
  ```
  `EffectsManifest` and `EffectDef` are Rust mirrors of the shared types (serde camelCase), with a `check()` that has the same rules as `checkManifest`.
- Produces (commands, also wrapped in `desktop/src/lib/api.ts`):
  - `effects_status() -> { server: PackInfo | null, local: { hash, effects: (EffectDef & { thumbUrl })[] } | null, downloading: bool }`. On a `404` or `204` from the server, `server` is null.
  - `download_effects_pack()`: a Jobs entry with progress, like `download_all_clips`. Downloads to `effects/<hash>.zip.part`, then `unpack`, then deletes the zip.
  - `remove_effects_pack()`: deletes `effects/`.
  - `effect_urls(id) -> { overlay?, video?, sound? }`: media-server URLs.
  - `admin_upload_effects_pack(path)`: streams the file with `PUT`, with job progress.
  - `admin_remove_effects_pack()`
- Auto-update: `effects_status` starts `download_effects_pack` in the background when `local` exists and `local.hash != server.hash`, unless a download is already running.

- [ ] **Step 1: Failing tests.**
  - `unpack` of a valid zip yields a `LocalPack` whose `resolve("boom")` has a `sound` path that exists
  - `unpack` of a zip with `../x` fails and leaves no `<hash>` dir
  - after a second `unpack` with a new hash, only the new dir remains, and `local_pack` returns it
  - an interrupted unpack (a `<hash>.tmp` left behind) is ignored by `local_pack`
  - `check()` rejects `replace` without `video`
- [ ] **Step 2: Run.** `cargo test effects::`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit:** `feat(desktop): download and keep the effects pack`.

### Task 6: App admin view and Settings for the pack

**Files:**
- Modify: `desktop/src/views/Admin.svelte` (an "Effects pack" section with the same contents as the website), `desktop/src/views/Settings.svelte` ("Remove downloaded effects" with the size, shown only when a pack is downloaded), `en.json`, `sk.json`

**Interfaces:**
- Consumes: `api.effectsStatus`, `api.adminUploadEffectsPack`, `api.adminRemoveEffectsPack`, `api.removeEffectsPack` (Task 5).

- [ ] **Step 1: Implement.** Admin uses a file picker for `.zip` (the existing Tauri dialog plugin), shows progress in Jobs, then shows "N effects · size · date". Settings has a Remove button that brings back the editor's "Download" state.
- [ ] **Step 2: Verify.** `pnpm --filter desktop check` (svelte-check) and `pnpm --filter desktop test`. Expected: 0 errors, PASS.
- [ ] **Step 3: Commit:** `feat(desktop): effects pack in Admin and Settings`.

### Task 7: Effects on the clip, time mapping (pure logic, TS + Rust)

**Files:**
- Create: `desktop/src/lib/effects.ts`, `desktop/src/lib/effects.test.ts`
- Modify: `desktop/src/lib/playSchedule.ts` (+ tests), `desktop/src/lib/editorLayout.ts` (`usesAdvanced` counts `effects`)
- Modify (Rust): `library/mod.rs` (`EffectUse`, `Clip.effects`, `Clip.effects_volume`), `library/db.rs` (migration: `effects TEXT NOT NULL DEFAULT '[]'`, `effects_volume REAL NOT NULL DEFAULT 1`; `set_effects`; `validate_effects`; the `usesAdvanced` SQL list gets `("effect", "effects <> '[]'")`), `commands.rs` (`edit_from` and `save_edit` take `effects`, `effects_volume`)

**Interfaces:**
- Produces (Rust): `pub struct EffectUse { pub effect_id: String, pub at_ms: u64 }` (serde camelCase). `validate_effects(uses, duration_ms)` requires at most 200 uses, sorted by `at_ms`, each `< duration_ms`, and ids matching the id regex. It **doesn't** check the pack.
- Produces (TS, `effects.ts`):
  ```ts
  export interface EffectUse { effectId: string; atMs: number }
  /** A freeze or replace effect that adds time: at file time atMs, for durationMs. */
  export interface Insert { atMs: number; durationMs: number }
  export function addEffectAt(uses: EffectUse[], effectId: string, atMs: number, kept: TrimRange[]): EffectUse[] | null // null inside a removed part or outside the trim
  export function moveEffect(uses: EffectUse[], i: number, atMs: number, kept: TrimRange[]): EffectUse[]               // clamps to the nearest kept time
  export function insertsOf(uses: EffectUse[], pack: Map<string, EffectDef>, kept: TrimRange[]): Insert[]           // skips missing effects and those outside kept
  export function outputMs(fileMs: number, kept: TrimRange[], inserts: Insert[]): number   // export time, counting inserts at or before fileMs
  export function outputLength(kept: TrimRange[], inserts: Insert[]): number
  ```
- Changes `playSchedule.ts`: `schedule(fromMs, kept, inserts: Insert[] = [])`. An insert at `atMs` inside a kept part splits it there and pushes the following segments' `at` later by `durationMs/1000`. New: `insertAt(elapsedS, segments, inserts): Insert | null` (the insert being played). `clipMsAt` during an insert returns `insert.atMs`.

- [ ] **Step 1: Failing TS tests.**
  - `outputMs(5000, [{start:0,end:10000}], [{atMs:3000,durationMs:2000}]) === 7000`
  - `outputLength` of that is `12000`
  - an insert at exactly `kept[0].start` counts for `outputMs(kept[0].start)`
  - `addEffectAt` inside a removed part returns `null`
  - `insertsOf` skips an id missing from the pack
  - `schedule(0, [{start:0,end:10000}], [{atMs:3000,durationMs:2000}])` gives segments `[{at:0,from:0,to:3000},{at:5,from:3000,to:10000}]`
  - `clipMsAt(4, …)` is `3000`, and `insertAt(4, …)` is that insert
  - `usesAdvanced({effects:[{effectId:'boom',atMs:0}]})` is true
- [ ] **Step 2: Failing Rust tests.**
  - `effects_round_trip`: `set_effects` then `get` returns them
  - `validate_effects` rejects unsorted uses and `at_ms >= duration`
- [ ] **Step 3: Run.** `pnpm --filter desktop test effects playSchedule editorLayout` and `cargo test effects`. Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run both.** Expected: PASS, including the existing `playSchedule` tests unchanged.
- [ ] **Step 6: Commit:** `feat(desktop): effects stored on clips, time with inserts`.

### Task 8: Export graph with effects (Rust)

**Files:**
- Modify: `desktop/src-tauri/src/export.rs`, `subtitles.rs` (`events` takes inserts), `commands.rs` (resolve effects from `local_pack` before exporting, uploading, making a GIF, making parts and combining)
- Test: `export.rs` tests

**Interfaces:**
- Consumes: `ResolvedEffect`, `resolve` (Task 5), `EffectUse` (Task 7).
- Produces: `Edit` gains
  ```rust
  pub effects: Vec<PlacedEffect>,   // sorted by at_ms; missing ones already dropped by the caller
  pub effects_volume: f32,          // 0..=2, default 1
  pub struct PlacedEffect { pub at_ms: u64, pub effect: ResolvedEffect }
  ```
  `pub fn inserts(edit: &Edit) -> Vec<(u64 /*at_ms*/, u64 /*duration_ms*/)>` gives the freeze and replace effects inside the kept ranges. `joined_time(ms, kept)` stays, and new `output_time(ms, kept, inserts)` is used by `subtitle_events` and the overlay `enable` times.
- Graph rules (inside `cut_args`; `export_args` sends every edit with effects there, using `kept_ranges(edit, u64::MAX)` and the file read whole):
  - Kept parts are split at each insert's `at_ms`.
  - Freeze segment: from `[vz]` or `[0:v:0]`, one frame, `trim=start=<f>:end=<f+1frame>,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=<d>,trim=duration=<d>`. `<f>` is the last frame before `at`, or `at` itself when `at` is the start of a kept part, so the frame never comes from a removed part or from before the trim. Then the tint (sepia: `colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131`), then the overlay input (`[N:v]` scaled to the clip size, `overlay=shortest=1`). Audio is `[M:a]` (the sound) at `effects_volume`, padded or trimmed to `d` with `apad,atrim=duration=<d>`, or `anullsrc` of length `d`.
  - Replace segment: `[N:v]scale=W:H:force_original_aspect_ratio=decrease,pad=W:H:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=<clip fps>`. Audio is its own audio at `effects_volume`, or silence.
  - Each segment's audio is `aformat=sample_rates=48000:channel_layouts=stereo` so `concat` accepts them.
  - Play effects: after `concat`, `[vcat][Nv]overlay=enable='between(t,<s>,<e>)':eof_action=pass` with the overlay input `-itsoffset <s>`. The sound goes in with `adelay=<s_ms>:all=1` and is mixed into `[aout]` with `amix=normalize=0`.
  - Order after `concat`: play overlays, then blur, then subtitles, then the preset shrink.
  - Inputs: each effect file is one `-i`. Overlays get `-c:v libvpx-vp9` before their `-i`.

- [ ] **Step 1: Failing tests (args).**
  - an edit with one freeze effect at 3000 ms of 2000 ms and a subtitle at 5000–6000 routes through `cut_args`. The graph contains `tpad=stop_mode=clone`, the sepia `colorchannelmixer`, and `-c:v libvpx-vp9 -i <overlay>` before the overlay path. `subtitle_events` puts the subtitle at 7000–8000.
  - a freeze at the start of a kept part right after a removed part (removed 2000–3000, freeze at 3000) takes its frame from `start=3.000`, not from before 3000
  - a play effect gives `adelay=3000:all=1` and `enable='between(t,3.000,`
  - an edit without effects gives exactly the same args as before (compare with one existing test's expected string)
- [ ] **Step 2: Failing test (real render).** Use the ffmpeg fixture clip (`ffmpeg::tests::fixture`) and a tiny pack made in the test with ffmpeg (a 1 s alpha WebM, a 1 s sine m4a). Export with a freeze at 1000 ms for 1000 ms: the output duration is the kept length + 1000 ±50 ms. Export with a play effect: the duration is unchanged.
- [ ] **Step 3: Run.** `cargo test export::`. Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run.** `cargo test`. Expected: PASS (the whole crate: parts, gif and combine tests still pass).
- [ ] **Step 6: Commit:** `feat(desktop): effects in exports and uploads`.

### Task 9: Effects in parts, GIFs and Combine

**Files:**
- Modify: `parts.rs` (`part_edit` keeps effects whose `at_ms` falls in `start..end` and shifts them by `offset_ms`), `commands.rs::make_gif` (the length check uses `outputLength`, i.e. kept + inserts, against `MAX_GIF_MS`), `combine.rs` (no change expected; confirm each part's `Edit` gets its effects resolved)
- Test: `parts.rs` tests, a `commands.rs` or `gif.rs` test of the length rule

- [ ] **Step 1: Failing tests.**
  - `part_edit` with effects at 1000 and 6000 and a part 5000–8000 at offset 5000 keeps one effect at 1000
  - a GIF with 9 s kept + a 2 s freeze is refused as too long
  - a clip whose effect id isn't in the pack still exports, with the effect left out
- [ ] **Step 2: Run, implement, run.** `cargo test parts:: gif::`. Expected: FAIL, then PASS.
- [ ] **Step 3: Commit:** `feat(desktop): effects carry into parts and GIFs`.

### Task 10: Effects lane, picker and download states (UI)

**Files:**
- Create: `desktop/src/components/EffectPicker.svelte` (a grid of thumbnails + names; click = place)
- Modify: `desktop/src/components/TrackLanes.svelte` (an Effects lane under Subtitles, only when `advanced` and the server has a pack), `desktop/src/views/Editor.svelte` (state `effects`, `effectsVolume`, undo via `editState`, save via `saveEdit`, an Effects mixer slider like Voice chat), `desktop/src/lib/api.ts` (`EditInput.effects`, `effectsVolume`), `en.json`, `sk.json`

**Interfaces:**
- Consumes: `effectsStatus`, `downloadEffectsPack`, `effectUrls` (Task 5); `addEffectAt`, `moveEffect`, `outputLength` (Task 7).

Lane behaviour, from the spec:
- `play` effects are blocks as wide as `durationMs`; they can be dragged but not stretched (`blockLayout` for text and remove).
- `freeze` and `replace` effects are pins labelled `+3.2s <name>`.
- An id missing from the pack is a grey block "Effect missing", which can only be removed.
- With no local pack, the lane holds one "Download effects (120 MB)" button, then the progress.
- The clip-length readout uses `outputLength`.

- [ ] **Step 1: Write tests for any new pure helpers** the lane needs (e.g. pin label formatting `+3.2s`) in `effects.test.ts`, then run, implement and run.
- [ ] **Step 2: Implement the lane, the picker and the slider.**
- [ ] **Step 3: Verify.** `pnpm --filter desktop check && pnpm --filter desktop test`. Expected: 0 errors, PASS. Then take screenshots of the lane in all four states (no pack on the server: no lane; not downloaded; downloaded; effect missing) with the scratchpad screenshot harness (a fake Tauri layer + vite + headless Chromium), and look at them.
- [ ] **Step 4: Commit:** `feat(desktop): Effects lane and picker in the editor`.

### Task 11: Preview playback of effects

**Files:**
- Create: `desktop/src/components/EffectPreview.svelte` (an overlay `<video muted>` and a replace `<video muted>`, positioned like `.frame`)
- Modify: `desktop/src/lib/audioEngine.ts` (an `effects` GainNode under master; `setEffectSounds(sounds: { key: string; buffer: AudioBuffer; atOutputMs: number }[])` scheduled in `play`; `setEffectsGain(g)`; `play(fromMs, kept, inserts)` passes inserts to `schedule`), `desktop/src/views/Editor.svelte` (in the `follow()` tick: during `insertAt(...)`, pause and hold the clip `<video>`, show the freeze canvas with `filter: sepia(1)` when tinted, or the replace video; drive the overlay/replace `currentTime` from the audio clock; the time readout uses `outputMs`)
- Test: `audioEngine.test.ts` (with the existing fake context)

**Interfaces:**
- Consumes: `schedule`, `insertAt`, `insertsOf`, `outputMs` (Task 7); `effectUrls` (Task 5).

- [ ] **Step 1: Failing engine tests.**
  - `play(0, [{start:0,end:10000}], [{atMs:3000,durationMs:2000}])` with one effect sound at output 3000 starts that sound's source at `startedAt + 3`
  - the clip track sources start at `startedAt + 0` and `startedAt + 5`
  - `setEffectsGain(0.5)` sets the effects node's gain
- [ ] **Step 2: Run, implement, run.** `pnpm --filter desktop test audioEngine`. Expected: FAIL, then PASS.
- [ ] **Step 3: Implement the preview** in `EffectPreview.svelte` and `Editor.svelte`. Seeking onto a pin shows the effect's first frame.
- [ ] **Step 4: Verify.** `pnpm --filter desktop check && pnpm --filter desktop test`. Run the app (`pnpm tauri dev` in `desktop/`, started in the background; stop it by its PID when done) with a test pack from Task 2's smoke run uploaded to a local server. Check that a freeze pauses, tints and resumes, and that a play overlay is drawn transparent.
- [ ] **Step 5: Commit:** `feat(desktop): preview meme effects in the editor`.

### Task 12: Roadmap and changelog

**Files:**
- Modify: `docs/ROADMAP.md` (editor effects item 2 → **Done**, with a one-line summary), `desktop/CHANGELOG.md` (an Unreleased "New" line in EN, the way the file does it)

- [ ] **Step 1: Edit both files.** Mention that the pack is made by `pnpm effects-pack` and uploaded on the admin page.
- [ ] **Step 2: Commit:** `docs: meme effects done`.
