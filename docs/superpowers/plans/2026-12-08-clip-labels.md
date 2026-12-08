# Clip labels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Personal labels (name + colour) on clips in My clips, synced through the account, with a filter row.

**Architecture:** Server owns `labels` + `clip_labels`; the desktop core mirrors both in `library.db` and syncs like favorites (`sync_pending` field `labels`, plus a `sync` column on label rows). The UI reads labels through a small store and filters in `myClips.ts`.

**Tech Stack:** Fastify + Drizzle (Postgres, PGlite tests, vitest); Tauri 2 / Rust (rusqlite); Svelte 5 (runes), vitest.

**Spec:** docs/superpowers/specs/2026-12-08-clip-labels-design.md

## Global Constraints

- Colours: `red|orange|yellow|green|teal|blue|purple|pink`. Names trimmed, 1–32 chars, unique per user case-insensitively (enforced by the app).
- Label ids: lower-case UUID strings made by the app (`^[0-9a-f-]{36}$`).
- ≤ 50 labels per clip in `PUT /api/clips/:id/labels`.
- Clip JSON `labels` only for the clip's owner. Older desktop apps must keep working (no changes to existing fields/routes).
- New UI strings in `desktop/src/locales/en.json` and `sk.json` (Slovak tykanie). Minimal dialogs, no help text.
- Never run prettier. Server migrations via `pnpm drizzle-kit generate` in `server/` (next is 0024).

## Review Focus

- Deleting a label while clips carry it: local clips and the filter drop it; no stale pill. (Task 2 test `delete_label_strips_it_from_clips`.)
- A label edited offline, then the server list arrives: pending rows aren't overwritten. (Task 3 test `pull_keeps_pending_labels`.)
- A local clip uploaded later carries its labels up. (Task 2 test `upload_marks_labels_pending` — via `mark_sync_pending` path in `commands.rs` upload finish.)
- Another user's label id sent to `PUT /api/clips/:id/labels` is ignored, and `PUT /api/labels/:id` on someone else's id is 404. (Task 1 tests.)
- Filter row with a hidden (excluded) label plus "No label": both apply. (Task 4 test.)

---

### Task 1: Server labels

**Files:**
- Modify: `server/src/db/schema.ts` (tables `labels`, `clipLabels` after `clipFavorites`)
- Create: `server/src/db/migrations/0024_*.sql` (generated)
- Create: `server/src/labels/repo.ts`, `server/src/labels/routes.ts`; register in `server/src/app.ts`
- Modify: `server/src/clips/repo.ts` (`labelsExpr(viewerId)` selected beside `favorite`), `server/src/clips/routes.ts` (`toClip` adds `labels` when owner), `packages/shared/src/api.ts` (`Clip.labels?: string[]`, `Label { id; name; color: LabelColor }`, `LABEL_COLORS`)
- Modify: `server/src/users/account.ts` (export includes `labels: {id,name,color,clipIds}[]`)
- Test: `server/test/labels.test.ts`, extend `server/test/gdpr.test.ts`

**Interfaces — Produces:** `GET /api/labels` → `Label[]` oldest first; `PUT /api/labels/:id {name,color}` → `Label` (404 other user's id, 400 bad body); `DELETE /api/labels/:id` → 204 always for own/missing; `PUT /api/clips/:id/labels {labels:string[]}` → 204 (403 not owner, 404 missing); clip JSON `labels: string[]` (sorted by label created_at) for owner only.

- [ ] Write `labels.test.ts`: create/update/list; other user PUT same id → 404; DELETE removes from clips; clip labels set+list on `scope=mine` and `GET /api/clips/:id`; friend sees no `labels` key in feed; foreign label id ignored; non-owner → 403; bad colour → 400.
- [ ] Run `pnpm --filter @klipt/server test labels` → FAIL.
- [ ] Implement schema, generate migration, repo, routes, toClip, shared types, GDPR export.
- [ ] Run `pnpm --filter @klipt/server test && pnpm --filter @klipt/server typecheck` → PASS.
- [ ] Commit `feat(server): clip labels`.

### Task 2: Desktop library storage

**Files:**
- Modify: `desktop/src-tauri/src/library/db.rs` (migration: `CREATE TABLE labels (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, created_at INTEGER NOT NULL, sync TEXT NOT NULL DEFAULT '')`; `ALTER TABLE clips ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'`; `labels` in COLUMNS at index 35, COLUMN_COUNT 36; `clear_sync_pending` compares `labels`; `apply_server` copies `ServerFields.labels`)
- Modify: `desktop/src-tauri/src/library/mod.rs` (`Clip.labels: Vec<String>`, `Label { id, name, color }` serde camelCase)
- Modify: `desktop/src-tauri/src/commands.rs` (upload finish marks `labels` pending when non-empty; commands below), `lib.rs` (register)

**Interfaces — Produces (Library):** `labels() -> Vec<Label>` (not `sync='delete'`, by created_at); `save_label(&Label) -> Result<()>` (sets sync `put`; `AppError::InvalidInput` on duplicate name / bad colour / bad length); `delete_label(id)` (sync `delete`, strips id from every clip's list without marking clips pending); `set_labels(clip_id, &[String])` (keeps only known ids, dedup); `pending_label_syncs() -> Vec<(Label, String)>`; `clear_label_sync(id, sent_sync)`; `replace_labels_from_server(&[Label])` (rows with sync `''` replaced/removed, pending rows kept).
**Commands:** `list_labels() -> Vec<Label>`, `save_label(label) -> Label` (id generated when empty, `uuid` v4), `delete_label(id)`, `set_clip_labels(id, labels: Vec<String>)` via `edit_synced(..., "labels", ...)`. `save_label`/`delete_label` spawn the label push (Task 3).

- [ ] Tests in db.rs: `labels_round_trip`, `duplicate_label_name_refused`, `delete_label_strips_it_from_clips`, `set_labels_drops_unknown_ids`, `apply_server_copies_labels_unless_pending`, `upload_marks_labels_pending` (labels pending only when clip is uploaded, existing `mark_sync_pending` rule).
- [ ] `cargo test -p klipt-desktop labels` → FAIL, implement, → PASS.
- [ ] Commit `feat(desktop): labels in the library`.

### Task 3: Desktop sync

**Files:** `desktop/src-tauri/src/server_clips.rs` (+ `labels_sync.rs` if it grows)

**Interfaces — Produces:** `sync_labels(app, client, saved)` — push pending label rows (`PUT`/`DELETE /api/labels/:id`; 404 on PUT = id taken: drop row), then `GET /api/labels` → `replace_labels_from_server`. Called at the start of `my_uploads` (before `push_pending_with`, so clip label pushes reference existing labels) and from `spawn_label_push(app)`. `push_pending_with` sends field `labels` via `PUT /api/clips/:id/labels`. `server_fields` reads `labels`. New command `set_upload_labels(id, labels)` for online-only clips (direct PUT, then `apply_server`).

- [ ] Pure test `pull_keeps_pending_labels` (db level) + unit test that `server_fields` parses `labels`.
- [ ] Implement, `cargo test` and `cargo check` → PASS.
- [ ] Commit `feat(desktop): sync labels with the server`.

### Task 4: UI logic

**Files:** `desktop/src/lib/api.ts` (`Label`, `ClipView.labels: string[]`, `MyUpload.labels?`, commands `listLabels/saveLabel/deleteLabel/setClipLabels/setUploadLabels`), create `desktop/src/lib/labels.svelte.ts` (store: `labels.list`, `loadLabels()`, `labelColor(color) -> css var`), `desktop/src/lib/myClips.ts`, test `myClips.test.ts`.

**Interfaces — Produces:** `labelsOf(item: MyClip): string[]` (local: clip.labels, or the upload's when the local list is empty and not uploaded-pending — use local when non-empty); `LabelFilter = { only: string[]; hide: string[]; none: boolean }`; `matchesLabels(item, f)`; `visibleClips(..., media, labels?: LabelFilter)`; `labelCounts(items) -> Map<id, number>` + unlabelled count; `bulkLabelState(items, id) -> "all"|"some"|"none"`.

- [ ] Tests: only (AND), hide, none, hide+none, counts, bulk state.
- [ ] `pnpm --filter klipt-desktop test myClips` → FAIL → implement → PASS.
- [ ] Commit `feat(desktop): label filtering logic`.

### Task 5: UI

**Files:** create `desktop/src/components/LabelPicker.svelte` (modal: rows with check/partial state, rename inline, 8 swatches, delete with confirm, "New label" field), `LabelFilter.svelte` (row under GameFilter, hidden when no labels; click toggles only, right-click toggles hide, "No label" chip), `LabelPills.svelte`; modify `ClipCard.svelte`/`OnlineClipCard.svelte` (pills under title, menu item **Labels…** → `onlabels`), `views/Library.svelte` (filter state, Clear filters, bulk **Label** button, picker wiring, optimistic updates), `views/Editor.svelte` (label button by the star), locales EN+SK, colours as CSS vars in the app stylesheet for both themes.

- [ ] Implement; `pnpm --filter klipt-desktop check && pnpm --filter klipt-desktop test` → PASS.
- [ ] Screenshot check with the mocked-Tauri harness if it's still in scratchpad; otherwise note untested visually.
- [ ] Commit `feat(desktop): label clips and filter by label`.

### Task 6: Docs

- [ ] `desktop/CHANGELOG.md` `## Next`: one line. `docs/ROADMAP.md`: Done row. Commit `docs: labels`.
