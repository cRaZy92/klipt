# Input display Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Opt-in recording of keyboard/mouse-button presses while a game is focused, saved with each clip, and a draggable key-cluster display in the editor that's burned into exports and uploads.

**Architecture:** A new core module `src-tauri/src/inputs/` holds the key model, an in-memory ring of press events gated by game focus, and one capture backend per OS (evdev + KWin script on Linux, Raw Input on Windows). On save, the events in the clip's time window go to `<app data>/inputs/<id>.json.gz`. The core computes the display's layout once (`inputs::layout`), and both the editor preview (HTML) and the export (ASS drawings, in the same file as subtitles) draw from it.

**Tech Stack:** Rust (Tauri 2), `evdev` crate (Linux), `windows` crate Raw Input (Windows), `ashpd::zbus` (already present), Svelte 5 + TS, ffmpeg/libass.

**Spec:** `docs/superpowers/specs/2026-12-04-input-display-design.md`

## Global Constraints

- The setting `input_capture` is **off by default**; when off, no capture thread runs and the ring is empty.
- Events are kept only while the focused window belongs to a detected game; on focus loss every held key gets an up event.
- Nothing about inputs reaches the disk except `<app data>/inputs/<clip id>.json.gz` for a saved clip; nothing is sent to the server.
- Ring length: `buffer_seconds + 5` s. Full recordings keep their events in memory from start to stop (my call, replacing the spec's `.part` file: ~1 MB/hour and nothing on disk before a save, which matches the anti-goal better).
- Devices are never grabbed (no `EVIOCGRAB`); no low-level hooks on Windows.
- Display: at most **16 keys** (the most-pressed), US labels by physical position, sizes **S / M / L**, nudge **±10 ms steps, ±500 ms max**, wheel flash **150 ms**, editor key **`K`**.
- `input_display` column JSON `{ "on": bool, "x": f64, "y": f64, "size": "s"|"m"|"l", "offsetMs": i32 }` or NULL; x/y = the display's centre as fractions of the frame, clamped so the whole display stays inside.
- Every new UI string goes in both `src/locales/en.json` and `src/locales/sk.json` (Slovak uses tykanie).
- Never run prettier. Old desktop versions and the server are unaffected (no server change).
- Commit each task on `main` locally; don't push (owner pushes).

## Review Focus

1. **A clip saved while no game was focused, or with access missing** → no inputs file and no Inputs button; never an empty display. (Task 5 test `no_events_writes_no_file`.)
2. **A key held across the clip's start or end, or across a cut** → it shows lit from the clip's first frame / until the cut, and is never lit forever. (Task 1 test `presses_clip_to_window`, Task 7 test `held_key_across_cut_splits`.)
3. **Alt-Tab while holding W** → W goes dark at the focus change and doesn't stay lit in the clip. (Task 2 test `focus_loss_releases_held_keys`.)
4. **The display dragged to an edge, then the size changed to L** → it's clamped inside the frame in both the preview and the export. (Task 6 test `clamp_keeps_display_inside`, Task 9 test `clampDisplay keeps L inside`.)
5. **Deleting a clip, cleanup, and "New clip from part"** → the inputs file is removed with the clip, and the part gets its own rebased copy. (Task 5 test `remove_deletes_inputs_file`, Task 6 test `part_gets_rebased_inputs`.)

---

### Task 1: Key model and inputs file

**Files:**
- Create: `desktop/src-tauri/src/inputs/mod.rs` (module root, re-exports), `desktop/src-tauri/src/inputs/keys.rs`, `desktop/src-tauri/src/inputs/file.rs`
- Modify: `desktop/src-tauri/src/lib.rs` (`mod inputs;`)

**Interfaces:**
- Produces:
  - `pub enum Key` (serde as a short string id, e.g. `"W"`, `"Space"`, `"LShift"`, `"Digit1"`, `"Mouse1"`…`"Mouse5"`, `"WheelUp"`, `"WheelDown"`). Covers the main keyboard block (letters, digits, F1–F12, Esc, Tab, Caps, Shifts, Ctrls, Alts, Space, Enter, Backspace, arrows, punctuation) plus the mouse.
  - `impl Key { pub fn from_evdev(code: u16) -> Option<Key>; pub fn from_scancode(make: u16, e0: bool) -> Option<Key>; pub fn label(self) -> &'static str; pub fn grid(self) -> Option<(f32, f32, f32)> /* (col, row, width) in key units on a US ANSI grid; None for mouse */; pub fn is_tap(self) -> bool /* wheel */ }`
  - `#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)] pub struct Press { pub key: Key, pub start_ms: u64, pub end_ms: u64 }` (clip time; taps have `end_ms = start_ms + 150`)
  - `pub fn presses_in(events: &[(u64, Key, bool)], from_ms: u64, to_ms: u64) -> Vec<Press>`: events are `(ms on any monotonic scale, key, down)`; the result is rebased so `from_ms` = 0 and clipped to the window. A key down before `from_ms` and still held → starts at 0; down with no up before `to_ms` → ends at the window's length.
  - `pub fn write(path: &Path, presses: &[Press]) -> Result<()>` (gzip JSON `{"v":1,"presses":[...]}`, temp file + rename), `pub fn read(path: &Path) -> Result<Vec<Press>>`.

- [ ] **Step 1: Write failing tests** in `file.rs`/`keys.rs`: `presses_clip_to_window` (down at 900, up at 1300, window 1000–2000 → `Press{start 0, end 300}`; down at 1900 with no up → `{900, 1000}`), `repeated_downs_are_one_press` (key repeat: down, down, down, up → one press), `wheel_is_a_150ms_tap`, `round_trip_gz`, `evdev_and_scancode_agree` (KEY_W=17 ↔ scancode 0x11 → `Key::W`; BTN_LEFT=0x110 → `Mouse1`), `every_keyboard_key_has_grid_and_label`.
- [ ] **Step 2:** `cargo test inputs::` → FAIL (module missing).
- [ ] **Step 3:** Implement. Use `flate2` (already a dependency).
- [ ] **Step 4:** `cargo test inputs::` → PASS.
- [ ] **Step 5:** Commit `feat(desktop): key model and clip inputs file`.

### Task 2: Ring buffer with focus gate

**Files:**
- Create: `desktop/src-tauri/src/inputs/ring.rs`

**Interfaces:**
- Consumes: `Key` (Task 1).
- Produces:
  - `pub struct InputRing` with `pub fn new(keep: Duration) -> Self`, `pub fn key(&mut self, at: Instant, key: Key, down: bool)` (dropped unless focused), `pub fn focus(&mut self, at: Instant, game_focused: bool)` (on true→false pushes an up for every held key at `at`), `pub fn start_hold(&mut self)` / `pub fn end_hold(&mut self)` (while held, nothing is trimmed; for full recordings), `pub fn window(&self, from: Instant, to: Instant) -> Vec<Press>` (via `presses_in`), `pub fn clear(&mut self)`.
  - `pub struct Inputs` (shared state: `Mutex<InputRing>` + `status: Mutex<Status>`), `#[derive(Serialize)] #[serde(rename_all="camelCase")] pub enum Status { Off, NoAccess, Waiting, Working }`. Stored in `AppState` as `inputs: Arc<Inputs>`.

- [ ] **Step 1: Failing tests:** `focus_loss_releases_held_keys` (W down focused, focus false at t+500 → press ends at 500), `unfocused_keys_are_dropped`, `old_events_trimmed_after_keep`, `hold_keeps_everything` (keep 1 s, hold, 10 s of events → all present).
- [ ] **Step 2:** `cargo test inputs::ring` → FAIL.
- [ ] **Step 3:** Implement with a `VecDeque<(Instant, Key, bool)>`; trim on each push.
- [ ] **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(desktop): input ring kept only while a game is focused`.

### Task 3: Linux capture (evdev + KWin focus)

**Files:**
- Create: `desktop/src-tauri/src/inputs/linux.rs`, `desktop/src-tauri/src/inputs/kwin_focus.js` (included with `include_str!`)
- Modify: `desktop/src-tauri/Cargo.toml` (Linux deps: `evdev = "0.13"` — check the latest on crates.io), `desktop/src-tauri/src/games/proc_linux.rs`

**Interfaces:**
- Consumes: `Arc<Inputs>` (Task 2), `proc_linux::parse_environ`, `proc_linux::listed_exe`, `discord::current()`.
- Produces: `pub fn start(inputs: Arc<Inputs>) -> CaptureHandle` and `impl Drop for CaptureHandle` (stops threads, unloads the KWin script). `pub fn proc_linux::is_game_pid(pid: u32, table: &Table) -> bool` (true if `/proc/<pid>/environ` has a SteamAppId that isn't an idle app, or its exe is a listed game).
- Focus: register a zbus object `/app/klipt/Focus` with `interface app.klipt.Focus { fn Active(pid: i32) }` on the session bus (name `app.klipt.Klipt.Focus`). Load the script through `org.kde.kwin.Scripting.loadScript(path, "klipt-focus")` + `run`; the script calls `callDBus("app.klipt.Klipt.Focus", "/app/klipt/Focus", "app.klipt.Focus", "Active", w ? w.pid : 0)` on `workspace.windowActivated` and once at start. Unload `klipt-focus` first (a leftover from a crash).
- Devices: a thread per device that `fetch_events()` blocks on; rescan `/dev/input` every 5 s for new devices. If any `event*` exists but none can be opened (EACCES) → `Status::NoAccess`. Map `EV_KEY` value 1/2 → down, 0 → up; `EV_REL` `REL_WHEEL` ±1 → WheelUp/WheelDown taps (and the `_HI_RES` variant ignored).

- [ ] **Step 1: Failing test** `is_game_pid` with a fake proc root (make `is_game_pid` call `is_game_pid_in(root: &Path, …)`): environ with `SteamAppId=730` → true; idle app id → false; plain process → false.
- [ ] **Step 2–4:** Implement; `cargo test proc_linux` PASS; `cargo build` on Linux PASS.
- [ ] **Step 5: Manual check (me, on this machine):** with the user in `input`, a debug log `klipt: inputs: <n> events` while a game is focused, and 0 in a browser. If KWin's API differs on Plasma 6 (`workspace.windowActivated` vs `clientActivated`), use the Plasma 6 name.
- [ ] **Step 6:** Commit `feat(desktop): read keys on Linux while a game is focused`.

### Task 4: Windows capture (Raw Input)

**Files:**
- Create: `desktop/src-tauri/src/inputs/windows.rs`
- Modify: `desktop/src-tauri/Cargo.toml` (`windows` features: `Win32_UI_Input`, `Win32_UI_Accessibility`, `Win32_System_LibraryLoader`)

**Interfaces:**
- Consumes: `Arc<Inputs>`, `games::identify_exe_path`, `proc_windows::foreground_exe_path`.
- Produces: the same `pub fn start(inputs: Arc<Inputs>) -> CaptureHandle` as Linux (selected with `#[cfg]` in `inputs/mod.rs`).
- A thread with a message-only window (`HWND_MESSAGE`), `RegisterRawInputDevices` for usage page 1 usages 2 (mouse) and 6 (keyboard) with `RIDEV_INPUTSINK`; `WM_INPUT` → `GetRawInputData`. Keyboard: `MakeCode` + `RI_KEY_E0` → `Key::from_scancode`, `RI_KEY_BREAK` → up. Mouse: `RI_MOUSE_BUTTON_1..5_DOWN/UP`, `RI_MOUSE_WHEEL` sign → taps. Focus: `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)` on the same thread → `identify_exe_path(foreground_exe_path())`.is_some(). Status is `Working` or `Waiting`; never `NoAccess`.
- A test for the pure decode: `decode_keyboard(make, flags) -> Option<(Key, bool)>` (0x11, 0 → W down; 0x11, RI_KEY_BREAK → W up; 0x1D + E0 → RCtrl).

- [ ] **Step 1–4:** test `decode_keyboard`, implement. It can't compile on this machine: Windows CI after the owner pushes is the check. Report it as unverified.
- [ ] **Step 5:** Commit `feat(desktop): read keys on Windows while a game is focused`.

### Task 5: Setting, start/stop, saving with a clip

**Files:**
- Modify: `desktop/src-tauri/src/settings.rs` (`pub input_capture: bool`, serde default false, Settings::default false), `desktop/src-tauri/src/inputs/mod.rs` (service), `desktop/src-tauri/src/recorder/supervisor.rs`, `desktop/src-tauri/src/recorder/mod.rs`, `desktop/src-tauri/src/library/db.rs`, `desktop/src-tauri/src/commands.rs` (+ register in `lib.rs`), `desktop/src-tauri/src/state.rs`

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces:
  - `inputs::apply(inputs: &Arc<Inputs>, on: bool, keep: Duration)`: starts or stops the platform capture (handle kept inside `Inputs`), clears the ring when off. Called at startup and when settings are saved.
  - `SavedClip` gains `pub inputs: Vec<Press>`. The supervisor gets `Deps::inputs_window: Box<dyn FnMut(Instant, u64 /*duration_ms*/) -> Vec<Press> + Send>` plus `Deps::hold_inputs: Box<dyn FnMut(bool) + Send>`. `PendingSave` records `requested_at: Instant`; on `Saved { duration_ms: Some(d) }` it asks for `[requested_at − d + OFFSET, requested_at + OFFSET]`. With `duration_ms: None` (gsr), `process_clip` probes the duration first, so `inputs_window` is called from `process_saved_clip` after the probe instead: pass `requested_at` in `SavedClip` (`pub requested_at: Option<Instant>`) and let `process_saved_clip` fill the window. Full recordings: `hold_inputs(true)` at `FullRecordingStarted` (note `Instant`), window = start..stop, `hold_inputs(false)` after.
  - `pub const OFFSET_GSR_MS: i64 = 0; pub const OFFSET_OBS_MS: i64 = 0;` in `inputs/mod.rs`, with a comment that the owner's calibration sets them.
  - `Library::inputs_path(&self, id) -> PathBuf` = `<library dir>/inputs/<id>.json.gz`; `Library::has_inputs(id) -> bool`; `remove` deletes it with the thumbnails. `ClipView`/`Clip` serialization gains `hasInputs: bool`.
  - Command `input_capture_status() -> Status`.

- [ ] **Step 1: Failing tests:** supervisor `save_passes_the_request_time` (fake clock: save at T, `Saved{duration 30000}` → `inputs_window` called with (T, 30000)); `full_recording_holds_inputs` (hold true at start, false after save); `no_events_writes_no_file` (process_saved_clip with empty inputs → no file, `has_inputs` false); `remove_deletes_inputs_file`; settings `input_capture_defaults_off_and_missing_is_off`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** `cargo test` (whole crate) PASS.
- [ ] **Step 5:** Commit `feat(desktop): save inputs with each clip when the setting is on`.

### Task 6: Edit storage, layout and parts

**Files:**
- Create: `desktop/src-tauri/src/inputs/layout.rs`
- Modify: `desktop/src-tauri/src/library/db.rs` (migration `ALTER TABLE clips ADD COLUMN input_display TEXT`, `set_input_display`, read into `Clip.input_display: Option<InputDisplay>`), `library/mod.rs`, `export.rs` (`Edit.input_display: Option<InputDisplay>`), `editor.rs` (`current_edit`, `save_edit`), `commands.rs` (`edit_from` gains `input_display: Option<InputDisplay>` in save/export/new-part commands; new command `clip_inputs(id) -> Option<ClipInputs>`), `parts.rs`

**Interfaces:**
- Produces:
  - `#[serde(rename_all="camelCase")] pub struct InputDisplay { pub on: bool, pub x: f64, pub y: f64, pub size: DisplaySize, pub offset_ms: i32 }`, `pub enum DisplaySize { S, M, L }` (serde lowercase). `validate_input_display(&InputDisplay) -> Result<()>` (x, y in 0..=1, |offset| ≤ 500, offset multiple of 10).
  - `pub struct Layout { pub keys: Vec<KeyBox>, pub width: f32, pub height: f32 }`, `pub struct KeyBox { pub key: Key, pub label: &'static str, pub x: f32, pub y: f32, pub w: f32, pub h: f32 }` in key units (1 = one key + gap). `pub fn layout(presses: &[Press]) -> Layout`: the ≤16 most-pressed keyboard keys at their grid spots, cropped to their bounding box; the mouse (body + L, R, middle/wheel, side 4/5 that were used) placed right of the keys, 2 units wide × 3 tall, top-aligned.
  - `pub fn display_px(size: DisplaySize, frame_h: u32) -> f32` = one key unit in px: S 0.035, M 0.05, L 0.07 of the frame height.
  - `pub fn clamp_centre(d: &InputDisplay, layout: &Layout, frame: (u32, u32)) -> (f64, f64)`.
  - `ClipInputs { layout: Layout, presses: Vec<Press> }` (camelCase) for the UI.
  - `parts::make_part` copies the presses inside the part, rebased (`presses_in`-style clip of `Press`es: `fn presses_between(p: &[Press], start, end) -> Vec<Press>` in `file.rs`), and copies `input_display`.

- [ ] **Step 1: Failing tests:** `layout_wasd_cluster` (W A S D Space LShift used → 6 keys, A at x 0, W at x≈0.5 row 0 offset as on a keyboard; width/height from the bounding box + mouse), `layout_caps_at_16_most_pressed`, `clamp_keeps_display_inside` (x 0.99, L, 1920×1080 → centre moved left so the right edge ≤ 1920), `input_display_round_trip_and_validation`, `part_gets_rebased_inputs`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** `cargo test` PASS.
- [ ] **Step 5:** Commit `feat(desktop): input display layout and saved settings`.

### Task 7: Burn the display into exports

**Files:**
- Create: `desktop/src-tauri/src/inputs/ass.rs`
- Modify: `desktop/src-tauri/src/subtitles.rs` (`ass_document` takes extra pre-built `Dialogue:` lines and an extra style), `desktop/src-tauri/src/export.rs` (needs re-encode when the display is on; writes the ASS when subtitles **or** inputs exist), `desktop/src-tauri/src/combine.rs` (each part passes its own display)

**Interfaces:**
- Consumes: `Layout`, `Press`, `InputDisplay`, `display_px`, `clamp_centre`, the kept-parts list that `subtitles::events` takes.
- Produces: `pub fn ass_lines(layout: &Layout, presses: &[Press], d: &InputDisplay, kept: &[(u64, u64)], frame: (u32, u32), length_ms: u64) -> Vec<String>`: for each key box, a layer-1 unlit box (whole export: `&H60000000` fill, `&H40FFFFFF` 1 px border) and a layer-3 label; for each press (shifted by `offset_ms`, mapped through `kept` like subtitles) a layer-2 lit box in the app's default accent colour (read from `packages/shared/src/looks.ts`, converted to ASS `&H00BBGGRR`; no hard-coded purple), with drawings `{\an7\pos(x,y)\p1}m 0 0 l w 0 w h 0 h{\p0}` (rounded corners not needed). Label font = Noto Sans Bold, size 0.45 × key px.
  - `subtitles::ass_document(events, size, extra: &[String])`.

- [ ] **Step 1: Failing tests:** `held_key_across_cut_splits` (press 1000–5000, cut 2000–3000 → two lit events 1000–2000 and 2000–4000 in export time), `offset_moves_presses` (+100 ms), `off_display_adds_nothing`, export test `exporting_inputs_reencodes` (like `exporting_subtitles_reencodes`), `ass_has_one_unlit_box_per_key`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** `cargo test` PASS.
- [ ] **Step 5: Manual check (me):** export a sample clip with a synthetic inputs file and look at a frame (`ffmpeg -ss 2 -frames:v 1`) to see that the boxes and labels are drawn where expected.
- [ ] **Step 6:** Commit `feat(desktop): burn the input display into exports`.

### Task 8: Settings UI

**Files:**
- Modify: `desktop/src/lib/api.ts` (`inputCapture` in Settings type, `inputCaptureStatus()`), `desktop/src/views/Settings.svelte` (Recording tab), `desktop/src/locales/en.json`, `desktop/src/locales/sk.json`, `desktop/src/lib/settings.test.ts`

- Copy (EN): switch "Record keyboard and mouse for the input display"; hint "Only while a game is focused. Inputs stay on this PC."; status "Working" / "Waiting for a game" / "Klipt can't read your keyboard yet. Run this, then log out and back in:" + `sudo usermod -aG input $USER` + Copy button + "This lets programs you run read your keyboard and mouse." SK in tykanie.
- Status is polled every 3 s while the Recording tab is open and the switch is on.

- [ ] **Step 1:** Failing test in `settings.test.ts`: `inputCapture` survives the settings round trip and defaults to false.
- [ ] **Step 2–4:** implement; `pnpm --filter desktop test` and `pnpm --filter desktop check` PASS.
- [ ] **Step 5:** Commit `feat(desktop): input display setting`.

### Task 9: Editor display

**Files:**
- Create: `desktop/src/components/InputDisplay.svelte`, `desktop/src/lib/inputDisplay.ts` (+ `.test.ts`)
- Modify: `desktop/src/views/Editor.svelte`, `desktop/src/lib/editorKeys.ts` (+ test), `desktop/src/lib/api.ts` (`InputDisplay`, `ClipInputs`, `clipInputs(id)`, `inputDisplay` in the edit payloads), locales

**Interfaces:**
- Consumes: `clip_inputs` command (Task 6), the edit commands' `inputDisplay` param.
- Produces in `inputDisplay.ts`: `litAt(presses, ms, offsetMs): Set<Key>`, `clampDisplay(d, layout, rect): {x, y}` (same math as `clamp_centre`), `keyPx(size, frameH)` (same factors as `display_px`), `nudge(d, steps): InputDisplay` (±10 ms, clamped ±500).
- Editor: an **Inputs** button with the other tools under the player, shown only when `clip.hasInputs`; `K` toggles it (`editorKeyAction` → `{ kind: "inputs" }`). A new display starts at x 0.15, y 0.8, size M, offset 0. While on and selected: drag to move (pointer events, clamped), S/M/L chips and "Inputs earlier / later" buttons with the current offset in ms show below the player. Changes go through the existing autosave + undo history. Drawing: absolutely positioned boxes over `videoRect`, lit from the editor's clock at frame time, using the same colours as the export.

- [ ] **Step 1: Failing tests:** `litAt` (press 1000–1300, offset +100 → lit at 1350, dark at 1450), `clampDisplay keeps L inside`, `nudge stops at ±500`, `K toggles inputs` in `editorKeys.test.ts`.
- [ ] **Step 2–4:** implement; `pnpm --filter desktop test` + `check` PASS.
- [ ] **Step 5: Manual check (me):** headless render of the editor with the mocked Tauri layer (as for the profile screens) showing the display over a frame; screenshot to the owner.
- [ ] **Step 6:** Commit `feat(desktop): input display in the editor`.

### Task 10: Docs

**Files:**
- Modify: `docs/ROADMAP.md` ("Where Klipt is today" row, untested notes), `desktop/CHANGELOG.md` (`## Next`: "New: show your keys on a clip…" short and plain), `docs/superpowers/specs/2026-12-04-input-display-design.md` (full recordings: in memory, not `.part`).

- [ ] **Step 1:** Edit; **Step 2:** commit `docs: input display`.

## Owner checks after the build (not tasks)

- Calibration: in a game, press a key that changes the picture at once (e.g. a scoped zoom or jump), save, open the clip and nudge until the key lights on that frame; report the nudge for gsr (Linux) and libobs (Windows) so `OFFSET_*_MS` can be set.
- `sudo usermod -aG input $USER` + re-login, then the status shows Working.
- Windows build on CI and a test on the dual boot.
