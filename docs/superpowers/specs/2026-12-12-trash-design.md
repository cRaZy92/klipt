# Trash ("Recently deleted")

Date: 2026-12-12. Roadmap: "Planned: editor, recording and Feed additions", item 6.

## Why

Deleting a clip is final today, on this PC and on the server. A misclick in the delete dialog, a
bulk delete over the wrong selection, or the automatic "Delete old clips" cleanup can lose a clip
for good. The trash makes every delete undoable for 30 days. The owner picked it from a comparison
with other clipping apps (2026-12-08) and wants it to cover both places.

## Goals

- A clip deleted **from this PC** or **from the server** goes to **Recently deleted** for 30 days,
  then it's removed for good. **Restore** brings it back exactly as it was: same title, edits,
  labels and thumbnail on this PC; same share link, tags, views, reactions, favorites and album
  entries on the server.
- The automatic cleanup sends clips to the trash too.
- **One list** in the app (owner's choice) that shows both places, with **filters** (owner asked
  for them). A clip deleted everywhere shows once, and one Restore brings back both copies.
- The website has the same for server clips (web/app parity).

## Non-goals

- GIFs: deleting one stays immediate *(Claude's call: small, owner-only reactions; easy to remake)*.
- "Remove from library only" (the file stays on disk) doesn't use the trash: nothing is deleted.
- Undo in the delete toast. The confirm dialog stays (the owner dropped "undo instead of confirm" on
  2026-11-13).
- Emptying the trash on its own when the disk runs low. A future idea if it ever matters.

## Anti-goals

- A deleted clip must never play, embed or show anywhere for anyone but its owner: Feed, profiles,
  albums, favorites, search, `/media`, Discord embeds, stats. A leak here is worse than no trash.
- Older desktop apps must keep working (see "Old apps").

## Approaches (picked: mark as deleted, in both places)

- **Server, picked: a `deleted_at` column on `clips`.** Every query that lists, counts or serves
  clips skips rows that have it. Related rows (tags, views, reactions, favorites, album items,
  labels) stay, so Restore is complete. Same pattern as the admin `hidden_at` flag.
- Server, rejected: move the row to a trash table. Its cascading rows (tags, views, reactions,
  album items) would be deleted with it, unless they were all moved too. That's more work, and a
  partial restore.
- **PC, picked: keep the library row with `deleted_at` and move the file to `<clips>/.trash/`.**
  Restore keeps edits, cuts, labels, thumbnail and inputs.
- PC, rejected: delete the row and keep only the file. Restore would be a bare import that loses
  every edit.

## Server

- Migration 0028: `clips.deleted_at timestamptz null`, with an index.
- `DELETE /api/clips/:id` by the **owner** sets `deleted_at = now()` (if it's already set, nothing
  changes). It cancels a running compression (`transcoder.cancel`) and blocks `/media` the same way
  `HiddenClips` does (the in-memory set covers both reasons). The files stay on disk.
- `DELETE /api/clips/:id` by an **admin on someone else's clip** stays a delete for good, with the
  notice as today *(Claude's call: moderation shouldn't be undoable by the uploader)*. The same
  goes for the admin delete paths (report queue, visitor clips).
- Visitor (drop-link) clips: their owner's delete sends them to the trash like any clip.
- New owner-only routes:
  - `GET /api/me/trash`: the owner's deleted clips (the normal clip shape plus `deletedAt` and
    `purgeAt`), newest deleted first.
  - `POST /api/clips/:id/restore`: clears `deleted_at`, unblocks `/media`, and queues compression
    again if it was cut off (the clip's previous transcode state decides).
  - `DELETE /api/clips/:id?forever=1`: removes a clip that's in the trash now (`removeClip`).
    On a live clip it answers 409, so the trash can't be skipped by accident.
  - `DELETE /api/me/trash`: empties it.
- Every other read skips deleted clips: lists, feed, profiles, albums (items skipped, counts too),
  favorites, tags, search, game chips, view/reaction endpoints, `/media`, `/c/<id>`, Discord
  embed, admin charts and user stats, achievements counts, the zip download. The builder goes
  through all ~31 `from(clips)` sites and the joins that reach clips. Easiest: one
  `liveClip` condition helper used everywhere, and tests that a deleted clip disappears from each
  endpoint.
- **Storage** ("N clips · 1.5 GB on the server", the admin per-user sizes) still counts trashed
  clips, since they're on disk until purged *(Claude's call)*. The clip count leaves them out.
- `/c/<id>` for a deleted clip: everyone else gets the normal "not found" page, so the link says the
  clip is gone. The **owner** sees "This clip is in Recently deleted. It will be removed on
  <date>." with a Restore button.
- `GET /api/clips/:id` for a deleted clip: 404 for everyone, owner included, so old apps treat it
  as gone. The trash list is the owner's way in.
- Replace upload (`finalize replaces`) aimed at a deleted clip answers `replace_missing`. The app
  then makes a new clip, as it does for a clip that's gone.
- **Purge**: the hourly cleanup in `main.ts` also removes clips with `deleted_at` older than 30 days
  (`removeClip`, files included).
- Deleting an account removes its trashed clips with everything else, as today.
- Admin pages: deleted clips stay out of the clip lists; a report about a clip that's in the trash
  can still be acted on (delete for good).

## PC (desktop core)

- `library.db` migration: a twin table `trashed_clips` (every `clips` column + `deleted_at` ms + `trash_path`); a deleted clip's row moves there, so no existing read needs a filter (plan decision, 2026-12-13).
- **Delete "from this PC"** and **"everywhere"** (local part), and the **automatic cleanup**, move
  the video file to `<clips>/.trash/<id>.<ext>`. The folder is hidden on Windows (attribute) and
  dot-named on Linux. The row stays, with `deleted_at` and the original path. The thumbnail,
  inputs and edits stay. A paused or queued pending upload of the clip is dropped. An active
  upload still refuses the delete (`AlreadyUploading`). The filmstrip job stops and the edit cache
  goes, as today.
- A clip whose file is already missing goes to the trash as a row only (nothing to move).
- Every library read skips deleted rows: My clips, Feed merges, combine, upload resume, cleanup,
  activity counts, labels, the hover preview, the media server. A new `trash()` read lists them.
- **Restore** moves the file back to its original path. If that name is taken, it adds " (2)" and
  so on. If the original folder is gone, it uses the clips folder root. Then it clears `deleted_at`.
- **Delete forever** removes the file in `.trash`, the row, the thumbnails and the inputs
  (today's `remove(id, true)`).
- **Purge**: the existing cleanup loop (startup + every 6 h) deletes trashed clips older than 30
  days for good.
- **Move clips folder** (`move_clips.rs`) carries `.trash/` along and updates `trash_path`.
- The import scanner and folder checks ignore `.trash/`.
- Settings → Clips folder: "Recently deleted: 1.2 GB", with an **Empty trash** button (confirm
  first). The folder size shown there includes the trash.
- "Delete old clips" text in Settings says the clips go to Recently deleted first.

## The list (app)

Opened from a **Recently deleted** button in the My clips header (trash icon + count, hidden when
the trash is empty) *(Claude's call: a rail item is too prominent for something rarely opened)*.
It's a screen (`view: "trash"`) with a back arrow to My clips.

```
← Recently deleted                                            [Empty trash]
[ All | On this PC | On the server ]   [ Everything | Clips | Screenshots ]   🔍 Search
──────────────────────────────────────────────────────────────────────────
[thumb] Ace on Mirage            CS2 · 0:42    PC + server   28 days left   [Restore] [⋯]
[thumb] Clutch 1v3               Valorant      Server        3 days left    [Restore] [⋯]
[thumb] screenshot 12-03         —             PC            12 days left   [Restore] [⋯]
```

- Rows are merged: a PC row whose `server_clip_id` matches a server trash item is one row, labeled
  "PC + server". Restore brings back both (the server first, then the file). If one side fails, the
  other still restores, and a toast names what failed.
- Filters: place (All / On this PC / On the server), media (Everything / Clips / Screenshots), and
  search by title and game. They work the same as in My clips (`lib/myClips` helpers where they
  fit). "PC + server" rows match both place filters.
- Sorted by deletion date, newest first. "N days left" counts down to the purge, and turns into a
  warning color at 3 days or fewer.
- ⋯ menu: **Delete forever** (confirm). For a "PC + server" row, it removes both copies.
- **Empty trash** empties what the current filter shows, with a confirm that says how many clips
  and how much space ("Delete 12 clips forever? Frees 3.4 GB on this PC.").
- Multi-select like My clips (check boxes, Ctrl/Shift+click) with Restore / Delete forever on the
  bar *(Claude's call: cheap reuse, useful after a bad bulk delete)*.
- Logged out or server unreachable: the list shows the PC items, and a line says server items
  couldn't load.
- Empty state: "Nothing deleted in the last 30 days."

## The website

- My clips gets a **Recently deleted (N)** link (only when N > 0) that opens `/me/deleted`: the same
  rows for server clips (thumbnail, title, game, days left, Restore, Delete forever), the media
  filter, search and Empty trash. Everything is server-side, so it needs no place filter.
- The website's delete confirm changes from "Delete this clip for good?" to "Move to Recently
  deleted? It's removed for good after 30 days."

## The delete dialog (app)

The choices stay. The explanations change:
- "From this PC": "Goes to Recently deleted for 30 days." (and today's "the upload stays" line when
  it's uploaded).
- "Everywhere": "This PC and the server. Both go to Recently deleted for 30 days."
- "Library only": unchanged.
The toast after a delete says "Moved to Recently deleted", with a **View** action that opens the
list. Owner prefers minimal text in dialogs: keep every line short.

## Old apps

- Old apps' `DELETE /api/clips/:id` now lands in the trash. They don't list deleted clips, because
  the server leaves them out. Their "Delete from server" toast still makes sense.
- An old app's PC delete stays a delete for good (old code). Nothing to do.
- Restore from an old app isn't possible, but the website covers it.

## Translations

New strings go in both `en.json` and `sk.json` (Slovak uses tykanie).

## Left to the builder

- The exact `liveClip` helper shape and how to enforce it (a test per endpoint is the bar).
- Where the "PC + server" merge lives (a `lib/trash.ts` like `lib/myClips.ts` is the obvious spot).
- How `/media` blocking is shared with `HiddenClips` (one set with reasons, or two sets).
- Windows hidden attribute on `.trash` (`SetFileAttributesW`, or skip it if it's awkward; the dot
  name already keeps it out of the way in Explorer listings sorted by name).
