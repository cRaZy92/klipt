# Klipt roadmap

As of 2026-12-17. Update this file when an item is done or a plan changes.

All of v1 is built for Windows and Linux, and every desktop change pushed to `main` ships itself as a
signed Windows release. What's missing is mostly proof on real machines and with real friends, not code.

## Where Klipt is today

| Date       | Milestone                | What it means                                                                                         |
| ---------- | ------------------------ | ----------------------------------------------------------------------------------------------------- |
| 2026-12-13 | Hover previews of server clips | Feed, profile and online-upload cards play the clip's small Discord embed copy muted on hover, through the read-ahead cache. The server sends `previewUrl` only when an embed copy exists, so older apps never see it; clips without one (or older servers) keep their picture; the app drops a preview URL that isn't on the server itself. Same hover logic as the local My clips cards |
| 2026-12-13 | Stable / Dev update channel (v1.16.0) | Settings → About, shown only to admins: Stable (default, newest release) or Dev (newest build of `main`; CI publishes a signed dev build on every push). The update banner says "Switch to the stable version" when going back, and a release still shows its What's new after dev builds of it. Friends never see the switch. Linux: `update.sh` builds `main` for Dev and restarts a running Klipt on the new version, in its own app scope. Spec `docs/superpowers/specs/2026-12-13-update-channel-design.md` |
| 2026-12-13 | Playback and bug-hunt fixes | The clip player and editor recover from stalls, mid-seek hangs and one-off errors (fail over instead of looping), start more reliably and flash black less on WebKitGTK; going back to a clip keeps its read-ahead download. Server: safety headers on every answer, a NUL character refused instead of a 500, edits sent at once no longer slip past limits, GIFs over 2048 px a side refused, a failed query's values kept out of the log, Slovak times for drop-link expiry and the clips zip. Escape closes only the top dialog; a double click runs a button once |
| 2026-12-13 | Trash (Recently deleted) | Deleting a clip from this PC, from the server or everywhere, and the automatic "Delete old clips", moves it to Recently deleted for 30 days; then it's removed for good. App: one list (PC + server rows merged) behind a button in My clips, filters (place, clips/screenshots, search), Restore, Delete forever, Empty trash, multi-select; Settings shows the trash size with Empty trash. PC: the row moves to `trashed_clips`, the video to `<clips>/.trash/`. Server: `clips.deleted_at` (migration 0028), gone everywhere at once; the owner's link says it's in Recently deleted; `/me/deleted` on the website. Admin deletes of others' clips stay final. Spec `docs/superpowers/specs/2026-12-12-trash-design.md`. Server needs a redeploy |
| 2026-12-12 | Tag people who aren't on Klipt (v1.15.1) | The upload dialog's "Who's in it" also offers names you tagged before and lets you type a new one; kept for retries and resumed uploads |
| 2026-12-11 | Drop links | A friend without an account or the app sends you a clip that is too big for Discord: "Drop link" in My clips (website and app) makes a link for 1 clip (open 7 days) or up to N clips within 24 h (2–10). Whoever opens `/d/<code>` drops a video in the browser (resumable upload) and gets its share link straight away. Visitor clips are link-only, in no list, stats or badges, and their owner can only rename or delete them; videos that don't play as they are (HEVC, VP9, MKV…) are converted first, even with compression off. Admins see all of them under "Visitor clips"; when a link maker deletes their account, their visitor clips move to the oldest admin. Spec `docs/superpowers/specs/2026-12-11-drop-links-design.md`. Server needs a redeploy (migration 0027) |
| 2026-12-10 | Website and app polish | Front page: plain headline and text, feature pictures cropped to what each says (no recording screenshot that showed My clips), no repeated closing card or second footer, a Discord link preview, and on phones "Create an account" first with a note instead of the Windows download. Favicon on every page. Links inside text look like links. The website's My clips is a grid like the Feed (visibility on each picture) with Favorites / Clips / Screenshots filters; the owner renames a clip and sets its visibility on its page; feed filters keep the search and game; game chips fold into "+N more". App: Settings save by themselves ("Saving…", "✓ Saved"; "Discard changes?" only when a field can't be saved); help texts cut down, ones that repeated their label removed; My clips cards no longer overlap. Link-only clips stay out of the feed, the owner's too |
| 2026-12-10 | Download all my clips | Account → Your data (website and app): "Download zip" saves everything you uploaded as one zip: `Clips/`, `Screenshots/`, `GIFs/`, files named "<date> <title>". `GET /api/me/clips.zip` streams a stored (uncompressed) zip built on the fly, with its exact `content-length` up front and ZIP64 past 4 GiB; two at a time per user. The app streams it to a `.part` file with progress in Jobs |
| 2026-12-09 | Emoji reactions | "My honest reaction" under every clip, on the share page (side panel) and in the app's player (a strip under the video): 💀 😂 🔥 😳 🗿 😐, one per person, counts beside each. Logged-out visitors react too, kept apart by a year-long `klipt_rx` cookie and a per-address rate limit. Server `clip_reactions` (migration 0025), `PUT /api/clips/:id/reaction`, clip `reactions` (counts + your pick), owner-only `GET /api/clips/:id/reactors` ("💀 Marek, Jano · 9 visitors"); reactions from users the owner blocked don't count; in the data export. Cards (website, Feed, My clips) show the top reaction next to the views |
| 2026-12-08 | Clip labels | Your own labels (name + one of 8 colours) on clips in My clips: Labels… in the card menu, a Label button for a selection, a label button beside the editor's star; one picker makes, renames, recolours and deletes them. Cards show pills; a Labels row (only once you have a label) filters: click = only clips with it (several = all of them), right-click = hide, No label. Synced through the account: server `labels` + `clip_labels` (migration 0024, `/api/labels`, `PUT /api/clips/:id/labels`, clip `labels` only for the owner, in the data export); the app keeps them in `library.db` and syncs like favorites, so labels made offline go up later. Never on the website or visible to friends |
| 2026-12-08 | GIFs | The editor's GIF button turns the kept part (at most 10 s, with cuts, zooms, blurs, subtitles and the input display; no sound) into a small looping GIF (480 px / 15 fps, down to 270 px until it's ≤ 8 MB) and uploads it to the server's own `gifs` table. Its link `/media/<id>.gif` is the picture itself, so pasted into Discord it shows only the GIF and its ☆ keeps it in Discord's GIF favourites. A GIFs screen lists yours (click = copy link, delete); GIFs are yours alone, never in the Feed. They count in your storage and the admin totals; the admin page (website and app) lists everyone's latest 60 with Delete, and the owner is told |
| 2026-12-04 | Input display | Opt-in (Settings → Recording, off by default): while a game is focused, Klipt keeps keyboard and mouse presses in memory next to the replay buffer and saves them with each clip (`inputs/<id>.json.gz`, deleted with the clip, copied into new clips from parts). Linux reads `/dev/input` through the `input` group (Settings shows the command and a Working / Waiting / No access status) and learns the focused window from a KWin script; Windows uses Raw Input with a foreground-window check. Editor: an Inputs button (K) shows W/A/S/D and the left/right mouse buttons, lit while held; drag it anywhere, S/M/L, and an earlier/later nudge (±500 ms). Uploads, exports and combined clips burn it in with libass, the same as the preview. Sync offsets still need calibrating; Windows capture untested (CI + dual boot) |
| 2026-11-28 | Move clips with the folder | Changing the clips folder in Settings asks "Move your N clips (X GB) to the new folder?". Move takes the library's files from the old folder (subfolders kept; in-place imports from elsewhere and untracked files stay), one at a time: a rename on the same drive, else copy, size check, delete. Each clip's path is saved as its file lands, so stopping (Cancel, full disk, a file in use) never leaves a clip missing. Progress covers the window and shows in Jobs; uploads, exports, imports, Combine and the cleanup wait. Emptied `Recordings`/`Imported` and an empty old folder are removed |
| 2026-11-28 | Jobs screen | A Jobs item in the rail lists background work with a percentage, start time and time left where it's known: uploads (preparing, uploading, finishing, the link, then the server's compression with its real progress), imports, Combine, exports and downloads. A badge counts running jobs; finished ones stay until Clear finished or the next start. The list lives in the app core, so it survives the window being released. Server: `processingProgress` for your own clip |
| 2026-11-26 | Achievements and looks | Profile pictures (cropped round, app and website) replace the initial everywhere; 6 free accent colours. 32 achievements (milestones, with friends, an editor tour, 5 secret ones) are earned automatically, past activity included: the server counts uploads, views, tags and albums, the app reports what only it knows from `library.db` (clips saved, hours recorded, editor tools used, a clip saved at 3 a.m.). Some unlock accents, themes (Midnight, OLED, Ember), avatar frames and profile banners; frames and banners are what friends see. Past achievements arrive as one "You've already earned N" toast, new ones as "Achievement unlocked". App: Profile screen (account menu) with badges and looks; website: banner, frame and badges on `/u/<name>`, picture and looks on `/account`. Server migration 0015 |
| 2026-11-26 | Clip player rework | The in-app player has Klipt's own bar over the video (seek, volume, speed 0.5–2×, time; hides while playing), fullscreen (button, F or double-click; Esc leaves), keys (Space, M, J / L ±5 s), starts by itself, and a ★ and ⋯ menu in its header. Server clips play through a read-ahead cache in the app (WebKit read them in ~1 MB round trips): first open ~1–2 s instead of 2–8 s, re-opening is instant; at most 1 GB, oldest dropped first. My clips cards of uploads hidden from the Feed show "Link only" (click puts them in the Feed) |
| 2026-11-26 | My clips counts and upload albums | The "All games" chip counts what the place, search and media filters let through (`7adafa0`); uploading (one clip or several) can put the new clips in albums, with "New album" inline (`80a9d6c`, server `d62ab64`) |
| 2026-11-25 | Thumbnail from a picture | Editor ⋯ "Thumbnail from a picture…" (cut to the clip's shape; "Use a frame for the thumbnail" undoes it) replaces the frame marker; uploads send it, an uploaded clip gets it at once, and an online clip's ⋯ "Change thumbnail…" sets it on the server (`PUT /api/clips/:id/thumbnail`, new `?v=` so caches and Discord refresh). Untested in the app and on Windows; server needs redeploy (migration 0014) |
| 2026-11-25 | Blur part of a clip | Editor "Blur" under the player (B key) blurs the whole picture from the playhead on its own Blur lane, as strongly as "Blur video"; parts move, resize and undo like zooms, and come along into exports, uploads, new clips from parts and combined clips. Full resolution is kept (only "Blur video" drops to 720p) |
| 2026-11-24 | Server stability | A dropped database connection no longer stops the server. The data disk keeps `MIN_FREE_MB` (default 2 GB) free: new uploads wait (the app retries them), compression and embed copies hold back, and the admin page shows free space. Expired logins, password links and unused invites are cleaned up hourly; clips, logins and uploads are indexed by user. Server needs redeploy; the desktop's 507 message is untested |
| 2026-11-23 | Uploads and recording safety | Uploads cut off by quitting, a crash or sleep carry on at the next launch (or after logging in), one after another; ones the server refused or whose clip is gone don't. A finished upload no longer overwrites the clipboard: the toast (window in front) or system notification has a **Copy link** button, several in a row get one "N clips uploaded"; Settings → General "Copy the link by itself when an upload finishes" (off) brings back the old way. A full recording shows its size on the Record button; under 5 GB free it warns once, under 1 GB it stops cleanly. Untested in the app and on Windows |
| 2026-11-22 | Albums                   | Gather clips (yours or friends', link-only ones too) into a named album with one link, `/a/<id>`, that anyone with it can watch, like a clip's share link. Website: an Albums page, "Add to album" on a clip's page (tick albums, or make one), and the album page plays the clip picked with the whole list beside it; its owner renames, deletes, reorders and removes clips. App: "Add to album" in the clip player and the ⋯ menus of uploaded clips, and "Album" in My clips' selection bar. Up to 200 clips; a deleted clip leaves its albums. Untested in the app; server needs redeploy |
| 2026-11-22 | Mute part of a lane      | Shift+drag on a sound lane (or its new button, from the playhead) mutes that part of the track; its level button sets it to 25% or 50% instead. The parts move, resize and undo like subtitles, play that way in the editor, and uploads, exports, new clips from parts and combined clips turn the track down at the same moments (30 ms fades; the video isn't cut). Untested in the app and on Windows |
| 2026-11-22 | Combine clips            | "Combine" in My clips' selection bar joins 2–50 clips (each with its trim, cuts, zooms, subtitles and volumes) in a chosen order into one new clip, then opens its upload ("Just combine" keeps it local). Each clip is exported as for an upload, then joined and encoded once more, scaled to the biggest clip's size (others centred on black) at the highest frame rate; the game is the one most clips have; the sources stay. Untested in the app and on Windows |
| 2026-11-22 | Clips from parts         | Editor "New clip" makes the trimmed part (cuts, zooms, subtitles, volumes, thumbnail inside it) its own clip in the clips folder, game kept, source untouched; a lossless stream copy from the keyframe before the part, so it takes seconds on long recordings. I / O set the trim start / end at the playhead. Untested in the app and on Windows |
| 2026-11-22 | Timeline zoom            | Zoom the editor timeline (Ctrl+scroll, the slider in the ruler's corner, + / − / 0) down to 1 s; scrollbar, Shift+scroll, follows the playhead; finer ruler labels and waveforms when zoomed (read straight from the samples on long recordings); drags held at an edge scroll along. Untested in the app and on Windows |
| 2026-11-21 | Ready for a friend       | Log file on every PC; Report a problem / Suggest a feature (with system info and log) to the admin page; display names; change password (app and website) and admin password links; admin page shows last seen, app version, OS and GPU; hotkey hint for overlays that take shortcuts. Untested on Windows; server needs redeploy |
| 2026-11-20 | Replace an online clip   | Re-uploading an uploaded clip can swap its video at the same link (`85ebbfa`). Untested in the app; server needs redeploy |
| 2026-11-20 | Editor subtitles         | Typed subtitles (T key, own lane), burned into exports and uploads with libass. Untested in the app and on Windows |
| 2026-11-20 | Website redesign         | The website matches the desktop app; admin charts (uploads per week, top games, compression, storage per user). Needs redeploy |
| 2026-11-20 | Upload progress          | Size, speed and time left while uploading; cards show the edited length                               |
| 2026-11-18 | Editor zoom              | Drag a box on the video to zoom part of a clip (Z key, eased, 1.25–4×), kept in exports and uploads    |
| 2026-11-16 | Editor layout rework     | Saves by itself with undo; a lane per audio track with its waveform; centred transport with frame steps |
| 2026-11-15 | Editor cuts and player   | Remove parts from the middle of a clip (S key); filmstrip timeline; all audio on one Web Audio clock    |
| 2026-11-15 | Discord embeds fixed     | A small embed copy (≤720p, 30 fps, ~8 MB) so Discord's crawler doesn't give up on big clips            |
| 2026-11-11 | Compression and import   | Server H.264 compression queue, favorites kept on the server, desktop folder import                    |
| 2026-11-11 | Review bugs fixed        | All 13 bugs deferred by reviews and the final review's 9 minors fixed (see "Next")                    |
| 2026-11-11 | Linux update notice      | The Linux package checks GitHub and shows the command that installs a newer release; autostart follows the installed copy |
| 2026-11-11 | v0.1.10                  | In-app logo matches the app icon; login hint removed                                                   |
| 2026-11-11 | v0.1.8, first release    | Signed Windows installer on GitHub Releases; installed copies update themselves                        |
| 2026-11-11 | Desktop v1 complete      | Feed tab, installer CI, AUR package, auto-update; final whole-branch review: Ready                     |
| 2026-11-10 | Desktop app built        | Game detection, recorders (libobs on Windows, gpu-screen-recorder on Linux), hotkeys, tray, upload, library, editor, settings |
| 2026-11-10 | Server merged to `main`  | Fastify + Postgres, tus uploads, website, Discord share page, 83 tests                                 |
| 2026-11-09 | Linux capture spike      | gpu-screen-recorder costs 3.4% FPS; libobs through the KDE portal (7–11%) rejected                     |

## Now: prove v1 on real machines

v1 is done when a friend on Windows installs Klipt, saves a clip in a game, uploads it and shares the
link, with no help.

- [x] **Update path.** Checked by the owner on Windows: the installed copy offers the new version and
      "Restart to install" works.
- [x] **Game detection on Windows.** A clip saved in WARDOGS got the right game.
- [x] **Linux manual checks.** The owner uses the Linux app every day (gsr save, hotkey, tray, upload).
- [x] **Install instructions for friends.** `/get-app` (2026-11-16): new accounts land there, and
      it's in the top bar. Download button (newest installer via the release's `latest.json`), the
      SmartScreen step ("More info → Run anyway"), the server address to log in with, the save
      shortcut, and the Arch command. Still missing: a screenshot of the SmartScreen window.
- [ ] **C9 in a real game (owner's PC).** FPS cost under 5% (60 s off vs 60 s on, FPS uncapped).
      Measured 2026-12-17 in WARDOGS (GPU-bound, 198–199 FPS paused): DXGI capture cost **~9%**
      (180–181); Windows Graphics Capture, now the default, **~5.5%** (187–188), same clips. Next:
      measure again with NVENC's adaptive quantization off (2026-12-27: it ran on the game's cores),
      and compare video memory (Task Manager → Details → Dedicated GPU memory); try HAGS off;
      check an exclusive-fullscreen game still records with WGC.
      Details in the C9 row of `docs/superpowers/specs/2026-11-09-klipt-capture-decision.md`.
- [ ] **Windows checks.** Checked on the owner's PC on 2026-12-17 (dev.182, WARDOGS running):
  - [x] Screenshot capture: gdigrab got a clean frame of WARDOGS (borderless). Exclusive
        fullscreen and DPI scaling still unchecked.
  - [x] Screenshot shortcut: Alt+Shift+` saved a screenshot in game.
  - [x] Subtitles with a non-ASCII path: a burn-in with every path under `Šromovský ľščťžý\`
        drew Slovak letters and an emoji. `a_subtitled_export_draws_text` now runs on Windows too
        (its folder name had a `:`, which Windows forbids).
  - [x] Full recording in the recorder: a clip saved during a recording, then the recording;
        both decode cleanly with game and mic tracks. NVENC load went up ~4 points (one shared
        encoder). Still to do in the app: the Record button/tray, and quitting during a recording.
  - [x] Whole test suite on Windows: 570 app tests (export, Combine, parts, import, mutes, upload
        resume, disk checks) and 45 recorder tests with real OBS. Two media-server tests flaked
        under game load and passed on their own.
  - [ ] Folder import in the app itself (its tests pass on Windows).
  - [x] **Bug found and fixed:** the mic track was silent. libobs's "default" mic is the
        *communications* default, which Steam Remote Play's virtual mic held. The recorder now
        uses Windows' normal default mic and follows changes to it (`76edb0d`).
- [ ] **Check the 2026-11-21 additions on Windows.**
  - [x] The log file: `%APPDATA%\app.klipt.desktop\logs\klipt.log`.
  - [x] GPU name from the registry: "NVIDIA GeForce RTX 3070 Ti, driver 32.0.16.2147", readable
        without admin rights.
  - [ ] The overlay hint with NVIDIA/AMD software running.
- [ ] **Input display on Windows** (Raw Input): turn it on, play, save, check the editor's Inputs.
- [ ] **Friends join on their own.** The server deploys itself; nobody is pushed to install. When a
      friend with an RTX 40xx or an AMD card (the AMF encoder is still unverified) starts using it,
      note anything they get stuck on.

## Next: fixes found in review

The 13 small bugs that reviews deferred were all fixed on 2026-11-11 (commits `4eeba85`…`804e089`):
in-game notice for a save that didn't happen, one message per recorder failure, the missing-recorder
warning shown once, more non-game Steam tools ignored, the real game exe found behind Proton/Steam
Runtime wrappers, a corrupt `mappings.json` or `library.db` kept aside instead of lost or crashing,
logout stopping uploads cleanly, the editor's play blip, keyboard menus and dialog focus, disk-full
ffmpeg failures keeping the upload, share ids and invite codes kept out of server logs, and the
website's error messages, visibility button and empty states.

The 9 minors the final whole-branch review parked (`.superpowers/sdd/2026-11-09-klipt-desktop/final-review.md`,
M-1 to M-9) were fixed the same day: website links at a server subpath, media server limits and
CORS, a dead login cleared on a feed 401, "still starting" during the gsr encoder retry, gsr
listings with a deadline, no restart toast while paused, login saving under the settings lock, feed
media kept on the server, and an unwritable clips folder refused in Settings.

Open bug, put off by the owner on 2026-11-28 ("hope it's just a Linux bug"):

- [ ] **Editor sound is unrecognizable on Bluetooth headphones (Linux).** Owner's BT headphones
      (A2DP SBC-XQ); the wired HyperX is fine; Windows not checked. The sound is fine for about the
      first second of playback, then turns bad; clicking elsewhere on the timeline makes it fine
      again (for a moment). Recorded from Klipt's own Web Audio stream (`pw-record --target <its
      serial>`): ~73% exact silence, short bursts every ~10 ms, so it is broken before PipeWire
      mixes it; PipeWire shows no xruns. Ruled out: BT headset profile, sample rate (the context runs
      at 44.1 kHz, resampled fine elsewhere), `PULSE_LATENCY_MSEC` (WebKit's pulsesink ignores it),
      decoding (WebKit decodes the tracks like ffmpeg). A standalone WebKitGTK page with the same
      tracks + a muted playing video plays clean, except after its context idled ~2 min, but
      suspending the context while idle did not fix the real editor. Next suspect: something the
      editor does about a second into playback, e.g. the video `playbackRate` nudges that follow
      the audio clock (the muted video still opens its own audio stream).

## Planned features (chosen 2026-11-11)

The owner picked these from two lists of suggestions. None has a spec yet.

| Feature                    | What it means                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| New clips from friends     | **Done.** The app checks the feed every 2 min; the Feed tab shows how many friends' clips are new since you last opened it; "Notify me when a friend shares a clip" (Settings → General, on by default) |
| Local storage cleanup      | **Done.** Settings → Clips folder shows its size; "Delete old clips from this PC" (off by default, 30 days) runs at startup, every 6 h and on save, keeping uploaded, favorite and uploading clips |
| Leave voice chat out       | **Done (Linux).** Voice chat apps (Settings → Audio, default discord, vesktop) are recorded on their own track and left out of the game track; the editor has a Voice chat slider. Windows keeps voices in the game sound (OBS can't record "all but these apps") |
| Favorites and search       | **Done.** Star clips in My clips (Favorites filter); search by title and game in My clips, by title, game or friend in the Feed and on the website (`?q=`) |
| Views and "seen by"        | **Done.** Each friend counts once (never the owner), plus every logged-out play; counts on the website and in the app; the owner sees "Seen by …" on the share page and in My clips |
| Your storage on the server | **Done.** "N clips · 1.5 GB on the server" on the website's My clips and in Settings → Account; admins see it per user. No quotas |
| Thumbnail handle           | **Done.** A thumbnail marker above the editor's trim bar (kept inside the cut); saving redraws the local thumbnail, and an upload sends the frame for the Feed, website and Discord thumbnail |
| Tag friends in a clip      | **Done.** Pick "Who's in it" when uploading (or "Tag friends" on the share page); tagged feed clips show on their profiles, "With …" on the share page and player, and an "I'm in it" filter in the Feed and on the website |
| Next clip suggestion       | **Done (desktop Feed).** When a clip ends, "Up next" offers the next one (Play next / Replay, no autoplay); ← → and header arrows move between clips |
| Download on the share page | **Done.** A Download button saves the video as "<title>.mp4" (`/media/<id>.mp4?download=1`)       |
| Screenshots                | **Done (needs a Windows check).** A screenshot shortcut (default Alt+Shift+`, Settings → Hotkey) or the Screenshot button saves a PNG next to the clips; Clips / Screenshots filters in My clips, the Feed and on the website; screenshots upload and get a share page. Windows grabs the desktop with ffmpeg gdigrab: exclusive-fullscreen games may come out black |
| Sign up from a share link  | **Replaced.** The form beside the clip and `SHARE_SIGNUP` went with open sign-up (`eb9ece6`): anyone can sign up at `/signup`, a referral link makes you friends with whoever sent it, and a clip's end card offers "Create an account" to logged-out visitors |
| Profile stats              | **Done (website).** Profiles show clips, total views and the most-watched clip (over what the viewer may see); clips per game are the game chips' counts |

Turned down: a save-and-share hotkey (clips are always trimmed before sharing), choosing the clip
length at save time, moment markers, autoplaying the next clip. Not now: automatic Discord posts, a
weekly highlights page. Not picked (yet): keyboard trimming, re-trim after upload, loudness
evening, links to a moment, per-game recording settings, recording the game's monitor.

## Planned: My clips and Feed polish (chosen 2026-11-13)

Picked by the owner after the sticky page header and the "+N more" game chips (`d057028`). All but
slow motion built on 2026-11-20, one commit each; item 10 was dropped.

| # | Item                               | What it means                                                                                      |
| - | ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1 | Keep filters and scroll position   | **Done.** My clips and the Feed stay alive while hidden, so filters, scroll and loaded clips are kept for the session |
| 2 | Sticky day headings                | **Done.** "Today", "Yesterday"… stay pinned under the page header while their clips scroll |
| 3 | Feed loads older clips by itself   | **Done.** The next page loads as you near the end; "Load older clips" only comes back after a failed page |
| 4 | Compact header when scrolled       | **Done.** Once scrolled, the subtitle goes and the title shrinks |
| 5 | "Clear filters" on empty results   | **Done.** In My clips and the Feed |
| 6 | Same filter style on both pages    | **Done.** The Feed uses segmented groups too: All / I'm in it / Favorites, and Everything / Clips / Screenshots |
| 7 | Game counts follow every filter    | **Done.** My clips' game chips count what the place, media and search filters let through; a picked game keeps its chip at 0 |
| 8 | `/` focuses search                 | **Done.** In My clips and the Feed; the field shows the key while empty |
| 9 | Select several clips               | **Done.** A check box on each card (or Ctrl+click; Shift+click selects a run, Ctrl+A all, Esc clears); a bar to star, set game, upload (one after another) or delete them together |
| 11 | Right-click a clip card           | **Done.** Opens the ⋯ menu, in My clips |
| 12 | Hover preview                      | **Done.** Clips on this PC play the kept part muted, served with no audio track (a muted stream once made PipeWire start Klipt muted). Feed, profile and upload-only cards play the server's existing small embed copy (2026-12-13); a separate sound-free preview copy was turned down (2026-11-20) |
| 13 | "New" dot on Feed cards            | **Done.** Friends' clips shared since you last opened the Feed get a dot by the title |
| 14 | Slow motion in the editor          | **Not now.** Frame-by-frame stepping is done (2026-11-16); setting parts of a clip to 0.25×/0.5× waits |

Not now: sorting by size, length or views; moving between cards with the arrow keys. Dropped: undo
instead of "Are you sure?" (item 10).

## Planned: recording and multi-clip editing (chosen 2026-11-20)

Asked for by the owner. Item 1 is built and merged to `main` (plan: `docs/superpowers/plans/2026-11-20-full-recording.md`); items 2 and 3 are built (2026-11-22, no spec).

| # | Feature                          | What it means                                                                                      |
| - | -------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1 | Full recording (start/stop) — **built 2026-11-20, on `main`; needs a Windows check** | Besides the replay buffer, a shortcut (default Ctrl+Alt+Backquote), a Record button in My clips and a tray item start and stop a normal recording of any length, saved to `<clips>/Recordings/` and into the library with a recording marker. Linux: gsr `-ro` + SIGRTMIN in the same process (one encoder). Windows: a libobs `ffmpeg_muxer` output sharing the replay buffer's encoders. Recordings follow the normal cleanup rule. Settings, pause, game exit and quit never cut a running recording |
| 2 | Several clips from one recording — **built 2026-11-22; untested in the app** | One part at a time: set the trim (drag, or I / O at the playhead), press "New clip", name it, repeat. In the editor, mark several parts of one clip or recording and export each as its own clip (own title, game kept, own thumbnail), without touching the source |
| 3 | Combine clips into one upload — **built 2026-11-22; untested in the app** | Pick several clips (e.g. from the multi-select bar in My clips) and join them in order into one video that uploads as a single clip; each part keeps its own trim. Moved here from "Merging clips in the editor" under Later |

## Planned: safety and editor additions (chosen 2026-11-20)

Picked by the owner from a list of suggestions (item 8 added 2026-11-22). Items 1–5 and 8 are built
(see "Where Klipt is today"; spec `docs/superpowers/specs/2026-11-22-uploads-and-recording-safety-design.md`);
the rest have no spec yet.

| # | Feature                          | What it means                                                                                      |
| - | -------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1 | ~~Recording safety~~ (done 2026-11-23) | While a full recording runs, show its length and size; warn when the disk runs low, and stop the recording cleanly before the disk fills so the file isn't lost |
| 2 | ~~Mute or duck part of a lane~~ (done 2026-11-22) | In the editor, drag over part of one audio lane (game, mic, voice chat) to silence it or turn it down, without cutting the video; kept in exports and uploads |
| 3 | ~~Uploads survive a restart~~ (done 2026-11-23) | An upload cut off by quitting Klipt, a crash or sleep resumes on the next launch (tus already resumes; the desktop keeps the queue) |
| 4 | ~~Copy link when the upload is done~~ (done 2026-11-23: on a button, owner's choice) | Closing the editor while an upload runs still copies the share link to the clipboard when it finishes, with a notification |
| 5 | ~~Albums~~ (done 2026-11-22)     | Gather clips (your own or friends') into a named album with one share link, e.g. "Best of the tournament" |
| 6 | Draw on the clip                 | Arrows, circles and boxes placed on the video for part of a clip, on their own editor lane like subtitles; burned into exports and uploads |
| 7 | ~~Download all my clips~~ (done 2026-12-10) | Account → Your data on the website and in the app: one zip of everything you uploaded (Clips/, Screenshots/, GIFs/ folders, "<date> <title>" names), streamed by the server without compression, ZIP64 past 4 GiB (`GET /api/me/clips.zip`). The JSON "Download my data" stays beside it |
| 8 | ~~Zoom the editor timeline~~ (done 2026-11-22) | Zoom in on the timeline (Ctrl+scroll or a slider) to place cuts, subtitles and markers precisely on long clips and recordings; scrolls sideways and follows the playhead. Added by the owner 2026-11-22 |

## Planned: public Klipt follow-ups (chosen 2026-11-29)

Picked by the owner after sign-ups opened. No spec yet. Server backups are covered: Proxmox Backup
Server backs up the whole LXC every night. No SMTP for now.

| # | Feature                     | What it means                                                                                      |
| - | --------------------------- | -------------------------------------------------------------------------------------------------- |
| 1 | ~~Report a clip~~ (done 2026-11-29) | A Report link on clips and profiles; reports land in an admin queue where the admin can hide or delete the clip or disable the user |
| 2 | ~~Block a user~~ (done 2026-11-29) | Ends the friendship, stops re-friending through referral links, hides their clips and their tags of you |
| 3 | ~~Recovery codes~~ (done 2026-11-29) | One-time codes shown at sign-up let a user set a new password without the admin                    |
| 4 | ~~Big upload notice~~ (done 2026-11-29) | Strangers upload normal-sized clips freely; a big one notifies the admin with the user and the clip, and the admin can act on either |
| 5 | ~~Shortcut test in onboarding~~ (done 2026-11-29) | The shortcut step asks the user to press it, records a short test clip and plays it back so they can check it looks right; a step to pick which monitor is recorded. Every step can be skipped |
| 6 | ~~Patch notes in the app~~ (done 2026-11-29) | "What's new in vX.Y.Z" after an update: short, plain, no fluff. Earlier idea: shown the first time Klipt opens after the update, a Settings link to past notes, grouped New / Fixed, written in a `desktop/CHANGELOG.md` section the release script requires before tagging (moved up from Later) |
| 7 | ~~Friends can see your favorites~~ (done 2026-11-29: shown by default, a switch hides it) | Favorites as a built-in album on your profile `/u/<name>` and in the app (made by the system, can't be renamed or deleted). Only uploaded clips the viewer may already see; local-only favorites stay private. Open: visible by default, or a Settings switch to hide it (moved up from Later) |
| 8 | ~~Windows smoke test in CI~~ (done 2026-11-29; informational until it has passed on CI) | CI starts the built Windows app, records a few seconds and checks that a clip was saved |
| 9 | ~~Account page redesign~~ (added and done 2026-12-06) | The website's `/account` is one long left-aligned column of panels, with empty space on the right on wide screens. Redesign it: group the sections (profile and looks, security, your data and deleting the account, notices), and use the width |

## Planned: editor, recording and Feed additions (chosen 2026-12-08)

Picked by the owner from a comparison with other clipping apps (Medal, Outplayed, ShadowPlay,
SteelSeries Moments). No spec yet.

| # | Feature                     | What it means                                                                                      |
| - | --------------------------- | -------------------------------------------------------------------------------------------------- |
| 1 | ~~GIF / short loop export~~ (done 2026-12-08) | Editor → GIF (kept part ≤ 10 s, no sound; 480 px / 15 fps, smaller steps until ≤ 8 MB) uploads to the server's own `gifs` table; the link `/media/<id>.gif` is the picture itself, so Discord shows only the GIF and its ☆ favourites keep it. A GIFs screen in the app lists yours (click = copy link, delete). Owner-only, never in the Feed; re-making gives a new link. GIFs count in your storage and the admin's totals; the admin page (website and app) lists everyone's latest 60 with Delete (the owner gets a clip-deleted notice titled "GIF: …") |
| 2 | Slow motion                 | Set parts of a clip to 0.25× / 0.5× in the editor; kept in exports and uploads (put off on 2026-11-13, now picked) |
| 3 | Audio fades and music       | Fade in/out at the clip's start, end and cuts; an added music lane for montages (pairs with Combine) |
| 4 | Per-game recording settings | Override the buffer length, FPS, quality or audio per game, or don't record a game at all          |
| 5 | ~~Emoji reactions~~ (done 2026-12-09) | "My honest reaction": anyone who can open a clip, logged-out visitors included, picks one of 💀 😂 🔥 😳 🗿 😐 (one per person; picking another moves it, again takes it back). Spec `docs/superpowers/specs/2026-12-09-emoji-reactions-design.md` |
| 6 | ~~Trash~~ (done 2026-12-13) | Deleted clips go to "Recently deleted" for 30 days, then are removed for good; Restore brings them back. Covers both places (owner, 2026-12-08): on this PC a deleted clip moves to a hidden trash folder in the clips folder (size shown, Empty trash button), and the automatic "Delete old clips" cleanup sends clips there too; on the server a deleted clip is hidden at once (its link says it was deleted) and Restore brings the same link back |

## Planned: editor effects (chosen 2026-12-11)

Picked by the owner together with drop links (built first, 2026-12-11). Order agreed: noise
removal, then meme effects. No spec yet; each starts with brainstorming.

| # | Feature                     | What it means                                                                                      |
| - | --------------------------- | -------------------------------------------------------------------------------------------------- |
| 1 | Mic noise removal           | An option in the editor to clean background noise from a chosen audio track (e.g. the mic), kept in exports and uploads |
| 2 | Meme effects (built 2026-12-15, branch `meme-effects`; spec `docs/superpowers/specs/2026-12-15-meme-effects-design.md`) | Common meme bits inserted into a clip ("To be continued", "Hold up, wait a minute", vine boom, airhorn…). Owner's words: "some completely pause the video, play the effect video and then back to video, some are just overlays, some are just sounds; it needs some good system". So three kinds: inserts that pause the clip, overlays on top of it, and sounds only. Kept in exports and uploads |

## Later: after v1

Ideas the spec left out of v1 on purpose, or that came up while building. Nothing here is committed.

| Idea                                  | Why it waits                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| Linux AppImage or Flatpak, built in CI | Only the owner uses Linux today; the AUR package covers that                 |
| Disk replay buffer on Linux           | gsr's disk replay mode doesn't trim, so Linux keeps the buffer in RAM in v1  |
| HDR tone-mapping                      | v1 records 8-bit SDR; HDR desktops may give washed-out clips                 |
| Steam Deck / SteamOS Gaming Mode      | Needs gamescope capture; nobody in the group has asked                       |
| GNOME and X11 on Linux                | v1 targets KDE Plasma on Wayland only                                        |
| Code signing                          | Costs money; it would remove the SmartScreen warning and make a Program Files install practical |
| Speech-to-text subtitles              | Subtitles are typed by hand for now; the owner deferred automatic ones          |
| Comments, notifications               | Emoji reactions were picked on 2026-12-08; comments stay out for now         |
| Several qualities per clip on the server | The server compresses every clip to H.264 and makes a small Discord copy; picking a quality in the player is still out |
| A Beta channel for friends            | A Stable / Dev switch for admins shipped on 2026-12-13 (v1.16.0). Offering untested builds to friends who opt in is still undecided |

## Open questions

- **Should friends get untested builds?** Since 2026-11-27 only `pnpm release` tags reach friends.
  Admins can switch to Dev builds of `main` (2026-12-13); opening that to friends is undecided (see
  "Later").
- **Is the AUR package enough for Linux,** or does a friend on another distro need an AppImage?
