// Typed access to the Rust core: Tauri commands and events. Errors from commands arrive as
// `{ code, message }`; the UI branches on `code` but only ever shows `message`.

import { t } from "./i18n.svelte";
import type { ClipReactions, ClipReactor, Label, Looks, MyAchievements, ReactionEmoji } from "@klipt/shared";
import type { AdminVisitorClip, DropKind, DropLink } from "@klipt/shared";
import type { AdminGif, AdminStats, AdminTranscodes, AdminUser, FeedbackItem, QueueAction, QueueItem, ReportReason, SessionInfo, TranscodeJob, UserNotice } from "@klipt/shared";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ExportQuality } from "./exportQuality";
import { writeQueue } from "./writeQueue";

/** Where a clip is listed; its link works for anyone in all three. */
export type Visibility = "link" | "friends" | "public";

/** An upload started but not finished; it carries on after a restart. */
export interface PendingUpload {
  clipId: string;
  title: string;
  visibility: Visibility;
  tagged: string[];
  replace: boolean;
  queuedAtMs: number;
  /** Server albums it goes into once it's online, by id. */
  albums: string[];
  /** People in it who aren't on Klipt, by name (missing from an older core). */
  guests?: string[];
  /** What the core does with it: running, queued for its resume pass, waiting for a login, or
   * stopped and tried again in a while. */
  status: "running" | "queued" | "needsLogin" | "waiting";
}
export type Sort = "newestFirst" | "oldestFirst";

/** One of your labels for sorting clips ("used", "needs edit"). */
export type { Label, LabelColor } from "@klipt/shared";
export type { ClipReactions, ClipReactor, ReactionEmoji } from "@klipt/shared";

/** A part removed in the editor, in ms into the video file. */
export interface CutRange {
  startMs: number;
  endMs: number;
}

/** A subtitle typed in the editor: `text` (one line) shows during `startMs..endMs` (ms into the file). */
export interface SubtitleRange {
  startMs: number;
  endMs: number;
  text: string;
}

/**
 * A part of one audio track muted or turned down in the editor: during startMs..endMs (ms into the
 * file) track `track` (0 = the game, then mic, voice chat and any others, as the file has them)
 * plays at `level` (0 = silent, below 1) of its volume. The video isn't cut.
 */
export interface AudioRange {
  track: number;
  startMs: number;
  endMs: number;
  level: number;
}

/**
 * A zoom set in the editor: during startMs..endMs (ms into the video file) the picture eases into
 * `zoom`× and back out. `x` and `y` (0–1) place the zoomed area within the slack.
 */
export interface ZoomRange {
  startMs: number;
  endMs: number;
  zoom: number;
  x: number;
  y: number;
}

/** A part of the clip whose whole picture uploads and exports blur (ms into the file). */
export interface BlurRange {
  startMs: number;
  endMs: number;
}

/** A meme effect from the server's pack, placed in a clip at `atMs` (ms into the file). */
export interface EffectAt {
  effectId: string;
  atMs: number;
}

/** What the clip does while an effect plays: keeps playing, freezes, or is replaced. */
export type EffectMode = "play" | "freeze" | "replace";

/** One effect of the downloaded pack, with its files as URLs the window can load. */
export interface EffectView {
  id: string;
  name: string;
  clip: EffectMode;
  durationMs: number;
  tint?: "sepia";
  overlayUrl: string | null;
  videoUrl: string | null;
  soundUrl: string | null;
  thumbUrl: string | null;
}

/** The server's effects pack (`GET /api/effects`). */
export interface ServerEffectsPack {
  hash: string;
  size: number;
  count: number;
  uploadedAt?: string | null;
}

/** The server's pack and the downloaded one. */
export interface EffectsStatus {
  /** None when the server has no pack (or is too old for effects, or can't be reached). */
  server: ServerEffectsPack | null;
  /** The server couldn't be asked; a downloaded pack is still used. */
  offline: boolean;
  localHash: string | null;
  effects: EffectView[];
  downloading: boolean;
}

export interface ClipView {
  id: string;
  path: string;
  createdAt: number;
  durationMs: number;
  width: number;
  height: number;
  hasMic: boolean;
  gameName: string | null;
  steamAppId: number | null;
  exe: string | null;
  title: string;
  trimStartMs: number | null;
  trimEndMs: number | null;
  /** Parts removed in the editor, sorted, inside the trim. */
  removedRanges: CutRange[];
  /** Zooms set in the editor, sorted, never overlapping. Missing = none. */
  zoomRanges?: ZoomRange[];
  /** Blurred parts set in the editor, sorted, never overlapping. Missing = none. */
  blurRanges?: BlurRange[];
  subtitles?: SubtitleRange[];
  /** Muted and turned-down parts of the audio tracks, sorted by track, then time. Missing = none. */
  audioRanges?: AudioRange[];
  /** The editor's input display; null or missing = never turned on. */
  inputDisplay?: InputDisplay | null;
  /** Meme effects, sorted by time. Missing = none. */
  effects?: EffectAt[];
  /** The volume of the effects' sounds. Missing = 1. */
  effectsVolume?: number;
  gameVolume: number;
  micVolume: number;
  serverClipId: string | null;
  shareUrl: string | null;
  visibility: Visibility | null;
  uploadId: string | null;
  uploadOffset: number | null;
  /** A video clip or a screenshot (PNG). */
  kind: "clip" | "screenshot";
  /** A full recording (started and stopped by the user), not a replay-buffer clip. */
  isRecording: boolean;
  /** Starred; the automatic cleanup never deletes it. */
  favorite: boolean;
  /** Your labels on it (label ids), in the labels' order. */
  labels: string[];
  /** Voice chat (Discord…) has its own track. */
  hasVoice: boolean;
  voiceVolume: number;
  /** The whole clip's volume, applied after mixing. */
  masterVolume: number;
  /** Volumes of other audio tracks (an imported clip's), by track index; missing = 1. */
  extraVolumes?: Record<string, number>;
  /** Uploads and exports blur the picture (only the sound matters). Missing = off. */
  blurVideo?: boolean;
  /** The thumbnail's frame (ms into the video); null = automatic. */
  thumbnailMs: number | null;
  fileMissing: boolean;
  thumbPath: string | null;
}

/** How many clips an album holds at most (`MAX_ALBUM_CLIPS` in packages/shared). */
export const MAX_ALBUM_CLIPS = 200;

/** One of your GIFs on the server: `url` is the picture itself, the link to paste. */
export interface Gif {
  id: string;
  title: string;
  url: string;
  width: number;
  height: number;
  durationMs: number;
  sizeBytes: number;
  createdAt: string;
}

/** An album on the server (`AlbumSummary` in packages/shared): clips under one link. */
export interface AlbumSummary {
  id: string;
  title: string;
  clipCount: number;
  coverUrl: string | null;
  shareUrl: string;
  updatedAt: string;
  /** Asked for one clip: whether it's in the album. */
  hasClip?: boolean;
  /** A user's Favorites, made by Klipt: it can't be renamed, reordered or deleted. */
  builtIn?: boolean;
}

/** An album with its clips, in order (`Album` in packages/shared). */
export interface Album extends AlbumSummary {
  owner: Person;
  clips: FeedClip[];
}

export interface GameCount {
  name: string;
  steamAppId: number | null;
  count: number;
}

export interface ListFilter {
  game?: string | null;
  sort?: Sort;
}

export type RecordingMode = "always" | "whileGameRunning";
export type BufferLocation = "ram" | "disk";
export type Resolution = "p720" | "p1080" | "p1440" | "native";
export type Quality = "low" | "medium" | "high" | "custom";

/** Mirrors `settings.rs`. */
export interface Settings {
  recordingMode: RecordingMode;
  bufferLocation: BufferLocation;
  /** Null = automatic (the primary display). */
  displayId: string | null;
  resolution: Resolution;
  fps: number;
  quality: Quality;
  customBitrateKbps: number;
  bufferSeconds: number;
  micEnabled: boolean;
  /** Null = the default microphone. */
  micDeviceId: string | null;
  /** Canonical accelerator, e.g. "Alt+Backquote". */
  hotkey: string;
  /** The take-screenshot shortcut; "" = none. */
  screenshotHotkey: string;
  /** The start/stop recording shortcut; "" = none. */
  recordHotkey: string;
  outputDir: string;
  startWithOs: boolean;
  saveSound: boolean;
  saveNotification: boolean;
  serverUrl: string | null;
  /** Delete clips older than `cleanupDays` from this PC, of the kinds checked below. A clip is
   * deleted only if every kind it has is checked (an uploaded favorite needs both). */
  cleanupEnabled: boolean;
  cleanupDays: number;
  /** The cleanup may delete clips that were never uploaded. */
  cleanupLocal: boolean;
  /** The cleanup may delete uploaded clips (the server keeps its copy). */
  cleanupUploaded: boolean;
  /** The cleanup may delete favorites. */
  cleanupFavorites: boolean;
  /** Disk all that Klipt keeps to save work later may take, in GB; what was used longest ago is deleted first. */
  cacheGb: number;
  /** A system notification when a friend shares a clip. */
  friendNotifications: boolean;
  /** Copy the share link as soon as an upload finishes (else a Copy link button). */
  copyLinkOnUpload: boolean;
  /** Voice chat apps recorded on their own track (Linux); empty = recorded with the game. */
  voiceApps: string[];
  /** Record keyboard and mouse presses for the input display (only while a game is focused). */
  inputCapture: boolean;
  /** The first-start setup was finished or skipped. */
  onboarded: boolean;
  /** "system" (the PC's language) or a language code; changed only by `setLanguage`. */
  language: string;
  /** Which builds updates come from (admins see the switch). */
  updateChannel: "stable" | "dev";
}

/** The editor's input display: where it sits (its centre, as fractions of the frame), its size,
 * and how far its presses are moved (ms, a multiple of 10 up to ±500). */
export interface InputDisplay {
  on: boolean;
  x: number;
  y: number;
  size: "s" | "m" | "l";
  offsetMs: number;
}

/** A key held from `startMs` to `endMs` (ms into the file). */
export interface Press {
  key: string;
  startMs: number;
  endMs: number;
}

/** One box of the display, in key units (src-tauri/src/inputs/layout.rs). */
export interface KeyBox {
  key: string;
  /** Empty for arrows, which are drawn. */
  label: string;
  arrow: "up" | "down" | "left" | "right" | null;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Corner radii in key units: top left, top right, bottom right, bottom left. */
  radii: [number, number, number, number];
}

export interface InputLayout {
  keys: KeyBox[];
  width: number;
  height: number;
}

/** A clip's presses and the display's layout. */
export interface ClipInputs {
  layout: InputLayout;
  presses: Press[];
}

/** What the input display's key capture is doing (Settings shows it under the switch). */
export type InputCaptureStatus = "off" | "noAccess" | "waiting" | "working";

export interface FieldError {
  field: string;
  message: string;
}

/** What `set_settings` returns: the saved settings and which side effects ran. */
export interface SettingsSaved {
  settings: Settings;
  /** The recorder restarted (its buffer was cleared). */
  recorderRestarted: boolean;
  /** The save-clip shortcut was bound again; `hotkeyDisplay` is what the system reports. */
  hotkeyDisplay: string | null;
  screenshotHotkeyDisplay: string | null;
  screenshotHotkeyError: string | null;
  recordHotkeyDisplay: string | null;
  recordHotkeyError: string | null;
}

export interface Display {
  id: string;
  name: string;
  width: number;
  height: number;
  primary: boolean;
}

export interface AudioDevice {
  id: string;
  name: string;
}

/** Someone on the server as lists show them; picture and frame are missing on older servers. */
export interface Person {
  username: string;
  displayName?: string;
  avatarUrl?: string | null;
  frame?: string | null;
}

/** Where you stand with someone. */
export type FriendState = "none" | "outgoing" | "incoming" | "friends" | "self";

/** Someone's profile head (the server's `UserProfile`). A Friends profile seen by someone who
 * isn't a friend is `full: false`: no banner, stats or badges. */
export interface UserProfile {
  user: Person & { displayName: string };
  full: boolean;
  banner: string | null;
  stats: { clips: number; views: number; top: { id: string; title: string; views: number } | null } | null;
  /** Rarest first; `earnedAt` and `rarity` (share of players, 0–1) are missing from older servers. */
  badges: { id: string; name: string; description: string; icon: string; earnedAt?: string; rarity?: number }[];
  friendState: FriendState | null;
  /** Their profile page on the website. */
  profileUrl: string;
  /** When they made their account (ISO); missing from older servers. */
  joinedAt?: string;
  /** You blocked them (`api.setBlocked`). */
  blockedByMe?: boolean;
  /** Their Favorites album, when you may see it (`api.userFavorites`); missing from older servers. */
  favorites?: { count: number; coverUrl: string | null; url: string } | null;
}

/** `listFriends`: your friends and the requests either way. */
export interface FriendList {
  friends: Person[];
  /** People asking to be your friend. */
  incoming: Person[];
  /** People you asked. */
  outgoing: Person[];
}

/** A referral link: works once, for 14 days. */
export interface Referral {
  code: string;
  url: string;
  expiresAt: string;
  /** Made for someone tagged by name: whoever signs up with it takes over those tags. */
  guestName?: string;
}

/** Someone you tagged by name who isn't on Klipt; link them to their account once they join. */
export interface TagGuest {
  id: string;
  name: string;
  /** Your clips they're tagged in. */
  clips: number;
  /** A working invite link made for them. */
  invite: Referral | null;
}

export interface Account {
  serverUrl: string;
  username: string;
  /** The name friends see: the display name, or the username without one. */
  displayName: string;
  /** The display name as set; null when none is. */
  customName: string | null;
  /** A server admin: may upload in high quality. */
  isAdmin: boolean;
  /** Your picture; null draws the initial. */
  avatarUrl: string | null;
  /** Equipped accent, theme, frame and banner; null before the server sent any. */
  looks: Looks | null;
  /** Who sees your profile in full; the default for new uploads. */
  profileVisibility: "friends" | "public";
  /** Your Favorites album shows on your profile. */
  showFavorites: boolean;
}

/** A line of what a problem report says about this PC. */
export interface InfoLine {
  label: string;
  value: string;
}

/** A running app that has its own shortcuts, and which of Klipt's it shares. */
export interface ShortcutApp {
  name: string;
  shortcuts: string[];
  clashes: string[];
}

export type FeedbackKind = "bug" | "idea";

/** The name to show for a person: their display name (newer servers) or username. */
export function nameOf(p: { username: string; displayName?: string | null }): string {
  return p.displayName || p.username;
}

export interface HotkeyStatus {
  display: string | null;
  error: string | null;
  /** `hotkey_taken` or `hotkey_unavailable` when `error` is set. */
  errorCode: string | null;
  /** The screenshot shortcut as the system reports it. */
  screenshotDisplay?: string | null;
  /** Why the screenshot shortcut isn't bound (saving clips still works). */
  screenshotError?: string | null;
  /** The start/stop recording shortcut as the system reports it. */
  recordDisplay?: string | null;
  /** Why the recording shortcut isn't bound (saving clips still works). */
  recordError?: string | null;
}

export interface AppError {
  code: string;
  message: string;
  /** Per-field problems, for `invalid_settings`. */
  fields?: FieldError[];
}

/** `preparing`: uploaded, waiting for the server to make the clip's link ready to share. */
export type UploadPhase = "exporting" | "uploading" | "finalizing" | "preparing";

export interface UploadProgress {
  id: string;
  sent: number;
  total: number;
  phase: UploadPhase;
}

export interface UploadDone {
  id: string;
  shareUrl: string;
  copied: boolean;
  /** The video at the clip's existing link was replaced (the link is the same). */
  replaced: boolean;
  /** The notice for the window to show (it's in front); null: a system notification or nothing. */
  toast: UploadToast | null;
}

/** "Clip uploaded" with a Copy link button (`link` empty: no button). */
export interface UploadToast {
  title: string;
  link: string;
  copied: boolean;
}

export interface UploadFailed {
  id: string;
  code: string;
  message: string;
  /** For `unauthorized`: the upload used an older login than the one saved now. */
  stale?: boolean;
}

/** What `open_editor` returns: all the editor needs but the sound (`loadEditorAudio`). */
export interface EditorData {
  clip: ClipView;
  videoPath: string;
  videoUrl: string;
  /** The mic's audio track in the file (the game is track 0); null when the clip has none. */
  micTrack: number | null;
  /** The voice chat's audio track; null when the clip has none. */
  voiceTrack: number | null;
  /** The clip's other audio tracks (an imported clip's), each with its own slider. */
  extraTracks: number[];
  /** The waveforms saved the last time (`saveEditorWave`), of the tracks that have one. */
  waves: TrackUrl[];
  durationMs: number;
  /** The clip's frame rate; 0 when unknown. */
  fps: number;
  /** JPEG frames (`000000.jpg`, one per 100 ms) in `dir`; `frames` are readable now, the rest follow. */
  filmstrip: { dir: string; frames: number; total: number };
  /** A picture is the thumbnail, not a frame. */
  thumbImage: boolean;
}

/** An audio track (by its index in the clip's file) as a file to load. */
export interface TrackUrl {
  track: number;
  url: string;
}

/** A clip's edit. A null trim end means "to the end"; a null start, "from the start". */
export interface EditInput {
  trimStartMs: number | null;
  trimEndMs: number | null;
  /** 0.0–1.0 */
  gameVolume: number;
  /** 0.0–1.0 */
  micVolume: number;
  /** 0.0–1.0; voice chat (Linux clips that have it). */
  voiceVolume: number;
  /** 0.0–1.0; the whole mix. */
  masterVolume: number;
  /** 0.0–1.0 per other audio track, by track index. */
  extraVolumes: Record<number, number>;
  /** Blur the picture in uploads and exports. */
  blurVideo: boolean;
  /** Parts removed inside the trim: uploads and exports join the rest. */
  removedRanges: CutRange[];
  /** Zooms: uploads and exports ease into each and back out. */
  zoomRanges: ZoomRange[];
  /** Blurred parts: uploads and exports blur the whole picture there. */
  blurRanges: BlurRange[];
  subtitles: SubtitleRange[];
  /** Muted and turned-down parts of the audio tracks: uploads and exports turn them down too. */
  audioRanges: AudioRange[];
  /** The input display (keys pressed, drawn onto uploads and exports when on); null = never used. */
  inputDisplay: InputDisplay | null;
  /** Meme effects, sorted by time. */
  effects: EffectAt[];
  /** 0.0–2.0; every effect's sound. */
  effectsVolume: number;
}

export interface ExportProgress {
  id: string;
  /** 0..1 */
  progress: number;
}

const fallbackMessage = () => t("error.fallback");

function isAppError(e: unknown): e is AppError {
  return typeof e === "object" && e !== null && typeof (e as AppError).message === "string";
}

/** The friendly message of a command error. */
export function errorMessage(e: unknown): string {
  return isAppError(e) && e.message ? e.message : fallbackMessage();
}

export function errorCode(e: unknown): string | null {
  return isAppError(e) && typeof e.code === "string" ? e.code : null;
}

/** The per-field messages of an `invalid_settings` error. */
export function errorFields(e: unknown): FieldError[] {
  return isAppError(e) && Array.isArray(e.fields) ? e.fields : [];
}

/** A local file as a URL the webview can load (thumbnails, and videos in the editor). */
export function fileUrl(path: string): string {
  return convertFileSrc(path);
}

export type JobKind = "upload" | "import" | "combine" | "export" | "download" | "move";
export type JobState = "running" | "done" | "failed" | "cancelled";

/** How much of a job's current step is done. */
export type JobAmount =
  | { unit: "bytes"; done: number; total: number; rate: number | null }
  | { unit: "items"; done: number; total: number };

/** Background work, as the core's Jobs list keeps it (`jobs::JobView`). */
export interface Job {
  id: number;
  kind: JobKind;
  title: string;
  clipId: string | null;
  state: JobState;
  /** What it's doing now ("Uploading"), or how it ended. */
  step: string;
  /** The whole job, 0..1. */
  progress: number;
  etaSecs: number | null;
  amount: JobAmount | null;
  /** A failed job's error, or a short result. */
  message: string | null;
  startedAtMs: number;
  finishedAtMs: number | null;
}

/** A clip on the server's shared feed (the server's `Clip`). */
export interface FeedClip {
  id: string;
  title: string;
  gameName: string | null;
  steamAppId: number | null;
  durationMs: number;
  width: number;
  height: number;
  /** When it was uploaded. */
  createdAt: string;
  /** When it was recorded; null when not known, missing from older servers. */
  recordedAt?: string | null;
  owner: Person;
  shareUrl: string;
  videoUrl: string;
  thumbnailUrl: string;
  /** A small, fast-loading copy of the video (the one link embeds use), played as the card's hover
   * preview. Missing when the clip has none and from older servers. */
  previewUrl?: string;
  /** Friends who watched it (each once, never the owner) plus logged-out plays. */
  views: number;
  /** Friends in the clip, by username. Missing from older servers. */
  tagged?: string[];
  /** Their display names, in the same order (newer servers). */
  taggedNames?: string[];
  /** People in it who aren't on Klipt (yet), by name. Missing from older servers. */
  taggedGuests?: string[];
  /** A video clip or a screenshot; missing from older servers (a clip). For a screenshot
   * `videoUrl` is the picture. */
  kind?: "clip" | "screenshot";
  /** You starred it (on the server, so it follows you everywhere). Missing from older servers. */
  favorite?: boolean;
  /** Your labels on it (label ids): only on your own clips, missing from older servers. */
  labels?: string[];
  /** An admin hid it after a report: only its owner and admins see it. */
  hidden?: boolean;
  /** "My honest reaction" counts and your own pick. Missing from older servers. */
  reactions?: ClipReactions;
  /** The server is still compressing it (it plays meanwhile): waiting its turn, or being
   * compressed. Null when done; missing from older servers. */
  processing?: "queued" | "running" | null;
  /** False while the server is making a long clip's Discord embed: the link isn't handed out yet.
   * Missing from older servers (ready). */
  shareReady?: boolean;
}

/** What "Check for updates" found. On Linux `command` installs it (run in a terminal). */
export type UpdateCheck =
  | { status: "available"; version: string; command: string | null }
  | { status: "upToDate" }
  | { status: "unsupported"; reason: string };

/** How an import from a folder went (`import-finished`). */
export interface ImportSummary {
  imported: number;
  /** Of `imported`, how many got an H.264 copy (the originals were H.265/AV1, MKV…). */
  converted: number;
  alreadyThere: number;
  skipped: { file: string; reason: string }[];
  cancelled: boolean;
  elapsedSecs: number;
}

/** What importing a checked folder will do, for the confirmation. */
export interface ImportPreview {
  folder: string;
  files: number;
  /** Imported as they are: instant. */
  inPlace: number;
  /** Copied as they are into the clips folder (a drop with "copy"). */
  copied: number;
  /** A quick container change. */
  remux: number;
  /** Encoded again to H.264: the slow part. */
  reencode: number;
  alreadyThere: number;
  unsupported: number;
  reencodeVideoMs: number;
  /** Roughly how much disk the H.264 copies take, in `copiesDir`. */
  copyBytes: number;
  copiesDir: string;
  estimateSecs: number;
  /** "NVIDIA GPU", "CPU"…; null when nothing needs encoding. */
  encoder: string | null;
  /** No encoder works: files that need one will be skipped. */
  noEncoder: boolean;
}

/** `import-progress`: where a running import is. */
export interface ImportProgress {
  done: number;
  total: number;
  current: string | null;
  action: "importing" | "copying" | "remuxing" | "converting" | null;
  /** 0..1 through the current file's copy. */
  fileFraction: number | null;
  /** Times real time the current conversion runs. */
  speed: number | null;
  encoder: string | null;
  imported: number;
  converted: number;
  skipped: number;
  alreadyThere: number;
  elapsedSecs: number;
  etaSecs: number;
  /** 0..1 of the whole import, by time. */
  fraction: number;
}

/** A friend who watched one of your uploads. */
export interface ClipViewer {
  username: string;
  displayName?: string;
  viewedAt: string;
}

/** How much server storage your own uploads use. */
export interface MyStorage {
  clips: number;
  /** Your GIFs (servers before GIFs leave it out). */
  gifs?: number;
  /** Clips and GIFs together. */
  bytes: number;
}

/** One of your uploads on the server, for My clips. */
export interface MyUpload extends FeedClip {
  visibility: Visibility;
}

/** A clip in Recently deleted on this PC; `fileMissing` says whether its video is still in the trash folder. */
export interface TrashedClip extends ClipView {
  deletedAtMs: number;
  trashPath: string | null;
  /** The video's size in the trash (0 when it's gone). */
  sizeBytes: number;
}

/** Your clip in Recently deleted on the server (ISO dates). */
export interface TrashedUpload extends MyUpload {
  deletedAt: string;
  purgeAt: string;
}

export interface FeedPage {
  items: FeedClip[];
  nextCursor: string | null;
}

export interface FeedGame {
  gameName: string;
  steamAppId: number | null;
  count: number;
}

/** A part of Klipt on Settings → Resources. */
export type ResourcePart = "app" | "window" | "recorder" | "videoJobs";

export interface PartUsage {
  part: ResourcePart;
  /** How many processes of this part are running. */
  processes: number;
  ramBytes: number;
  /** Of the whole CPU (all threads), 0–100. */
  cpuPercent: number;
  /** Null when GPU numbers can't be read (see `gpuNote`). */
  gpuPercent: number | null;
  /** Which part of the GPU `gpuPercent` is of (its busiest process's); null when unknown or idle. */
  gpuEngine: "graphics" | "encoder" | "decoder" | null;
  vramBytes: number | null;
}

export interface ResourceUsage {
  /** Every part, in a fixed order, running or not. */
  parts: PartUsage[];
  totalRamBytes: number;
  cpuThreads: number;
  gpuAvailable: boolean;
  gpuNote: string | null;
  gpuName: string | null;
  totalVramBytes: number | null;
}

export type { AdminVisitorClip, DropLink, DropLinkClip, DropKind } from "@klipt/shared";
export type { AdminGif, AdminStats, AdminTranscodes, AdminUser, FeedbackItem, QueueAction, QueueItem, ReportReason, SessionInfo, TranscodeJob, UserNotice };

/** What `api.adminGet` returns for each part of the admin page. */
export interface AdminParts {
  stats: AdminStats;
  users: AdminUser[];
  queue: QueueItem[];
  feedback: FeedbackItem[];
  transcodes: AdminTranscodes;
  gifs: AdminGif[];
  "visitor-clips": AdminVisitorClip[];
}

/** The editor's saves; lists and the editor wait for them, so they never show the edit before. */
const editSaves = writeQueue();

export const api = {
  getSettings: () => invoke<Settings>("get_settings"),
  /** The language the window shows ("en", "sk"): the setting, or the PC's for "system". */
  appLanguage: () => invoke<string>("app_language"),
  /** Saves and applies the language setting ("system", "en", "sk"); returns the language shown. */
  setLanguage: (language: string) => invoke<string>("set_language", { language }),
  /** Saves and applies settings: restarts the recorder, rebinds the shortcut, toggles autostart. */
  setSettings: (settings: Settings) => invoke<SettingsSaved>("set_settings", { settings }),
  listDisplays: () => invoke<Display[]>("list_displays"),
  /** Microphones (inputs only). */
  listAudioDevices: () => invoke<AudioDevice[]>("list_audio_devices"),
  openClipsFolder: () => invoke<void>("open_clips_folder"),
  /** Bytes the clips folder takes on disk. */
  clipsFolderSize: () => invoke<number>("clips_folder_size"),
  getAccount: () => invoke<Account | null>("get_account"),
  checkServer: (serverUrl: string) => invoke<string>("check_server", { serverUrl }),
  /** klipt.adamko.tech, or KLIPT_SERVER when set (development). */
  getDefaultServer: () => invoke<string>("get_default_server"),
  /** The server's sign-up page in the browser (works logged out). */
  openSignup: (server: string) => invoke<void>("open_signup", { server }),
  login: (serverUrl: string, username: string, password: string) =>
    invoke<Account>("login", { serverUrl, username, password }),
  logout: () => invoke<void>("logout"),
  /** The account as the server has it now (and tells it which version runs here); null when logged out. */
  refreshAccount: () => invoke<Account | null>("refresh_account"),
  /** Sets the name friends see; empty clears it. */
  updateProfile: (displayName: string) => invoke<Account>("update_profile", { displayName }),
  setProfileVisibility: (visibility: "friends" | "public") => invoke<Account>("set_profile_visibility", { visibility }),
  /** Shows or hides your Favorites album on your profile. */
  setShowFavorites: (show: boolean) => invoke<Account>("set_show_favorites", { show }),
  /** Signs out your other devices. */
  changePassword: (currentPassword: string, newPassword: string) =>
    invoke<void>("change_password", { currentPassword, newPassword }),
  /** What a problem report says about this PC. */
  systemInfo: () => invoke<InfoLine[]>("system_info"),
  /** Sends a problem or an idea to the server's admin; `includeLogs` adds system info and the log. */
  myAchievements: () => invoke<MyAchievements>("my_achievements"),
  setLooks: (looks: Partial<Looks>) => invoke<Account>("set_looks", { looks }),
  /** A square JPEG (the crop) as the profile picture. */
  setAvatar: (jpeg: Uint8Array) => invoke<Account>("set_avatar", { jpeg: Array.from(jpeg) }),
  removeAvatar: () => invoke<Account>("remove_avatar"),
  /** A picture file as a data: URL, to crop. */
  readPicture: (path: string) => invoke<string>("read_picture", { path }),
  sendFeedback: (kind: FeedbackKind, message: string, includeLogs: boolean) =>
    invoke<void>("send_feedback", { kind, message, includeLogs }),
  openLogsFolder: () => invoke<void>("open_logs_folder"),
  /** Running apps with shortcuts of their own (overlays) that may take Klipt's. */
  shortcutApps: () => invoke<ShortcutApp[]>("shortcut_apps"),
  getHotkeyStatus: () => invoke<HotkeyStatus>("get_hotkey_status"),
  inputCaptureStatus: () => invoke<InputCaptureStatus>("input_capture_status"),
  /** The presses saved with a clip and how the input display lays them out; null = none. */
  clipInputs: (id: string) => invoke<ClipInputs | null>("clip_inputs", { id }),
  saveClipNow: () => invoke<void>("save_clip_now"),
  /** Starts a full recording, or stops the running one (results arrive as events). */
  toggleFullRecording: () => invoke<void>("toggle_full_recording"),
  /** When the running full recording started (Unix ms), or null. */
  getFullRecording: () => invoke<number | null>("get_full_recording"),
  /** Takes a screenshot; it arrives as `clip-saved`. */
  takeScreenshot: () => invoke<void>("take_screenshot"),
  listClips: (filter: ListFilter) => editSaves.after(() => invoke<ClipView[]>("list_clips", { filter })),
  listGames: () => invoke<GameCount[]>("list_games"),
  renameClip: (id: string, title: string) => invoke<void>("rename_clip", { id, title }),
  // Clips on this PC, any number in one call: saved in one go, and synced to their uploads by the core.
  setClipsGame: (ids: string[], name: string | null) => invoke<void>("set_clips_game", { ids, name }),
  setClipsFavorite: (ids: string[], favorite: boolean) => invoke<void>("set_clips_favorite", { ids, favorite }),
  /** Puts exactly these labels on each clip, by its id. */
  setClipsLabels: (labels: Record<string, string[]>) => invoke<void>("set_clips_labels", { labels }),
  /** Puts exactly these labels on an upload with no copy on this PC. */
  setUploadLabels: (id: string, labels: string[]) => invoke<void>("set_upload_labels", { id, labels }),
  listLabels: () => invoke<Label[]>("list_labels"),
  /** Makes a label (empty id) or renames/recolours one; returns it as saved. */
  saveLabel: (label: Label) => invoke<Label>("save_label", { label }),
  deleteLabel: (id: string) => invoke<void>("delete_label", { id }),
  deleteClip: (id: string, deleteFile: boolean) => invoke<void>("delete_clip", { id, deleteFile }),
  showInFolder: (id: string) => invoke<void>("show_in_folder", { id }),
  /** Plays the clip's picture with no sound (the card's hover preview). */
  clipPreviewUrl: (id: string) => invoke<string>("clip_preview_url", { id }),
  /** A local URL that plays a saved clip with sound. */
  clipPlayUrl: (id: string) => invoke<string>("clip_play_url", { id }),
  /** All your uploads, newest first; null when not logged in. */
  myUploads: () => invoke<MyUpload[] | null>("my_uploads"),
  /** How much server storage your uploads use. */
  myStorage: () => invoke<MyStorage>("my_storage"),
  /** Renames your upload on the server and/or changes who sees it. */
  updateUpload: (id: string, change: { title?: string; visibility?: Visibility }) =>
    invoke<MyUpload>("update_upload", { id, title: change.title ?? null, visibility: change.visibility ?? null }),
  deleteUpload: (id: string) => invoke<void>("delete_upload", { id }),
  /** Recently deleted on this PC, newest first. */
  localTrash: () => invoke<TrashedClip[]>("local_trash"),
  restoreClip: (id: string) => invoke<ClipView>("restore_clip", { id }),
  deleteClipForever: (id: string) => invoke<void>("delete_clip_forever", { id }),
  /** Removes these clips from Recently deleted on this PC for good; returns the bytes freed. */
  emptyLocalTrash: (ids: string[]) => invoke<number>("empty_local_trash", { ids }),
  localTrashSize: () => invoke<number>("local_trash_size"),
  /** Your clips in Recently deleted on the server; null when not logged in. */
  serverTrash: () => invoke<TrashedUpload[] | null>("server_trash"),
  restoreUpload: (id: string) => invoke<MyUpload>("restore_upload", { id }),
  deleteUploadForever: (id: string) => invoke<void>("delete_upload_forever", { id }),
  /** Sets your upload's thumbnail from a picture, cut to the clip's shape. */
  setUploadThumbnail: (upload: MyUpload, path: string) =>
    invoke<MyUpload>("set_upload_thumbnail", { id: upload.id, path, width: upload.width, height: upload.height }),
  /**
   * Makes a picture this clip's thumbnail (sent with each upload, and now to an uploaded clip);
   * null goes back to the frame. Returns why the online clip couldn't be updated, if it couldn't.
   */
  setThumbnailImage: (id: string, path: string | null) => invoke<string | null>("set_thumbnail_image", { id, path }),
  /** Downloads your upload into the library (linked to the server copy). */
  downloadUpload: (id: string) => invoke<ClipView>("download_upload", { id }),
  copyShareLink: (id: string) => invoke<string>("copy_share_link", { id }),
  /** `replace`: swap the video at the clip's existing link instead of making a new one. */
  pendingUploads: () => invoke<PendingUpload[]>("pending_uploads"),
  resumePendingUploads: () => invoke<void>("resume_pending_uploads"),
  uploadClip: (
    id: string,
    title: string,
    visibility: Visibility,
    tagged: string[] = [],
    replace = false,
    more = false,
    highQuality = false,
    albums: string[] = [],
    guests: string[] = [],
  ) => invoke<void>("upload_clip", { id, title, visibility, tagged, replace, more, highQuality, albums, guests }),
  /** The server's users, for tagging friends in a clip. */
  listUsers: () => invoke<Person[]>("list_users"),
  listFriends: () => invoke<FriendList>("list_friends"),
  addFriend: (username: string) => invoke<{ state: "outgoing" | "friends" | "incoming" | "none" }>("add_friend", { username }),
  removeFriend: (username: string) => invoke<void>("remove_friend", { username }),
  makeReferral: () => invoke<Referral>("make_referral"),
  listReferrals: () => invoke<Referral[]>("list_referrals"),
  revokeReferral: (code: string) => invoke<void>("revoke_referral", { code }),
  /** One page of the feed; `search` matches title, game and uploader on the server. */
  feedClips: (
    game: string | null,
    cursor: string | null,
    search: string | null = null,
    withMe = false,
    kind: "clip" | "screenshot" | null = null,
    favorites = false,
    /** Only this person's clips (their profile), as far as you may see them. */
    username: string | null = null,
    /** Newest first (null), oldest first or most viewed first. */
    sort: "old" | "views" | null = null,
  ) => invoke<FeedPage>("feed_clips", { game, cursor, search, withMe, kind, favorites, username, sort }),
  /** What someone's profile head and hover card show. */
  userProfile: (username: string) => invoke<UserProfile>("user_profile", { username }),
  /** Looks at every file under `folder` (`import-check-progress`) and says what importing it
   * would do; null when stopped or an import is already running. */
  checkImport: (folder: string) => invoke<ImportPreview | null>("check_import", { folder }),
  /** Imports the folder `checkImport` just looked at, in the background (`import-*` events);
   * false when an import is already running. */
  importFolder: (folder: string) => invoke<boolean>("import_folder", { folder }),
  /** Like `checkImport`, for files and folders dropped on the window; with `copy` they're copied
   * into the clips folder instead of used where they are. */
  checkDrop: (paths: string[], copy: boolean) => invoke<ImportPreview | null>("check_drop", { paths, copy }),
  /** Imports what `checkDrop` just looked at, like `importFolder`. */
  importDrop: () => invoke<boolean>("import_drop"),
  /** Stops checking, or stops the import (the file being converted is dropped). */
  cancelImport: () => invoke<void>("cancel_import"),
  /** A local URL that plays a server clip through the app's read-ahead cache (starts much faster). */
  playerVideoUrl: (url: string) => invoke<string>("player_video_url", { url }),
  /** Like `playerVideoUrl`, for a hover preview's small copy: answers once all of it is downloaded. */
  previewVideoUrl: (url: string) => invoke<string>("preview_video_url", { url }),
  /** Stars or unstars a server clip (yours or a friend's); kept on the server. */
  setServerFavorite: (id: string, favorite: boolean) => invoke<void>("set_server_favorite", { id, favorite }),
  /** The feed's games, or (with `username`) that person's. */
  feedGames: (username: string | null = null) => invoke<FeedGame[]>("feed_games", { username }),
  /** Your albums, most recently changed first; with `clip` (a server clip id), which hold it. */
  listAlbums: (clip?: string) => invoke<AlbumSummary[]>("list_albums", { clip: clip ?? null }),
  /** A new album holding server clips `clipIds`, in that order. */
  createAlbum: (title: string, clipIds: string[]) => invoke<AlbumSummary>("create_album", { title, clipIds }),
  /** Puts a server clip at the end of an album, or (`add` false) takes it out. */
  setAlbumClip: (albumId: string, clipId: string, add: boolean) => invoke<void>("set_album_clip", { albumId, clipId, add }),
  /** One album with its clips, in order. */
  getAlbum: (id: string) => invoke<Album>("get_album", { id }),
  /** Reports a server clip or a profile to the admin. */
  report: (target: { clipId: string } | { username: string }, reason: ReportReason, message: string) =>
    invoke<void>("report", {
      clipId: "clipId" in target ? target.clipId : null,
      username: "username" in target ? target.username : null,
      reason,
      message: message.trim() || null,
    }),
  listBlocks: () => invoke<Person[]>("list_blocks"),
  /** Writes `text` to a .txt file the user picked in a save dialog (recovery codes). */
  saveTextFile: (path: string, text: string) => invoke<void>("save_text_file", { path, text }),
  /** Blocks someone (or unblocks them): no friendship, and neither sees the other's clips. */
  setBlocked: (username: string, block: boolean) => invoke<void>("set_blocked", { username, block }),
  recoveryCodesLeft: () => invoke<{ left: number }>("recovery_codes_left"),
  /** A new set of recovery codes (the old ones stop working); needs your password. */
  makeRecoveryCodes: (password: string) => invoke<{ codes: string[] }>("make_recovery_codes", { password }),
  listSessions: () => invoke<SessionInfo[]>("list_sessions"),
  revokeSession: (id: string) => invoke<void>("revoke_session", { id }),
  /** Becomes friends with whoever sent the invite link (or its code). */
  acceptInvite: (link: string) => invoke<{ username: string }>("accept_invite", { link }),
  /** Replaces the friends tagged in your uploaded clip, and with `guests` the people in it who aren't on Klipt. */
  setUploadTags: (id: string, tagged: string[], guests?: string[]) => invoke<FeedClip>("set_upload_tags", { id, tagged, guests }),
  /** People you tagged by name who aren't on Klipt (servers without it: an error). */
  listGuests: () => invoke<TagGuest[]>("list_guests"),
  /** Makes a drop link: one clip, or `maxClips` (2–10) within 24 h. */
  createDropLink: (kind: DropKind, maxClips: number | null, note: string | null) =>
    invoke<DropLink>("create_drop_link", { kind, maxClips, note }),
  listDropLinks: () => invoke<DropLink[]>("list_drop_links"),
  turnOffDropLink: (id: string) => invoke<void>("turn_off_drop_link", { id }),
  /** Turns every tag of a name into a tag of your friend `username`; returns how many clips changed. */
  linkGuest: (id: string, username: string) => invoke<{ clips: number }>("link_guest", { id, username }),
  /** Takes a name off all your clips. */
  removeGuest: (id: string) => invoke<void>("remove_guest", { id }),
  /** An invite link for someone tagged by name: signing up with it hands them the tags. */
  inviteGuest: (id: string) => invoke<Referral>("invite_guest", { id }),
  /** Makes an account and logs in; the recovery codes are shown once. */
  signUp: (serverUrl: string, username: string, password: string, invite: string, acceptTerms: boolean) =>
    invoke<{ account: Account; recoveryCodes: string[]; inviteFailed: boolean }>("sign_up", {
      serverUrl,
      username,
      password,
      invite: invite.trim() || null,
      acceptTerms,
    }),
  /** Opens the server's privacy policy or terms in the browser. */
  openLegal: (server: string, page: "privacy" | "terms") => invoke<void>("open_legal", { server, page }),
  /** What admins did about your clips or account, and why; listing marks them seen. Old servers: an error. */
  listNotices: () => invoke<UserNotice[]>("list_notices"),
  /** Saves everything the server stores about you to a .json file the user picked. */
  exportAccount: (path: string) => invoke<void>("export_account", { path }),
  /** Saves everything you uploaded as one zip at `path` (shown in Jobs while it downloads). */
  downloadAllClips: (path: string) => invoke<void>("download_all_clips", { path }),
  /** Deletes your account on the server for good and forgets the login here. */
  deleteAccount: (password: string) => invoke<void>("delete_account", { password }),
  /** Sets a new password with a recovery code and logs in. */
  recoverPassword: (serverUrl: string, username: string, code: string, newPassword: string) =>
    invoke<{ account: Account; codesLeft: number }>("recover_password", { serverUrl, username, code, newPassword }),
  /** One part of the admin page. */
  adminGet: <K extends keyof AdminParts>(part: K) => invoke<AdminParts[K]>("admin_get", { part }),
  adminQueueAction: (id: string, action: QueueAction) => invoke<void>("admin_queue_action", { id, action }),
  adminSetClipHidden: (id: string, hidden: boolean) => invoke<void>("admin_set_clip_hidden", { id, hidden }),
  /** Deletes anyone's clip from the server. */
  adminDeleteClip: (id: string) => invoke<void>("admin_delete_clip", { id }),
  /** Deletes anyone's GIF (its owner gets a notice). */
  adminDeleteGif: (id: string) => invoke<void>("admin_delete_gif", { id }),
  adminSetUserDisabled: (id: string, disabled: boolean) => invoke<void>("admin_set_user_disabled", { id, disabled }),
  adminPasswordLink: (id: string) => invoke<{ url: string; expiresAt: string }>("admin_password_link", { id }),
  adminResolveFeedback: (id: string, resolved: boolean) => invoke<void>("admin_resolve_feedback", { id, resolved }),
  adminDeleteFeedback: (id: string) => invoke<void>("admin_delete_feedback", { id }),
  /** Saves a problem report's log and opens it in the text editor. */
  adminOpenFeedbackLog: (id: string) => invoke<void>("admin_open_feedback_log", { id }),
  adminRetryTranscode: (clipId: string) => invoke<void>("admin_retry_transcode", { id: clipId }),
  /** The server's effects pack, or null without one (admin page). */
  serverEffectsPack: () => invoke<ServerEffectsPack | null>("server_effects_pack"),
  /** Admin: uploads the zip at `path` as the server's effects pack, replacing any earlier one. */
  uploadEffectsPack: (path: string) => invoke<ServerEffectsPack>("upload_effects_pack", { path }),
  /** Admin: removes the server's effects pack. */
  removeEffectsPack: () => invoke<void>("remove_effects_pack"),
  /** The server's effects pack and the one downloaded here. */
  effectsStatus: () => invoke<EffectsStatus>("effects_status"),
  /** Downloads (or resumes) the server's pack and unpacks it; `effects-progress` reports bytes. */
  downloadEffects: () => invoke<EffectsStatus>("download_effects"),
  /** Settings: deletes the downloaded effects. */
  removeDownloadedEffects: () => invoke<void>("remove_downloaded_effects"),
  /** Someone's built-in Favorites album (`builtIn`), as far as you may see it; `not_found` when hidden. */
  userFavorites: (username: string) => invoke<Album>("user_favorites", { username }),
  /** Renames your album and/or reorders it (`clipIds`: exactly the clips it holds). */
  updateAlbum: (id: string, change: { title?: string; clipIds?: string[] }) =>
    invoke<Album>("update_album", { id, title: change.title ?? null, clipIds: change.clipIds ?? null }),
  /** Deletes your album; its clips stay. */
  deleteAlbum: (id: string) => invoke<void>("delete_album", { id }),
  /** Friends' clips new since you last opened the Feed. */
  feedNewCount: () => invoke<number>("feed_new_count"),
  /** You've seen the feed up to the clip created at `newest`. Gives back what you'd seen up to
   *  before (null before the app's first feed check). */
  markFeedSeen: (newest: string) => invoke<string | null>("mark_feed_seen", { newest }),
  /** Counts a play of a server clip (best effort). */
  recordView: (id: string) => invoke<void>("record_view", { id }),
  /** Friends who watched your upload, first viewer first. */
  clipViewers: (id: string) => invoke<ClipViewer[]>("clip_viewers", { id }),
  /** Sets your reaction on a server clip (null takes it back); gives back the new counts. */
  setReaction: (id: string, emoji: ReactionEmoji | null) => invoke<ClipReactions>("set_reaction", { id, emoji }),
  /** Who reacted to your upload, per emoji. */
  clipReactors: (id: string) => invoke<ClipReactor[]>("clip_reactors", { id }),
  copyText: (text: string) => invoke<void>("copy_text_to_clipboard", { text }),
  /** Downloads and installs the waiting update, then restarts Klipt. */
  installUpdate: () => invoke<void>("install_update"),
  /** Checks for a newer Klipt now; a found one also shows the update banner. */
  checkForUpdate: () => invoke<UpdateCheck>("check_for_update"),
  /** Which Klipt this is (Settings → About). */
  appInfo: () => invoke<{ version: string; commit: string | null; dev: boolean; platform: string }>("app_info"),
  /** The website's home page, or `url` (a link on the server, e.g. a clip's share link). */
  openWebsite: (url?: string) => invoke<void>("open_website", { url: url ?? null }),
  openEditor: (id: string) => editSaves.after(() => invoke<EditorData>("open_editor", { id })),
  /** The open clip's audio tracks, without the ones that can't be read. Takes a while for a long recording. */
  loadEditorAudio: (id: string) => invoke<TrackUrl[]>("load_editor_audio", { id }),
  /** 30 s of the open clip's sound (`PIECE_MS`), as raw samples per track, to play until then. */
  editorSoundPiece: (id: string, tracks: number[], index: number) =>
    invoke<TrackUrl[]>("editor_sound_piece", { id, tracks, index }),
  /** Keeps a track's waveform (`packPeaks`, as base64) for the clip's next opening. */
  saveEditorWave: (id: string, track: number, wave: string) => invoke<void>("save_editor_wave", { id, track, wave }),
  startFilmstrip: (id: string) => invoke<void>("start_filmstrip", { id }),
  closeEditor: (id: string) => invoke<void>("close_editor", { id }),
  /** Saves the trim and volumes, and the thumbnail frame (null = automatic). */
  saveEdit: (id: string, edit: EditInput, thumbnailMs: number | null) =>
    editSaves.write(() => invoke<void>("save_edit", { id, ...edit, thumbnailMs })),
  /** Resolves once the copy is written; progress arrives as `export-progress`. */
  exportCopy: (id: string, destPath: string, edit: EditInput, quality: ExportQuality) =>
    invoke<void>("export_copy", { id, destPath, ...edit, quality }),
  /**
   * A GIF (no sound, at most 10 s) of `edit`'s kept part, uploaded as one of your GIFs titled
   * `title`. Progress arrives as `export-progress`.
   */
  makeGif: (id: string, title: string, edit: EditInput) => invoke<Gif>("make_gif", { id, title, ...edit }),
  /** Your GIFs, newest first. */
  listGifs: () => invoke<Gif[]>("list_gifs"),
  /** Deletes one of your GIFs: its link stops working, in Discord favourites too. */
  deleteGif: (id: string) => invoke<void>("delete_gif", { id }),
  /**
   * "New clip from this part": the trim of `edit` (with what's inside it) becomes a new clip
   * titled `title`; the source stays as it is. The new clip also arrives as `clip-imported`.
   */
  makePartClip: (id: string, title: string, edit: EditInput, thumbnailMs: number | null) =>
    invoke<ClipView>("make_part_clip", { id, title, ...edit, thumbnailMs }),
  /**
   * "Combine": clips `ids`, in this order and each with its saved edit, become one new clip
   * titled `title`; they stay as they are. Progress arrives as `combine-progress`; the new clip
   * also arrives as `clip-imported`.
   */
  combineClips: (ids: string[], title: string) => invoke<ClipView>("combine_clips", { ids, title }),
  /** What Klipt's processes use right now; made for polling about once a second. */
  resourceUsage: () => invoke<ResourceUsage>("resource_usage"),
  /** Closes the hidden window to free its memory; answers `release-window-check`. */
  releaseWindow: () => invoke<void>("release_window"),
  /** The update announced last (`update-available`), for a window that opened after it. */
  pendingUpdate: () => invoke<{ version: string; command: string | null; downgrade: boolean } | null>("pending_update"),
  /** How many library clips (and bytes) sit in `from`, the old clips folder, to move to the current one. */
  clipsToMove: (from: string) => invoke<{ count: number; bytes: number }>("clips_to_move", { from }),
  /** Starts moving them; returns the move's job id (progress in the Jobs list, `clips-moved` at the end). */
  moveClips: (from: string) => invoke<number>("move_clips", { from }),
  /** Stops the move after the file it's on. */
  cancelMoveClips: () => invoke<void>("cancel_move_clips"),
  /** Background work since Klipt started (the Jobs screen); changes arrive as `jobs-changed`. */
  listJobs: () => invoke<Job[]>("list_jobs"),
  /** Drops the finished jobs; returns what's left. */
  clearFinishedJobs: () => invoke<Job[]>("clear_finished_jobs"),
};

export interface Events {
  "clip-saved": ClipView;
  /** A clip imported from a folder (no "saved" toast for these). */
  "clip-imported": ClipView;
  "import-check-progress": { checked: number; total: number };
  "import-progress": ImportProgress;
  "import-finished": ImportSummary;
  "save-busy": null;
  /** A full recording runs since `startedAtMs`. */
  "full-recording-started": { startedAtMs: number };
  /** The full recording ended; its `clip-saved` (if any) follows. */
  "full-recording-stopped": null;
  /** Every few seconds while a full recording runs (null: not known yet). */
  "full-recording-status": { sizeBytes: number | null; freeBytes: number | null };
  "recorder-error": AppError;
  "hotkey-bound": {
    display: string;
    screenshotDisplay: string | null;
    screenshotError: string | null;
    recordDisplay: string | null;
    recordError: string | null;
  };
  "hotkey-error": AppError;
  "upload-progress": UploadProgress;
  "upload-done": UploadDone;
  "upload-failed": UploadFailed;
  "upload-summary": UploadToast;
  "export-progress": ExportProgress;
  /** How far a "Combine" is, 0..1. */
  "combine-progress": number;
  /** Moving the clips folder ended: clips have new paths. */
  "clips-moved": null;
  /** Listing your uploads changed clips on this PC (edited or deleted elsewhere). */
  "local-clips-synced": null;
  /** Imported clips got their real recording dates (a one-time repair). */
  "clips-redated": null;
  /** The whole Jobs list, after any change. */
  "jobs-changed": Job[];
  /** The number of friends' clips you haven't seen changed. */
  "feed-new": { count: number };
  /** A clip's thumbnail was made again (the editor picked a new frame). */
  "thumbnail-changed": { id: string };
  /** More filmstrip frames of the open clip are readable. */
  "filmstrip-progress": { id: string; frames: number };
  /** The effects pack downloading: bytes so far and in all. */
  "effects-progress": { done: number; total: number };
  /** How far `loadEditorAudio` got (0–1). */
  "editor-progress": { id: string; fraction: number };
  /** The automatic cleanup deleted old clips. */
  "clips-cleaned": { deleted: number; freedBytes: number };
  /**
   * A newer release is out. Windows installs it itself (`installUpdate`); on Linux `command` is
   * what the user runs in a terminal to install it.
   */
  "update-available": { version: string; command: string | null; downgrade: boolean };
  /** The update channel changed: the update announced for the old one no longer applies. */
  "update-cleared": null;
  /**
   * The window has been hidden a while. Answer with `releaseWindow` when closing it loses
   * nothing; it's asked again every minute while hidden.
   */
  "release-window-check": null;
  /** The window went to the tray or was minimized: stop anything playing. */
  "window-hidden": null;
  /** An achievement to show as a toast (the window is in front). */
  achievement: { title: string; body: string };
}

/**
 * Listens to a core event; returns a function that stops listening (usable as an `$effect`
 * cleanup even before Tauri finished registering the listener).
 */
export function on<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void): () => void {
  let stopped = false;
  let unlisten: UnlistenFn | null = null;
  listen<Events[K]>(event, (e) => handler(e.payload))
    .then((fn) => {
      if (stopped) fn();
      else unlisten = fn;
    })
    .catch((e) => console.error(`can't listen to ${event}`, e));
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/**
 * Runs `handler` when the window goes to the tray or is minimized (the core's `window-hidden`,
 * plus the page becoming hidden where the web view reports it). Returns a stop function.
 */
export function onWindowHidden(handler: () => void): () => void {
  const stopCore = on("window-hidden", handler);
  const onVisibility = () => {
    if (document.hidden) handler();
  };
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    stopCore();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
