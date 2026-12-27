# What's new in Klipt

Notes for people using the app: what changed, in plain words, no commit jargon. Klipt shows the
newest section after an update, and Settings → Account → What's new shows them all.

Write new entries under `## Next`, grouped as `### New` and `### Fixed`. `pnpm release` turns
`## Next` into the new version's section and refuses to release while it's empty.

## Next

### New

- Meme effects in the editor: turn on the advanced features and an Effects lane lets you drop
  effects from your server's pack onto a clip. Some freeze the clip, some play their own video
  instead, some sit on top or are just a sound. They show in the preview and stay in exports,
  uploads, GIFs, parts and combined clips. The effects download once, when you ask; Settings →
  Clips folder can remove them. Admins upload the pack in Admin → Effects.
- A new editor layout with more room for the video: the tools are on its left, and play, the clock,
  Advanced and the volume on its right. The keyboard shortcuts are hidden until you click Shortcuts.

### Fixed

- Screens that load from your server open faster, and so does jumping ahead in a long online clip:
  requests that follow each other share one connection.
- A saved clip ends right when you press the shortcut; Klipt used to look up the game first.
- A clip saved while My clips was still loading could be missing from the list.
- Online clips no longer stop playing after Klipt has been open for a long time and connections
  failed along the way.
- Klipt does much less in the background while you play: it no longer reads your whole Steam library
  every few seconds to see whether a game runs.
- Exporting, uploading or importing a clip while you play leaves the processor to the game.
- Recording on Windows takes less from your game: on NVIDIA cards the encoder no longer works on the
  same cores as the game, and on Intel graphics it needs far less video memory.
- Clips and recordings with little going on (menus, loading screens, the desktop) take far less space
  on Windows, and upload faster: Klipt no longer fills them up with empty data. Intel graphics still
  do.
- Everything Klipt keeps to save time later shares one limit: the editor's timeline pictures, sound
  and waveforms, and online clips you've watched. What you haven't used the longest goes first. The
  editor's copies of the sound had no limit before and could pile up. Settings → Clips folder →
  Cache; the limit you chose for editor previews stays.
- On Intel graphics a saved clip no longer ends a second or two before you pressed the shortcut.
- When a game leaves no video memory for the recorder, Klipt tries the graphics card again for a few
  seconds before it records with the processor (Windows), and no longer opens the screen sharing
  dialog in the middle of a game (Linux).
- A screen smaller than the chosen resolution, like a Steam Deck's, is recorded at its own size;
  Klipt used to blow the picture up, which made the graphics card work harder for nothing (Linux).
- The Feed and your friends' profiles load much faster on a server with many clips.
- The Feed, profiles and Recently deleted stay smooth however far you scroll, and coming back to a
  long Feed no longer freezes for a moment.
- Labelling, starring or setting the game of many clips at once is instant; with thousands selected
  Klipt used to freeze for seconds and flood your server with requests.
- A star or label changed twice in a row can no longer end up as the older one on the server.
- A recording no longer stops when the recorder prints a name with unusual characters in it (Linux).
- My clips no longer waits minutes for an unreachable server when edits are still to be sent.
- `/` jumps to the search in Recently deleted, as the field says.
- The editor no longer stutters while it saves an edit, and a long recording's timeline pictures
  take less work to make.
- A long recording opens in the editor right away, ready to cut and play with sound. Klipt used to
  prepare all of its sound first, which took half a minute or more for an hour; now that happens
  while you edit, and the waveforms appear when it's done. The next time you open it, they're there
  at once.
- Opening the editor for a long recording needs less memory, and closing it early stops the loading.
- Combining many clips needs far less memory; with dozens of them it could use up all your PC has.
- The editor freezes far less when a long recording's sound has loaded.
- Importing, exporting and combining clips no longer fail when the graphics card is busy (with a game,
  say): the processor does it instead. Importing used to skip such videos.
- Klipt starts a bit faster, and scrolling no longer catches when the heading of My clips, the Feed or
  another page shrinks or grows.

## 1.16.0 — 2026-12-13

### New

- Deleted clips go to Recently deleted for 30 days, on this PC and online. Restore brings them back,
  link included. Find it in My clips (the button shows when something is in there).
- Admins can switch updates between Stable (releases) and Dev (the newest commit) in Settings →
  About.

### Fixed

- Clips start playing more reliably in the player: if the video doesn't get going, Klipt asks
  again, reloads it, then tries the server directly, and shows "Retry" instead of a black box.
- Fewer black flashes: the thumbnail stays up until the first frame is on screen, and the last
  frame stays up while you skip around in the player or while the editor keeps the picture in
  step with the sound.
- Closed players and editors let go of their video at once (Linux), so clips you open later no
  longer start black or not at all.
- A clip that stops part way in the player gets going again by itself, from where it stopped,
  instead of staying frozen; if it keeps stopping, Klipt plays it straight from the server.
- Going straight back to a clip you just left no longer makes it start over or fall back to the
  slower way of loading it.
- Escape closes only the window on top: cancelling a "Turn off this link?" question (or renaming
  a clip in the drop links window) no longer closes the window behind it too.
- The editor tries once more by itself when its video fails, and "Retry" under the error loads it
  again without closing the clip.
- Klipt uses far less CPU while a friend with the pulsing avatar frame is on screen (Linux): the
  frame pulses a few times when it shows up and while you hover it, instead of nonstop.
- In the editor, a picture that stops while the sound plays on (after you press play, or when the
  clip's data stops coming) gets a nudge, then reloads at the playhead, again if it has to.

## 1.15.1 — 2026-12-12

### Fixed

- Tagging people who aren't on Klipt now works when uploading too: "Who's in it" in the upload
  dialog offers the names you've tagged before, and you can type a new one.

## 1.15.0 — 2026-12-11

### New

- Drop links: get a clip from a friend who has no Klipt account and doesn't want the app, like
  one that's too big for Discord. In My clips, click Drop link and make a link for one clip
  (open 7 days) or up to 10 clips within a day, then send it to them. They open it in their
  browser, drop the video in, and get a link to it straight away. The clip lands in your Drop
  links list, where you can rename or delete it. It's link-only and never shows on your profile.
- Admins: a new Visitor clips tab lists every clip sent through a drop link, to hide or delete.

## 1.14.0 — 2026-12-11

### New

- Settings save by themselves a moment after you change something, like the editor: the
  header shows "Saving…" and "✓ Saved". No more Save changes button, and "Discard changes?"
  only asks when something can't be saved.
- Tag people who aren't on Klipt: in "Who's in this clip?", type any name, like Erik. The clip
  shows "With Erik" right away. When Erik joins and you're friends, open Friends → Tagged by
  name and link the name to his account: every clip you tagged him in shows up as his, under
  "I'm in it". Or send him an invite link made for him there, and it happens on its own when he
  signs up.
- Download all your clips at once: Settings → Account → Your data → Download zip saves
  everything you uploaded (clips, screenshots and GIFs, each in its own folder) as one zip file,
  as a backup or to take them elsewhere. It's on the website's Account page too.

### Fixed

- Clips you upload as link only no longer show in your own Feed. They're in My clips, and only
  people you send the link to can watch them.
- My clips stays quick with a big library: searching, filtering, starring, selecting and coming
  back from the editor no longer slow down with a thousand clips, even after scrolling to the
  end, and it no longer reloads all your clips every few seconds while an upload is processed.
- Opening a long full recording in the editor no longer risks running out of memory: its sound
  is loaded at a lower quality for the preview when it would be too big (uploads and exports
  keep the full quality).

## 1.13.0 — 2026-12-09

### New

- React to clips: pick your honest reaction (💀 😂 🔥 😳 🗿 😐) under any clip, in the app or on
  its web page. Visitors without an account can react too. On your own clips you see who reacted.
- Make GIFs for reactions: trim a clip to at most 10 seconds and press GIF in the editor. Klipt
  makes a small GIF without sound and gives you its link. Pasted into Discord, the link shows
  just the GIF, and its ☆ keeps it in your Discord GIF favourites. All your GIFs are on the new
  GIFs screen, where a click copies the link. Your storage in Settings → Account counts them
  too, and admins see everyone's GIFs on the Admin screen, where they can delete one.
- Labels for sorting your clips, like "used" or "needs edit": pick Labels… in a clip's menu,
  Label for several selected clips, or the label button next to the star in the editor. Clips
  show their labels, and My clips gets a Labels row: click a label to see only those clips,
  right-click it to hide them, or pick No label for clips you haven't sorted yet. Labels are
  yours alone and follow you to every PC you log in on.

## 1.12.0 — 2026-12-08

### New

- Each audio track in the editor can now go up to 200%, to make a quiet mic or game louder.
  Its slider and its volume line both reach 200%. Dragging the line still snaps to 100%.

### Fixed

- Subtitles now sit higher in the picture, so the player's timeline no longer covers them.
  Clips you already exported keep their old subtitles until you export them again.

## 1.11.0 — 2026-12-07

### New

- New clips and screenshots are named after the game and when you saved them, like
  "Minecraft 2026-12-05 21:34", so clips of the same game are easy to tell apart.
- Download your data. Settings → Account → Your data saves a file with everything the server
  keeps about your account. The privacy policy and terms are a click away there too.

- Delete your account. Settings → Account → Delete account removes it from the server with all
  your uploaded clips, after asking for your password. The clips on your PC stay.

- When an admin hides or deletes one of your clips, or disables your account, the app tells you
  what happened and why. A disabled account sees the reason when logging in.

- Signing up asks you to agree to the server's terms and privacy policy, and to confirm you're 16
  or older.

- Settings → Account has a header with your account and splits the rest into tabs, so each part
  is easier to find.

- The volume line in the editor is thinner, and grows thicker when you hover it.

## 1.10.0 — 2026-12-06

### New

- Change the volume right on the timeline. With Advanced on, each sound lane has a white line:
  drag it up or down to turn that track up or down. Shift+drag marks a part of a track; drag the
  line inside it to set just that part anywhere from muted to 200% (twice as loud). A track's
  waveform shrinks or grows to match how loud it plays. Uploads and exports sound the same.

- A simpler editor. The Advanced switch under the video shows zoom, subtitles, blur, the input
  display, parts of a track and the volume lines; with it off (the default), the editor is just
  trim, split and volume sliders. It stays on once you turn it on, and a clip that already uses
  any of those opens with it on.

- More room for the video. Drag the bar between the video and the timeline to share the space
  your way (double-click puts it back). A clip with many sound tracks no longer squeezes the
  video: the lanes get lower and scroll under the time ruler instead.

- Lists that look like the rest of Klipt. Dropdowns in Settings, Profile, Friends, the library
  and the editor, and the game suggestions when you name a clip's game, now open in Klipt's own
  style, with game icons and counts, and work with the keyboard (type to jump to an item). The
  editor's game button shows the game's icon too.

### Fixed

- On Linux the recorder could stop capturing game and voice chat sound after running for a
  long time, while your mic kept working. Klipt now checks every clip it saves: if sound is
  missing, it tells you and restarts recording so the next clips have it again.

## 1.9.0 — 2026-12-04

### New

- Show your keys on a clip. Turn on Settings → Recording → "Record keyboard and mouse for the
  input display", and each clip saved while a game is focused keeps the keys and mouse buttons
  you pressed. In the editor, Inputs (or K) shows them on the video, lit while held; drag them
  anywhere, pick a size, and nudge them earlier or later if they're off. It shows W, A, S, D
  and the left and right mouse buttons. Uploads and exports
  show them too. Your presses stay on your PC, and nothing is recorded outside a game.

- A new Friends screen. At the top: how many friends you have, how many clips they shared this
  week, how many views their clips have, and who was most active this week. Each friend gets a
  card with their banner, clips and views, their usual game and when they last shared a clip,
  marked when they posted this week. Search and sort your friends (recently active, name, most
  clips). Requests waiting for you stand out at the top, adding friends and invite links sit in
  a panel beside the list, and Unfriend moved into the ⋯ menu with a question first. Your
  invite links show how many days each has left, with Copy and a bin to revoke it.

### Fixed

- Minecraft: Java Edition is now recognised as a game on Linux (Prism, MultiMC, the official
  launcher, Fabric, Forge, Quilt): its clips are named Minecraft, "Only while a game is running"
  records it, and the input display records your keys in it.
- Calmer buttons everywhere: flat colours instead of gradients and glows, the same rounded
  corners throughout. Buttons that delete or remove something are outlined in red and only
  fill when you point at them, so they never look like the main button, even with a red accent.
- A tidier look across the app: every screen's title sits in the same place, text boxes and
  buttons in a row line up, and Albums and Admin say "Refresh" on their refresh button.
- Settings → Hotkey is now Shortcuts, and its first card says what it does: Save a clip. The
  ` key on keycaps is easier to see.
- Settings → Clips folder dims the cleanup options while cleanup is off. The "Buffer location"
  card, whose only other choice never worked, is gone.
- On a profile, the most watched clip's name always plays it, even when it's an older clip
  that isn't on screen yet, and it looks like a link.
- Big numbers read better: 1,203 views on a profile, 1.1 TB on the admin page.
- The Slovak "Stlač … v hre" line on My clips no longer breaks in the middle.

## 1.8.0 — 2026-12-03

### New

- Klipt speaks Slovak. Pick the language in Settings → General or right on the first-start
  setup; by default Klipt follows your system's language. The tray menu, notifications and
  error messages switch too. Patch notes and messages from the server stay in English.

### Fixed

- My clips opens quickly and scrolls smoothly even with a thousand clips: cards are drawn as
  you scroll to them instead of all at once.
- Album titles are no longer hidden under the cover on Linux.

## 1.7.0 — 2026-12-02

### New

- The editor has a star next to the clip's name to add it to your favorites, and once the clip
  is uploaded, a Copy link button, so you don't have to go back to your clips for either. Upload
  says Reupload when the clip is already online. Right after an upload from the editor, the ⋯
  menu also lets you change who can see it.

### Fixed

- Imported clips show when they were recorded, not when the files were copied: Klipt reads the
  date from the file name (ShadowPlay, OBS and others put it there) or from the video itself.
  Clips you already imported get their real dates, uploaded ones on the website too.
- In the editor on Linux, pausing sometimes left the video playing on without sound. It now
  stops.

## 1.6.0 — 2026-12-01

### New

- Klipt recognises thousands more games, using the same game list Discord uses: Battle.net, Riot,
  Epic and other games outside Steam, and on Linux also Wine/Proton games started from Lutris,
  Heroic or as a non-Steam game in Steam. Games you named yourself keep your name.
- Games show their icon in the game filters and on clips; Feed cards show the game's icon with
  the person's picture on its corner.

## 1.5.0 — 2026-12-01

### New

- Uploads keep the date they were recorded: an old or imported clip shows "Recorded 12 Mar 2023"
  instead of the day you uploaded it, and "Oldest first" sorts by it. Clips you already uploaded
  get their dates the first time Klipt opens after this update.

## 1.4.0 — 2026-11-30

### New

- Export a copy lets you pick the video quality: Original (as recorded), High (up to 1440p),
  Normal (up to 1080p, 60 fps) or Low (720p, 30 fps) for chat apps with small upload limits.
  The sound stays the same, and Klipt remembers your pick.
- A redesigned profile: your stats sit in the banner, your rarest badges show how rare they are
  (hover one for details), and search, game and sort are together in one row.

## 1.3.0 — 2026-11-29

### New

- The first-start setup lets you pick which screen to record and try your shortcut: press it and
  Klipt plays back the test clip it saved.
- Favorites: the clips you star make a built-in album, first in Albums and on your profile, so
  friends can watch what you liked (only clips they may already see). Settings → Account can hide it.
- Everything the website does now works in the app too: sign up, set a new password with a
  recovery code, report a clip or a profile, block someone, tag friends in a clip you uploaded,
  accept a friend's invite link, see where you're signed in, and make new recovery codes
  (Settings → Account).
- Admins get an Admin screen: the report queue, users, problem reports and the compression queue.
- After an update, Klipt shows what changed (like this). Settings → Account → What's new has
  the notes of every version.

### Fixed

- My uploads and the update check try again when Klipt started before the network was up.

## 1.2.2 — 2026-11-29

### Fixed

- The spinners on the Jobs screen keep turning when a job started while the window was hidden.
- The little counters on the side bar sit on the icon's corner instead of covering it.

## 1.2.1 — 2026-11-28

### New

- Jobs: one screen lists everything Klipt does in the background (uploads, exports, imports,
  compression on the server) with progress and time left.
- Changing the clips folder offers to move your clips along.

### Fixed

- A clip too big for the server says so before it's prepared, instead of failing at the end.

## 1.1.0 — 2026-11-28

### New

- Settings lets you pick which kinds of clips the cleanup deletes.
- Clips dropped from a network share can be imported (they're always copied).

### Fixed

- The cleanup deletes an uploaded clip only once the server confirmed it has its copy.
- My clips no longer freezes for a moment while you move the mouse over many clips.
- Discord embeds of your clips say who clipped them.
