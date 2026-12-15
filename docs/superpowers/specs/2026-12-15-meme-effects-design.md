# Meme effects in the editor

Date: 2026-12-15. Roadmap: "Planned: editor effects (chosen 2026-12-11)", item 2. The owner chose
to build it before mic noise removal.

## Why

Other clipping apps let you drop well-known meme bits into a clip, like "To be continued", "Hold up,
wait a minute", vine boom or an airhorn. The owner's group wants the same in Klipt's editor, so a
clip can be turned into a meme before it is shared, without going through a separate video editor.

Success: in the editor, the owner picks "To be continued" at the moment of a fail. The preview
freezes on that frame, tints it, draws the arrow on top and plays the music. Then the clip carries
on, and the upload looks and sounds exactly the same.

## Goals

- An **Effects lane** in the editor. Each block on it is one effect from a shared set.
- Every effect is made from up to four parts, all set by the effect itself, not by the user:
  - **What the clip does:** keeps playing (`play`), **freezes on the current frame** (`freeze`), or
    is **replaced** by the effect's own video (`replace`). Freeze and replace make the clip longer
    by the effect's length. The clip's own sound pauses with it.
  - **A picture on top** (optional): a transparent video drawn over the whole frame.
  - **A sound** (optional), mixed in.
  - **A tint** of the frozen frame (optional, `freeze` only), such as sepia for "To be continued".
- Effects are kept in exports, uploads, GIFs, "Several clips" parts and "Combine".
- The effects are the **real originals**. The owner supplies them, Claude prepares them, and they
  live **only on the owner's server**, never in the repo or the installer (copyright).

## Non-goals

- No built-in or look-alike effects in Klipt.
- No admin editor for single effects, and no "add your own effect" for users. The pack is made by
  a script and uploaded whole.
- No placing, resizing or stretching an effect: overlays fill the frame, and an effect lasts as
  long as its file.
- No music that keeps playing after the clip resumes. An effect ends when its freeze or
  replacement ends (owner accepted 2026-12-15).
- No effects on the website (the website has no editor).

## Anti-goals

- A copyrighted file ends up in git, in a release or in a CI artifact.
- The upload looks or sounds different from the preview.
- An older desktop app breaks against a server that has a pack, or the new app breaks against a
  server without the new endpoints (see "Old client compat").
- Friends are forced to download hundreds of MB they never asked for.

## Approaches

The open part was how the preview draws transparent overlays. The editor runs in WebKitGTK on
Linux and WebView2 on Windows.

1. **Picked: transparent video (VP9 WebM with alpha) played in a second `<video>`** over the clip,
   kept in step with the playhead. Small files and the least code. Risk: WebKitGTK may not draw the
   alpha, so **the plan starts with a check on both systems**.
2. **Fallback if the check fails:** the overlay is stored as a strip of transparent images (WebP or
   PNG frames) and drawn on a canvas, frame-exact while scrubbing. Bigger packs, more drawing code.
3. Turned down: keep the green screen and key it live (WebGL in the preview, `chromakey` in
   ffmpeg). The two keyers would differ, so the preview wouldn't match the upload.

Earlier choices, in order: where the effects come from (owner: a pack on the server, not shipped
in Klipt and not added per user); optional in three ways (owner: all three, see below); built-in
look-alikes (owner: no, only originals in the pack).

## How it works

### The pack (owner's choice: Claude makes it)

- The owner hands Claude the source files. Claude prepares each effect: trims it, cuts out the green
  screen into alpha, evens out loudness (one target for all effects), converts it to the pack's
  formats and writes its settings.
- A **pack-building script** lives in the repo under `scripts/effects-pack/`. The script is fine to
  share. Its source folder and output (`effects-src/`, `effects-pack.zip`) are git-ignored and are
  never committed. The script reads a settings file next to the sources and writes
  `effects-pack.zip`.
- `effects-pack.zip` contains `effects.json` and one folder per effect:
  - `effects.json`: `{ "version": 1, "effects": [ … ] }`. Each effect has a stable `id` (slug),
    a `name`, a `clip` mode (`play` | `freeze` | `replace`), a `durationMs`, optional
    `overlay` / `video` / `sound` / `thumb` file names, and an optional `tint` (`sepia`; the list
    can grow).
  - Overlay: VP9 WebM with alpha (or the fallback frames). Replace video: H.264 MP4 with its sound
    as AAC. Sound: AAC or Opus. Thumbnail: a small WebP or PNG for the picker.
- The pack's identity is the SHA-256 of the zip, which the server works out on upload.

### Server

- **Admin uploads the pack**, which replaces any earlier one, and can remove it. This is on the
  admin page **on the website and in the app** (parity rule). It shows the current pack: number of
  effects, size, upload date. There's one "Upload effects pack" button and one "Remove".
- The server checks the zip on upload: `effects.json` parses, every named file exists, there are no
  paths outside the zip, and the size stays under a cap *(Claude's call: 1 GiB)*. It keeps the zip
  at `<DATA_DIR>/effects/pack.zip`, plus its hash and the manifest (for listing).
- `GET /api/effects`, for logged-in users: `{ hash, size, count, effects: [{ id, name }] }`, or
  `204` when there is no pack.
- `GET /api/effects/pack.zip`, for logged-in users: the zip, resumable with Range requests.
- Uploaded clips need nothing new: effects are burned in when exporting, as subtitles are.

### Desktop: getting the pack (optional, three ways)

1. **No pack on the server, or an older server (`404`): no Effects lane at all.**
2. **Each user chooses to download it.** Until they do, the Effects lane shows "Download effects
   (120 MB)", and download progress shows there. It unpacks to the app's data folder
   (`effects/<hash>/`).
   *(Claude's call)* Once downloaded, a newer pack (a different hash) downloads by itself in the
   background the next time the editor opens. Settings has "Remove downloaded effects", which brings
   back the "Download" state.
3. **The lane belongs with the advanced editor features** (zoom, subtitles, blur…). It is hidden
   until the advanced switch is on, and a clip that uses effects turns the switch on, as
   `usesAdvanced` already does.

### Desktop: the editor

- **Adding:** an Effects button (and the lane's empty space) opens a picker: a grid of the pack's
  thumbnails with names. Clicking one places it at the playhead. You can't place one inside a
  removed part or outside the trim.
- **Stored with the clip** like the other lanes: `effects: [{ effectId, atMs }]`, sorted, in the
  file's time. `play` effects are blocks as long as the effect. Effects may overlap each other
  *(Claude's call: allowed, drawn on top in order)*.
- **On the lane:**
  - `play` effects are blocks that can be dragged but not stretched.
  - `freeze` and `replace` effects are **pins** at their moment, labelled with the time they add:

    ```
    Effects │      ▼+3.2s To be continued              ♪ boom
    Video   │▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓
            0:00                      0:12 (+3.2 s = 0:15)
    ```

  - The clip length shown counts the added time.
- **Effect missing:** an effect whose `effectId` isn't in the downloaded pack, or with no pack
  downloaded, shows as a grey "Effect missing" block. It is left out of the preview and the
  export, which still work. It can be removed.
- **Mixer:** an **Effects** volume slider, like Voice chat. It sets every effect's sound and the
  sound of replace videos.
- **Preview:**
  - **Freeze:** when playback reaches the pin, the clip video pauses. The existing freeze canvas
    shows that frame, with a CSS filter for the tint. The overlay `<video>` and the sound play for
    `durationMs`, then playback resumes.
  - **Replace:** the same, but the replace video shows in place of the frame.
  - **Play:** the overlay `<video>` and the sound run alongside the clip.
  - Sounds go through the existing Web Audio engine (`audioEngine.ts`).
  - The playhead stays on the pin during the added time. The time readout shows the export's time.
  - Seeking onto a pin shows the effect's first frame.
- **Undo** covers placing, moving and removing effects, like the other lanes.

### Export (`export.rs`)

- `Edit` gets `effects` (with each effect resolved from the pack: its mode, files, duration and
  tint) and `effects_volume`. **Any effect forces a re-encode.**
- The graph builds on `cut_args`: the export becomes a list of **segments**. Kept parts are cut from
  the file as today. Each `freeze` or `replace` effect adds a segment at its moment:
  - Freeze: the last frame before the pin (`trim` + `tpad=stop_mode=clone`), with the tint
    (`colorchannelmixer` sepia matrix), then the overlay.
  - Replace: the effect video scaled and padded to the clip's size.
  - The segment's audio is the effect's sound at the Effects volume, or silence.
- `play` effects: the overlay goes on with `overlay=…:enable` at its output time, and the sound goes
  into the mix with `adelay`.
- Overlays must be decoded with **`libvpx-vp9`** (`-c:v libvpx-vp9` before `-i`). ffmpeg's own VP9
  decoder drops the alpha. **Check that the ffmpeg Klipt bundles on Windows and uses on Linux has
  libvpx**, and add it if not.
- **Order:** zooms and blurs are in file time and run before cutting, as today. Effects come after
  the joining. Subtitles and the preset shrink come last, so the text sits on top of effects.
  Inserted time shifts later subtitles: `joined_time` and `subtitles::events` must count inserted
  segments.
- **GIFs:** effects are included, and inserted time counts toward the 10 s limit *(Claude's call)*.
- **Several clips:** an effect goes with the part its moment falls in (`parts.rs::part_edit` moves
  it like the other ranges).
- **Combine:** each part is exported with its own edit, so its effects come along.

### Old client compat

- Old desktop apps never call the new endpoints, so nothing changes for them.
- A new desktop app against an old server gets `404` from `/api/effects`, which means no lane.

### Translations

Every new string goes in the EN and SK catalogs (Slovak uses tykanie). Effect names come from the
pack and aren't translated.

## Left to the builder

- Exact filter graph details, the lane drawing, the picker layout (keep dialogs minimal, without
  extra help text).
- Where the zip is streamed from, how checking runs, and how the upload is sent (existing admin
  upload patterns).
- The local DB column or migration for `effects`.
- Tests: the graph builder (as in today's `export_args` tests), the manifest checks, time mapping
  with inserts, `part_edit` with effects.
