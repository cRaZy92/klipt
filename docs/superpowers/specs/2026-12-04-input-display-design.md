# Input display — design

Date: 2026-12-04. Status: approved by the owner 2026-12-04.

## Why

Friends want to see *how* a play was done: movement tricks, spray control, "what did you press
there". Klipt can record keyboard and mouse presses next to the video and draw them onto the clip.
No other clipping tool keeps inputs with every clip.

## What the owner asked for

- Recording inputs is **opt-in**: a Settings switch, off by default.
- Inputs are recorded **only while a game is in focus**.
- Every clip saved while the switch is on gets its inputs.
- In the editor the user **turns on the input display** and **drags it anywhere on the video**.
- The display is **style A, a key cluster**: a small keyboard shape that shows only the keys used in
  the clip, plus the mouse, with keys lighting up while held.
- Linux access works through the **`input` group** (approach 1 below).

## Goals

- Inputs line up with the video closely enough that a key lights up on the frame where it was
  pressed (target: within ±1 frame at 60 fps after calibration).
- What the editor preview shows is what the export and upload show, in the same place at the same size.
- Nothing is recorded outside a focused game, and nothing reaches the disk unless a clip is saved.

## Non-goals (for now)

- Mouse movement (no dot, no trail, no flick view). This was option C and is deferred.
- A ticker or list of presses (option B).
- Controllers and gamepads.
- Showing the display for only part of a clip. It's on or off for the whole clip.
- Any server or website change. Inputs stay on the PC; only the burned-in picture is uploaded.

## Anti-goals

- Klipt must never work as a keylogger: no recording in non-game windows, no inputs on disk without
  a saved clip, and no inputs ever sent to the server.
- No silent system changes on Linux (no udev rule shipped in the package).
- No added input delay in games: capture is passive and never hooks the input path.

## Approaches considered (Linux access)

1. **The user joins the `input` group (picked by the owner).** Settings shows the command and
   "log out and back in", then a "Working" status. It's visible, nothing changes unless the user
   chooses it, and it's simple. The catch: the group lets every program the user runs read input
   devices.
2. **The AUR package installs a udev `uaccess` rule.** Works with no command, but opens access for
   everyone who installs Klipt, even users who never turn the feature on. That contradicts opt-in.
3. **A root helper launched through pkexec.** Narrower access, but a root process plus a password
   prompt at every start, and far more code.

Windows needs no choice: Raw Input with `RIDEV_INPUTSINK` on a hidden message-only window. It's
passive, needs no rights, and adds no delay. Low-level hooks (`WH_KEYBOARD_LL`) were rejected
because a stalled hook thread delays the game's input.

## How it works

### Capture (desktop core, new module `src-tauri/src/inputs/`)

- One capture thread per platform produces `(monotonic time, key code, down|up)` events. Mouse
  buttons 1–5 and wheel up/down (a "tap" with no up) are keys too. Key codes are physical positions
  (evdev codes on Linux, scan codes on Windows, mapped to one shared Klipt key list).
- **Focus gate:** events are dropped unless the focused window belongs to a detected game.
  - Windows: `GetForegroundWindow` → exe path → the existing game identification
    (`games::identify_exe_path`), checked when focus changes (`EVENT_SYSTEM_FOREGROUND`) and not per
    event.
  - Linux (KDE only, like the rest of Klipt): Klipt loads a small KWin script through
    `org.kde.KWin /Scripting` that reports `workspace.windowActivated` (the window's pid) to Klipt
    over D-Bus (zbus, already present through ashpd). pid → `/proc/<pid>/exe` → the same game
    identification.
  - When focus leaves the game, every held key gets a "released" event, so nothing stays lit.
- **Memory only:** a ring buffer keeps the last `buffer_seconds` + 5 s of events. It's never written
  to disk.
- The capture runs only while the setting is on and the recorder is running. Turning the setting
  off stops the thread and clears the buffer.
- Linux devices: every `/dev/input/event*` that has `KEY_A` (keyboards) or `BTN_LEFT` (mice) is read
  with the `evdev` crate, and the list is rescanned for hot-plugged devices. Permission errors set
  the "no access" status. Devices are never grabbed (no `EVIOCGRAB`).

### Saving with a clip

- When a replay save is requested, the core notes the monotonic time of the request. When the clip
  arrives with its duration, the events in `[request − duration + offset, request + offset]` are
  copied, rebased to clip time (ms from the clip's first frame) and written to
  `<app data>/inputs/<clip id>.json.gz`.
- `offset` is a per-backend constant (gsr, libobs) found by measuring. The first plan task is a
  calibration spike: a key press shown on screen, then compare the key's time in the saved inputs
  with the frame it appears in.
- Full recordings: the ring keeps every event while a full recording runs (no `.part` file) and
  saves the recording's span with the clip. Changed while building: a press is a few bytes, so even
  hours of play fit in memory, and it avoids writing inputs to disk before a clip exists.
- A clip saved with no inputs (setting off, no game focused, no access) gets no file. The editor
  then simply has no Inputs button.
- The file is deleted with the clip, by cleanup and by Delete. "New clip from part" copies the
  inputs inside its range, rebased. Combine draws each part's display as that part has it.
  Imported clips never have inputs.

### Editor

- An **Inputs** button sits under the player next to Zoom/Blur/Subtitles (key: `K`). It appears only
  when the clip has an inputs file. It toggles the display for the whole clip.
- When it's on, the preview draws the display over the video as HTML, synced to the editor's clock.
  The user drags it anywhere, and it stays fully inside the frame. Size is chosen with S / M / L
  chips that show while the display is selected.
- A small **"Inputs earlier / later"** nudge (±10 ms steps, ±500 ms max) fixes a clip whose sync is
  off. It's saved per clip. (My call: calibration can't be perfect on every PC.)
- Saved like other edits (autosave + undo): `input_display` column (migration) with
  `{ on, x, y, size, offset_ms }` or NULL. x/y are the display's centre as fractions of the frame.

### What the display looks like

- The keys used anywhere in the clip are placed at their real positions on a standard keyboard grid,
  cropped to the smallest rectangle around them. WASD + Space + Shift + R comes out as the familiar
  gaming cluster on its own.
- If more than 16 keys were used (for example typing in game chat), only the 16 most-pressed keys
  are shown, so the display doesn't become a whole keyboard.
- A mouse outline next to the keys, with left/right/middle and side buttons that light up, and wheel
  arrows that flash for 150 ms per tick.
- Unlit keys are dark and semi-transparent with a light outline; lit keys are filled with the
  accent colour. The font is the bundled Noto Sans Bold.
- Labels use US names by physical position (games bind by position and show "1" rather than "+" on
  a Slovak keyboard). (My call; QWERTZ users see Z/Y swapped.)

### Export

- The display is burned in with the existing ASS/libass path. Each key is an ASS vector drawing
  (`\p1`) with its label. Unlit boxes last the whole export, and lit boxes are events for each press
  interval, mapped through `subtitles::events`-style kept-part logic so trims and cuts move it
  correctly. The input display adds its own events to the same ASS file as subtitles, so the
  export still needs only one `subtitles` filter.
- Zoom doesn't move the display: it's drawn after zoom, on the final frame, like subtitles.
- Sizes are given in ASS PlayRes = the video's size, and the preview computes the same pixel sizes
  (the way `subtitleFontPx` matches subtitles today).

### Settings

- Recording tab: **"Record keyboard and mouse for the input display"** (off by default) with one
  line: "Only while a game is focused. Inputs stay on this PC."
- Under it, a status: *Working* / *Waiting for a game* / on Linux *No access*. *No access* shows
  `sudo usermod -aG input $USER` with a Copy button and "then log out and back in".
- All strings in EN and SK (tykanie).

## What's left to the builder

- The exact KWin script and D-Bus interface name.
- The key grid table and the shared key code list.
- Ring buffer data structure and file format details (plain JSON in gzip is fine).
- How the calibration spike is run, and the measured offsets.

## Risks

- **Anti-cheat:** low. Reading is passive, the same thing Discord push-to-talk and Steam's overlay
  do; anti-cheats flag sending input, not reading it. Kernel anti-cheats (Vanguard, FACEIT) don't
  publish their rules, so it's untested there.
- **Linux security:** the `input` group lets any program the user runs read input devices. The
  Settings text says this plainly.
- **Sync:** gsr and libobs may report save timing differently. That's why the calibration spike
  comes first and the nudge exists.
- **Windows** code can't be compiled on this machine; CI first.
