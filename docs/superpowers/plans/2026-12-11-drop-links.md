# Drop Links Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A logged-in user makes a drop link; anyone opens it in a browser, uploads a video without an account, and gets a Klipt share link straight away.

**Architecture:** Visitor clips are normal `clips` rows owned by the link maker with `visitor = true`. A new `drop_uploads` table tracks each sender upload (slot reservation, state, sender token) independently of the `uploads` tombstone (whose `clip_id` FK can't point at a clip that doesn't exist yet). H.264/AAC files finish in the finalize request; anything else goes to a new `DropConverter` worker that runs regardless of `TRANSCODE` and beside the compression queue.

**Tech Stack:** Fastify + Drizzle (Postgres/pglite in tests) + @tus/server, vitest; server-rendered TSX pages + plain `server/public/*.js`; Tauri (Rust `site.rs` commands) + Svelte 5 desktop.

**Spec:** `docs/superpowers/specs/2026-12-11-drop-links-design.md`

## Global Constraints

- Drop link kinds: `single` (1 clip, expires 7 days after creation if unused) and `multi` (N from 2 to 10, stops after N clips or 24 h after creation).
- At most 10 open drop links per user.
- Drop code: random, ≥128 bits, URL-safe; URL `<base>/d/<code>`.
- Visitor clips: `visibility = 'link'`, no game, no tags, no albums, `recordedAt` = upload time, never in any list (Feed, My clips, profiles, favorites, albums, stats, achievements, storage totals, zip download).
- The maker may only rename or delete a visitor clip; every other clip-changing route refuses visitor clips (`403 { error: 'visitor_clip' }`).
- Reservation idle timeout: 1 hour without bytes → slot released.
- Rate limit on drop endpoints without a session: 10 upload starts per 10 min per IP.
- Conversion runs even with `TRANSCODE=off`; a converted clip gets `transcodeState: null`.
- Failed conversion copy: "Klipt couldn't read this video. Try another file or export it as MP4."
- Share page line for visitor clips: "Sent to <maker display name> via drop link".
- Account deletion: visitor clips move to the oldest active admin other than the deleted user; with none, they go with the account.
- Website copy is English only; every new desktop string goes into both `desktop/src/locales/en.json` and `sk.json` (Slovak uses tykanie).
- Old desktop apps must keep working: existing endpoints only gain fields, and they never return visitor clips in lists.
- Never run prettier.

## Review Focus

1. **A leaked multi link hammered in parallel**: 10 simultaneous POSTs on a 3-clip link must create exactly 3 reservations (test in Task 3).
2. **Sender reloads mid-upload**: the same sender token + tus URL resumes; a different token gets 404 (test in Task 3).
3. **Drop finalize retried** (double click / network retry) must not create two clips (test in Task 4).
4. **Server restart during conversion**: a `converting` row goes back to `preparing` and its `.src` file is still there (test in Task 5).
5. **Old desktop app lists My clips** via `GET /api/clips?scope=mine` and must not see visitor clips (test in Task 2).

---

### Task 1: Schema, migration and shared types

**Files:**
- Modify: `server/src/db/schema.ts` (clips table; new `dropLinks`, `dropUploads`)
- Create: `server/src/db/migrations/0027_drop_links.sql` + `meta/0027_snapshot.json` + journal entry (generated)
- Modify: `packages/shared/src/api.ts`
- Test: `server/test/db.test.ts` (existing migration test must still pass)

**Interfaces:**
- Produces (schema):
  - `clips.visitor: boolean('visitor').notNull().default(false)`; `clips.dropLinkId: uuid('drop_link_id').references(() => dropLinks.id, { onDelete: 'set null' })`.
  - `dropLinks` (`drop_links`): `id uuid pk defaultRandom`, `code text notNull unique`, `userId uuid notNull → users cascade`, `note text null`, `kind text enum ['single','multi'] notNull`, `maxClips integer notNull`, `clipsReceived integer notNull default 0`, `createdAt ts notNull defaultNow`, `expiresAt ts notNull`, `disabledAt ts null`. Index on `userId`.
  - `dropUploads` (`drop_uploads`): `uploadId text pk`, `dropLinkId uuid notNull → drop_links cascade`, `senderHash text notNull`, `state text enum ['uploading','preparing','converting','ready','failed'] notNull default 'uploading'`, `clipId text null` (no FK), `title text null`, `error text null`, `createdAt ts notNull defaultNow`, `lastActivityAt ts notNull defaultNow`, `finishedAt ts null`. Index on `dropLinkId`.
- Produces (shared `api.ts`):
  - `Clip.visitor?: boolean` (true only for visitor clips; additive).
  - `MyStorage.visitorClips?: number; MyStorage.visitorBytes?: number`.
  - `type DropKind = 'single' | 'multi'`
  - `interface DropLink { id: string; code: string; url: string; note: string | null; kind: DropKind; maxClips: number; clipsReceived: number; createdAt: string; expiresAt: string; state: 'open' | 'used' | 'expired' | 'off'; clips: DropLinkClip[] }`
  - `interface DropLinkClip { id: string; title: string; shareUrl: string; thumbnailUrl: string; sizeBytes: number; createdAt: string }`
  - `interface DropInfo { makerName: string; open: boolean; remaining: number; maxClips: number }`
  - `type DropUploadState = 'uploading' | 'preparing' | 'ready' | 'failed'` (the server maps `converting` → `preparing` in answers)
  - `interface DropUploadStatus { uploadId: string; state: DropUploadState; shareUrl: string | null; clipId: string | null; message: string | null }`
  - `interface AdminVisitorClip { id: string; title: string; shareUrl: string; thumbnailUrl: string; sizeBytes: number; views: number; createdAt: string; hidden: boolean; maker: { username: string; displayName: string } | null; dropLinkId: string | null }`

- [ ] **Step 1:** Add the columns/tables above to `schema.ts` with doc comments in the file's style.
- [ ] **Step 2:** Generate the migration: `cd server && pnpm exec drizzle-kit generate --name drop_links`. Expected: `0027_drop_links.sql` with two CREATE TABLEs and two `ALTER TABLE "clips" ADD COLUMN`.
- [ ] **Step 3:** Add the shared types and export them from `packages/shared/src/index.ts` if it re-exports by name.
- [ ] **Step 4:** Run `pnpm --filter @klipt/server test -- db` and `pnpm --filter @klipt/server typecheck`. Expected: pass.
- [ ] **Step 5:** Commit `feat(server): drop links schema`.

### Task 2: Keep visitor clips out of everything, and guard clip routes

**Files:**
- Modify: `server/src/clips/repo.ts` (`safetyCondition`, `getUserStorage`, `toClip` mapping if it lives here; else `server/src/clips/routes.ts`)
- Modify: `server/src/achievements/stats.ts` (every `from clips c where c.user_id = …` subquery adds `and not c.visitor`; `taggedIn`/`tagsGiven` too)
- Modify: `server/src/users/account.ts` (`clipArchiveEntries` skips visitor clips)
- Modify: `server/src/clips/routes.ts` (PATCH, thumbnail PUT, favorite, finalize `replaces`), `server/src/labels/routes.ts` (PUT clip labels), `server/src/albums/routes.ts` (`/api/albums/:id/clips/:clipId`)
- Test: `server/test/visitorClips.test.ts` (new)

**Interfaces:**
- Produces: `export function isVisitorClip(clip: Pick<ClipRow, 'visitor'>): boolean` and `export const visitorRefused = (reply) => reply.code(403).send({ error: 'visitor_clip', message: 'Clips sent through a drop link can only be renamed or deleted.' })` in `server/src/clips/repo.ts`/`routes.ts`.
- `toClip` adds `visitor: true` only when the row is a visitor clip (omit otherwise).

- [ ] **Step 1: Write failing tests** in `visitorClips.test.ts`, inserting a visitor clip row directly (`visitor: true, visibility: 'link'`) for user alice:
  - `GET /api/clips?scope=mine` (desktop token, no `x-klipt-api`, i.e. old app) → items exclude it; with a web session too.
  - `GET /api/clips?scope=user&username=alice`, `GET /api/users/alice/profile` stats, `GET /api/games?scope=mine` → exclude it.
  - bob favorites it via `/api/clips/:id/favorite` → 403 `visitor_clip`; alice's favorite → 403.
  - alice `PATCH /api/clips/:id { title: 'x' }` → 200 title changed; `{ visibility: 'public' }` → 403 `visitor_clip`; `{ tagged: [] }` → 403; thumbnail PUT → 403; labels PUT → 403; album add → 403; finalize with `replaces: <visitor id>` → 404 `replace_missing`.
  - `GET /api/me/storage` → `clips`/`bytes` exclude it; `visitorClips: 1`, `visitorBytes: <size>`.
  - `serverStats(db, alice.id).anyUploads` → 0.
  - `clipArchiveEntries` → no entry for it.
  - `DELETE /api/clips/:id` by alice → 204.
- [ ] **Step 2:** Run `pnpm --filter @klipt/server test -- visitorClips`. Expected: FAIL.
- [ ] **Step 3:** Implement: `safetyCondition` returns `and(not visitor, …)` in both branches (it's applied by `listClips`, `getProfileStats`, `listGames`); guards as listed; storage splits by `visitor`.
- [ ] **Step 4:** Run the new test file plus the whole suite (`pnpm --filter @klipt/server test`). Expected: all pass.
- [ ] **Step 5:** Commit `feat(server): visitor clips stay out of lists and can only be renamed or deleted`.

### Task 3: Drop link API and tus uploads with a drop code

**Files:**
- Create: `server/src/drops/repo.ts`, `server/src/drops/routes.ts`
- Modify: `server/src/uploads/tus.ts` (drop auth path), `server/src/app.ts` (register routes), `server/src/main.ts` (hourly `cleanupIdleDropUploads`)
- Test: `server/test/drops.test.ts` (new), helper `tusDropUpload` in `server/test/helpers.ts`

**Interfaces:**
- Produces (repo):
  - `DROP_IDLE_MS = 60 * 60 * 1000`, `MAX_OPEN_DROP_LINKS = 10`, `MAX_DROP_CLIPS = 10`, `SINGLE_TTL_MS = 7 days`, `MULTI_TTL_MS = 24 h`.
  - `createDropLink(db, userId, { kind, maxClips?, note? }): Promise<DropLinkRow>` throws `TooManyDropLinksError`.
  - `dropLinkState(row, now): 'open' | 'used' | 'expired' | 'off'` — `off` if `disabledAt` or the maker is disabled; `used` if `clipsReceived >= maxClips`; `expired` if `now >= expiresAt`.
  - `findOpenDropLink(db, code, now): Promise<{ link: DropLinkRow; maker: UserRow } | null>`.
  - `reserveDropSlot(db, link, uploadId, senderHash, now): Promise<boolean>` — in one transaction, locks the link row (`select … for update`), counts `drop_uploads` in `uploading|preparing|converting`, inserts only when `clipsReceived + active < maxClips`.
  - `hashSender(token: string): string` (sha256 hex). Sender token: 32–128 chars `[A-Za-z0-9_-]`.
  - `cleanupIdleDropUploads(db, dataDir, now): Promise<number>` — `uploading` rows with `lastActivityAt < now - DROP_IDLE_MS` → `removeUpload` + delete row; `failed` rows older than 1 day → delete row.
- Produces (routes):
  - `POST /api/drops` (session) `{ kind: 'single' } | { kind: 'multi', maxClips: 2..10 }`, plus optional `note` ≤ 60 chars → 201 `DropLink`; 409 `too_many_drop_links`.
  - `GET /api/drops` (session) → `DropLink[]`, newest first, including each link's visitor clips (`DropLinkClip[]`).
  - `POST /api/drops/:id/off` (session; maker or admin) → 204.
  - `GET /api/drops/code/:code` (no session) → `DropInfo`; unknown code 404.
- tus: requests with header `x-klipt-drop: <code>` and `x-klipt-drop-sender: <token>` (and no session) are drop uploads. POST: link must be open, `upload-length ≤ maxUploadBytes`, then `onUploadCreate` inserts the `uploads` row with `userId = maker.id` **and** reserves the slot (refusal → `410 { body: 'This drop link doesn\'t take clips anymore\n' }`). Other methods: the `drop_uploads` row must exist with the same link and `senderHash`, state `uploading`; PATCH updates `lastActivityAt`. Rate limit POST with a drop header: 10 per 10 min per IP.

- [ ] **Step 1: Write failing tests** (`drops.test.ts`):
  - create single → `kind: 'single', maxClips: 1, state: 'open'`, `url` = `http://localhost/d/<code>`, `expiresAt` = createdAt + 7 d; multi with `maxClips: 11` → 400; 11th open link → 409.
  - `GET /api/drops/code/:code` without session → `{ makerName: 'alice', open: true, remaining: 1, maxClips: 1 }`.
  - tus upload with drop headers, no session → 201 + PATCHes 204; `drop_uploads` row `state: 'uploading'`.
  - second POST on the single link → 410.
  - **10 parallel POSTs on a `multi, maxClips: 3` link → exactly 3 × 201.**
  - **PATCH with another sender token → 404; HEAD with the same token → 200 with the offset (resume).**
  - turned-off link (`POST /api/drops/:id/off`) → `open: false`, POST → 410; bob turning off alice's link → 403; admin → 204.
  - `cleanupIdleDropUploads` with `now` = +61 min frees the slot (POST works again) and removes tus files.
- [ ] **Step 2:** Run `pnpm --filter @klipt/server test -- drops`. Expected: FAIL.
- [ ] **Step 3:** Implement repo, routes and the tus branch (keep the existing session path unchanged; the drop path sets `raw.klipDrop = { link, maker, senderHash }` in the Fastify handler before `tus.handle`).
- [ ] **Step 4:** Run the drops and uploads test files. Expected: pass.
- [ ] **Step 5:** Commit `feat(server): drop links and uploads through them`.

### Task 4: Drop finalize, server thumbnail, status

**Files:**
- Create: `server/src/drops/finalize.ts`
- Modify: `server/src/drops/routes.ts`, `server/src/clips/media.ts` (`isPlayable(info): boolean` beside `assertPlayable`)
- Test: `server/test/dropFinalize.test.ts`

**Interfaces:**
- Consumes: Task 3 repo; `probeVideo`, `remuxFaststart`, `makeThumbnail`, `embedPlan`, `createEmbed`, `addBigUpload`, `removeUpload`, `removeTusData`.
- Produces:
  - `storeDropVideo(app, { id, source, log }): Promise<{ info: VideoInfo; sizeBytes: number; embedMade: boolean; embedPending: boolean }>` — remux to `<id>.mp4`, thumbnail at `thumbnailAtMs(duration)` to `<id>.jpg`, embed like finalize does. Used by finalize and by the converter.
  - `insertVisitorClip(db, { id, link, maker, title, info, sizeBytes, embedMade, embedPending, converted }): Promise<ClipRow>` — `visitor: true, visibility: 'link', dropLinkId, recordedAt: now, transcodeState: converted || !config.transcode.enabled ? null : 'queued'`; also increments `drop_links.clipsReceived` and sets the `drop_uploads` row `ready` with `clipId`, in one transaction.
  - `POST /api/drops/:code/clips` (sender headers) `{ uploadId, title? }` → `DropUploadStatus`. Title default: `"Clip"` when missing (the page sends the file name); ≤ 100 chars, trimmed.
  - `GET /api/drops/:code/uploads/:uploadId` (sender header) → `DropUploadStatus`; wrong token → 404.
- Flow: claim the `drop_uploads` row (`uploading` → `preparing` atomically; a repeat call answers the current status). `probeImage` true → refuse (`failed`, "Drop links take videos only."). `probeVideo` fails → `failed` with the spec's copy, slot released (row `failed`), tus files removed. Playable → `storeDropVideo` + `insertVisitorClip` → `ready`. Not playable → move the tus data file to `<dataDir>/drops/<uploadId>.src`, `removeUpload`, row stays `preparing`, `app.dropConverter.kick()`. Big-upload notice when the maker isn't admin and size ≥ `bigUploadBytes`, subject = maker.

- [ ] **Step 1: Write failing tests:** H.264 fixture → 200 `{ state: 'ready', shareUrl: 'http://localhost/c/<id>' }`; clip row `visitor: true, visibility: 'link', gameName: null`, `<id>.jpg` exists, `drop_links.clipsReceived = 1`; **finalize called twice → same clipId, one clip row**; mpeg4 fixture (`makeFixtureVideo({ codec: 'mpeg4' })`) → `state: 'preparing'`, `.src` file exists, no clip row yet; a PNG upload → `failed`; garbage bytes → `failed` with message "Klipt couldn't read this video. Try another file or export it as MP4." and the link can take a clip again; status with a wrong token → 404.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `drops`, `dropFinalize`, `uploads` tests → pass.
- [ ] **Step 5:** Commit `feat(server): finish drop uploads into visitor clips`.

### Task 5: DropConverter worker

**Files:**
- Create: `server/src/drops/converter.ts`
- Modify: `server/src/clips/media.ts` (`TranscodeOptions.audio?: 'copy' | 'aac'`, default `copy`; `aac` → `-c:a aac -b:a 160k -ac 2`), `server/src/app.ts` (decorate `dropConverter`, start/stop with the app like the transcoder)
- Test: `server/test/dropConverter.test.ts`

**Interfaces:**
- Produces: `class DropConverter { start(): Promise<void>; kick(): void; idle(): Promise<void>; stop(): Promise<void> }` with options `{ app, dataDir, crf, preset, threads, log }`.
- Behaviour: one job at a time, oldest `preparing` first; claim `preparing` → `converting`; `transcodeH264(src, tmp, { audio: 'aac', … })`; then `storeDropVideo` on the result and `insertVisitorClip(converted: true)`; delete `.src` and tmp. Failure → row `failed` with the spec's copy, files removed (slot is free because `failed` isn't counted). `start()`: `converting` → `preparing`; delete `.src` files with no `preparing` row. The link's maker deleted meanwhile → row is gone by cascade; the job just cleans up.

- [ ] **Step 1: Write failing tests** (TRANSCODE off in the test app): mpeg4 drop → after `app.dropConverter.idle()` status `ready`, clip has `transcodeState: null`, probe of `<id>.mp4` shows `h264`; **restart:** set a row to `converting` with its `.src` present, new `DropConverter.start()` → processes it to `ready`; corrupt `.src` → `failed`, slot free.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `dropConverter`, `transcode`, `media` tests → pass.
- [ ] **Step 5:** Commit `feat(server): convert dropped videos that don't play as they are`.

### Task 6: Account deletion and admin list

**Files:**
- Modify: `server/src/users/account.ts` (`deleteAccount`), `server/src/admin/queries.ts`, `server/src/admin/routes.ts`, `server/src/web/pages/admin.tsx`
- Test: extend `server/test/account.test.ts`, `server/test/admin.test.ts`

**Interfaces:**
- Produces: `GET /api/admin/visitor-clips` → `AdminVisitorClip[]` newest first (hidden ones included, `hidden: true`). Admin hide/delete reuse `PATCH /api/admin/clips/:id` and `DELETE /api/clips/:id`; turning off a link uses `POST /api/drops/:id/off`.
- `deleteAccount`: before removing clips, `update clips set user_id = <oldest active admin ≠ user> where user_id = <user> and visitor` (oldest = earliest `createdAt`, `disabledAt` null). Their drop links are then deleted by cascade (clips keep working, `dropLinkId` null).

- [ ] **Step 1: Write failing tests:** alice (non-admin) with a visitor clip deletes her account → the clip still exists, `userId` = admin's, `visitor: true`, `dropLinkId: null`, media file still there; with no other admin → clip gone. Admin `GET /api/admin/visitor-clips` lists it with `maker: { username: 'alice' }` (or `null` after deletion); non-admin → 403.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement, plus a "Visitor clips" section on `/admin` (table: thumbnail, title link, size, maker, date, views; Hide/Show and Delete buttons using the page's existing admin actions in `app.js`).
- [ ] **Step 4:** Run `account`, `admin`, `web` tests → pass.
- [ ] **Step 5:** Commit `feat(server): visitor clips survive the maker's deletion; admin list`.

### Task 7: Website: drop page, share page line, Drop links on My clips

**Files:**
- Create: `server/src/web/pages/drop.tsx`, `server/public/drop.js`
- Modify: `server/src/web/routes.ts` (`GET /d/:code`), `server/src/web/pages/share.tsx`, `server/src/web/pages/me.tsx`, `server/public/app.js`, `server/public/app.css`
- Test: extend `server/test/web.test.ts`, `server/test/share.test.ts`

**Interfaces:**
- Consumes: Tasks 3–4 endpoints.
- `drop.js`: hand-written tus 1.0 client (POST with `upload-length`, PATCH in 8 MB chunks, HEAD to resume, 3 retries with backoff), sender token from `crypto.getRandomValues` (32 bytes base64url), local storage key `klipt-drop:<code>` = `{ token, uploading?: { url, name, size, title }, sent: [{ uploadId, title, shareUrl }] }`. After finalize, polls `GET /api/drops/:code/uploads/:uploadId` every 3 s while `preparing`. `beforeunload` prompt while uploading.

- [ ] **Step 1: Write failing tests:** `GET /d/<open code>` → 200 containing "alice wants to see your clip" and `drop.js`; unknown code → 200/404 page with "This drop link doesn't take clips anymore." and no name; used link → the same text plus "Ask alice for a new one."; share page of a visitor clip → contains "Sent to alice via drop link" and not the usual uploader link; `/me` logged in → contains a "Drop link" button.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the page per the spec: heading, drop zone ("Drag a video here or pick a file"), title field (default file name without extension, ≤ 100), Upload, progress with percent and time left, done state ("Done. Here's your link", link greyed with "Getting it ready…" until `ready`, Copy enabled on `ready`, Open), "Send another" when `remaining > 0`, "Clips you sent" from local storage, size check against `maxUploadBytes` before starting ("This file is bigger than <N> GB, the most this server takes."). My clips: "Drop link" button opens a small dialog (1 clip / up to N [2–10], optional note, Create → URL + Copy) and a "Drop links" section listing `GET /api/drops` with Turn off and each link's clips (rename/delete reuse existing clip actions).
- [ ] **Step 4:** Run web/share tests, then the full suite → pass.
- [ ] **Step 5:** Commit `feat(web): drop page and drop links on My clips`.

### Task 8: Desktop app parity

**Files:**
- Modify: `desktop/src-tauri/src/site.rs` (+ register in `lib.rs`), `desktop/src/lib/api.ts`, `desktop/src/views/Library.svelte`, `desktop/src/views/Admin.svelte`, `desktop/src/locales/en.json`, `desktop/src/locales/sk.json`
- Create: `desktop/src/components/DropLinks.svelte`
- Test: `desktop/src/lib/dropLinks.test.ts` (pure helpers), `cargo test` for new id checks

**Interfaces:**
- Rust commands: `create_drop_link(kind: String, max_clips: Option<u32>, note: Option<String>) -> Value`, `list_drop_links() -> Value`, `turn_off_drop_link(id: String)` (uuid-checked), `admin_get("visitor-clips")` (add to the allowed list). Visitor clip rename/delete use the existing clip commands.
- `lib/dropLinks.ts`: `dropLinkLabel(link: DropLink, t): string` ("1 clip", "2 of 5 clips", state words) — the unit under test.

- [ ] **Step 1: Write failing test** for `dropLinkLabel`: single open → "1 clip · open"; multi 2/5 open → "2 of 5 clips · open"; used/expired/off states.
- [ ] **Step 2:** Run `pnpm -C desktop test -- dropLinks` → FAIL. **Step 3:** Implement helper, commands, `DropLinks.svelte` (create dialog + list, same content as the website), a "Drop link" button in the My clips header, an Admin "Visitor clips" tab (list, Hide/Show, Delete). EN + SK strings.
- [ ] **Step 4:** Run `pnpm -C desktop test`, `pnpm -C desktop check`, `cargo check --manifest-path desktop/src-tauri/Cargo.toml`. Expected: pass.
- [ ] **Step 5:** Commit `feat(desktop): drop links and visitor clips in the app`.

### Task 9: Roadmap

- [ ] Add a "Drop links" row to "Where Klipt is today" in `docs/ROADMAP.md` (date 2026-12-11, what it does, "server needs redeploy for migration 0027"). Commit `docs: roadmap, drop links`.
