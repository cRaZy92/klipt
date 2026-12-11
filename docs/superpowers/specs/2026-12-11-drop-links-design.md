# Drop links (send a clip without an account)

Date: 2026-12-11. Picked by the owner from a list of new ideas (item 9, "upload any video on the
website"), reshaped into drop links.

## Why

Friends often want to show the owner a clip that is over Discord's upload limit. The owner points
them at Klipt, but once they see they need an account **and** the desktop app, they look for
another way. A drop link removes both: a Klipt user makes a link, the friend opens it in any
browser, drops the video in, and gets a Klipt share link to post in Discord.

Success: a friend with no account and no app goes from "it's too big for Discord" to a working
Discord embed in one page, without asking anyone for help.

## Goals

- A logged-in user makes a **drop link** and sends it to someone.
- The person who opens it (the **sender**, no account, no app) drags in or picks a video, optionally
  types a title, and uploads it in the browser.
- When it's done, the sender gets the clip's **share link** with a Copy button, to post themselves
  (owner's choice B).
- The **admin sees and manages every visitor clip** (owner's request).
- Only logged-in users can make drop links, so strangers can't use the server as free hosting.

## Non-goals

- No editor in the browser. The sender uploads the file as it is.
- No accounts for senders, and no "claim my visitor clips" after signing up (possible later).
- Visitor clips don't appear in any Feed, profile, album or stats.
- No expiry of visitor clips (owner's choice A: they stay forever, like everyone's clips).

## Anti-goals (would be a failure even if it works)

- A leaked drop link turns into open video hosting for strangers.
- A visitor clip shows up in the link maker's Feed, profile, stats, achievements or albums as if
  they had recorded it.
- An older desktop app breaks or shows visitor clips wrongly (see "Old client compat").

## Approaches (picked: 1)

1. **Picked: visitor clips are normal `clips` rows owned by the link maker,** marked with the drop
   link they came from. They reuse tus uploads, finalize, compression, Discord embeds, Report, the
   big-upload notice and deleting. Trade-off: every query that lists "my clips" or counts a user's
   activity must skip them.
2. A separate store like GIFs (own table and folder): no leaks into My clips, but compression,
   embeds, reports and the share page would have to be duplicated or generalized.
3. A hidden throwaway account per sender: clean ownership, but fake users in admin lists, friend
   logic and counts.

## How it works

### Making a link (website and app, parity rule)

- Where: website My clips (a "Drop link" button in the page header) and the app's My clips header
  (same button). *(Claude's call: same place on both, next to the other "add clips" actions.)*
- The maker picks one of two kinds (owner's choice C):
  - **1 clip**: one upload, then the link is used up. Expires 7 days after it's made if unused.
  - **Up to N clips within 24 h**: N from 2 to 10 (cap is Claude's call), the link stops taking
    uploads 24 h after it's made or after N clips, whichever comes first.
- An optional note for the maker's own list ("for Peter"). *(Claude's call)*
- Result: a URL `<base>/d/<code>` with Copy. The code is random, at least 128 bits, URL-safe.
- A **Drop links** list (website: a section on My clips or Account; app: same data) shows each
  link with its note, kind, clips received / allowed, expiry and state (open, used up, expired,
  turned off), a **Turn off** action, and the clips that came through it.
- *(Claude's call)* At most 10 open links per user at a time, to limit damage from a compromised
  account.

### The drop page `/d/<code>` (website only, logged out is fine)

- Plain page in the site's look: "<Maker's display name> wants to see your clip", a big drop zone
  ("Drag a video here or pick a file"), an optional title field (default: the file name without
  extension, cut to 100 chars), and an Upload button.
- Upload goes over tus from the browser (tus-js-client or a small hand-written tus client), so a
  big file survives a flaky connection and resumes on a retry within the same page.
- Progress bar with percent and time left. Leaving the page while uploading asks for confirmation.
- When the server has the clip ready: "Done. Here's your link" + share URL + Copy button + "Open".
  If the link allows more clips, "Send another" resets the page.
- A link that's used up, expired, turned off or unknown shows a plain "This drop link doesn't take
  clips anymore. Ask <name> for a new one." (unknown code: no name.)
- Size limit is the server's (`Tus-Max-Size` / `MAX_UPLOAD_MB`); the page checks the file size
  before starting and says so plainly when it's too big.
- *(Claude's call)* The page is English only, like the rest of the website today. Any new app
  strings go into both EN and SK catalogs.

### Server

- New table `drop_links`: id, code (unique), owner user id, note, kind (`single` | `multi`),
  max clips, clips received, created at, expires at, disabled at.
- `clips` gets `visitor boolean not null default false` and a nullable `drop_link_id` (FK,
  `on delete set null` so turning a link off or deleting it never removes clips). A clip with
  `visitor = true` is a **visitor clip**, even after its drop link is gone. Also store
  the sender-facing title as the clip title.
- **Uploading with a drop link:** tus creation and finalize accept the drop code instead of a
  session (e.g. an `X-Klipt-Drop` header / body field). The server checks the link is open and has
  room, and **reserves a slot at tus creation** so N parallel uploads can't exceed N (see "Slots" below).
- **Finalize for a drop:** the clip is created as the link maker's, `visibility = 'link'` always,
  no game, no tags, no albums, `recordedAt` = upload time. The server reads length/size with
  ffprobe and makes the thumbnail itself (a frame ~1 s in, or the middle of a clip under 2 s),
  since there is no desktop app to do it.
- **Codecs:** browser senders will often have HEVC (phones), VP9/AV1 (screen recorders) or MKV
  files. *(Claude's call)* Accept anything ffprobe reads as a video; H.264/AAC goes the normal way,
  anything else is converted to H.264/AAC first, using the existing transcoder settings. While
  converting, the drop page shows "Preparing your clip…" and the share link is handed out once it
  plays (the same way `embedPending` already holds the link until the Discord copy exists).
  *(Claude's calls on conversion:)*
  - Conversion runs even when `TRANSCODE=off`: it's needed for the clip to play at all, not to save
    space. It is its own small queue that goes **before** the compression backlog, so a sender
    never waits behind hours of compression. One conversion at a time, same thread setting.
  - A converted clip doesn't go through compression again afterwards (it's already H.264 at the
    server's settings).
  - If conversion fails, the clip and its file are deleted, the link's slot is given back, and the
    page says "Klipt couldn't read this video. Try another file or export it as MP4." The admin
    sees the failure in the server log only.
- **The sender keeps their links.** *(Claude's call)* The share link is shown as soon as finalize
  succeeds, with "Getting it ready…" until it plays (the page polls a status endpoint). The page
  keeps a small record in the browser's local storage per drop code: the tus upload URL while
  uploading, and each finished clip's share URL plus a random sender token. Reopening `/d/<code>`
  in the same browser shows "Clips you sent" with their links and resumes an interrupted upload,
  even when the link is used up or expired. The status endpoint answers only with the matching
  sender token.
- **Slots.** *(Claude's call)* A slot is taken when an upload starts, so N parallel uploads can't
  exceed N. A reservation whose upload hasn't received bytes for **1 hour** is released (not the
  general 1-day tus cleanup), so a crashed browser on a 1-clip link doesn't lock the sender out
  for a day; resuming from the same browser within that hour keeps the slot.
- **What the maker can change on a visitor clip.** *(Claude's call)* Rename and delete only. The
  server refuses changing visibility, tags, game, albums, thumbnail, favorites and replacing the
  video for visitor clips, on every existing route, so it can never land in a Feed or profile as
  the maker's. The admin can hide and delete like any clip.
- **The maker deletes their account** (owner's choice B): their visitor clips are not deleted with
  it. Before the user row goes (clips cascade today), their visitor clips are moved to an admin
  account (*Claude's call:* the oldest active admin), keep their ids, links and views, stay visitor
  clips and stay in the admin's Visitor clips list. Their drop links are deleted (clips keep
  working; `drop_link_id` becomes null, so the admin list shows "from a deleted account's link").
  If no other admin exists, they go with the account.
- **Limits and safety:**
  - Rate limit on the drop page's API per IP (e.g. 10 upload starts per 10 min).
  - The normal big-upload notice applies (non-admin maker → admin queue over `BIG_UPLOAD_MB`).
  - Report works on visitor clips like on any clip.
  - Blocked users: if the maker is disabled, their drop links stop taking clips.
- **Where visitor clips must not appear:** the Feed (already: link-only clips stay out), profiles,
  albums and favorites-from-others, profile stats, achievements and activity, "N clips · X GB on
  the server" per user (*Claude's call:* counted separately as "Visitor clips: X GB"), new-clip
  notices, the "I'm in it" filters. The link maker's own My clips does **not** list them; they are
  reached through the Drop links list. *(Claude's call)* The maker can delete a visitor clip there.
- **Admin:** a "Visitor clips" section in the admin area (website and the app's Admin screen):
  every visitor clip, newest first, with title, size, which user's drop link it came through, when,
  views, and Hide / Delete. Also turn off any drop link.

### Share page for a visitor clip

- Same share page as any clip. The uploader line reads "Sent to <maker> via drop link" instead of
  the maker's name as the author (*Claude's call*, so the maker isn't shown as the one who made it).
- Logged-out visitors get the usual "Create an account" end card.
- Reactions, views, Download, Discord embed work as for any clip.

### Old client compat

Older desktop apps list the user's uploaded clips via the existing APIs. Those APIs must leave
visitor clips out for everyone (not only new clients), so an old app never shows them as the
user's own. New APIs for drop links are additive.

## Left to the builder

- Exact API routes, payload shapes, migration number.
- Whether the browser tus client is tus-js-client or hand-written.
- Where exactly the Drop links list lives on the website (My clips section vs Account).
- Thumbnail frame choice details, conversion progress reporting mechanism.
- Copy wording beyond what's above, in the site's plain style.
