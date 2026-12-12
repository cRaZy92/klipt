import { type AnyPgColumn, bigint, boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { sql } from 'drizzle-orm';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  username: text('username').notNull(),
  usernameKey: text('username_key').notNull().unique(),
  /** The name shown to friends; null shows the username. */
  displayName: text('display_name'),
  passwordHash: text('password_hash').notNull(),
  isAdmin: boolean('is_admin').notNull().default(false),
  disabledAt: ts('disabled_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  /**
   * The profile picture's version (`<data>/avatars/<id>.jpg?v=<n>`). 0 or negative: none, draw the
   * initial; a removal negates it so the next picture still gets a new URL.
   */
  avatarVersion: integer('avatar_version').notNull().default(0),
  /** Equipped accent, theme, frame and banner (`Looks`); read through `sanitizeLooks`. Null = defaults. */
  looks: jsonb('looks'),
  /** What the desktop app reported (`StoredActivity`): counters (highest seen) and firsts. */
  activity: jsonb('activity'),
  /** Who sees the profile in full: friends only, or everyone. Also the default for new uploads. */
  profileVisibility: text('profile_visibility', { enum: ['friends', 'public'] }).notNull().default('friends'),
  /** The built-in Favorites album shows on the profile (to whoever sees the profile in full). */
  showFavorites: boolean('show_favorites').notNull().default(true),
  /** When they agreed to the terms and privacy policy at sign-up; null for older accounts and old apps. */
  termsAcceptedAt: ts('terms_accepted_at'),
});

/**
 * A friendship or a pending request. One row per pair, stored with `userA < userB`;
 * `requestedBy` says who asked.
 */
export const friendships = pgTable(
  'friendships',
  {
    userA: uuid('user_a').notNull().references(() => users.id, { onDelete: 'cascade' }),
    userB: uuid('user_b').notNull().references(() => users.id, { onDelete: 'cascade' }),
    requestedBy: uuid('requested_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['pending', 'accepted'] }).notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    acceptedAt: ts('accepted_at'),
  },
  (t) => [primaryKey({ columns: [t.userA, t.userB] }), index('friendships_user_b_idx').on(t.userB)],
);

/** Achievements a user earned; never removed. `quiet`: earned for past activity, announced in one summary. */
export const userAchievements = pgTable(
  'user_achievements',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    achievementId: text('achievement_id').notNull(),
    earnedAt: ts('earned_at').notNull().defaultNow(),
    seenAt: ts('seen_at'),
    quiet: boolean('quiet').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.userId, t.achievementId] })],
);

export const sessions = pgTable(
  'sessions',
  {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  kind: text('kind', { enum: ['web', 'desktop'] }).notNull(),
  label: text('label'),
  createdAt: ts('created_at').notNull().defaultNow(),
  lastUsedAt: ts('last_used_at').notNull().defaultNow(),
  expiresAt: ts('expires_at'),
  /** What the desktop app reports about its PC (`POST /api/me/device`), for the admin page. */
  appVersion: text('app_version'),
  os: text('os'),
  gpu: text('gpu'),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

/** A one-time link an admin makes so a user can set a new password. */
export const passwordResets = pgTable('password_resets', {
  code: text('code').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdBy: uuid('created_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: ts('created_at').notNull().defaultNow(),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
});

/** A problem report or a feature idea, from the app (with logs and system info) or the website. */
export const feedback = pgTable(
  'feedback',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['bug', 'idea'] }).notNull(),
    message: text('message').notNull(),
    source: text('source', { enum: ['desktop', 'web'] }).notNull(),
    /** Version, OS, CPU, GPU, recorder… as label → value. */
    system: jsonb('system').$type<Record<string, string>>(),
    /** The end of the app's log. */
    logs: text('logs'),
    createdAt: ts('created_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [index('feedback_created_idx').on(t.createdAt.desc())],
);

export const invites = pgTable('invites', {
  code: text('code').primaryKey(),
  createdBy: uuid('created_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: ts('created_at').notNull().defaultNow(),
  expiresAt: ts('expires_at').notNull(),
  usedBy: uuid('used_by').references(() => users.id, { onDelete: 'set null' }),
  usedAt: ts('used_at'),
  revokedAt: ts('revoked_at'),
  /** A link made for someone tagged by name (`tagGuests`): whoever uses it takes over those tags. */
  guestId: uuid('guest_id').references(() => tagGuests.id, { onDelete: 'set null' }),
});

/**
 * A link a user hands to someone without an account, who uploads videos through it in a browser
 * (`/d/<code>`). `single`: one clip, open 7 days; `multi`: up to `maxClips` within 24 hours.
 */
export const dropLinks = pgTable(
  'drop_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull().unique(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** The maker's own reminder ("for Peter"). */
    note: text('note'),
    kind: text('kind', { enum: ['single', 'multi'] }).notNull(),
    maxClips: integer('max_clips').notNull(),
    /** Clips that finished through the link (reserved slots are the `dropUploads` still going). */
    clipsReceived: integer('clips_received').notNull().default(0),
    createdAt: ts('created_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
    /** Turned off by its maker or an admin. */
    disabledAt: ts('disabled_at'),
  },
  (t) => [index('drop_links_user_idx').on(t.userId)],
);

/**
 * One upload through a drop link: holds the link's slot while it runs, and tells the sender (who
 * proves it's them with the token whose hash is `senderHash`) how it went. `storing` (a video kept as
 * it is, while finalize answers) and `converting` are the server's own steps of `preparing`; only
 * `preparing` rows wait for the converter.
 */
export const dropUploads = pgTable(
  'drop_uploads',
  {
    uploadId: text('upload_id').primaryKey(),
    dropLinkId: uuid('drop_link_id').notNull().references(() => dropLinks.id, { onDelete: 'cascade' }),
    senderHash: text('sender_hash').notNull(),
    state: text('state', { enum: ['uploading', 'storing', 'preparing', 'converting', 'ready', 'failed'] }).notNull().default('uploading'),
    /** The clip it became (or will become, while converting). */
    clipId: text('clip_id'),
    title: text('title'),
    error: text('error'),
    createdAt: ts('created_at').notNull().defaultNow(),
    /** Last bytes received: an upload idle for an hour gives its slot back. */
    lastActivityAt: ts('last_activity_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('drop_uploads_link_idx').on(t.dropLinkId)],
);

export const uploads = pgTable(
  'uploads',
  {
  id: text('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: ts('created_at').notNull().defaultNow(),
  /**
   * Set while a finalize is processing this upload (claim marker; stale after a timeout).
   * On a tombstone (clipId set) it records when the finalize completed.
   */
  finalizingAt: ts('finalizing_at'),
  /** Set once finalized: the row stays as a tombstone so a retried finalize can return the clip. */
  clipId: text('clip_id').references(() => clips.id, { onDelete: 'cascade' }),
  },
  (t) => [index('uploads_user_idx').on(t.userId)],
);

export const clips = pgTable(
  'clips',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    gameName: text('game_name'),
    steamAppId: integer('steam_app_id'),
    visibility: text('visibility', { enum: ['link', 'friends', 'public'] }).notNull().default('friends'),
    durationMs: integer('duration_ms').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    /** A video clip, or a screenshot (stored as `<id>.png`). */
    kind: text('kind', { enum: ['clip', 'screenshot'] }).notNull().default('clip'),
    /** Plays by visitors who weren't logged in (share links); logged-in viewers are in clip_views. */
    anonViews: integer('anon_views').notNull().default(0),
    /**
     * Server-side compression of a video clip (null for screenshots): `queued` and `running` clips
     * play the uploaded file meanwhile; `done` replaced it with a smaller one; `skipped` kept the
     * upload because compressing barely helped; `failed` kept it too (an admin can retry).
     */
    transcodeState: text('transcode_state', { enum: ['queued', 'running', 'done', 'skipped', 'failed'] }),
    /** An admin's high-quality upload: kept as uploaded, never compressed by the server. */
    highQuality: boolean('high_quality').notNull().default(false),
    /** Bumped each time the video file is replaced: version n > 0 is stored as `<id>.v<n>.mp4`. */
    mediaVersion: integer('media_version').notNull().default(0),
    /** Bumped each time the owner sets the thumbnail from an image: part of the thumbnail URL's `?v=`. */
    thumbVersion: integer('thumb_version').notNull().default(0),
    /**
     * The embed settings (`EMBED_VERSION`) that made the clip's `<id>.embed.mp4`; 0 for copies made
     * before this was recorded. A lower one than current is remade by the embed backfill.
     */
    embedVersion: integer('embed_version').notNull().default(0),
    /**
     * A long clip waiting for its embed copy, made in the background: its share link isn't handed
     * out until this clears (made, or given up on).
     */
    embedPending: boolean('embed_pending').notNull().default(false),
    /** The uploaded file's size, once a compression ran (sizeBytes is then the stored file's). */
    originalBytes: bigint('original_bytes', { mode: 'number' }),
    transcodeError: text('transcode_error'),
    transcodeStartedAt: ts('transcode_started_at'),
    transcodeFinishedAt: ts('transcode_finished_at'),
    /** An admin hid the clip (a report): only its owner and admins see it, and its media isn't served. */
    hiddenAt: ts('hidden_at'),
    /** Its owner deleted it: in their Recently deleted for 30 days, gone for everyone else. */
    deletedAt: ts('deleted_at'),
    /**
     * When the clip was recorded, as the app knew it (an imported clip: its file's date); null when
     * not sent. Shown instead of the upload date when it's older, and used by the "oldest" sort.
     */
    recordedAt: timestamp('recorded_at', { withTimezone: true, precision: 3 }),
    /** When it was uploaded: feeds, "newest" and badges go by this. */
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    /**
     * Sent through a drop link by someone without an account: owned by the link's maker (or, after
     * the maker deleted their account, an admin), link-only, never in any list, stats or badges.
     */
    visitor: boolean('visitor').notNull().default(false),
    /** The drop link a visitor clip came through; null once that link is gone. */
    dropLinkId: uuid('drop_link_id').references((): AnyPgColumn => dropLinks.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('clips_created_idx').on(t.createdAt.desc(), t.id.desc()),
    index('clips_user_idx').on(t.userId, t.createdAt.desc()),
    index('clips_game_idx').on(t.gameName),
    index('clips_steam_app_idx').on(t.steamAppId),
    index('clips_transcode_idx').on(t.transcodeState),
    index('clips_deleted_idx').on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
  ],
);

/**
 * A GIF made in the app's editor, for reusing as a reaction (Discord). Stored as `<id>.gif` in
 * `<DATA_DIR>/gifs` and served at `/media/<id>.gif` to anyone with the link: Discord's
 * favourites keep only that URL, so it never changes or expires while the GIF exists.
 */
export const gifs = pgTable(
  'gifs',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    durationMs: integer('duration_ms').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (t) => [index('gifs_user_idx').on(t.userId, t.createdAt.desc())],
);

/** Who has watched a clip: one row per logged-in viewer (never the owner), the first time they played it. */
export const clipViews = pgTable(
  'clip_views',
  {
    clipId: text('clip_id').notNull().references(() => clips.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    viewedAt: ts('viewed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.clipId, t.userId] })],
);

/** Friends in a clip ("with bob, alice"): the clip also shows on their profiles. */
export const clipTags = pgTable(
  'clip_tags',
  {
    clipId: text('clip_id').notNull().references(() => clips.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.clipId, t.userId] }), index('clip_tags_user_idx').on(t.userId)],
);

/**
 * Someone a user tagged by name who has no account (yet): "with Erik". Belongs to the user who
 * tagged them; linking it to an account (or Erik signing up through an invite made for it) turns
 * every such tag into a real one (`clipTags`) and the guest goes away.
 */
export const tagGuests = pgTable(
  'tag_guests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** `name` lowercased: one guest per name for each owner. */
    nameKey: text('name_key').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('tag_guests_owner_name_idx').on(t.ownerId, t.nameKey)],
);

/** Guests (`tagGuests`) in a clip, next to the friends in `clipTags`. */
export const clipGuestTags = pgTable(
  'clip_guest_tags',
  {
    clipId: text('clip_id').notNull().references(() => clips.id, { onDelete: 'cascade' }),
    guestId: uuid('guest_id').notNull().references(() => tagGuests.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.clipId, t.guestId] }), index('clip_guest_tags_guest_idx').on(t.guestId)],
);

/** Clips a user starred: any clip they can open (their own, friends', link-only ones they have the link to). */
export const clipFavorites = pgTable(
  'clip_favorites',
  {
    clipId: text('clip_id').notNull().references(() => clips.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.clipId, t.userId] }), index('clip_favorites_user_idx').on(t.userId)],
);

/** A user's own labels for sorting their clips ("used", "needs edit"). Private: only the owner sees them.
 * The id is a UUID the app makes, so a label made offline keeps its id once it's synced. */
export const labels = pgTable(
  'labels',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('labels_user_idx').on(t.userId, t.createdAt)],
);

/** Which of a user's labels are on which of their clips. */
export const clipLabels = pgTable(
  'clip_labels',
  {
    clipId: text('clip_id').notNull().references(() => clips.id, { onDelete: 'cascade' }),
    labelId: text('label_id').notNull().references(() => labels.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.clipId, t.labelId] }), index('clip_labels_label_idx').on(t.labelId)],
);

/**
 * "My honest reaction": one emoji per person per clip, from an account (`user_id`) or a logged-out
 * browser (`visitor_id`, the `klipt_rx` cookie).
 */
export const clipReactions = pgTable(
  'clip_reactions',
  {
    clipId: text('clip_id').notNull().references(() => clips.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    visitorId: text('visitor_id'),
    emoji: text('emoji').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('clip_reactions_user_idx').on(t.clipId, t.userId),
    uniqueIndex('clip_reactions_visitor_idx').on(t.clipId, t.visitorId),
    check('clip_reactions_one_reactor', sql`(${t.userId} is null) <> (${t.visitorId} is null)`),
  ],
);

/** A named list of clips (anyone's, in the owner's order) with one share link: `/a/<id>`, the id is the secret. */
export const albums = pgTable(
  'albums',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    /** Bumped when the title or the clips change; albums are listed most recently changed first. */
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('albums_user_idx').on(t.userId, t.updatedAt.desc())],
);

/** The clips in an album, in order (`position`, lowest first). A deleted clip leaves its albums. */
export const albumClips = pgTable(
  'album_clips',
  {
    albumId: text('album_id').notNull().references(() => albums.id, { onDelete: 'cascade' }),
    clipId: text('clip_id').notNull().references(() => clips.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    addedAt: ts('added_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.albumId, t.clipId] }), index('album_clips_clip_idx').on(t.clipId)],
);

/**
 * Someone a user blocked: no friendship, no referral friending either way, and neither sees the
 * other's clips in lists.
 */
export const userBlocks = pgTable(
  'user_blocks',
  {
    blockerId: uuid('blocker_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    blockedId: uuid('blocked_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.blockerId, t.blockedId] }), index('user_blocks_blocked_idx').on(t.blockedId)],
);

/** One-time codes (stored hashed) that let a user set a new password without the admin. */
export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    usedAt: ts('used_at'),
  },
  (t) => [primaryKey({ columns: [t.userId, t.codeHash] })],
);

/**
 * The admin's queue: a user's report of a clip or a profile, or a big upload by someone who isn't
 * an admin. `subjectId` is the user it's about (the clip's owner for a clip).
 */
export const moderationItems = pgTable(
  'moderation_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: ['report', 'big_upload'] }).notNull(),
    subjectId: uuid('subject_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** The clip it's about; null for a profile report or once the clip was deleted. */
    clipId: text('clip_id').references(() => clips.id, { onDelete: 'set null' }),
    /** Who sent a report; null for a big upload or a report from someone who wasn't logged in. */
    reporterId: uuid('reporter_id').references(() => users.id, { onDelete: 'set null' }),
    /** A logged-out reporter's way to be answered (an email address, or whatever they wrote). */
    reporterContact: text('reporter_contact'),
    reason: text('reason', { enum: ['spam', 'sexual', 'violent', 'hateful', 'other'] }),
    message: text('message'),
    /** A big upload's size. */
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
    /** What the admin did: dismissed it, or hid/deleted the clip, or disabled the user. */
    resolution: text('resolution', { enum: ['dismissed', 'hidden', 'deleted', 'disabled'] }),
  },
  (t) => [index('moderation_items_open_idx').on(t.resolvedAt, t.createdAt.desc())],
);

/**
 * What an admin did about a user's content or account, and why (the Digital Services Act's
 * "statement of reasons"): shown to them on the website and in the app until they've seen it.
 */
export const userNotices = pgTable(
  'user_notices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['clip_hidden', 'clip_deleted', 'account_disabled'] }).notNull(),
    /** The clip it was about (null once it's deleted); its title is kept so the notice still reads. */
    clipId: text('clip_id').references(() => clips.id, { onDelete: 'set null' }),
    clipTitle: text('clip_title'),
    /** The report's reason, when the action came from a report. */
    reason: text('reason', { enum: ['spam', 'sexual', 'violent', 'hateful', 'other'] }),
    createdAt: ts('created_at').notNull().defaultNow(),
    seenAt: ts('seen_at'),
  },
  (t) => [index('user_notices_user_idx').on(t.userId, t.createdAt.desc())],
);
