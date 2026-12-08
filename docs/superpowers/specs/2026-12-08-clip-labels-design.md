# Clip labels

## Why

The owner sorts clips while making compilations: "used" for clips already in a compilation,
"needs edit" for long clips that still need reviewing. Labels are personal workflow markers to
filter My clips by. Named **labels**, because "tag" already means tagging friends in a clip.

## Goals

- Make your own labels (name + one of 8 colours); a clip can carry several.
- Put labels on clips from the card's ⋯/right-click menu, from the selection bar (several
  clips at once) and in the editor.
- Pills on My clips cards; a Labels filter row in My clips.
- Synced through the account: work on every clip in My clips (local, online-only, both),
  follow you to another PC or a reinstall.

## Non-goals / anti-goals

- Not on the website, never visible to friends (no UI there, other users never get them in the API).
- Nothing automatic (exporting doesn't add "used").
- No labels on friends' clips (Feed); only your own clips.
- Must not break older desktop apps (new endpoints + a new field older apps ignore).

## Approaches considered

1. **Labels as their own items (picked).** Server `labels` + `clip_labels` tables; the app mirrors
   both and syncs like favorites. Rename/delete is one change.
2. A list of label names on each clip — renaming or deleting means rewriting every clip; colours
   need a home anyway.
3. Private albums as labels — free sync, but albums have pages, order and sharing; clutters Albums.

## Design

### Server (migration 0024)

- `labels`: `id` text PK (a UUID the app makes, so creating works offline and retries are
  idempotent), `user_id` → users (cascade), `name` text (1–32 chars, trimmed), `color` text
  (`red|orange|yellow|green|teal|blue|purple|pink`), `created_at`. Index on `user_id`.
- `clip_labels`: `clip_id` → clips (cascade), `label_id` → labels (cascade), PK both.
- `GET /api/labels` → your labels, oldest first: `{ id, name, color }[]`.
- `PUT /api/labels/:id` `{ name, color }` → creates or updates; 404 if the id is someone else's.
- `DELETE /api/labels/:id` → 204 (also when already gone); its clip links go by cascade.
- `PUT /api/clips/:id/labels` `{ labels: string[] }` (≤ 50) → replaces the clip's set. Owner only
  (403 otherwise). Ids that aren't your labels are ignored. 204.
- `Clip` JSON gets `labels?: string[]` (label ids) only when the viewer owns the clip.
- Labels are in the GDPR data export; account deletion removes them by cascade.

### App

- `library.db`: `labels` table (`id, name, color, created_at, sync` where sync is `''`, `put` or
  `delete`), and `clips.labels` TEXT JSON list of label ids (default `[]`).
- Clip labels sync exactly like favorites: field `labels` in `sync_pending`; uploads mark it
  pending when the clip has labels; `apply_server` copies the server's set unless pending.
- Online-only clips: a direct `PUT /api/clips/:id/labels`, then saved to linked local clips.
- Label list sync during `my_uploads` (and after a label edit): push pending `put`/`delete`
  first, then `GET /api/labels` replaces the local rows that aren't pending. Not logged in =
  labels still work locally and go up after login.
- Deleting a label strips it from every local clip (the server's cascade does the same there).
- Names are unique per user, case-insensitively (the app refuses a duplicate).

### UI

- Card ⋯ / right-click menu: **Labels ▸** checklist + **New label…**. Selection bar: **Label**
  button with the same list; picking adds to all selected, or removes when all have it.
- Editor: a label button next to the star with the same picker.
- Picker rows have rename / colour / delete (delete asks to confirm).
- Cards show small coloured pills under the title.
- My clips: a **Labels** row under the game chips, only when at least one label exists:
  `● name count` chips and **No label**. Click = only clips with it (several = all of them);
  right-click = hide clips with it (shown struck through); **No label** = unlabelled clips only.
  Filters reset like the other filters (Clear filters clears them too).
- Strings in EN and SK (tykanie). Dialogs minimal, no help text.

## Left to the builder

Exact pill/chip styling (follow game chips), picker component layout, colour hex values that fit
both themes.
