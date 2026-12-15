import type { ActivityCounter, ActivityFirst } from './achievements.js';
import type { CosmeticId, Looks } from './looks.js';

export interface HealthResponse {
  ok: true;
}

export interface LoginRequest {
  username: string;
  password: string;
  client: 'web' | 'desktop';
  deviceName?: string;
}

export interface Me {
  id: string;
  username: string;
  /** The name friends see: the display name, or the username when none is set. */
  displayName: string;
  /** The display name as set, null when none is (`PATCH /api/me`). */
  customName: string | null;
  isAdmin: boolean;
  /** Your picture; null draws the initial (`PUT`/`DELETE /api/me/avatar`). */
  avatarUrl: string | null;
  /** What you picked (`PUT /api/me/looks`). */
  looks: Looks;
  /** Achievements you haven't seen yet. */
  newAchievements: number;
  /** Who sees your profile in full; the default for new uploads (`PATCH /api/me`). */
  profileVisibility: ProfileVisibility;
  /** Your Favorites album shows on your profile (`PATCH /api/me`). */
  showFavorites: boolean;
  /** Notices from the admin you haven't seen yet (`GET /api/me/notices`). Missing from older servers. */
  notices?: number;
}

/**
 * `GET /api/me/notices`: what an admin did about your clips or account, and why (newest first).
 * Listing them marks them seen.
 */
export interface UserNotice {
  id: string;
  kind: 'clip_hidden' | 'clip_deleted' | 'account_disabled';
  /** The clip's id while it still exists (a hidden one), else null. */
  clipId: string | null;
  clipTitle: string | null;
  /** The report's reason, when the action came from a report. */
  reason: ReportReason | null;
  createdAt: string;
  /** Not seen before this listing. */
  isNew: boolean;
}

/** `DELETE /api/me`: deleting your account takes your password again. */
export interface DeleteAccountRequest {
  password: string;
}

/** Where you stand with someone (`POST /api/friends/:username`). */
export type FriendState = 'none' | 'outgoing' | 'incoming' | 'friends' | 'self';

/** `GET /api/friends`: your friends and the requests either way, each sorted by username. */
export interface FriendList {
  friends: UserRef[];
  /** People asking to be your friend. */
  incoming: UserRef[];
  /** People you asked. */
  outgoing: UserRef[];
}

/** A person as lists show them: name, picture and the frame they wear. */
export interface UserRef {
  username: string;
  displayName: string;
  /** Null: draw the initial. */
  avatarUrl: string | null;
  /** Their equipped avatar frame, or null. */
  frame: string | null;
}

/**
 * `GET /api/users/:username/profile`: what a profile's head and the hover card show. Anyone may
 * ask (logged out too). A Friends profile seen by a stranger is `full: false`: no banner, stats or
 * badges, only the name, picture and a way to add them.
 */
export interface UserProfile {
  user: UserRef;
  full: boolean;
  /** Their equipped banner (an id from BANNERS), or null. */
  banner: string | null;
  /** Totals over the clips you may see there; null when not `full`. */
  stats: { clips: number; views: number; top: { id: string; title: string; views: number } | null } | null;
  /**
   * Earned badges, rarest first (empty when not `full`). `rarity`: the share of players who have
   * it (0–1); the profile shows the first PROFILE_BADGES up front.
   */
  badges: { id: string; name: string; description: string; icon: string; earnedAt: string; rarity: number }[];
  /** Where you stand with them; null when logged out. */
  friendState: FriendState | null;
  /** Their profile page on the website. */
  profileUrl: string;
  /** When they made their account (ISO). */
  joinedAt: string;
  /** You blocked them (`POST`/`DELETE /api/blocks/:username`). */
  blockedByMe?: boolean;
  /**
   * Their built-in Favorites album (`GET /api/users/:username/favorites`): the clips they starred
   * that you may see. Null when it's hidden from you or they turned it off.
   */
  favorites?: { count: number; coverUrl: string | null; url: string } | null;
}

/** "Joined November 2026": the month someone made their account, in Slovak time. */
export function joinedLabel(joinedAt: Date | string): string {
  const month = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'Europe/Bratislava' }).format(new Date(joinedAt));
  return `Joined ${month}`;
}

/** `PUT /api/me/looks`: only the fields sent change; a locked one is refused (403 `not_unlocked`). */
export type UpdateLooksRequest = Partial<Looks>;

/**
 * `POST /api/me/activity`: what only the desktop app knows. Counters are totals (the server keeps
 * the highest it has seen), firsts are kept forever. `backfill`: the first report from this
 * account, built from what the app already had, so its awards arrive quietly.
 */
export interface ActivityReport {
  counters: Partial<Record<ActivityCounter, number>>;
  firsts: ActivityFirst[];
  backfill?: boolean;
}

export interface EarnedAchievement {
  id: string;
  name: string;
  description: string;
  icon: string;
  earnedAt: string;
  seen: boolean;
  /** Earned for past activity (startup run or the app's first report): announced in one summary. */
  quiet: boolean;
  reward: CosmeticId | null;
  rewardName: string | null;
  /** The share of players who have it (0–1). */
  rarity: number;
}

/** `GET /api/me/achievements` (also the answer to an activity report). */
export interface MyAchievements {
  /** Newest first. */
  earned: EarnedAchievement[];
  looks: Looks;
  unlocked: CosmeticId[];
  /** Every achievement's share of players who have it (0–1), by id; missing means nobody yet. */
  rarity: Record<string, number>;
}

/** `PATCH /api/me`: a blank or null display name clears it. */
export interface UpdateMeRequest {
  displayName?: string | null;
}

/** `POST /api/me/password`: other sessions are signed out. */
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/** `POST /api/me/device`: what the desktop app reports about its PC, shown to admins. */
export interface DeviceReport {
  appVersion: string;
  os: string;
  gpu?: string | null;
}

/** `POST /api/feedback`: a problem report or a feature idea. */
export interface FeedbackRequest {
  kind: 'bug' | 'idea';
  message: string;
  source: 'desktop' | 'web';
  /** Version, OS, CPU, GPU… as label → value. */
  system?: Record<string, string>;
  /** The end of the app's log. */
  logs?: string;
}

/** A report on the admin page. */
export interface FeedbackItem {
  id: string;
  kind: 'bug' | 'idea';
  message: string;
  source: 'desktop' | 'web';
  system: Record<string, string> | null;
  hasLogs: boolean;
  createdAt: string;
  resolvedAt: string | null;
  user: { username: string; displayName: string };
}

/** `POST /api/admin/users/:id/password-reset`: a one-time link for the user to set a new password. */
export interface PasswordReset {
  url: string;
  expiresAt: string;
}

/** Web login returns `Me`; desktop login returns `DesktopLoginResponse`. */
export interface DesktopLoginResponse {
  token: string;
  me: Me;
}
export type LoginResponse = Me | DesktopLoginResponse;

export interface SessionInfo {
  id: string;
  kind: 'web' | 'desktop';
  label: string | null;
  createdAt: string;
  lastUsedAt: string;
  current: boolean;
}

/** A referral link (`POST /api/referrals`): works once, for 14 days; signing up with it makes you friends. */
export interface Referral {
  code: string;
  url: string;
  expiresAt: string;
  /** Made for someone you tagged by name: whoever signs up with it takes over those tags. */
  guestName?: string;
}

/**
 * Someone you tagged by name who isn't on Klipt (`GET /api/guests`). Link them to their account
 * once they join (`POST /api/guests/:id/link`), or send them an invite link made for them
 * (`POST /api/referrals {guestId}`): either way the clips show up as theirs ("I'm in it").
 */
export interface TagGuest {
  id: string;
  name: string;
  /** Your clips they're tagged in. */
  clips: number;
  /** A working invite link made for them, if any. */
  invite: Referral | null;
}

export interface RegisterRequest {
  /** A referral code; the `klipt_ref` cookie works too. */
  inviteCode?: string;
  username: string;
  password: string;
}

/** `POST /api/register`: the new account; `referral: 'invalid'` when the referral link no longer worked. */
export type RegisterResponse = Me & { referral?: 'invalid'; /** Shown once: let you set a new password without the admin. */ recoveryCodes: string[] };

export interface AdminUser {
  id: string;
  username: string;
  displayName: string;
  /** The last time any of their sessions was used. */
  lastSeenAt: string | null;
  /** Their most recently used desktop app: version, OS and GPU it reported. */
  app: { version: string | null; os: string | null; gpu: string | null; lastUsedAt: string } | null;
  avatarUrl: string | null;
  isAdmin: boolean;
  disabled: boolean;
  clipCount: number;
  gifCount: number;
  /** Bytes the user's clips and GIFs take on the server. */
  storageBytes: number;
  createdAt: string;
}

/** `GET /api/me/storage`: how much server storage your own clips use (feed and link-only). */
export interface MyStorage {
  clips: number;
  /** Your GIFs (servers before GIFs leave it out). */
  gifs?: number;
  /** Clips and GIFs together. */
  bytes: number;
  /** Clips sent to you through your drop links (not counted above; servers before drop links leave it out). */
  visitorClips?: number;
  visitorBytes?: number;
}

/** A clip in the compression queue or recently compressed, for the admin page. */
export interface TranscodeJob {
  clipId: string;
  title: string;
  owner: string;
  state: 'queued' | 'running' | 'done' | 'skipped' | 'failed';
  durationMs: number;
  /** The stored file's size (the compressed one once `done`). */
  sizeBytes: number;
  /** The upload's size, once compression ran. */
  originalBytes: number | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** 0..1 while running. */
  progress: number | null;
}

/** `GET /api/admin/transcodes`: the compression queue. */
export interface AdminTranscodes {
  enabled: boolean;
  counts: { queued: number; running: number; done: number; skipped: number; failed: number };
  savedBytes: number;
  /** The running job, then the queue in the order it'll be worked (newest upload first). */
  active: TranscodeJob[];
  /** Finished jobs, latest first. */
  recent: TranscodeJob[];
}

export interface AdminStats {
  users: number;
  clips: number;
  gifs: number;
  /** Clips and GIFs together. */
  storageBytes: number;
  /** Free space on the server's data disk; null when it can't be read. */
  freeBytes: number | null;
  /** Under MIN_FREE_MB free: new uploads and compression wait. */
  diskLow: boolean;
}

/** A GIF on the admin page: anyone's, newest first. */
export interface AdminGif {
  id: string;
  title: string;
  /** The picture (its public link). */
  url: string;
  width: number;
  height: number;
  sizeBytes: number;
  createdAt: string;
  owner: { username: string; displayName: string };
}

/** Where a clip is listed. Its share link works for anyone in all three. */
export type Visibility = 'link' | 'friends' | 'public';
/** Who sees a profile in full; also the default visibility for new uploads. */
export type ProfileVisibility = 'friends' | 'public';

export interface FinalizeRequest {
  uploadId: string;
  title: string;
  gameName?: string | null;
  steamAppId?: number | null;
  visibility?: Visibility;
  /** The frame (ms into the uploaded video) to use as the thumbnail; omitted = automatic. */
  thumbnailMs?: number | null;
  /** Friends in the clip, by username. */
  tagged?: string[];
  /** People in the clip who aren't on Klipt, by name. */
  guests?: string[];
  /** One of your clips whose video this upload replaces (same link). */
  replaces?: string;
  /** `high` (admins only): kept as uploaded, never compressed by the server. */
  quality?: 'standard' | 'high';
}

export interface Clip {
  id: string;
  /** Sent through a drop link by someone without an account: can only be renamed or deleted. Absent otherwise. */
  visitor?: true;
  title: string;
  gameName: string | null;
  steamAppId: number | null;
  visibility: Visibility;
  durationMs: number;
  width: number;
  height: number;
  sizeBytes: number;
  /** Friends who watched it (each once, never the owner) plus logged-out plays. */
  views: number;
  /** Friends in the clip, by username (alphabetical). */
  tagged: string[];
  /** Their display names, in the same order as `tagged`. */
  taggedNames: string[];
  /** People in the clip who aren't on Klipt (yet), by the name the owner gave them (alphabetical). */
  taggedGuests: string[];
  /** You starred it (`PUT`/`DELETE /api/clips/:id/favorite`); list only those with `favorites=1`. */
  favorite: boolean;
  /** Your labels on it, by id (`PUT /api/clips/:id/labels`): only on your own clips. Missing from older servers. */
  labels?: string[];
  /** A video clip, or a screenshot whose `videoUrl` is the PNG. */
  kind: 'clip' | 'screenshot';
  /**
   * The server is still compressing the clip: `queued` waits its turn, `running` is being
   * compressed. It plays meanwhile (the uploaded file); null once it's done or for screenshots.
   */
  processing: 'queued' | 'running' | null;
  /**
   * How far the compression is (0..1) while `processing` is `running`; null otherwise. Only in
   * `GET /api/clips/:id` for the clip's owner (the app's Jobs list).
   */
  processingProgress?: number | null;
  /**
   * The share link is ready to hand out: its Discord embed works. False for a few minutes after a
   * long clip is uploaded (its embed copy is being made), so the app waits before copying it.
   */
  shareReady: boolean;
  /** When it was uploaded. */
  createdAt: string;
  /** When it was recorded, if the app sent it (older uploads: once the app backfills it). */
  recordedAt: string | null;
  owner: UserRef;
  shareUrl: string;
  videoUrl: string;
  thumbnailUrl: string;
  /**
   * A small, fast-loading copy of the video (the one link embeds use), for hover previews. Absent
   * when the clip has none (screenshots, very long clips, not made yet) and from older servers.
   */
  previewUrl?: string;
  /** An admin hid it after a report: only you (its owner) and admins see it. */
  hidden?: boolean;
  /** "My honest reaction" counts and the viewer's own pick. Missing from older servers. */
  reactions?: ClipReactions;
}

/** The emojis anyone may react to a clip with ("My honest reaction"), in display order. */
export const REACTION_EMOJIS = ['💀', '😂', '🔥', '😳', '🗿', '😐'] as const;
export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

export interface ClipReactions {
  /** Reactions per emoji; emojis nobody picked are left out. */
  counts: Partial<Record<ReactionEmoji, number>>;
  /** The viewer's own reaction (`PUT /api/clips/:id/reaction`), null for none. */
  mine: ReactionEmoji | null;
}

/** Who reacted with one emoji: `GET /api/clips/:id/reactors`, only for the clip's owner. */
export interface ClipReactor {
  emoji: ReactionEmoji;
  /** Users in the order they reacted. */
  users: UserRef[];
  /** Logged-out visitors. */
  visitors: number;
}

/** The most picked reaction (ties go to the earlier emoji in `REACTION_EMOJIS`), or null for none. */
export function topReaction(counts: ClipReactions['counts']): { emoji: ReactionEmoji; count: number } | null {
  let top: { emoji: ReactionEmoji; count: number } | null = null;
  for (const emoji of REACTION_EMOJIS) {
    const count = counts[emoji] ?? 0;
    if (count > 0 && (!top || count > top.count)) top = { emoji, count };
  }
  return top;
}

export interface ClipList {
  items: Clip[];
  nextCursor: string | null;
}

export interface GameCount {
  gameName: string;
  steamAppId: number | null;
  count: number;
}

export interface UpdateClipRequest {
  title?: string;
  visibility?: Visibility;
  gameName?: string | null;
  steamAppId?: number | null;
}

/** `GET /api/clips/:id/viewers` (owner only): friends who watched the clip, first viewer first. */
export interface ClipViewer extends UserRef {
  viewedAt: string;
}

/** The most clips an album holds. */
export const MAX_ALBUM_CLIPS = 200;

/** An album as lists show it: `GET /api/albums`. */
export interface AlbumSummary {
  id: string;
  title: string;
  owner: UserRef;
  clipCount: number;
  /** The first clip's thumbnail; null while the album is empty. */
  coverUrl: string | null;
  /** The album's page, `/a/<id>`: anyone with the link can watch it, like a clip's share link. */
  shareUrl: string;
  createdAt: string;
  updatedAt: string;
  /** With `?clip=<id>`: whether that clip is in the album. */
  hasClip?: boolean;
  /** Made by Klipt (a user's Favorites): it can't be renamed, reordered or deleted. */
  builtIn?: boolean;
}

/** An album with its clips, in order: `GET /api/albums/:id`. */
export interface Album extends AlbumSummary {
  clips: Clip[];
}

/** Why someone reported a clip or a profile. */
export type ReportReason = 'spam' | 'sexual' | 'violent' | 'hateful' | 'other';

/** `POST /api/reports`: a clip (`clipId`) or a profile (`username`) for the admin to look at. */
export interface ReportRequest {
  clipId?: string;
  username?: string;
  reason: ReportReason;
  message?: string;
  /** Logged out only: how the admin can answer (an email address). Logged-out reports need a clip. */
  contact?: string;
}

/** `GET /api/blocks`: the people you blocked. */
export type BlockList = UserRef[];

/** `POST /api/me/recovery-codes` (and the sign-up answer): a new set; the old one stops working. */
export interface RecoveryCodes {
  codes: string[];
}

/** `POST /api/password-recovery`: a recovery code instead of the admin's reset link. */
export interface PasswordRecoveryRequest {
  username: string;
  code: string;
  newPassword: string;
}

/** What an admin can do with a queue item (`POST /api/admin/queue/:id`). */
export type QueueAction = 'dismiss' | 'reopen' | 'hide' | 'delete' | 'disable';

/** An entry in the admin's queue: a report, or a big upload by someone who isn't an admin. */
export interface QueueItem {
  id: string;
  kind: 'report' | 'big_upload';
  createdAt: string;
  resolvedAt: string | null;
  resolution: 'dismissed' | 'hidden' | 'deleted' | 'disabled' | null;
  /** Who it's about (the clip's owner for a clip). */
  subject: { id: string; username: string; displayName: string; disabled: boolean };
  /** Null for a profile report, or once the clip was deleted. */
  clip: { id: string; title: string; thumbnailUrl: string; hidden: boolean; sizeBytes: number; kind: 'clip' | 'screenshot' } | null;
  reporter: { username: string; displayName: string } | null;
  /** A logged-out reporter's contact (they have no account); null otherwise. */
  reporterContact?: string | null;
  reason: ReportReason | null;
  message: string | null;
  /** A big upload's size. */
  sizeBytes: number | null;
}

/** The colours a label can have. */
export const LABEL_COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'] as const;
export type LabelColor = (typeof LABEL_COLORS)[number];

/** One of your own labels for sorting your clips (`GET /api/labels`). Nobody else sees them. */
export interface Label {
  /** A UUID made by the app. */
  id: string;
  name: string;
  color: LabelColor;
}

/** Longest label name, in characters. */
export const MAX_LABEL_NAME = 32;
/** Most labels in one `PUT /api/clips/:id/labels`. */
export const MAX_CLIP_LABELS = 50;

/** `single`: one clip, open for 7 days. `multi`: up to `maxClips` (2–10) within 24 hours. */
export type DropKind = 'single' | 'multi';

/** A clip that came in through one of your drop links. */
export interface DropLinkClip {
  id: string;
  title: string;
  shareUrl: string;
  thumbnailUrl: string;
  sizeBytes: number;
  createdAt: string;
}

/** A link someone without an account uploads clips through (`/d/<code>`). */
export interface DropLink {
  id: string;
  code: string;
  url: string;
  note: string | null;
  kind: DropKind;
  maxClips: number;
  clipsReceived: number;
  createdAt: string;
  expiresAt: string;
  state: 'open' | 'used' | 'expired' | 'off';
  clips: DropLinkClip[];
}

/** What the drop page shows before uploading. */
export interface DropInfo {
  makerName: string;
  open: boolean;
  /** Clips the link still takes. */
  remaining: number;
  maxClips: number;
}

export type DropUploadState = 'uploading' | 'preparing' | 'ready' | 'failed';

/** How one upload through a drop link went, for its sender. */
export interface DropUploadStatus {
  uploadId: string;
  state: DropUploadState;
  /** Set once the clip exists (it plays once `state` is `ready`). */
  shareUrl: string | null;
  clipId: string | null;
  /** Why it failed. */
  message: string | null;
}

/** A visitor clip, for the admin list. */
export interface AdminVisitorClip {
  id: string;
  title: string;
  shareUrl: string;
  thumbnailUrl: string;
  sizeBytes: number;
  views: number;
  createdAt: string;
  hidden: boolean;
  /** Whose drop link it came through; null when that account or link is gone. */
  maker: { username: string; displayName: string } | null;
  dropLinkId: string | null;
}

/** The meme effects pack's play mode: the clip keeps playing, freezes, or is replaced meanwhile. */
export type EffectClipMode = 'play' | 'freeze' | 'replace';

/** One effect of the pack, as `effects.json` in the pack describes it. */
export interface EffectManifestEntry {
  /** A stable slug, stored with the clips that use it. */
  id: string;
  name: string;
  clip: EffectClipMode;
  durationMs: number;
  /** Files in the effect's folder (`<id>/<file>`). */
  overlay?: string;
  video?: string;
  sound?: string;
  thumb?: string;
  /** Only with `freeze`. */
  tint?: 'sepia';
}

/** `effects.json` at the root of the pack. */
export interface EffectsManifest {
  version: 1;
  effects: EffectManifestEntry[];
}

/**
 * `GET /api/effects` (logged in): the server's meme effects pack, or 204 when it has none (an older
 * server answers 404). The zip itself is `GET /api/effects/pack.zip`.
 */
export interface EffectsPackInfo {
  /** SHA-256 of the zip (hex): the pack's identity. */
  hash: string;
  size: number;
  count: number;
  uploadedAt: string;
  effects: { id: string; name: string }[];
}
