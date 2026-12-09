# Emoji reactions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** "My honest reaction": anyone who can open a clip (logged-out visitors too) picks one of 💀 😂 🔥 😳 🗿 😐, with counts, on the website share page and in the desktop app's player. Cards show the top reaction.

**Architecture:** The server has a new `clip_reactions` table with one row per (clip, account) or (clip, visitor cookie). Counts and "mine" are SQL expressions added to the clip queries and returned as `Clip.reactions`. `PUT /api/clips/:id/reaction` sets or clears the reaction. The owner-only `GET /api/clips/:id/reactors` lists who reacted, the same way `/viewers` lists who watched. The website renders the row server-side and `app.js` handles clicks. The app calls the endpoints through two Tauri commands.

**Tech Stack:** Fastify + Drizzle (Postgres, PGlite in tests), JSX string pages + `server/public/app.js`, Tauri 2 (Rust) + Svelte 5, vitest.

**Spec:** `docs/superpowers/specs/2026-12-09-emoji-reactions-design.md`. Approved mockup: https://claude.ai/artifact/JH49U9EpWSTw218mdJcGbo

## Global Constraints

- Emoji set, in this order: `💀 😂 🔥 😳 🗿 😐`. No others are accepted.
- One reaction per person per clip. A new pick replaces the old one, and `null` takes it back.
- The clip's owner can't react to their own clip (403 `own_clip`).
- Who reacted is visible to the clip owner only. Everyone else sees counts.
- Reactions from users blocked either way by the clip's owner are not counted and not listed.
- Visitor cookie `klipt_rx`: 32 lowercase hex characters, httpOnly, SameSite=Lax, `Secure` when `config.baseUrl` starts with `https:`, path `/`, max age 365 days. It is set only by a logged-out PUT that arrives without a valid one.
- Older desktop apps must keep working: every new field is optional, and no existing response changes shape.
- New desktop strings go in both `desktop/src/locales/en.json` and `sk.json`. Slovak uses tykanie. "My honest reaction" = "Moja úprimná reakcia".
- Keep the UI minimal. No help text under the row (the owner dislikes redundant help text).
- Never run prettier. There's no config, and it reformats whole files.
- Migration number 0025, generated with drizzle-kit like 0024.

## Review Focus

- **A logged-out visitor reacts, reloads the share page:** their pick is still highlighted, because the page reads `klipt_rx`. *Test in Task 3.*
- **Bad, forged or missing cookie value** (`klipt_rx=../x`, an over-long value): it is ignored and a fresh cookie is issued. It must never reach SQL as a key. *Test in Task 2.*
- **A hidden clip (admin-hidden) or a missing id:** PUT answers 404 for anyone except the owner and admins, so a hidden clip can't be probed. *Test in Task 2.*
- **The same person reacts twice quickly with different emojis:** exactly one row remains, with the last emoji (upsert on the unique index, never insert-then-insert). *Test in Task 2.*
- **An account is deleted:** its reactions disappear from the counts (FK cascade). *Test in Task 2.*

---

### Task 1: Storage and reading reactions

**Files:**
- Modify: `packages/shared/src/api.ts` (constant + types; check `packages/shared/src/index.ts` exports it)
- Modify: `server/src/db/schema.ts` (new `clipReactions` table after `clipLabels`)
- Create: `server/src/db/migrations/0025_*.sql` + `meta/` snapshot (via `pnpm --filter @klipt/server exec drizzle-kit generate`)
- Modify: `server/src/clips/repo.ts` (`ClipWithOwner.reactions`, `reactionsExpr`, wire into `getClip`, `listClips`, `listFavoritesOf`)
- Modify: `server/src/clips/routes.ts` (`toClip` passes `reactions`)
- Test: `server/test/reactions.test.ts` (new)

**Interfaces:**
- Produces in `@klipt/shared`:
  - `export const REACTION_EMOJIS = ['💀', '😂', '🔥', '😳', '🗿', '😐'] as const;`
  - `export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];`
  - `export interface ClipReactions { counts: Partial<Record<ReactionEmoji, number>>; mine: ReactionEmoji | null }`. Emojis with 0 are left out of `counts`.
  - `export function topReaction(counts: ClipReactions['counts']): { emoji: ReactionEmoji; count: number } | null`. Highest count wins; a tie goes to the earlier emoji in `REACTION_EMOJIS`; null when empty.
  - `Clip.reactions?: ClipReactions` (doc comment: "Missing from older servers").
  - `export interface ClipReactor { emoji: ReactionEmoji; users: UserRef[]; visitors: number }`
- Produces in the server:
  - Schema `clipReactions`: `clip_id` text FK clips cascade, `user_id` uuid nullable FK users cascade, `visitor_id` text nullable, `emoji` text not null, `created_at` timestamptz default now. CHECK `(user_id is null) <> (visitor_id is null)`. Unique indexes `clip_reactions_user_idx (clip_id, user_id)` and `clip_reactions_visitor_idx (clip_id, visitor_id)`.
  - `getClip(db, id, viewerId?, visitorId?: string | null)`: the 4th param is new and optional. `mine` comes from `viewerId` if set, else from `visitorId`, else it is null.
  - `ClipWithOwner.reactions?: ClipReactions`

- [ ] **Step 1: Write the failing tests** in `server/test/reactions.test.ts`, using the `labels.test.ts` setup (alice, bob, carol befriended; `bobClip00001` with visibility `friends`). Insert reaction rows directly with `t.db.insert(clipReactions)` for now:
  - `topReaction({})` → `null`. `topReaction({'😂': 2, '💀': 2, '🔥': 1})` → `{emoji:'💀', count:2}`.
  - Alice 💀, carol 💀, visitor `'a'.repeat(32)` 😂 on bobClip00001 → `GET /api/clips/bobClip00001` as alice gives `reactions` `{counts:{'💀':2,'😂':1}, mine:'💀'}`. As bob (the owner): same counts, `mine: null`.
  - `GET /api/clips?scope=feed` as alice: the item for bobClip00001 has the same `reactions`.
  - Bob blocks carol (`blockUser(t.db, bobId, carolId)`) → counts become `{'💀':1,'😂':1}`.
  - A clip with no reactions → `{counts:{}, mine:null}`.
- [ ] **Step 2: Run** `pnpm --filter @klipt/server test reactions`. Expected: FAIL (`clipReactions` not exported).
- [ ] **Step 3: Add the shared constant, types and `topReaction`**, then the schema and the generated migration 0025. Check the SQL has the CHECK and both unique indexes; drizzle `check()` writes the CHECK.
- [ ] **Step 4: Add `reactionsExpr(userId, visitorId)` in `repo.ts`** and select it as `reactions` in `getClip`, `listClips` and `listFavoritesOf`. `listUpNext` doesn't need it. The counts subquery isn't obvious, so here it is:

```ts
sql`jsonb_build_object(
  'counts', coalesce((select jsonb_object_agg(r.emoji, r.n) from (
     select cr.emoji, count(*)::int as n from ${clipReactions} cr
     where cr.clip_id = ${clips.id}
       and (cr.user_id is null or not ${blockedEitherWay(sql`${clips.userId}`, sql`cr.user_id`)})
     group by cr.emoji) r), '{}'::jsonb),
  'mine', ${mine})`
```
  Here `mine` is `(select emoji from clip_reactions where clip_id = clips.id and user_id = $u)`, or the same with `visitor_id = $v`, or `null::text` when there is neither.
- [ ] **Step 5: `toClip` adds `...(reactions ? { reactions } : {})`.** Run the tests. Expected: PASS, and `pnpm --filter @klipt/server test` stays green.
- [ ] **Step 6: Commit** with `feat(server): clip reactions table and counts`.

### Task 2: Setting a reaction, who reacted, export

**Files:**
- Create: `server/src/clips/reactions.ts` (repo functions + `registerReactionRoutes(app)`; register it next to the other clip routes)
- Modify: `server/src/users/account.ts` (`exportAccount` gains `reactions`)
- Test: `server/test/reactions.test.ts`

**Interfaces:**
- Consumes: Task 1's schema, `getClip`, `mayOpenHidden`, `REACTION_EMOJIS`, `ClipReactor`.
- Produces:
  - `VISITOR_COOKIE = 'klipt_rx'` and `visitorIdOf(req): string | null`. It returns the cookie only if it matches `/^[0-9a-f]{32}$/`. Exported for `web/routes.ts`.
  - `PUT /api/clips/:id/reaction`, body `{ emoji: ReactionEmoji | null }`, open to everyone, rate limit `{ max: 30, timeWindow: '1 minute' }`. Answers: 200 `ClipReactions`; 400 for a bad emoji or body; 404 for a missing clip or `!mayOpenHidden`; 403 `{error:'own_clip'}` for the owner. Logged in, it keys by `user_id`. Logged out, it keys by the visitor id and first sets a new cookie (`randomBytes(16).toString('hex')`) when there's no valid one. It upserts with `onConflictDoUpdate` on the matching unique index, and `null` deletes the row.
  - `GET /api/clips/:id/reactors` (requireUser, owner only, else 403 as `/viewers`): `ClipReactor[]` in `REACTION_EMOJIS` order. Only emojis with at least one reaction are listed, users first-reacted first, blocked users left out, visitors counted.
  - Export: `reactions: { clipId, emoji, createdAt }[]` (your own, as a user).

- [ ] **Step 1: Write the failing tests:**
  - Alice PUT 💀 → 200 `{counts:{'💀':1}, mine:'💀'}`. PUT 😂 → `{counts:{'😂':1}, mine:'😂'}`, and the table has exactly one row for alice. PUT `null` → `{counts:{}, mine:null}`.
  - Bob on his own clip → 403 `own_clip`. Emoji `'🤡'` or `'x'` → 400. Unknown id → 404. A clip with `hiddenAt` set → 404 for alice.
  - Logged out, no cookie → 200 with a `set-cookie` of `klipt_rx=<32 hex>` that contains `HttpOnly` and `SameSite=Lax`. A second PUT carrying that cookie with 🔥 → still one visitor row, `mine:'🔥'`. A PUT with cookie `klipt_rx=../x` → a new valid cookie is issued, and no row has visitor_id `../x`.
  - `/reactors` as bob after alice 💀 and one visitor 💀 → `[{emoji:'💀', users:[{username:'alice',…}], visitors:1}]`. As alice → 403.
  - Deleting alice's account (the existing helper or the route that `account.test.ts` uses) → her reaction is gone from the counts.
  - Alice's export contains `reactions: [{ clipId:'bobClip00001', emoji:'💀', createdAt: expect.any(String) }]`.
- [ ] **Step 2: Run** `pnpm --filter @klipt/server test reactions`. Expected: the new tests FAIL with 404 (route missing).
- [ ] **Step 3: Implement `server/src/clips/reactions.ts`** and register it, then add the export field. If `gdpr.test.ts` or `account.test.ts` assert the export's exact keys, update them.
- [ ] **Step 4: Run** `pnpm --filter @klipt/server test && pnpm --filter @klipt/server typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(server): react to a clip, who reacted, export`.

### Task 3: Website

**Files:**
- Modify: `server/src/web/routes.ts` (`/c/:id` passes `visitorIdOf(req)` to `getClip`; for the owner it loads reactors like `viewers`)
- Modify: `server/src/web/pages/share.tsx` (`Reactions` component in `share-info`, after `<People>` and before `share-main`)
- Modify: `server/src/web/components.tsx` (clip card: top reaction pill after the views at line ~157)
- Modify: `server/public/app.js` (`data-action="react"`), `server/public/app.css`
- Test: `server/test/share.test.ts`, `server/test/webComponents.test.ts`

**Interfaces:**
- Consumes: `visitorIdOf`, `ClipReactor`, `topReaction`, `REACTION_EMOJIS`, `PUT /api/clips/:id/reaction`.
- Markup the tests pin:
  - `<section class="reactions" aria-label="My honest reaction">` with `<h2>My honest reaction</h2>`, then one `<button type="button" class="rx[ on]" data-action="react" data-emoji="💀" aria-pressed="true|false">` per emoji, holding `<span class="e">💀</span><span class="n">12</span>`. The `n` span is empty at 0.
  - For the owner: the buttons are `disabled`, and under them is `<ul class="reactors">` with one `<li>` per `ClipReactor`: `💀 Marek, Jano · 9 visitors` (visitor part only when >0; "1 visitor" singular; names only when there are users).
  - Card pill: `<span class="top-rx">💀 12</span>`, only when `topReaction` is not null.
- Styling, from the approved mockup: a box on `--bg-2` with `--border` and `--radius`; buttons are 44 px tall round pills on `--surface` with a `--border` outline; `.on` uses an `--accent` outline, `--accent-soft` fill and `--accent-text`; the emoji is 20 px.

- [ ] **Step 1: Write the failing tests:**
  - share.test: a logged-out GET of `/c/<id>` contains `aria-label="My honest reaction"` and six `data-action="react"` buttons in the set order. After a logged-out PUT 💀 with a cookie, the GET with that cookie has `aria-pressed="true"` on the 💀 button. The owner's page has `disabled` buttons and `<ul class="reactors">` listing `alice`. A non-owner's page has no `reactors`.
  - webComponents: a card with `reactions.counts {'🔥':3}` contains `top-rx` and `🔥 3`. With no counts, there's no `top-rx`.
- [ ] **Step 2: Run** `pnpm --filter @klipt/server test share webComponents`. Expected: FAIL.
- [ ] **Step 3: Implement the page, card, CSS and `app.js`.** On click, PUT the clicked emoji, or `null` when it's already `.on`. Re-render the counts and `.on` from the returned `ClipReactions`. Send `credentials: 'same-origin'`, which the existing `api()` helper does. On a 429, show a toast "Slow down a bit".
- [ ] **Step 4: Run** the server tests and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(web): My honest reaction on the share page and cards`.

### Task 4: Desktop app

**Files:**
- Modify: `desktop/src-tauri/src/server_clips.rs` (two commands), `desktop/src-tauri/src/lib.rs` (register them)
- Modify: `desktop/src/lib/api.ts` (`FeedClip.reactions?`, `setReaction`, `clipReactors`)
- Create: `desktop/src/components/ReactionRow.svelte`, `desktop/src/components/TopReaction.svelte`, `desktop/src/lib/reactions.ts` + `reactions.test.ts`
- Modify: `desktop/src/components/ClipPlayer.svelte`, `FeedCard.svelte`, `OnlineClipCard.svelte`, `desktop/src/locales/en.json`, `sk.json`
- Modify: `desktop/CHANGELOG.md` (`## Next` → `### New`), `docs/ROADMAP.md` (item 5 done, plus a milestone row)

**Interfaces:**
- Consumes: the endpoints from Task 2, the shared types from Task 1.
- Produces:
  - Rust `set_reaction(app, id: String, emoji: Option<String>) -> Result<Value>`: `checked_id`, then `client.put_json(token, "/api/clips/{id}/reaction", &json!({"emoji": emoji}))`. `clip_reactors(app, id) -> Result<Value>` works like `clip_viewers`.
  - TS `api.setReaction(id, emoji: ReactionEmoji | null): Promise<ClipReactions>` and `api.clipReactors(id): Promise<ClipReactor[]>`.
  - `lib/reactions.ts`: `pick(current: ClipReactions, emoji: ReactionEmoji): ClipReactions` is the optimistic update. Picking the same emoji clears it; picking another moves one count from the old to the new; zero counts drop out of `counts`.
  - `ReactionRow.svelte` props: `{ reactions: ClipReactions; readonly: boolean; onpick?: (emoji: ReactionEmoji) => void }`. `TopReaction.svelte` props: `{ counts: ClipReactions['counts'] }`, which renders nothing when `topReaction` is null.
- Strings: `player.reaction` "My honest reaction" / "Moja úprimná reakcia"; `player.reactors.visitors` "{n} visitors" / "{n} návštevníkov", plus the singular form the catalog's plural convention uses; `player.reactionFailed` "Couldn't save your reaction" / "Reakciu sa nepodarilo uložiť".

- [ ] **Step 1: Write the failing test** `desktop/src/lib/reactions.test.ts`:
  - `pick({counts:{'💀':2}, mine:null}, '💀')` → `{counts:{'💀':3}, mine:'💀'}`.
  - `pick({counts:{'💀':3}, mine:'💀'}, '💀')` → `{counts:{'💀':2}, mine:null}`.
  - `pick({counts:{'💀':1}, mine:'💀'}, '😂')` → `{counts:{'😂':1}, mine:'😂'}`.
- [ ] **Step 2: Run** `pnpm --filter desktop test reactions` (check the package name in `desktop/package.json`). Expected: FAIL.
- [ ] **Step 3: Implement `reactions.ts`, the Rust commands and the `api.ts` wrappers.**
- [ ] **Step 4: Build the UI.**
  - ClipPlayer: a strip under `.stage`, hidden in fullscreen, with the title on the left and `ReactionRow` beside it. It is read-only when `mine` (own clip). It shows only when `clip.reactions` exists (an older server sends none), and screenshots get it too.
  - On a pick: update optimistically with `pick`, call `setReaction`, replace with the server's answer, and on an error restore the old state and toast `player.reactionFailed`.
  - Owner: load `clipReactors` beside `clipViewers` and show the lines under "Seen by" in the same `seen-by` style.
  - FeedCard and OnlineClipCard: `TopReaction` after the views.
  - Styles come from the mockup and the app tokens: 36 px pills, the `.on` accent outline and fill, and an 18 px emoji.
- [ ] **Step 5: Run** `cd desktop && pnpm test && pnpm check && cd src-tauri && cargo test`. Expected: all pass.
- [ ] **Step 6: Docs.** Add a `CHANGELOG.md` `## Next` → `### New` entry: "React to clips: pick your honest reaction (💀 😂 🔥 😳 🗿 😐) under any clip, in the app or on its web page. Visitors without an account can react too." Mark ROADMAP item 5 done and add a milestone row dated 2026-12-09.
- [ ] **Step 7: Commit** with `feat(desktop): My honest reaction in the player and on cards`, plus `docs: reactions in roadmap and changelog`.
