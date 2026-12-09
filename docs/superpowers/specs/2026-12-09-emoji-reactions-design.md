# Emoji reactions ("My honest reaction")

Date: 2026-12-09. Roadmap: "Planned: editor, recording and Feed additions", item 5.

## Why

The owner picked reactions from a comparison with other clipping apps. They give a clip a quick,
honest verdict without comments. Anyone who can see the clip can react, including logged-out
visitors on a share link.

## What it is

- A box headed **My honest reaction** with a fixed row: **💀 😂 🔥 😳 🗿 😐** (owner removed 🤡).
  On the website share page it sits in the side panel (`share-info`), under the uploader and above
  Copy link; in the app's clip player it is a strip under the video. Emojis are round pill buttons;
  the picked one has the accent outline and accent-soft fill. Look approved by the owner from the
  mockup canvas https://claude.ai/artifact/JH49U9EpWSTw218mdJcGbo (2026-12-09).
- **One reaction per person** (owner's choice A). Clicking an emoji picks it and highlights it.
  Clicking another moves the vote. Clicking yours again takes it back. Each emoji shows its count,
  and an emoji with no votes shows no number.
- Who can react: anyone who may see the clip. Clips and screenshots can be reacted to. GIFs can't
  (no page, owner-only).
- *(Claude's call)* The owner can't react to their own clip. They see the counts and a read-only row.
- *(Claude's call)* Only the clip's owner sees who reacted, next to "Seen by":
  "💀 Marek, Jano · 😂 2 visitors". Everyone else sees counts only.
- *(Claude's call)* Cards show the top emoji with its count next to the views ("💀 12"). This covers
  website clip cards, the app's Feed cards and uploaded clips in My clips. Ties go to the emoji that
  comes first in the row.
- Out of scope: notifications, comments, free-form emoji, live updates while the page is open.

## Approaches (picked: A)

- **A, picked: a server-set visitor cookie.** The first reaction from a logged-out browser sets
  `klipt_rx`, a random 128-bit id that is httpOnly, SameSite=Lax, Secure when the base URL is
  https, and lasts one year. Reactions are stored per clip, keyed either by account or by that id.
- B: an id the page keeps in local storage and sends with each request. Easier to script, and no
  simpler to build.
- C: IP address only. Everyone behind one home router would share a single vote, so it was rejected.

## Server

- Migration 0025, table `clip_reactions`: `clip_id` (FK clips, cascade), `user_id` (uuid, nullable,
  FK users, cascade), `visitor_id` (text, nullable), `emoji` (text, checked against the set in code),
  `created_at`. Exactly one of `user_id` or `visitor_id` is set (CHECK). Unique indexes:
  `(clip_id, user_id)` and `(clip_id, visitor_id)`.
- The emoji set lives in `packages/shared` so the server, website and app share one list. Its order
  is the display order.
- `PUT /api/clips/:id/reaction` with body `{ emoji: string | null }`. `null` takes the reaction back.
  It is open to logged-out visitors and rate limited per IP like `/view`. It returns 404 when the
  viewer may not see the clip (the same visibility check as `getClip`) and 403 for the clip's owner.
  It answers with the new `reactions` object.
- Clip JSON (single clip, Feed and lists) gains `reactions: { counts: Record<emoji, number>, mine:
  emoji | null }`. Who reacted comes from an owner-only `GET /api/clips/:id/reactors` (list of
  `{ emoji, users: UserRef[], visitors: number }`), like `/viewers` *(Claude's call, in the plan)*. Counts are computed with GROUP BY when the clip is read, and
  nothing is stored. Block rules: a blocked user's reaction isn't counted for the clip's owner
  *(Claude's call: same as tags)*.
- Older desktop apps ignore the new fields, so no compat path is needed.
- The account data export includes your own reactions (clip id, emoji, time). Deleting an account
  removes them through the cascade.

## Website

- Share page: the reaction box in the side panel and the "who reacted" list for the owner. The page
  works without the app.js enhancement showing counts. app.js handles the clicks and updates the
  counts in place.
- Clip cards show the top emoji next to the views.

## Desktop app (web/app parity)

- The ClipPlayer gets the same reaction row. A Rust command calls the PUT endpoint with the account
  token, and the app never needs the visitor cookie.
- FeedCard and OnlineClipCard show the top emoji. The owner's player shows who reacted.
- New strings go into both the EN and SK catalogs (Slovak: tykanie). "My honest reaction" →
  "Moja úprimná reakcia".

## Left to the builder

The exact styling (it follows the existing tokens and pill style), where the row sits relative to the
existing player actions, and the rate-limit numbers.
