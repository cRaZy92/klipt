<script lang="ts">
  import GameInput from "../components/GameInput.svelte";
  import GameIcon from "../components/GameIcon.svelte";
  import { t } from "../lib/i18n.svelte";
  import { onMount, untrack } from "svelte";
  import { save as saveDialog } from "@tauri-apps/plugin-dialog";
  import { api, errorMessage, on, onWindowHidden, type ClipView, type EditInput, type EditorData, type GameCount, type Gif, type Visibility } from "../lib/api";
  import { nextVisibilityToast, toVisibility, VISIBILITY } from "../lib/visibility";
  import type { RemoveWhere } from "../lib/removal";
  import { AudioEngine, FINE_PEAK_BUCKETS, previewSampleRate } from "../lib/audioEngine";
  import { followView, fullView, inView, peakWindow, viewScale, zoomView, type TimeView } from "../lib/timelineView";
  import {
    cutSeekAhead,
    schedule,
    SEEK_LATENCY_START_MS,
    seekLatency,
    videoCorrection,
    videoLedJump,
    type Segment,
    audioStartMs,
    videoStarted,
  } from "../lib/playSchedule";
  import { exportFileName, formatSize, hueOf } from "../lib/format";
  import { EXPORT_QUALITIES, loadExportQuality, saveExportQuality, type ExportQuality } from "../lib/exportQuality";
  import { LONG_MS, SoundPieces } from "../lib/soundPieces";
  import { packPeaks, toBase64, unpackPeaks } from "../lib/waveform";
  import { frameUrl, previewIndex } from "../lib/filmstrip";
  import { clampTrim, formatClock, markIn, markOut, savedTrim, type TrimRange } from "../lib/trim";
  import {
    clampToKept,
    keptLength,
    keptRanges,
    piecesFromRanges,
    playFrom,
    removedRanges,
    sameRanges,
    splitAt,
    wholeClip,
    type Piece,
  } from "../lib/cuts";
  import { formatTenths, stepMs } from "../lib/timecode";
  import { addZoomAt, removeZoom, sameZooms, setZoomBox, zoomAt, zoomIndexAt } from "../lib/zoom";
  import { addBlurAt, blurIndexAt, removeBlur, sameBlurs } from "../lib/blur";
  import type { AudioRange, BlurRange, ClipInputs, InputDisplay, SubtitleRange, ZoomRange } from "../lib/api";
  import { addPart, MAX_TRACK_VOLUME, nextLevel, removePart, sameParts, setPartLevel } from "../lib/audioParts";
  import {
    MAX_SUBTITLE_CHARS,
    addSubtitleAt,
    removeSubtitle,
    sameSubtitles,
    savedSubtitles,
    setSubtitleText,
    subtitleFontPx,
    subtitleIndexAt,
  } from "../lib/subtitles";
  import { toggleMute } from "../lib/lanes";
  import { menu } from "../lib/a11y";
  import { Autosave, type SaveStatus } from "../lib/autosave";
  import { EditHistory } from "../lib/editHistory";
  import { Gestures } from "../lib/gestures";
  import { editorKeyAction, keyTarget, RELEASES_FOCUS } from "../lib/editorKeys";
  import { toast } from "../lib/toasts.svelte";
  import { pickThumbnailImage } from "../lib/thumbnailImage";
  import { releaseVideo } from "../lib/releaseVideo";
  import { isBusy, uploads } from "../lib/uploads.svelte";
  import DeleteClipDialog from "../components/DeleteClipDialog.svelte";
  import Icon from "../components/Icon.svelte";
  import LabelPicker from "../components/LabelPicker.svelte";
  import { labelColor, labels, loadLabels } from "../lib/labels.svelte";
  import Modal from "../components/Modal.svelte";
  import TrackLanes from "../components/TrackLanes.svelte";
  import TrimBar from "../components/TrimBar.svelte";
  import UploadDialog from "../components/UploadDialog.svelte";
  import ZoomBox from "../components/ZoomBox.svelte";
  import InputDisplayView from "../components/InputDisplay.svelte";
  import EffectsLane from "../components/EffectsLane.svelte";
  import {
    addEffectAt,
    addedMs,
    packSize,
    playingEffects,
    reached,
    readoutMs,
    removeEffect,
    sameEffects,
    totalAdded,
    type PlacedEffect,
  } from "../lib/effects";
  import type { EffectAt, EffectsStatus, EffectView } from "../lib/api";
  import { DEFAULT_DISPLAY, nudge } from "../lib/inputDisplay";
  import {
    clampShare,
    DEFAULT_TIMELINE_SHARE,
    loadAdvanced,
    loadHints,
    loadTimelineShare,
    saveAdvanced,
    saveHints,
    saveTimelineShare,
    timelineMaxPx,
    usesAdvanced,
  } from "../lib/editorLayout";

  let {
    clip,
    onclose,
    ondeleted,
  }: {
    clip: ClipView;
    /** Back to the library (a change not saved yet is saved on the way out). */
    onclose: () => void;
    /** The clip was deleted: back to the library. */
    ondeleted: () => void;
  } = $props();

  /**
   * The advanced features show (zoom, subtitles, blur, the input display, parts of a track, the
   * volume lines). Off, the editor is trim, split and volume. On when the switch was left on, or
   * when the opened clip already uses one of them (that doesn't change the saved switch).
   */
  let advanced = $state(loadAdvanced());

  /** The keyboard shortcuts under the timeline: hidden until asked for, so the preview has the room. */
  let showHints = $state(loadHints());

  function toggleAdvanced() {
    advanced = !advanced;
    saveAdvanced(advanced);
  }

  /** The editor's height (px) and the share of it the timeline may take (the divider). */
  let editorHeight = $state(0);
  let timelineShare = $state(loadTimelineShare());
  const timelineMax = $derived(timelineMaxPx(editorHeight, timelineShare));
  /** The divider being dragged: the editor's box when the drag started. */
  let splitDrag: { top: number; height: number } | null = null;
  let editorEl = $state<HTMLElement>();

  function splitDown(e: PointerEvent) {
    if (e.button !== 0 || !editorEl) return;
    e.preventDefault();
    const r = editorEl.getBoundingClientRect();
    splitDrag = { top: r.top, height: r.height };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function splitMove(e: PointerEvent) {
    if (!splitDrag || !(splitDrag.height > 0)) return;
    timelineShare = clampShare((splitDrag.top + splitDrag.height - e.clientY) / splitDrag.height);
  }

  function splitUp() {
    if (!splitDrag) return;
    splitDrag = null;
    saveTimelineShare(timelineShare);
  }

  function splitKey(e: KeyboardEvent) {
    const step = e.key === "ArrowUp" ? 0.05 : e.key === "ArrowDown" ? -0.05 : 0;
    if (!step && e.key !== "Home") return;
    e.preventDefault();
    e.stopPropagation();
    timelineShare = e.key === "Home" ? DEFAULT_TIMELINE_SHARE : clampShare(timelineShare + step);
    saveTimelineShare(timelineShare);
  }

  /** Plays every audio track on one clock; the muted video follows it. */
  const engine = new AudioEngine();
  /** The tracks are decoded (or failed): the waveforms are there. */
  let audioReady = $state(false);
  /** The waveforms saved the last time are there (of the tracks that have one). */
  let wavesLoaded = $state(false);
  /** The engine takes the sliders and muted parts (its tracks may still be loading). */
  let engineOpen = $state(false);
  /** A long recording's sound around the playhead, until the whole tracks are loaded. */
  let soundPieces = $state.raw<SoundPieces | null>(null);
  /** Playback can start. A short clip waits for its sound: that takes a moment. */
  const canPlay = $derived(audioReady || soundPieces !== null);
  /** The audio engine can't play at all: the video plays without sound, on its own clock. */
  let silent = false;
  /** The editor was closed: a load finishing late must not toast. */
  let closed = false;

  let data = $state<EditorData | null>(null);
  /** How far the core got copying the audio tracks out of the clip (0–1). */
  let audioCopied = $state(0);
  /** The tracks that turned out to be unreadable, by index: they get no lane. */
  let unreadable = $state<number[]>([]);
  /** Audio bytes loaded so far, until the audio is ready; `total` null while unknown. */
  let audioLoad = $state<{ loaded: number; total: number | null } | null>(null);
  let loadError = $state<string | null>(null);
  let mediaError = $state(false);

  let duration = $state(0);
  let trim = $state<TrimRange>({ start: 0, end: 0 });
  /** The timeline's kept and removed pieces (the split lines are their boundaries). */
  let pieces = $state<Piece[]>(wholeClip(0));
  /** The parts that play and get uploaded: the trim minus the removed pieces. */
  const kept = $derived(keptRanges(pieces, trim));
  /** What plays: the kept parts, or the trim while nothing is kept (as before, so it can be seen). */
  const playRanges = $derived(kept.length ? kept : [trim]);
  let gameVolume = $state(100);
  let micVolume = $state(100);
  let voiceVolume = $state(100);
  let masterVolume = $state(100);
  /** The other audio tracks' sliders (0–200), by track index. */
  let extraVolumes = $state<Record<number, number>>({});
  /** A muted track's level before it was muted, by engine key (editor UI only, not saved). */
  let unmuteLevels = $state<Record<string, number>>({});
  /** "Blur video": uploads and exports blur the picture (a clip where only the sound matters). */
  let blurVideo = $state(false);
  /** The zooms (sorted, never overlapping), in ms into the file. */
  let zooms = $state<ZoomRange[]>([]);
  /** The zoom picked on the Zoom lane: its box can be placed on the video. */
  let selectedZoom = $state<number | null>(null);
  /** The blurred parts (sorted, never overlapping), in ms into the file. */
  let blurs = $state<BlurRange[]>([]);
  /** The blurred part picked on the Blur lane. */
  let selectedBlur = $state<number | null>(null);
  /** The subtitles (sorted, never overlapping), in ms into the file. */
  let subtitles = $state<SubtitleRange[]>([]);
  /** The subtitle picked on the Subtitles lane. */
  let selectedSubtitle = $state<number | null>(null);
  /** The muted and turned-down parts of the audio tracks (sorted by track, then time). */
  let audioParts = $state<AudioRange[]>([]);
  /** The part picked on an audio lane (its index in `audioParts`). */
  let selectedPart = $state<number | null>(null);
  /** The input display (keys pressed, drawn onto the video); null until first turned on. */
  let inputDisplay = $state<InputDisplay | null>(null);
  /** The presses saved with this clip and their layout; null when it has none (no Inputs button). */
  let clipInputs = $state<ClipInputs | null>(null);
  /** The subtitle whose text is being typed (its text box is open on the video). */
  let editingSubtitle = $state<number | null>(null);
  /** Meme effects placed on the Effects lane (sorted by time), in ms into the file. */
  let effects = $state<EffectAt[]>([]);
  /** The Effects slider (0–200): every effect's sound. */
  let effectsVolume = $state(100);
  /** The effect picked on the Effects lane. */
  let selectedEffect = $state<number | null>(null);
  /** The server's effects pack and the downloaded one (null until asked). */
  let fx = $state<EffectsStatus | null>(null);
  /** The pack downloading here: 0–1, or null when it isn't. */
  let fxProgress = $state<number | null>(null);
  /** The effect picker is open, placing at the playhead. */
  let picking = $state(false);
  const fxPack = $derived(new Map<string, EffectView>((fx?.effects ?? []).map((e) => [e.id, e])));
  /** The effects that play and get exported (known to the pack, at a kept moment). */
  const fxPlaying = $derived(playingEffects(effects, fxPack, kept));
  /** The time freezes and replacements add to the clip. */
  const fxAdded = $derived(totalAdded(fxPlaying));
  /** The Effects lane: the server has a pack (or one is downloaded), or the clip has effects. */
  const showEffects = $derived(advanced && (!!fx?.server || !!fx?.localHash || effects.length > 0));
  /** The thumbnail's frame; null = automatic. */
  let thumb = $state<number | null>(null);
  /** The edit as last loaded or saved; `changed` compares against it. */
  let stored = $state<EditInput | null>(null);
  let storedThumb = $state<number | null>(null);

  let video = $state<HTMLVideoElement>();

  // The preview of "Blur video" and of the blurred parts: as strong as the export's blur (sigma 8
  // at up to 720p, see export.rs), scaled to the size the picture is shown at.
  const BLUR_SIGMA = 8;
  let stageWidth = $state(0);
  let stageHeight = $state(0);
  let videoSize = $state<{ width: number; height: number } | null>(null);
  const previewBlur = $derived.by(() => {
    if (!(blurVideo || blurIndexAt(blurs, position) >= 0) || !videoSize || !stageWidth || !stageHeight) return undefined;
    const shown = Math.min(stageHeight, (stageWidth * videoSize.height) / videoSize.width);
    return `blur(${((BLUR_SIGMA * shown) / Math.min(720, videoSize.height)).toFixed(1)}px)`;
  });
  /** Where the picture shows on the stage (inside the letterbox), in stage pixels. */
  const videoRect = $derived.by(() => {
    if (!videoSize || !videoSize.width || !videoSize.height || !stageWidth || !stageHeight) {
      return { left: 0, top: 0, width: stageWidth, height: stageHeight };
    }
    const fit = Math.min(stageWidth / videoSize.width, stageHeight / videoSize.height);
    const width = videoSize.width * fit;
    const height = videoSize.height * fit;
    return { left: (stageWidth - width) / 2, top: (stageHeight - height) / 2, width, height };
  });
  let playing = $state(false);
  /** The stretch of the clip the timeline shows: the whole clip until it is zoomed in. */
  let timelineView = $state<TimeView>({ from: 0, to: 0 });
  // The timeline follows the playhead: when it runs (or jumps) off screen, the page turns. The
  // view isn't read here, so scrolling away while paused stays where it was put.
  $effect(() => {
    const ms = position;
    untrack(() => {
      const next = followView(timelineView, duration, ms);
      if (next !== timelineView) timelineView = next;
    });
  });

  /** + and − zoom the timeline around the playhead (the middle when it is off screen); 0 shows it all. */
  function zoomTimeline(direction: -1 | 0 | 1) {
    if (direction === 0) {
      timelineView = fullView(duration);
      return;
    }
    const anchor = inView(position, timelineView) ? position : (timelineView.from + timelineView.to) / 2;
    const scale = viewScale(timelineView, duration) * (direction > 0 ? 2 : 0.5);
    timelineView = zoomView(timelineView, duration, scale, anchor);
  }
  let position = $state(0);
  /**
   * The picked zoom's box is up on the video: paused inside that zoom. The picture then shows
   * unzoomed, so the box can go anywhere on it.
   */
  const placingZoom = $derived(
    !playing && selectedZoom !== null && zoomIndexAt(zooms, position) === selectedZoom,
  );
  /** How the preview is zoomed at the playhead (the same easing as the export). */
  const view = $derived(placingZoom ? { scale: 1, x: 0.5, y: 0.5 } : zoomAt(zooms, position));
  /** The subtitle showing at the playhead (hidden while its text is being typed). */
  const shownSubtitle = $derived.by(() => {
    const i = subtitleIndexAt(subtitles, position);
    return i < 0 || i === editingSubtitle ? null : subtitles[i];
  });

  /** How many filmstrip pictures of this clip are on disk (0 once a picture fails to load). */
  let stripFrames = $state(0);
  /** The pointer is down on the timeline: playback is paused and moves show filmstrip pictures. */
  let scrubbing = false;
  /** Playback was on when the scrub started: it goes on when the pointer is released. */
  let wasPlaying = false;
  /** The filmstrip picture shown over the video while scrubbing; null = the video shows. */
  let scrubFrame = $state<string | null>(null);
  /** The picture shown is ahead of the video: it seeks there once the scrub rests or ends. */
  let scrubAhead = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  /** How long the pointer rests before the video seeks to the exact frame under it. */
  const SCRUB_SETTLE_MS = 150;

  /** The header's save status. */
  let saveStatus = $state<SaveStatus>("saved");
  /** The ⋯ menu (Show in folder, Delete) is open. */
  let moreOpen = $state(false);
  /** A picture is the thumbnail (no frame marker on the trim bar). */
  let thumbImage = $state(false);
  // svelte-ignore state_referenced_locally
  let gameName = $state(clip.gameName);
  // svelte-ignore state_referenced_locally
  let steamAppId = $state(clip.steamAppId);
  /** "Set game": the name being typed and the games Klipt knows (for suggestions). */
  let tagging = $state<{ value: string; games: GameCount[] } | null>(null);
  /** "Delete clip?": the clip as the library has it now (it may have been uploaded meanwhile). */
  let removing = $state<ClipView | null>(null);
  let deleting = $state(false);
  let exportProgress = $state<number | null>(null);
  /** The "Export a copy" quality picker, open before the save dialog (null = closed). */
  let exportChoice = $state<{ quality: ExportQuality } | null>(null);
  /** The longest GIF (gif.rs MAX_GIF_MS): past that the file gets too big for Discord to load quickly. */
  const MAX_GIF_MS = 10_000;
  /**
   * "Make a GIF": the title being typed, then the progress while it's made and uploaded, then the
   * GIF made (its link to copy). Null while the dialog is closed.
   */
  let gifDialog = $state<{ title: string; progress: number | null; made: Gif | null } | null>(null);
  /** "New clip from this part": the title being typed, while its dialog is open. */
  let parting = $state<{ title: string; making: boolean } | null>(null);
  /** Clips made from parts of this one since the editor opened (numbers the suggested titles). */
  let partsMade = 0;
  let uploadOpen = $state(false);

  const job = $derived(uploads[clip.id]);
  const uploading = $derived(isBusy(job));
  const makingGif = $derived(gifDialog?.progress != null);
  const exporting = $derived(exportProgress !== null || makingGif);
  const busy = $derived(exporting || uploading);
  /** How long the kept parts play: a GIF may be at most 10 s (gif.rs MAX_GIF_MS). */
  const keptMs = $derived(kept.reduce((sum, k) => sum + (k.end - k.start), 0) + fxAdded);
  const gifTooLong = $derived(keptMs > MAX_GIF_MS);
  /**
   * The clip can't be saved while it uploads or exports (both hold it busy): the edit is locked
   * until they end.
   */
  const editLocked = $derived(uploading || exporting);
  const nothingKept = $derived(t("editor.nothingKept"));

  // An upload saves its title as the clip's: show it here at once, not on the next open.
  $effect(() => {
    if (job?.status === "done" && data && data.clip.title !== job.title) {
      data.clip = { ...data.clip, title: job.title };
    }
  });

  // Uploaded from here: take the library's copy, which knows the link and the server clip.
  $effect(() => {
    if (job?.status !== "done" || !data || data.clip.shareUrl === job.shareUrl) return;
    void api.listClips({ game: null, sort: "newestFirst" }).then(
      (clips) => {
        const fresh = clips.find((c) => c.id === clip.id);
        if (data && fresh) data.clip = { ...data.clip, shareUrl: fresh.shareUrl, serverClipId: fresh.serverClipId, visibility: fresh.visibility };
      },
      () => {},
    );
  });

  /** The label picker is open. */
  let labeling = $state(false);
  const clipLabels = $derived(data ? labels.list.filter((l) => data!.clip.labels.includes(l.id)) : []);
  $effect(() => {
    void loadLabels();
  });

  /** Puts a label on the clip or takes it off (synced to its upload by the core). */
  async function setLabel(id: string, on: boolean) {
    if (!data) return;
    const before = data.clip.labels;
    const wanted = labels.list.map((l) => l.id).filter((l) => (l === id ? on : before.includes(l)));
    data.clip = { ...data.clip, labels: wanted };
    try {
      await api.setClipsLabels({ [clip.id]: wanted });
    } catch (e) {
      if (data) data.clip = { ...data.clip, labels: before };
      toast(errorMessage(e), "error");
    }
  }

  /** Stars the clip: kept by the cleanup and, once uploaded, in your Favorites online too. */
  async function toggleFavorite() {
    if (!data) return;
    const favorite = !data.clip.favorite;
    data.clip = { ...data.clip, favorite };
    try {
      await api.setClipsFavorite([clip.id], favorite);
    } catch (e) {
      if (data) data.clip = { ...data.clip, favorite: !favorite };
      toast(errorMessage(e), "error");
    }
  }

  async function copyLink() {
    try {
      await api.copyShareLink(clip.id);
      toast(t("common.linkCopied"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  /** The edit as the UI shows it now, in the shape it is saved. */
  const edit = $derived.by((): EditInput => {
    const t = savedTrim(trim, duration);
    return {
      trimStartMs: t.start,
      trimEndMs: t.end,
      gameVolume: gameVolume / 100,
      micVolume: micVolume / 100,
      voiceVolume: voiceVolume / 100,
      masterVolume: masterVolume / 100,
      extraVolumes: Object.fromEntries(Object.entries(extraVolumes).map(([track, v]) => [track, v / 100])),
      blurVideo,
      removedRanges: removedRanges(pieces, trim),
      zoomRanges: zooms.map((z) => ({ startMs: z.startMs, endMs: z.endMs, zoom: z.zoom, x: z.x, y: z.y })),
      blurRanges: blurs.map((b) => ({ startMs: b.startMs, endMs: b.endMs })),
      subtitles: savedSubtitles(subtitles),
      audioRanges: audioParts.map((p) => ({ track: p.track, startMs: p.startMs, endMs: p.endMs, level: p.level })),
      inputDisplay: inputDisplay ? { ...inputDisplay } : null,
      effects: effects.map((e) => ({ effectId: e.effectId, atMs: e.atMs })),
      effectsVolume: effectsVolume / 100,
    };
  });

  /** The thumbnail frame as it is saved: on a kept part. */
  const savedThumb = $derived(thumb === null ? null : clampToKept(thumb, kept));

  function sameVolumes(a: Record<number, number>, b: Record<number, number>): boolean {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)].map(Number));
    return [...keys].every((k) => (a[k] ?? 1) === (b[k] ?? 1));
  }

  const changed = $derived(
    !!stored &&
      (edit.trimStartMs !== stored.trimStartMs ||
        edit.trimEndMs !== stored.trimEndMs ||
        edit.gameVolume !== stored.gameVolume ||
        edit.micVolume !== stored.micVolume ||
        edit.voiceVolume !== stored.voiceVolume ||
        edit.masterVolume !== stored.masterVolume ||
        !sameVolumes(edit.extraVolumes, stored.extraVolumes) ||
        edit.blurVideo !== stored.blurVideo ||
        !sameRanges(edit.removedRanges, stored.removedRanges) ||
        !sameZooms(edit.zoomRanges, stored.zoomRanges) ||
        !sameBlurs(edit.blurRanges, stored.blurRanges) ||
        !sameSubtitles(edit.subtitles, stored.subtitles) ||
        !sameParts(edit.audioRanges, stored.audioRanges) ||
        JSON.stringify(edit.inputDisplay) !== JSON.stringify(stored.inputDisplay) ||
        !sameEffects(edit.effects, stored.effects) ||
        edit.effectsVolume !== stored.effectsVolume ||
        savedThumb !== storedThumb),
  );

  /** What undo and redo bring back: everything the editor saves. */
  interface EditState {
    trim: TrimRange;
    pieces: Piece[];
    gameVolume: number;
    micVolume: number;
    voiceVolume: number;
    masterVolume: number;
    extraVolumes: Record<number, number>;
    blurVideo: boolean;
    zooms: ZoomRange[];
    blurs: BlurRange[];
    subtitles: SubtitleRange[];
    audioParts: AudioRange[];
    inputDisplay: InputDisplay | null;
    effects: EffectAt[];
    effectsVolume: number;
    thumb: number | null;
  }

  const editState = $derived<EditState>({
    trim: { start: trim.start, end: trim.end },
    pieces: pieces.map((p) => ({ start: p.start, end: p.end, removed: p.removed })),
    gameVolume,
    micVolume,
    voiceVolume,
    masterVolume,
    extraVolumes: { ...extraVolumes },
    blurVideo,
    zooms: zooms.map((z) => ({ ...z })),
    blurs: blurs.map((b) => ({ ...b })),
    subtitles: subtitles.map((t) => ({ ...t })),
    audioParts: audioParts.map((p) => ({ ...p })),
    inputDisplay: inputDisplay ? { ...inputDisplay } : null,
    effects: effects.map((e) => ({ ...e })),
    effectsVolume,
    thumb,
  });

  /** The edits made since the editor opened (created once the clip is loaded). */
  let history: EditHistory<EditState> | null = null;
  /**
   * A drag on the timeline or a volume slider in progress: its changes become one undo step,
   * recorded when it ends (so a drag that rests is still one step).
   */
  const gestures = new Gestures<"scrub" | "slider" | "zoom" | "blur" | "subtitle" | "subtitleText" | "part" | "inputs" | "volume" | "effect">(() => history?.record(editState));

  function applyState(s: EditState) {
    trim = s.trim;
    pieces = s.pieces;
    gameVolume = s.gameVolume;
    micVolume = s.micVolume;
    voiceVolume = s.voiceVolume;
    masterVolume = s.masterVolume;
    extraVolumes = s.extraVolumes;
    blurVideo = s.blurVideo;
    zooms = s.zooms;
    if (selectedZoom !== null && selectedZoom >= zooms.length) selectedZoom = null;
    blurs = s.blurs;
    if (selectedBlur !== null && selectedBlur >= blurs.length) selectedBlur = null;
    subtitles = s.subtitles;
    if (selectedSubtitle !== null && selectedSubtitle >= subtitles.length) selectedSubtitle = null;
    editingSubtitle = null;
    audioParts = s.audioParts;
    if (selectedPart !== null && selectedPart >= audioParts.length) selectedPart = null;
    inputDisplay = s.inputDisplay;
    effects = s.effects;
    if (selectedEffect !== null && selectedEffect >= effects.length) selectedEffect = null;
    effectsVolume = s.effectsVolume;
    thumb = s.thumb;
  }

  function undo() {
    if (editLocked) return;
    closeSubtitleText();
    const s = history?.undo();
    if (s) applyState(s);
  }

  function redo() {
    if (editLocked) return;
    closeSubtitleText();
    const s = history?.redo();
    if (s) applyState(s);
  }

  /** The clip was deleted here: nothing is saved on the way out. */
  let deleted = false;
  /** The edit as it is now, for the save on the way out (kept up to date by the effect below). */
  let latest: { edit: EditInput; thumb: number | null; saveable: boolean } | null = null;

  const autosave = new Autosave({
    save: writeEdit,
    dirty: () => changed && kept.length > 0,
    // The clip can't be saved while it uploads or exports: the change waits for that to end.
    blocked: () => editLocked,
    onstatus: (status, error) => {
      saveStatus = status;
      if (status !== "failed") return;
      if (closed) leaveSaveFailed(error);
      else toast(t("editor.saveFailed", { reason: errorMessage(error) }), "error");
    },
  });

  /** A save failed after the editor closed: toasts are app-wide, so the library shows it. */
  function leaveSaveFailed(error: unknown) {
    console.error("Couldn't save the edit on leaving", error);
    toast(t("editor.saveFailedOnLeave", { title: data?.clip.title ?? clip.title }), "error");
  }

  // The upload or export ended: save what is still waiting.
  $effect(() => {
    if (!editLocked) {
      untrack(() => {
        if (autosave.pending) void autosave.flush();
      });
    }
  });

  // Every change to the edit is an undo step (a drag is one) and is saved a moment later. An
  // undo or redo is a change too: the history skips the state it already holds, so applying it
  // doesn't add a step.
  $effect(() => {
    const state = editState;
    untrack(() => {
      if (!history) return;
      // Separate edits are separate steps; a drag is recorded once, when it ends.
      if (!gestures.active) history.record(state);
      latest = { edit, thumb: savedThumb, saveable: kept.length > 0 };
      if (changed || autosave.pending) autosave.changed();
    });
  });

  /** A stored gain (0.0–2.0 in the library) as a 0–`max`% slider value. */
  function percent(gain: number, max = MAX_TRACK_VOLUME): number {
    return Number.isFinite(gain) ? Math.round(Math.min(max / 100, Math.max(0, gain)) * 100) : 100;
  }

  async function load() {
    loadError = null;
    try {
      const d = await api.openEditor(clip.id);
      duration = d.durationMs;
      timelineView = fullView(d.durationMs);
      trim = clampTrim(d.clip.trimStartMs ?? 0, d.clip.trimEndMs ?? d.durationMs, d.durationMs);
      pieces = piecesFromRanges(d.clip.removedRanges ?? [], d.durationMs);
      gameVolume = percent(d.clip.gameVolume);
      micVolume = percent(d.clip.micVolume);
      voiceVolume = percent(d.clip.voiceVolume ?? 1);
      masterVolume = percent(d.clip.masterVolume ?? 1, 100);
      extraVolumes = Object.fromEntries(d.extraTracks.map((track) => [track, percent(d.clip.extraVolumes?.[track] ?? 1)]));
      blurVideo = d.clip.blurVideo ?? false;
      zooms = d.clip.zoomRanges ?? [];
      blurs = d.clip.blurRanges ?? [];
      subtitles = d.clip.subtitles ?? [];
      audioParts = d.clip.audioRanges ?? [];
      inputDisplay = d.clip.inputDisplay ?? null;
      effects = d.clip.effects ?? [];
      effectsVolume = percent(d.clip.effectsVolume ?? 1);
      if (usesAdvanced(d.clip)) advanced = true;
      thumb = d.clip.thumbnailMs;
      thumbImage = d.thumbImage;
      position = trim.start;
      stripFrames = d.filmstrip.frames;
      data = d;
      stored = edit;
      storedThumb = savedThumb;
      history = new EditHistory(editState, 0);
      void loadAudio(d);
      api
        .clipInputs(clip.id)
        .then((c) => (clipInputs = c))
        .catch(() => (clipInputs = null));
    } catch (e) {
      loadError = errorMessage(e);
    }
  }

  /** The engine's key for each track, its index in the file and its lane's label. */
  function audioTracks(d: EditorData): { key: string; track: number; label: string }[] {
    return [
      // An imported clip with more tracks: Klipt can't know which one is the game.
      { key: "game", track: 0, label: d.extraTracks.length > 0 ? t("editor.track", { n: 1 }) : t("editor.game") },
      ...(d.micTrack !== null ? [{ key: "mic", track: d.micTrack, label: t("editor.mic") }] : []),
      ...(d.voiceTrack !== null ? [{ key: "voice", track: d.voiceTrack, label: t("editor.voiceChat") }] : []),
      ...d.extraTracks.map((track) => ({ key: `track-${track}`, track, label: t("editor.track", { n: track + 1 }) })),
    ].filter((tr) => !unreadable.includes(tr.track));
  }

  /** How many waveform buckets the lanes get (each lane fits them to its width in pixels). */
  const PEAK_BUCKETS = 4096;
  /** Zoomed in, the waveforms get finer (doubling per doubling of the zoom, up to the engine's finest). */
  const peakBuckets = $derived(
    Math.min(FINE_PEAK_BUCKETS, PEAK_BUCKETS * 2 ** Math.ceil(Math.log2(viewScale(timelineView, duration)))),
  );
  /** Each track's waveform, once the audio is decoded or it was saved before (else null). */
  const lanePeaks = $derived<Record<string, Float32Array | null>>(
    (audioReady || wavesLoaded) && data ? Object.fromEntries(audioTracks(data).map((t) => [t.key, engine.peaks(t.key, peakBuckets)])) : {},
  );

  /** A track's slider (0–200) by its engine key. */
  function volumeOf(key: string): number {
    if (key === "game") return gameVolume;
    if (key === "mic") return micVolume;
    if (key === "voice") return voiceVolume;
    return extraVolumes[Number(key.slice("track-".length))] ?? 100;
  }

  function setVolume(key: string, volume: number) {
    if (key === "game") gameVolume = volume;
    else if (key === "mic") micVolume = volume;
    else if (key === "voice") voiceVolume = volume;
    else extraVolumes[Number(key.slice("track-".length))] = volume;
  }

  /** How many buckets a part of a track read for a zoomed-in timeline gets (it is up to 6 views long). */
  const WINDOW_PEAK_BUCKETS = 16_384;
  /**
   * Zoomed far into a long recording: the part of the clip whose peaks are read straight from the
   * samples (-1 while the whole track's are enough). Numbers, so a pan inside the part reads nothing.
   */
  const peakFrom = $derived(peakWindow(timelineView, duration, FINE_PEAK_BUCKETS)?.from ?? -1);
  const peakTo = $derived(peakWindow(timelineView, duration, FINE_PEAK_BUCKETS)?.to ?? -1);
  const windowPeaks = $derived<Record<string, Float32Array | null> | null>(
    audioReady && data && peakFrom >= 0 && duration > 0
      ? Object.fromEntries(
          audioTracks(data).map((t) => [
            t.key,
            engine.peaksRange(t.key, peakFrom / duration, peakTo / duration, WINDOW_PEAK_BUCKETS),
          ]),
        )
      : null,
  );

  const laneTracks = $derived(
    data
      ? audioTracks(data).map((t) => {
          const volume = volumeOf(t.key);
          const part = windowPeaks?.[t.key];
          const wave = part
            ? { peaks: part, peaksFrom: peakFrom / duration, peaksTo: peakTo / duration }
            : { peaks: lanePeaks[t.key] ?? null, peaksFrom: 0, peaksTo: 1 };
          return { key: t.key, track: t.track, name: t.label, ...wave, volume, muted: volume === 0 };
        })
      : [],
  );

  /** A lane's slider moved: a level set by hand replaces the one a mute remembered. */
  function onvolume(key: string, volume: number) {
    if (editLocked) return;
    delete unmuteLevels[key];
    setVolume(key, volume);
  }

  function onmute(key: string) {
    if (editLocked) return;
    const next = toggleMute(volumeOf(key), unmuteLevels[key] ?? null);
    if (next.remembered === null) delete unmuteLevels[key];
    else unmuteLevels[key] = next.remembered;
    setVolume(key, next.volume);
  }

  /**
   * Gets the clip's sound: every track as a file of its own, decoded whole. For a long recording
   * that takes a while, so its sound plays from pieces around the playhead meanwhile.
   */
  async function loadAudio(d: EditorData) {
    const waves = loadWaves(d);
    try {
      const all = audioTracks(d);
      // A long recording is decoded at a lower rate, so all its tracks fit in memory.
      engine.open(all.map((tr) => tr.key), previewSampleRate(d.durationMs, all.length));
      engineOpen = true;
      if (d.durationMs > LONG_MS) soundPieces = new SoundPieces((i) => loadPiece(all, i), (i) => engine.dropPiece(i));
      const files = await api.loadEditorAudio(clip.id).finally(() => {
        // Not before: both read the whole recording, and the sound is the one waited for.
        if (!closed) api.startFilmstrip(clip.id).catch(() => {});
      });
      if (closed) return;
      const urls = new Map(files.map((f) => [f.track, f.url]));
      unreadable = all.filter((tr) => !urls.has(tr.track)).map((tr) => tr.track);
      const tracks = audioTracks(d);
      await waves;
      const failed = await engine.load(
        tracks.map((tr) => ({ key: tr.key, url: urls.get(tr.track)! })),
        (loaded, total) => {
          if (!closed) audioLoad = { loaded, total };
        },
      );
      if (closed) return;
      for (const tr of tracks) {
        if (failed.includes(tr.key)) toast(t("editor.trackFailed", { track: tr.label }), "error");
      }
      if (d.durationMs > LONG_MS) saveWaves(tracks);
    } catch {
      // No sound at all (e.g. Web Audio isn't available): the video still plays, silently.
      if (closed) return;
      if (playing) pause();
      silent = true;
      toast(t("editor.noSound"), "error");
    }
    soundPieces?.stop();
    soundPieces = null;
    audioReady = true;
  }

  /** Shows the waveforms saved the last time, while the sound itself still loads. */
  async function loadWaves(d: EditorData) {
    await Promise.all(
      audioTracks(d).map(async ({ key, track }) => {
        const url = d.waves.find((w) => w.track === track)?.url;
        if (!url) return;
        try {
          const response = await fetch(url);
          if (response.ok && !closed) engine.setWave(key, unpackPeaks(new Uint8Array(await response.arrayBuffer())));
        } catch {
          // Made again from the sound.
        }
      }),
    );
    wavesLoaded = true;
  }

  /** Keeps the waveforms that had to be made, for the next time the clip is opened. */
  function saveWaves(tracks: { key: string; track: number }[]) {
    for (const { key, track } of tracks) {
      const wave = engine.hasSavedWave(key) ? null : engine.peaks(key, FINE_PEAK_BUCKETS);
      // Not worth a message: they're only made again the next time.
      if (wave) api.saveEditorWave(clip.id, track, toBase64(packPeaks(wave))).catch(() => {});
    }
  }

  /** Loads piece `index` of the sound of `tracks` into the engine. */
  async function loadPiece(tracks: { key: string; track: number }[], index: number) {
    const files = await api.editorSoundPiece(clip.id, tracks.map((tr) => tr.track), index);
    await Promise.all(
      files.map(async ({ track, url }) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const samples = await response.arrayBuffer();
        const key = tracks.find((tr) => tr.track === track)?.key;
        if (key && !closed) engine.addPiece(key, index, new Int16Array(samples, 0, samples.byteLength >> 1));
      }),
    );
  }

  onMount(() => {
    const stopCopying = on("editor-progress", ({ id, fraction }) => {
      if (id === clip.id) audioCopied = fraction;
    });
    void load();
    void loadEffects();
    const stopFxProgress = on("effects-progress", ({ done, total }) => {
      if (fxProgress !== null && total > 0) fxProgress = Math.min(1, done / total);
    });

    // The audio clock moves the playhead; the video follows it.
    let frame = requestAnimationFrame(function tick() {
      if (playing) {
        follow();
        glowWithVideo();
      } else holdStill();
      // Not while dragging: only where the playhead comes to rest will it play.
      if (!scrubbing) soundPieces?.want(position, playRanges);
      frame = requestAnimationFrame(tick);
    });

    const stopProgress = on("export-progress", ({ id, progress }) => {
      if (id !== clip.id) return;
      if (exportProgress !== null) exportProgress = progress;
      if (gifDialog?.progress != null) gifDialog.progress = progress;
    });
    const stopFilmstrip = on("filmstrip-progress", ({ id, frames }) => {
      if (id === clip.id) stripFrames = frames;
    });
    // Closed to the tray or minimized: the sound (played by the audio engine) stops too.
    const stopHidden = onWindowHidden(() => {
      if (playing || starting) pause();
      stopEffects();
    });

    return () => {
      closed = true;
      // Leaving with a change not saved yet (or whose save failed): save it now.
      if (autosave.pending && latest?.saveable && !deleted) {
        api.saveEdit(clip.id, latest.edit, latest.thumb).catch(leaveSaveFailed);
      }
      autosave.stop();
      cancelAnimationFrame(frame);
      stopProgress();
      stopFilmstrip();
      stopHidden();
      stopCopying();
      soundPieces?.stop();
      stopFxProgress();
      stopEffects();
      void fxAudio?.ctx.close().catch(() => {});
      clearTimeout(settleTimer);
      clearTimeout(startTimer);
      video?.pause();
      engine.close();
      api.closeEditor(clip.id).catch(() => {});
    };
  });

  // Playback gain: a track slider's 0–200% is a gain of 0.0–2.0 (Master's 0–100%, 0.0–1.0); Master scales every track.
  $effect(() => {
    if (engineOpen) engine.setMaster(masterVolume / 100);
  });
  $effect(() => {
    if (engineOpen) engine.setGain("game", gameVolume / 100);
  });
  $effect(() => {
    if (engineOpen) engine.setGain("mic", micVolume / 100);
  });
  $effect(() => {
    if (engineOpen) engine.setGain("voice", voiceVolume / 100);
  });
  $effect(() => {
    if (!engineOpen) return;
    for (const track of data?.extraTracks ?? []) engine.setGain(`track-${track}`, (extraVolumes[track] ?? 100) / 100);
  });
  // The muted parts play as they will be exported; changing one while playing applies at once.
  $effect(() => {
    if (!engineOpen || !data) return;
    const parts = audioParts;
    for (const { key, track } of audioTracks(data)) engine.setParts(key, parts.filter((p) => p.track === track));
  });

  // Trimming or splitting while playing: play the new parts from where the playhead is.
  let playingRanges: TrimRange[] = [];
  $effect(() => {
    const ranges = playRanges;
    untrack(() => {
      if (playing && !sameTrims(ranges, playingRanges)) startPlayback(position);
    });
  });

  function sameTrims(a: TrimRange[], b: TrimRange[]): boolean {
    return a.length === b.length && a.every((r, i) => r.start === b[i].start && r.end === b[i].end);
  }

  // While dragging, only one seek runs at a time; the newest target waits in `pendingSeek` and
  // is applied when the current seek lands. Each seek first freezes the last frame on a canvas
  // overlay, so WebKitGTK's black frame during decoding never shows.
  let freeze = $state<HTMLCanvasElement>();
  let frozen = $state(false);
  let pendingSeek: number | null = null;
  /** How long a video seek takes here (a moving average): seeks while playing aim that far ahead. */
  let seekAverageMs = SEEK_LATENCY_START_MS;
  /** When the seek in flight was asked for (`performance.now()`); null when none is. */
  let seekStartedAt: number | null = null;

  function freezeFrame() {
    if (!video || !freeze || frozen || video.videoWidth === 0) return;
    freeze.width = video.videoWidth;
    freeze.height = video.videoHeight;
    try {
      freeze.getContext("2d")?.drawImage(video, 0, 0);
      frozen = true;
    } catch {
      // No snapshot available: just seek.
    }
  }

  // The ambient glow around the preview: the current picture shrunk to a few pixels, blurred
  // and faded behind the frame, so the room around the video takes its colours instead of
  // sitting empty. While playing it is redrawn up to 30 times a second: smooth to the eye, and
  // cheaper than every frame of a 144 Hz screen. Paused, each seek and scrubbed frame redraws it.
  const GLOW_INTERVAL_MS = 1000 / 30;
  let glow = $state<HTMLCanvasElement>();
  let glowAt = 0;
  function paintGlow(source: HTMLVideoElement | HTMLImageElement | undefined = video) {
    if (!source || !glow || (source instanceof HTMLVideoElement && source.videoWidth === 0)) return;
    try {
      glow.getContext("2d")?.drawImage(source, 0, 0, glow.width, glow.height);
    } catch {
      // No frame to read yet: the glow keeps its last picture.
    }
  }

  function glowWithVideo() {
    const now = performance.now();
    // A little early counts, so a 60 Hz screen draws every second frame, not every third.
    if (now - glowAt < GLOW_INTERVAL_MS - 4) return;
    glowAt = now;
    paintGlow();
  }

  let unfreezeTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Changes the video's speed (to follow the audio) behind the last frame: on WebKitGTK each rate
   * change restarts the video's pipeline for a moment, which showed as a black flicker.
   */
  function setRate(rate: number) {
    if (!video || video.playbackRate === rate) return;
    const cover = !video.paused && !video.seeking;
    if (cover) freezeFrame();
    video.playbackRate = rate;
    if (cover) unfreezeAfterPaint(2);
  }

  /** Hides the frozen frame once the video has painted `frames` new frames (or a moment passed). */
  function unfreezeAfterPaint(frames = 1) {
    clearTimeout(unfreezeTimer);
    const done = () => {
      clearTimeout(unfreezeTimer);
      // Another seek may have started meanwhile; keep the snapshot up for it.
      if (!video?.seeking) {
        frozen = false;
        // The video caught up with the filmstrip picture: show the video again.
        if (!scrubAhead) scrubFrame = null;
      }
    };
    const v = video as (HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number }) | undefined;
    // A frame already on its way when the change was asked for can come first: wait for more.
    const onFrame = (left: number) => () => {
      if (left <= 1) requestAnimationFrame(done);
      else v?.requestVideoFrameCallback?.(onFrame(left - 1));
    };
    v?.requestVideoFrameCallback?.(onFrame(frames));
    unfreezeTimer = setTimeout(done, frames > 1 ? 400 : 250);
  }

  /** Moves the video's picture (not the audio). */
  function seekVideo(ms: number) {
    if (!video) return;
    if (video.seeking) {
      pendingSeek = ms;
      return;
    }
    freezeFrame();
    seekStartedAt = performance.now();
    video.currentTime = ms / 1000;
  }

  /** Moves the playhead: while playing, the audio plays on from there. */
  function seek(ms: number) {
    if (hold) stopEffects();
    position = ms;
    if (playing) startPlayback(ms);
    else if (scrubbing) scrubTo(ms);
    else seekVideo(ms);
  }

  /**
   * While scrubbing: shows the filmstrip picture at `ms` at once, and seeks the video there only
   * once the pointer rests. Without a picture (not made yet, or deleted), seeks the video.
   */
  function scrubTo(ms: number) {
    const index = data && !mediaError ? previewIndex(ms, stripFrames) : null;
    if (index === null || !data) {
      // The picture stays up until the video has painted this frame.
      scrubAhead = false;
      clearTimeout(settleTimer);
      seekVideo(ms);
      return;
    }
    scrubFrame = frameUrl(data.filmstrip.dir, index);
    scrubAhead = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(settleScrub, SCRUB_SETTLE_MS);
  }

  /** Seeks the video to the playhead's exact frame; the picture hides once that frame is painted. */
  function settleScrub() {
    clearTimeout(settleTimer);
    if (!scrubAhead) return;
    scrubAhead = false;
    seekVideo(position);
  }

  /** The pointer went down on the timeline: pause (even if it never moves). */
  function onscrubstart() {
    stopEffects();
    gestures.start("scrub");
    scrubbing = true;
    wasPlaying = playing;
    if (playing) pause();
  }

  function onscrubend() {
    gestures.end("scrub");
    scrubbing = false;
    settleScrub();
    if (wasPlaying && !playing && !mediaError && canPlay) startPlayback(position);
    wasPlaying = false;
  }

  /** A filmstrip picture failed to load: the strip is gone, so scrub with the video from now on. */
  function onscruberror() {
    stripFrames = 0;
    scrubFrame = null;
    if (scrubAhead) {
      scrubAhead = false;
      clearTimeout(settleTimer);
      seekVideo(position);
    }
  }

  /** The segment the audio played on the last frame: a new one that doesn't follow it is a cut. */
  let lastSegment: Segment | null = null;
  /** The segment whose cut the video already seeked across (ahead of the audio getting there). */
  let seekedPastCut: Segment | null = null;

  /** Starts the audio at `ms` (or the next kept part) and the video with it. `afterEffect`: the
   * freeze or replacement (by index) that just played there, so it doesn't play again. */
  function startPlayback(ms: number, afterEffect?: number) {
    if (!video) return;
    if (afterEffect === undefined) stopEffects();
    else clearTimeout(holdTimer);
    resetEffects(schedule(ms, playRanges)[0]?.from ?? ms, afterEffect);
    if (silent) {
      startSilentPlayback(ms);
      return;
    }
    // The picture starts first; the sound joins as soon as the video's position moves (`follow`
    // → `beginAudio`), from the video's own position. Started together, nothing has to catch up:
    // on WebKitGTK the video takes a while to get going, and audio running ahead meanwhile set off
    // correction seeks that each flashed black. Its `playing` event isn't waited for: WebKitGTK
    // sometimes never sends it (play pressed right after a scrub), which left the sound silent.
    playingRanges = playRanges;
    lastSegment = null;
    seekedPastCut = null;
    playing = true;
    const from = schedule(ms, playRanges)[0]?.from ?? ms;
    position = from;
    const seekNeeded = Math.abs(video.currentTime * 1000 - from) > 80;
    // Moving past where the video is now (or lands after the seek) means it really plays.
    startVideoMs = seekNeeded ? from : Math.max(from, video.currentTime * 1000);
    if (seekNeeded) seekVideo(from);
    video.playbackRate = 1;
    starting = true;
    clearTimeout(startTimer);
    startTimer = setTimeout(beginAudio, START_TIMEOUT_MS);
    video.play().catch(() => {});
    showVideo();
  }

  /** Playback was asked for and the video is getting going; the sound hasn't started yet. */
  let starting = false;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  /** Where the video was last seen while starting; once it plays on from there, the sound starts. */
  let startVideoMs = 0;
  /** The sound starts anyway if the video hasn't moved by then (a stuck video). */
  const START_TIMEOUT_MS = 700;

  /** The video plays: the sound starts from where the picture is. */
  function beginAudio() {
    if (!starting || !video) return;
    starting = false;
    clearTimeout(startTimer);
    engine.play(audioStartMs(video.currentTime * 1000), playingRanges);
    lastSegment = engine.segment();
    if (lastSegment) position = lastSegment.from;
  }

  /** Hides a scrub picture still over the video, unless a seek is still bringing the video there. */
  function showVideo() {
    if (!video?.seeking && pendingSeek === null) scrubFrame = null;
  }

  /** Without sound: the video plays from `ms` (or the next kept part) and `followVideo` leads. */
  function startSilentPlayback(ms: number) {
    if (!video) return;
    playingRanges = playRanges;
    seekedPastCut = null;
    playing = true;
    position = playFrom(ms, playRanges);
    if (videoCorrection(video.currentTime * 1000, position, seekAverageMs, Infinity)) seekVideo(position);
    video.playbackRate = 1;
    video.play().catch(() => {});
    showVideo();
  }

  /** Each frame while playing without sound: the playhead follows the video, which skips cuts and loops. */
  function followVideo() {
    if (!video || video.seeking || pendingSeek !== null) return;
    const ms = video.currentTime * 1000;
    position = ms;
    if (stepEffects(ms)) return;
    // The video can end a little before the clip's recorded length: loop from there too.
    const to = video.ended ? playRanges[0].start : videoLedJump(ms, playRanges);
    if (to === null) return;
    seekVideo(to);
    // At the video's end it stopped by itself.
    if (video.paused) video.play().catch(() => {});
  }

  function pause() {
    // The stuck-video watch starts over on the next play.
    stuckAt = -1;
    const wasStarting = starting;
    starting = false;
    clearTimeout(startTimer);
    position = wasStarting ? position : (engine.positionMs() ?? position);
    engine.stop();
    playing = false;
    lastSegment = null;
    seekedPastCut = null;
    if (video) {
      video.pause();
      video.playbackRate = 1;
      // The video trails or leads the audio a little: the playhead takes the frame on screen, so a
      // split lands where the user sees it. No seek: on WebKitGTK a seek right after pausing
      // flashes a black frame.
      if (!mediaError && !video.seeking) position = video.currentTime * 1000;
    }
    stillUntil = performance.now() + HOLD_STILL_MS;
  }

  /**
   * Until then, the video is told to pause again on every frame. WebKitGTK drops a pause that
   * comes while the video is still getting going (or mid-seek while playing): the picture then
   * played on, silent, with the sound already stopped. A pause sent once it really plays works.
   */
  let stillUntil = 0;
  const HOLD_STILL_MS = 1500;

  function holdStill() {
    if (!video || starting || performance.now() > stillUntil) return;
    video.pause();
  }

  // Playing, but the picture doesn't move (WebKitGTK sometimes ignores play(), its pipeline hangs,
  // or the data stops coming): ask again after a moment, then reload the video where the playhead
  // is, again while it stays stuck. A seek or reload that never lands counts too: with no data a
  // seek stays pending for good, and the editor's catch-up seeks kept it that way.
  const BUSY = -2;
  let stuckAt = -1;
  let stuckSince = 0;
  let stuckPlayed = false;
  const STUCK_PLAY_MS = 2000;
  const STUCK_RELOAD_MS = 6000;
  function kickStuckVideo() {
    if (!video || mediaError) {
      stuckAt = -1;
      return;
    }
    const now = performance.now();
    const busy = video.seeking || pendingSeek !== null || reloadAtMs !== null;
    const at = busy ? BUSY : video.currentTime;
    if (at !== stuckAt) {
      stuckAt = at;
      stuckSince = now;
      stuckPlayed = false;
      return;
    }
    const still = now - stuckSince;
    if (still >= STUCK_RELOAD_MS) {
      stuckSince = now;
      stuckPlayed = false;
      reloadVideo();
    } else if (!busy && !stuckPlayed && still >= STUCK_PLAY_MS) {
      stuckPlayed = true;
      video.play().catch(() => {});
    }
  }

  /** Each frame while playing: the playhead follows the audio, and the video follows both. */
  function follow() {
    if (!video) return;
    kickStuckVideo();
    if (silent) {
      followVideo();
      return;
    }
    // Waiting for the video to get going: the playhead shows the picture's time meanwhile.
    if (starting) {
      const at = video.currentTime * 1000;
      if (!video.seeking) position = at;
      if (videoStarted(startVideoMs, at, video.seeking)) beginAudio();
      // Not playing yet (or it jumped): the next look compares with where it is now.
      else if (!video.seeking) startVideoMs = at;
      return;
    }
    const seg = engine.segment();
    const ms = engine.positionMs();
    if (!seg || ms === null) {
      // The audio played the last kept part: loop from the first.
      startPlayback(playRanges[0].start);
      return;
    }
    position = ms;
    if (stepEffects(ms)) return;
    const cut = lastSegment !== null && seg !== lastSegment && seg.from !== lastSegment.to;
    const seekedAhead = cut && seekedPastCut === lastSegment;
    lastSegment = seg;
    if (cut) {
      seekedPastCut = null;
      // Already on its way there from before the cut: no second seek.
      if (seekedAhead) return;
      video.playbackRate = 1;
      seekVideo(Math.min(ms + seekAverageMs, seg.to));
      return;
    }
    // The video already moved to the next part; the audio gets there in a moment.
    if (seekedPastCut === seg) return;
    const ahead = cutSeekAhead(ms, seg, engine.nextSegment(), seekAverageMs);
    if (ahead !== null) {
      seekedPastCut = seg;
      video.playbackRate = 1;
      seekVideo(ahead);
      return;
    }
    // One drift seek at a time: the next is decided once this one landed.
    if (video.seeking || pendingSeek !== null) return;
    const correction = videoCorrection(video.currentTime * 1000, ms, seekAverageMs, seg.to, video.playbackRate);
    if (!correction) {
      setRate(1);
    } else if ("rate" in correction) {
      setRate(correction.rate);
    } else {
      video.playbackRate = 1;
      seekVideo(correction.seekMs);
    }
  }

  function togglePlay() {
    if (!video) return;
    // Pausing works even once the video failed, so the sound can always be stopped.
    if (playing || hold) {
      pause();
      stopEffects();
      return;
    }
    if (mediaError || !canPlay) return;
    wakeEffectsAudio();
    // At the end of the last part (or within a frame or so of it): start over from the first.
    const last = playRanges[playRanges.length - 1];
    startPlayback(position >= last.end - 50 ? playRanges[0].start : position);
  }

  /**
   * The video can't be played: stop the sound too, or it would play on with no way to pause.
   * WebKitGTK's pipeline sometimes fails once for no lasting reason (after a suspend, say), so the
   * first error reloads the video where it was; only a second one shows the error.
   */
  function onmediaerror() {
    if (playing) pause();
    if (!video || mediaReloads >= 1) {
      mediaError = true;
      frozen = false;
      reloadAtMs = null;
      return;
    }
    mediaReloads++;
    reloadVideo();
  }

  /** Errors reloaded since the clip opened (or since Retry). */
  let mediaReloads = 0;
  /** Where a reloaded video goes back to (ms). */
  let reloadAtMs: number | null = null;

  /** Loads the video again and puts it back at the playhead (playing on, if it was). */
  function reloadVideo() {
    if (!video) return;
    // Seeks of the old load never land: the reload goes to the playhead instead.
    pendingSeek = null;
    seekStartedAt = null;
    reloadAtMs = position;
    // The last frame stays up until the reloaded video lands there (its `seeked`).
    freezeFrame();
    video.load();
  }

  function retryMedia() {
    mediaError = false;
    mediaReloads = 0;
    reloadVideo();
  }

  function onseeked() {
    // A seek from before the pause landed: WebKitGTK may put the video back to playing.
    if (!playing) stillUntil = performance.now() + HOLD_STILL_MS;
    if (seekStartedAt !== null) {
      seekAverageMs = seekLatency(seekAverageMs, performance.now() - seekStartedAt);
      seekStartedAt = null;
    }
    if (pendingSeek !== null && video) {
      const next = pendingSeek;
      pendingSeek = null;
      seekStartedAt = performance.now();
      video.currentTime = next / 1000;
      return;
    }
    // Unfreeze only once the new frame is actually on screen (WebKitGTK paints it after
    // `seeked`); fall back to a short delay where requestVideoFrameCallback is missing.
    unfreezeAfterPaint();
  }

  // Closed: let go of the video's player now (WebKitGTK keeps it until garbage collection, and
  // left-behind pipelines made the next clips start black or not at all).
  $effect(() => {
    const v = video;
    return () => releaseVideo(v);
  });

  function onloadedmetadata() {
    if (!video) return;
    // A (re)loaded video shows its own picture, not one left from a scrub.
    scrubFrame = null;
    if (reloadAtMs !== null) {
      seekStartedAt = performance.now();
      video.currentTime = reloadAtMs / 1000;
      reloadAtMs = null;
      if (playing) video.play().catch(() => {});
    }
    videoSize = { width: video.videoWidth, height: video.videoHeight };
    // The engine plays the sound: the video's own audio stays off (and muted) for good.
    const tracks = (video as HTMLVideoElement & { audioTracks?: Iterable<{ enabled: boolean }> }).audioTracks;
    if (tracks) for (const t of tracks) t.enabled = false;
  }

  function onhandlemove(_handle: "start" | "end" | "thumb" | "split", ms: number) {
    // Show the frame under the handle while paused; while playing, the audio clock moves it.
    if (!playing) seek(ms);
    // A handle moved from the keyboard stays on screen.
    timelineView = followView(timelineView, duration, ms);
  }

  function splitHere() {
    // The clip can't change while it uploads or exports.
    if (editLocked) return;
    const next = splitAt(pieces, position, trim);
    if (next) pieces = next;
    else toast(t("editor.cantSplit"), "error");
  }

  /** I / O: the trim starts or ends at the playhead. */
  function markHere(end: "in" | "out") {
    if (editLocked || !data) return;
    const next = end === "in" ? markIn(trim, position, duration) : markOut(trim, position, duration);
    if (next.start === trim.start && next.end === trim.end) return;
    trim = next;
    timelineView = followView(timelineView, duration, end === "in" ? next.start : next.end);
  }

  /** Adds a zoom at the playhead and picks it, so its box can be placed on the video. */
  function zoomHere() {
    if (editLocked) return;
    const next = addZoomAt(zooms, position, trim);
    if (!next) {
      toast(t("editor.cantZoom"), "error");
      return;
    }
    zooms = next;
    selectedZoom = zoomIndexAt(next, Math.round(position));
    selectedBlur = null;
    selectedSubtitle = null;
    selectedPart = null;
  }

  /** The input display on or off (a new one starts bottom left, medium). */
  function toggleInputs() {
    if (editLocked || !clipInputs) return;
    inputDisplay = inputDisplay ? { ...inputDisplay, on: !inputDisplay.on } : { ...DEFAULT_DISPLAY };
  }

  function moveInputs(x: number, y: number) {
    if (inputDisplay && !editLocked) inputDisplay = { ...inputDisplay, x, y };
  }

  function sizeInputs(size: InputDisplay["size"]) {
    if (inputDisplay && !editLocked) inputDisplay = { ...inputDisplay, size };
  }

  function nudgeInputs(steps: number) {
    if (inputDisplay && !editLocked) inputDisplay = nudge(inputDisplay, steps);
  }

  /** Blurs a part of the picture from the playhead, picked. */
  function blurHere() {
    if (editLocked) return;
    const next = addBlurAt(blurs, position, trim);
    if (!next) {
      toast(t("editor.cantBlur"), "error");
      return;
    }
    blurs = next;
    selectBlur(blurIndexAt(next, Math.round(position)));
  }

  function selectBlur(i: number | null) {
    selectedBlur = i;
    if (i !== null) {
      selectedZoom = null;
      selectedSubtitle = null;
      selectedPart = null;
    }
  }

  function removeBlurAt(i: number) {
    if (editLocked) return;
    blurs = removeBlur(blurs, i);
    selectedBlur = null;
  }

  // ---- Meme effects ----

  /** Asks the server about its effects pack; a newer one than the downloaded one comes by itself. */
  async function loadEffects() {
    try {
      fx = await api.effectsStatus();
    } catch {
      fx = null;
      return;
    }
    if (fx.downloading) fxProgress = 0;
    else if (fx.localHash && fx.server && fx.server.hash !== fx.localHash && !fx.offline) void downloadEffects(true);
  }

  /** Downloads the server's pack (`quiet`: an update in the background, failing silently). */
  async function downloadEffects(quiet = false) {
    if (fxProgress !== null) return;
    fxProgress = 0;
    try {
      const next = await api.downloadEffects();
      if (!closed) fx = next;
    } catch (e) {
      if (!quiet && !closed) toast(errorMessage(e), "error");
    } finally {
      fxProgress = null;
    }
  }

  /** The Effects button: the picker, placing at the playhead. */
  function effectHere() {
    if (editLocked || mediaError) return;
    if (!fx?.localHash) {
      if (fx?.server) void downloadEffects();
      return;
    }
    picking = true;
  }

  function placeEffect(id: string) {
    picking = false;
    if (editLocked) return;
    const next = addEffectAt(effects, id, position, kept);
    if (!next) {
      toast(t("effects.cantPlace"), "error");
      return;
    }
    effects = next;
    let picked = -1;
    next.forEach((e, i) => {
      if (e.effectId === id && e.atMs === Math.round(position)) picked = i;
    });
    selectEffect(picked);
  }

  function selectEffect(i: number | null) {
    selectedEffect = i;
    if (i !== null) {
      selectedZoom = null;
      selectedBlur = null;
      selectedSubtitle = null;
      selectedPart = null;
    }
  }

  function removeEffectAt(i: number) {
    if (editLocked) return;
    effects = removeEffect(effects, i);
    selectedEffect = null;
  }

  /** A freeze or replacement playing in the preview: the clip waits meanwhile. */
  let hold = $state<PlacedEffect | null>(null);
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** How far the freeze or replacement on the playhead has played, for the time readout. */
  let holdMs = $state(0);
  let holdTick: ReturnType<typeof setInterval> | undefined;
  let holdCanvas = $state<HTMLCanvasElement>();
  /** Effects that keep the clip playing, running now (their overlays show). */
  let running = $state<{ fx: PlacedEffect; key: number }[]>([]);
  let runKey = 0;
  /** Effects already played in this run of playback (by index), and where the playhead last was. */
  let fxDone = new Set<number>();
  let fxLast = 0;
  let fxFirst = true;
  /** Effect sounds go through their own gain, so the Effects slider can go up to 200%. */
  let fxAudio: { ctx: AudioContext; gain: GainNode } | null = null;
  let fxSounds: HTMLMediaElement[] = [];

  function fxGain(): { ctx: AudioContext; gain: GainNode } | null {
    if (fxAudio) return fxAudio;
    try {
      const ctx = new AudioContext();
      const gain = ctx.createGain();
      gain.connect(ctx.destination);
      fxAudio = { ctx, gain };
    } catch {
      return null;
    }
    fxAudio.gain.gain.value = effectsVolume / 100;
    return fxAudio;
  }

  $effect(() => {
    const v = effectsVolume / 100;
    if (fxAudio) fxAudio.gain.gain.value = v;
  });

  /** Effect sounds that are playing (stopped on pause or seek). */
  let fxSources: AudioBufferSourceNode[] = [];
  /** Bumped by stopEffects, so a sound still decoding doesn't start after it. */
  let fxGen = 0;
  /** Effect sounds by URL, decoded once. */
  const fxBuffers = new Map<string, Promise<AudioBuffer | null>>();

  /**
   * Decodes an effect's sound the way the audio engine does the clip's: fetched and decoded
   * whole. (A media element connected to Web Audio stays silent in WebKitGTK.)
   */
  function fxBuffer(url: string): Promise<AudioBuffer | null> {
    let b = fxBuffers.get(url);
    if (!b) {
      const g = fxGain();
      b = g
        ? fetch(url)
            .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
            .then((data) => g.ctx.decodeAudioData(data))
            .catch(() => null)
        : Promise.resolve(null);
      fxBuffers.set(url, b);
    }
    return b;
  }

  /** The file an effect's sound comes from: its sound, or a replacement video's own. */
  function soundOf(def: PlacedEffect["def"]): string | null {
    return def.soundUrl ?? (def.clip === "replace" ? def.videoUrl : null);
  }

  /**
   * In the click on Play: starts the effects' audio (WebKit only lets audio start in a click, and
   * the effects begin later, on their own) and gets their sounds ready.
   */
  function wakeEffectsAudio() {
    if (!effects.length) return;
    void fxGain()?.ctx.resume().catch(() => {});
    for (const p of fxPlaying) {
      const url = soundOf(p.def);
      if (url) void fxBuffer(url);
    }
  }

  /** Plays `url` as it is (at most 100%), from `offsetMs`: when it can't be decoded. */
  function playPlain(url: string, offsetMs: number, ms: number) {
    const el = new Audio(url);
    el.volume = Math.min(1, effectsVolume / 100);
    if (offsetMs > 0) el.currentTime = offsetMs / 1000;
    fxSounds.push(el);
    void el.play().catch(() => {});
    setTimeout(() => {
      el.pause();
      fxSounds = fxSounds.filter((s) => s !== el);
    }, ms - offsetMs);
  }

  /** Plays `url` (an effect's sound) through the effects gain, up to `ms` long. */
  function playSound(url: string | null, ms: number) {
    if (!url) return;
    const g = fxGain();
    const gen = fxGen;
    const asked = performance.now();
    void g?.ctx.resume().catch(() => {});
    void fxBuffer(url).then((buffer) => {
      // A sound that took a while to decode starts where it would be by now.
      const late = performance.now() - asked;
      if (gen !== fxGen || closed || late >= ms) return;
      if (!buffer || !g || g.ctx.state !== "running") return playPlain(url, late, ms);
      const source = g.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(g.gain);
      source.onended = () => (fxSources = fxSources.filter((s) => s !== source));
      fxSources.push(source);
      source.start(0, late / 1000, (ms - late) / 1000);
    });
  }

  /** Stops every effect that is playing (pause, seek). */
  function stopEffects() {
    clearTimeout(holdTimer);
    endHoldClock();
    hold = null;
    running = [];
    fxGen++;
    for (const el of fxSounds) el.pause();
    fxSounds = [];
    for (const source of fxSources) {
      try {
        source.stop();
      } catch {
        // Already ended.
      }
    }
    fxSources = [];
  }

  /** Playback starts at `from`: effects there play again; `skip` has just played. */
  function resetEffects(from: number, skip?: number) {
    fxDone = new Set(skip === undefined ? [] : [skip]);
    fxLast = from;
    fxFirst = true;
  }

  /**
   * The playhead moved to `ms` while playing: starts the effects it reached. A freeze or
   * replacement stops the clip there; returns true then.
   */
  function stepEffects(ms: number): boolean {
    if (ms < fxLast) resetEffects(ms);
    const hits = reached(fxPlaying, fxLast, ms, fxFirst, fxDone);
    fxFirst = false;
    fxLast = ms;
    for (const p of hits) {
      if (p.def.clip !== "play") continue;
      fxDone.add(p.index);
      if (p.def.overlayUrl) running = [...running, { fx: p, key: ++runKey }];
      playSound(soundOf(p.def), p.def.durationMs);
      const key = runKey;
      setTimeout(() => (running = running.filter((r) => r.key !== key)), p.def.durationMs);
    }
    const stop = hits.find((p) => p.def.clip !== "play");
    if (!stop) return false;
    fxDone.add(stop.index);
    beginHold(stop);
    return true;
  }

  /** The clip waits on `p`'s frame (or its video plays instead), then plays on. */
  function beginHold(p: PlacedEffect) {
    // Effects already running carry on: in the export they're drawn over the inserted time too.
    pause();
    position = p.atMs;
    hold = p;
    if (p.def.clip === "freeze" && video && holdCanvas && video.videoWidth) {
      const v = video;
      const canvas = holdCanvas;
      const draw = () => {
        if (hold?.index !== p.index || v.seeking) return;
        canvas.width = v.videoWidth;
        canvas.height = v.videoHeight;
        try {
          canvas.getContext("2d")?.drawImage(v, 0, 0);
        } catch {
          // No snapshot: the paused video shows instead.
        }
      };
      draw();
      // The export holds the last frame before the moment. Playback usually runs a frame or two
      // past it before this tick notices, so step back to that frame and draw it again.
      const before = Math.max(0, p.atMs - 1) / 1000;
      if (v.currentTime > before) {
        // WebKitGTK sends `seeked` before it shows the new frame, and when it shows it varies:
        // draw again when it says so and a few times over the next second.
        const redraw = () => {
          draw();
          if ("requestVideoFrameCallback" in v) v.requestVideoFrameCallback(() => draw());
          for (const ms of [100, 250, 500, 1000]) setTimeout(draw, ms);
        };
        v.addEventListener("seeked", redraw, { once: true });
        v.currentTime = before;
      }
    }
    playSound(soundOf(p.def), p.def.durationMs);
    clearTimeout(holdTimer);
    endHoldClock();
    const started = performance.now();
    holdTick = setInterval(() => (holdMs = Math.min(p.def.durationMs, performance.now() - started)), 50);
    holdTimer = setTimeout(() => {
      const at = p.atMs;
      endHoldClock();
      hold = null;
      startPlayback(at, p.index);
    }, p.def.durationMs);
  }

  function endHoldClock() {
    clearInterval(holdTick);
    holdTick = undefined;
    holdMs = 0;
  }

  /** Paused with the playhead on an effect's pin: its first frame shows. */
  const pinShown = $derived(
    !playing && !hold ? (fxPlaying.find((p) => p.def.clip !== "play" && Math.abs(p.atMs - position) < 1) ?? null) : null,
  );

  /** Adds a subtitle at the playhead and opens its text box. */
  function subtitleHere() {
    if (editLocked) return;
    const next = addSubtitleAt(subtitles, position, trim);
    if (!next) {
      toast(t("editor.cantSubtitle"), "error");
      return;
    }
    if (playing) pause();
    closeSubtitleText();
    // Adding it and typing its text is one undo step.
    gestures.start("subtitleText");
    subtitles = next;
    const i = subtitleIndexAt(next, Math.round(position));
    selectedSubtitle = i;
    selectedZoom = null;
    selectedBlur = null;
    selectedPart = null;
    editingSubtitle = i;
  }

  /** Opens subtitle `i`'s text box (one undo step until it closes). */
  function editSubtitle(i: number) {
    if (editLocked || !subtitles[i]) return;
    if (playing) pause();
    closeSubtitleText();
    gestures.start("subtitleText");
    selectedSubtitle = i;
    selectedZoom = null;
    selectedBlur = null;
    selectedPart = null;
    editingSubtitle = i;
    seek(subtitles[i].startMs);
  }

  /** Closes the text box: `text` is stored (blank removes the subtitle), or null leaves it as it was. */
  function closeSubtitleText(text: string | null = null) {
    const i = editingSubtitle;
    if (i === null) return;
    editingSubtitle = null;
    if (subtitles[i]) {
      // Blank text removes the subtitle, so a new one that never got text goes away.
      const before = subtitles.length;
      subtitles = setSubtitleText(subtitles, i, text ?? subtitles[i].text);
      if (subtitles.length < before) selectedSubtitle = null;
    }
    gestures.end("subtitleText");
  }

  /** The open text box, to keep what was typed when something else is clicked. */
  let subtitleInput = $state<HTMLInputElement | null>(null);

  /** Something on the lanes was pressed: the open text box keeps its text and closes first. */
  function onlanedown() {
    if (editingSubtitle !== null) closeSubtitleText(subtitleInput?.value ?? null);
  }

  /** The text box gets focus when it opens, with its text selected. */
  function focusText(el: HTMLInputElement) {
    el.focus();
    el.select();
  }

  function ontextkey(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      closeSubtitleText(e.currentTarget instanceof HTMLInputElement ? e.currentTarget.value : null);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeSubtitleText();
    }
  }

  function removeSubtitleAt(i: number) {
    if (editLocked) return;
    if (editingSubtitle !== null) {
      editingSubtitle = null;
      gestures.end("subtitleText");
    }
    subtitles = removeSubtitle(subtitles, i);
    selectedSubtitle = null;
  }

  /** "Mute part of …": a muted part on `track` from the playhead, picked. */
  function partHere(track: number) {
    if (editLocked) return;
    const next = addPart(audioParts, track, position, trim);
    if (!next) {
      toast(t("editor.cantMute"), "error");
      return;
    }
    audioParts = next.parts;
    selectPart(next.index);
  }

  function selectPart(i: number | null) {
    selectedPart = i;
    if (i !== null) {
      selectedZoom = null;
      selectedBlur = null;
      selectedSubtitle = null;
    }
  }

  function removePartAt(i: number) {
    if (editLocked) return;
    audioParts = removePart(audioParts, i);
    selectedPart = null;
  }

  function cyclePartLevel(i: number) {
    if (editLocked || !audioParts[i]) return;
    audioParts = setPartLevel(audioParts, i, nextLevel(audioParts[i].level));
  }

  function removeZoomAt(i: number) {
    if (editLocked) return;
    zooms = removeZoom(zooms, i);
    selectedZoom = null;
  }

  /** The picked zoom's box was moved or resized on the video. */
  function onzoombox(box: { zoom: number; x: number; y: number }) {
    if (editLocked || selectedZoom === null) return;
    zooms = setZoomBox(zooms, selectedZoom, box);
  }

  /** A zoom's drag (on the lane or the video) is one undo step. */
  function onzoomgesture(active: boolean) {
    if (active) gestures.start("zoom");
    else gestures.end("zoom");
  }

  /** One frame, in ms. */
  const frameMs = $derived(stepMs(data?.fps ?? 0));

  /** Moves the playhead by `ms` (clamped to the clip); playback goes on from there. Not an edit. */
  function stepBy(ms: number) {
    if (!data) return;
    seek(Math.min(duration, Math.max(0, position + ms)));
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.defaultPrevented) return;
    // Text fields and dialogs keep their keys, and a slider focused from the keyboard its arrows;
    // Space plays even on a focused button (its press is prevented, so it isn't clicked).
    const action = editorKeyAction(e, keyTarget(e.target instanceof Element ? e.target : null), uploadOpen || parting !== null);
    if (!action) return;
    // Z, T, B and K add what only the advanced editor shows.
    if (!advanced && ["zoom", "subtitle", "blur", "inputs"].includes(action.kind)) return;
    e.preventDefault();
    if (action.kind === "undo") undo();
    else if (action.kind === "redo") redo();
    else if (action.kind === "step") stepBy(action.direction * (action.second ? 1000 : frameMs));
    else if (action.kind === "split") splitHere();
    else if (action.kind === "zoom") zoomHere();
    else if (action.kind === "subtitle") subtitleHere();
    else if (action.kind === "blur") blurHere();
    else if (action.kind === "inputs") toggleInputs();
    else if (action.kind === "mark") markHere(action.end);
    else if (action.kind === "timelineZoom") zoomTimeline(action.direction);
    else if (action.kind === "delete") {
      if (selectedZoom !== null) removeZoomAt(selectedZoom);
      else if (selectedBlur !== null) removeBlurAt(selectedBlur);
      else if (selectedSubtitle !== null) removeSubtitleAt(selectedSubtitle);
      else if (selectedPart !== null) removePartAt(selectedPart);
      else if (selectedEffect !== null) removeEffectAt(selectedEffect);
    }
    else togglePlay();
  }

  /**
   * The pointer let go: a timeline control it clicked or dragged gives the keyboard back, so Space
   * and the arrows reach the editor again (one focused with Tab keeps its own keys).
   */
  function onpointerup() {
    gestures.end("slider");
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest(".timeline") && focused.matches(RELEASES_FOCUS)) focused.blur();
  }

  /** Writes the edit as it is now; throws when the save is refused (e.g. while uploading). */
  async function writeEdit() {
    const next = edit;
    const nextThumb = savedThumb;
    await api.saveEdit(clip.id, next, nextThumb);
    stored = next;
    storedThumb = nextThumb;
    if (data) {
      data.clip = {
        ...data.clip,
        thumbnailMs: nextThumb,
        trimStartMs: next.trimStartMs,
        trimEndMs: next.trimEndMs,
        gameVolume: next.gameVolume,
        micVolume: next.micVolume,
        voiceVolume: next.voiceVolume,
        masterVolume: next.masterVolume,
        extraVolumes: next.extraVolumes,
        blurVideo: next.blurVideo,
        removedRanges: next.removedRanges,
        zoomRanges: next.zoomRanges,
        blurRanges: next.blurRanges,
        subtitles: next.subtitles,
        inputDisplay: next.inputDisplay,
        effects: next.effects,
        effectsVolume: next.effectsVolume,
        uploadId: null,
        uploadOffset: null,
      };
    }
  }

  /** Opens the quality picker at the quality used last time. */
  function askExport() {
    if (!data || busy || !kept.length) return;
    pause();
    exportChoice = { quality: loadExportQuality() };
  }

  /** The quality is picked: asks where to save, then exports. */
  async function onexport(e: SubmitEvent) {
    e.preventDefault();
    if (!data || !exportChoice) return;
    const quality = exportChoice.quality;
    saveExportQuality(quality);
    exportChoice = null;
    let dest: string | null;
    try {
      dest = await saveDialog({
        title: t("editor.exportTitle"),
        defaultPath: exportFileName(data.clip.title),
        filters: [{ name: t("editor.mp4Video"), extensions: ["mp4"] }],
      });
    } catch (e) {
      toast(errorMessage(e), "error");
      return;
    }
    if (!dest) return;
    if (!/\.mp4$/i.test(dest)) dest += ".mp4";
    exportProgress = 0;
    try {
      await api.exportCopy(clip.id, dest, edit, quality);
      toast(t("editor.exported"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      exportProgress = null;
    }
  }

  /** Opens "Make a GIF" titled like the clip. */
  function askGif() {
    if (!data || busy || !kept.length || gifTooLong) return;
    pause();
    gifDialog = { title: data.clip.title, progress: null, made: null };
  }

  /** Makes the GIF of what's kept and uploads it; the dialog then shows it with its link. */
  async function ongif(e: SubmitEvent) {
    e.preventDefault();
    if (!gifDialog || gifDialog.progress !== null) return;
    gifDialog.progress = 0;
    try {
      const made = await api.makeGif(clip.id, gifDialog.title.trim(), edit);
      if (gifDialog) gifDialog = { ...gifDialog, progress: null, made };
    } catch (e) {
      if (gifDialog) gifDialog.progress = null;
      toast(errorMessage(e), "error");
    }
  }

  async function copyGifLink(url: string) {
    try {
      await api.copyText(url);
      toast(t("common.linkCopied"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  /** Opens "New clip from this part" with a suggested title. */
  function askPart() {
    if (!data || !kept.length) return;
    pause();
    parting = { title: `${data.clip.title} – part ${partsMade + 1}`, making: false };
  }

  /** Makes the new clip from the trim as it is now; the editor stays on this clip. */
  async function makePart(e: SubmitEvent) {
    e.preventDefault();
    if (!parting || parting.making || !parting.title.trim()) return;
    parting.making = true;
    try {
      const made = await api.makePartClip(clip.id, parting.title.trim(), edit, savedThumb);
      partsMade += 1;
      parting = null;
      toast(`“${made.title}” is in My clips`, "success");
    } catch (err) {
      if (parting) parting.making = false;
      toast(errorMessage(err), "error");
    }
  }

  function setGame() {
    tagging = { value: gameName ?? "", games: [] };
    api.listGames().then((games) => tagging && (tagging.games = games)).catch(() => {});
  }

  async function submitGame(e: SubmitEvent) {
    e.preventDefault();
    if (!tagging) return;
    const name = tagging.value.trim() || null;
    try {
      await api.setClipsGame([clip.id], name);
      // The Steam app the backend now gives the clip (steam_app_id_for): the named game's, else
      // the clip's own when it was Unknown, so the icon matches without reloading the clip.
      steamAppId = name === null ? null : (tagging.games.find((g) => g.name === name)?.steamAppId ?? (gameName === null ? steamAppId : null));
      gameName = name;
      tagging = null;
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  }

  /** The clip is uploaded: Link only, Friends or Public, in place (same upload and link). */
  async function setVisibility(visibility: Visibility) {
    moreOpen = false;
    const id = data?.clip.serverClipId;
    if (!id || !data || toVisibility(data.clip.visibility) === visibility) return;
    try {
      await api.updateUpload(id, { visibility });
      if (data) data.clip = { ...data.clip, visibility };
      toast(nextVisibilityToast(visibility), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  /** "Thumbnail from a picture…": the picked file becomes the thumbnail. */
  async function pickThumbImage() {
    moreOpen = false;
    const path = await pickThumbnailImage();
    if (path) await setThumbImage(path);
  }

  /** A picture (or with null, the frame again) as the thumbnail. */
  async function setThumbImage(path: string | null) {
    moreOpen = false;
    const online = !!data?.clip.serverClipId;
    try {
      const failedOnline = await api.setThumbnailImage(clip.id, path);
      thumbImage = path !== null;
      if (failedOnline) toast(t("editor.thumb.onlineFailed", { reason: failedOnline }), "error");
      else if (path && online) toast(t("editor.thumb.bothChanged"), "success");
      else if (path) toast(t("editor.thumb.set"), "success");
      else if (online) toast(t("editor.thumb.frameOnline"), "info");
      else toast(t("editor.thumb.frame"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  function showInFolder() {
    moreOpen = false;
    api.showInFolder(clip.id).catch((e) => toast(errorMessage(e), "error"));
  }

  /** A volume slider is grabbed: its drag is one undo step. */
  function onpointerdown(e: PointerEvent) {
    if ((e.target as Element).closest?.(".editor input[type='range']")) gestures.start("slider");
  }

  function closeMore(e: MouseEvent) {
    if (moreOpen && !(e.target as Element).closest?.(".more")) moreOpen = false;
  }

  async function askDelete() {
    moreOpen = false;
    pause();
    // Uploaded from this editor? The library knows its server copy now; `clip` may not.
    let current = data?.clip ?? clip;
    try {
      current = (await api.listClips({ game: null, sort: "newestFirst" })).find((c) => c.id === clip.id) ?? current;
    } catch {
      // Use what we have.
    }
    removing = current;
  }

  async function confirmDelete(where: RemoveWhere) {
    if (!removing) return;
    const target = removing;
    deleting = true;
    try {
      // This PC first: its entry goes to Recently deleted still linked to the upload, so one
      // Restore brings both back (see Library.svelte).
      await api.deleteClip(target.id, where !== "library");
      if (where === "everywhere" && target.serverClipId) await api.deleteUpload(target.serverClipId);
      toast(where === "library" ? t("library.removedFromLibrary") : t("trash.moved"), "success");
      removing = null;
      deleted = true;
      ondeleted();
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      deleting = false;
    }
  }

  async function onupload() {
    // The upload exports the saved edit, so save first: it uploads the cut the user sees.
    if (await autosave.flush()) {
      pause();
      uploadOpen = true;
    }
  }
</script>

<svelte:window
  {onkeydown}
  onclick={closeMore}
  {onpointerdown}
  {onpointerup}
  onpointercancel={() => gestures.end("slider")}
/>

<section class="editor" bind:this={editorEl} bind:clientHeight={editorHeight}>
  <header class="bar">
    <button class="btn btn-ghost back" onclick={onclose}>
      <Icon name="back" />
      {t("nav.clips")}
    </button>
    <div class="title">
      <h1 title={data?.clip.title ?? clip.title}>{data?.clip.title ?? clip.title}</h1>
      {#if data}
        <button
          class="star"
          class:on={data.clip.favorite}
          onclick={toggleFavorite}
          aria-pressed={data.clip.favorite}
          aria-label={data.clip.favorite ? t("common.unfavorite") : t("common.favorite")}
          title={data.clip.favorite ? t("common.inFavorites") : t("common.favorite")}
        >
          <Icon name={data.clip.favorite ? "starFilled" : "star"} size={18} />
        </button>
        <button class="labels" onclick={() => (labeling = true)} title={t("labels.title")} aria-label={t("labels.title")}>
          {#each clipLabels as label (label.id)}
            <span class="pill" style:--c={labelColor(label.color)}>{label.name}</span>
          {:else}
            <Icon name="label" size={17} />
          {/each}
        </button>
      {/if}
      <button class="game" class:unknown={!gameName} onclick={setGame} title={t("library.setGame")}>
        {#if gameName}<GameIcon name={gameName} {steamAppId} size="1.1rem"><span class="game-dot" style:--hue={hueOf(gameName)}></span></GameIcon>{/if}
        {gameName ?? t("common.unknownGame")}
        <Icon name="chevronDown" size={13} />
      </button>
    </div>
    <div class="actions">
      {#if data}
        {#if !audioReady}
          <span class="save-status" role="status" title={canPlay ? t("editor.audio.meanwhile") : t("editor.audio.playAfter")}>
            <span class="spinner"></span>
            {#if audioLoad?.total && audioLoad.loaded < audioLoad.total}
              {t("editor.audio.loading")} {Math.round((audioLoad.loaded / audioLoad.total) * 100)}% · {formatSize(audioLoad.total)}
            {:else if audioLoad?.total}
              {t("editor.audio.decoding")}
            {:else}
              {t("editor.audio.loading")}{audioCopied > 0 ? ` ${Math.round(audioCopied * 100)}%` : ""}
            {/if}
          </span>
        {/if}
        {#if changed && !kept.length}
          <span class="save-status warn" role="status">{t("editor.notSaved", { reason: nothingKept.toLowerCase() })}</span>
        {:else if editLocked || saveStatus === "waiting"}
          <span class="save-status" role="status">{exporting ? t("editor.lockedExporting") : t("editor.lockedUploading")}</span>
        {:else if saveStatus === "saving"}
          <span class="save-status" role="status"><span class="spinner"></span> {t("common.saving")}</span>
        {:else if saveStatus === "saved"}
          <span class="save-status" role="status">✓ {t("editor.saved")}</span>
        {:else}
          <span class="save-status failed" role="status">
            <Icon name="alert" size={15} /> {t("editor.couldntSave")}
            <button class="btn btn-sm" onclick={() => autosave.flush()}><Icon name="retry" size={14} /> {t("common.retry")}</button>
          </span>
        {/if}
        <button class="btn" onclick={askExport} disabled={busy || !kept.length} title={kept.length ? t("editor.exportCopyTitle") : nothingKept}>
          {#if exporting}
            <span class="spinner"></span> {t("editor.exporting")} {Math.round((exportProgress ?? 0) * 100)}%
          {:else}
            <Icon name="film" size={16} /> {t("editor.export")}
          {/if}
        </button>
        <button
          class="btn"
          onclick={askGif}
          disabled={busy || !kept.length || gifTooLong}
          title={!kept.length ? nothingKept : gifTooLong ? t("editor.gifTooLong") : t("editor.gifTitle")}
        >
          {#if makingGif}
            <span class="spinner"></span> {t("editor.makingGif")} {Math.round((gifDialog?.progress ?? 0) * 100)}%
          {:else}
            <Icon name="gif" size={16} /> {t("editor.gif")}
          {/if}
        </button>
        <button
          class="btn"
          onclick={askPart}
          disabled={mediaError || !kept.length || parting?.making}
          title={kept.length ? t("editor.newClipTitle") : nothingKept}
        >
          <Icon name="scissors" size={16} /> {t("editor.newClip")}
        </button>
        {#if data?.clip.shareUrl && !uploading}
          <button class="btn" onclick={copyLink}><Icon name="link" size={16} /> {t("common.copyLink")}</button>
        {/if}
        <button class="btn btn-primary" onclick={onupload} disabled={busy || !kept.length} title={kept.length ? undefined : nothingKept}>
          {#if uploading}
            <span class="spinner"></span> {t("common.uploading")}
          {:else}
            <Icon name="upload" size={16} /> {data?.clip.shareUrl ? t("editor.reupload") : t("common.upload")}
          {/if}
        </button>
      {/if}
      <div class="more">
        <button
          class="btn btn-ghost btn-icon"
          onclick={() => (moreOpen = !moreOpen)}
          aria-expanded={moreOpen}
          aria-haspopup="menu"
          aria-label={t("common.moreActions")}
          title={t("common.moreActions")}
        >
          <Icon name="more" size={18} />
        </button>
        {#if moreOpen}
          <div class="menu" role="menu" use:menu={{ close: () => (moreOpen = false) }}>
            {#if data?.clip.serverClipId}
              {#each VISIBILITY as v (v.value)}
                <button role="menuitemradio" aria-checked={toVisibility(data.clip.visibility) === v.value} onclick={() => setVisibility(v.value)} disabled={uploading}>
                  <Icon name={v.icon} size={16} />
                  {v.label}{#if toVisibility(data.clip.visibility) === v.value} <Icon name="check" size={14} />{/if}
                </button>
              {/each}
              <hr />
            {/if}
            {#if data && data.clip.kind !== "screenshot"}
              <button role="menuitem" onclick={pickThumbImage} disabled={uploading}>
                <Icon name="image" size={16} /> {thumbImage ? t("editor.thumb.changePicture") : t("editor.thumb.fromPicture")}
              </button>
              {#if thumbImage}
                <button role="menuitem" onclick={() => setThumbImage(null)} disabled={uploading}>
                  <Icon name="film" size={16} /> {t("editor.thumb.useFrame")}
                </button>
              {/if}
            {/if}
            <button role="menuitem" onclick={showInFolder}><Icon name="folder" size={16} /> {t("common.showInFolder")}</button>
            <button
              role="menuitem"
              class="danger"
              onclick={askDelete}
              disabled={uploading || deleting}
              title={uploading ? t("editor.waitForUpload") : undefined}
            >
              <Icon name="trash" size={16} /> {t("common.delete")}
            </button>
          </div>
        {/if}
      </div>
    </div>
  </header>

  {#if loadError}
    <div class="center">
      <Icon name="alert" size={32} />
      <p>{loadError}</p>
      <div class="row">
        <button class="btn" onclick={onclose}>{t("editor.backToClips")}</button>
        <button class="btn btn-primary" onclick={load}><Icon name="retry" size={16} /> {t("common.tryAgain")}</button>
      </div>
    </div>
  {:else if !data}
    <div class="center" role="status">
      <p class="prep-title">{t("editor.preparing")}</p>
      <div class="prep">
        <div class="progress indeterminate"><div></div></div>
        <p class="prep-step">{t("progress.opening")}</p>
      </div>
    </div>
  {:else}
    <div class="preview">
      <div class="rail rail-tools" role="toolbar" aria-orientation="vertical" aria-label={t("editor.tools")}>
        <button
          class="btn tool"
          onclick={splitHere}
          disabled={mediaError || editLocked}
          title={t("editor.splitTitle")}
        >
          <Icon name="scissors" size={19} /><span class="tool-label">{t("editor.split")}</span>
        </button>
        {#if advanced}
        <button
          class="btn tool"
          onclick={zoomHere}
          disabled={mediaError || editLocked}
          title={t("editor.zoomTitle")}
        >
          <Icon name="zoom" size={19} /><span class="tool-label">{t("editor.zoom")}</span>
        </button>
        <button
          class="btn tool"
          onclick={subtitleHere}
          disabled={mediaError || editLocked}
          title={t("editor.subtitleTitle")}
        >
          <Icon name="subtitles" size={19} /><span class="tool-label">{t("editor.subtitle")}</span>
        </button>
        <button
          class="btn tool"
          onclick={blurHere}
          disabled={mediaError || editLocked}
          title={t("editor.blurTitle")}
        >
          <Icon name="eye" size={19} /><span class="tool-label">{t("editor.blur")}</span>
        </button>
        {#if fx?.server || fx?.localHash}
          <button
            class="btn tool"
            onclick={effectHere}
            disabled={mediaError || editLocked || fxProgress !== null}
            title={t("effects.buttonTitle")}
          >
            <Icon name="film" size={19} /><span class="tool-label">{t("effects.button")}</span>
          </button>
        {/if}
        {#if clipInputs}
          <button
            class="btn tool"
            class:on={inputDisplay?.on}
            onclick={toggleInputs}
            disabled={mediaError || editLocked}
            aria-pressed={!!inputDisplay?.on}
            title={t("editor.inputsTitle")}
          >
            <Icon name="keyboard" size={19} /><span class="tool-label">{t("editor.inputs")}</span>
          </button>
        {/if}
        {/if}
        <button
          class="btn btn-ghost tool shortcuts"
          class:on={showHints}
          aria-pressed={showHints}
          title={t("editor.shortcutsTitle")}
          onclick={() => {
            showHints = !showHints;
            saveHints(showHints);
          }}
        >
          <Icon name="info" size={19} /><span class="tool-label">{t("editor.shortcuts")}</span>
        </button>
      </div>
      <div class="stage" bind:clientWidth={stageWidth} bind:clientHeight={stageHeight}>
        {#if videoSize && !mediaError}
          <canvas
            bind:this={glow}
            class="glow"
            width="32"
            height="18"
            aria-hidden="true"
          ></canvas>
        {/if}
        <!-- The picture's own area (no letterbox), so a zoom scales around a point of the picture
             and never spills into the black bars, as in the export. -->
        <div
          class="frame"
          style:left="{videoRect.left}px"
          style:top="{videoRect.top}px"
          style:width="{videoRect.width}px"
          style:height="{videoRect.height}px"
          style:--zoom={view.scale}
          style:--zoom-origin="{view.x * 100}% {view.y * 100}%"
        >
          <!-- svelte-ignore a11y_media_has_caption -->
          <video
            bind:this={video}
            src={data.videoUrl}
            crossorigin="anonymous"
            muted
            playsinline
            preload="auto"
            onseeked={onseeked}
            ontimeupdate={() => paintGlow()}
            onloadeddata={() => paintGlow()}
            onerror={onmediaerror}
            onclick={togglePlay}
            {onloadedmetadata}
            style:filter={pinShown?.def.tint === "sepia" ? [previewBlur, "sepia(1)"].filter(Boolean).join(" ") : previewBlur}
          ></video>
          <canvas bind:this={freeze} class="freeze" class:show={frozen} aria-hidden="true" style:filter={previewBlur}></canvas>
          {#if scrubFrame}
            <img class="scrub" src={scrubFrame} alt="" aria-hidden="true" style:filter={previewBlur} onload={(e) => paintGlow(e.currentTarget as HTMLImageElement)} onerror={onscruberror} />
          {/if}
          <!-- Meme effects, drawn as the export draws them: a held frame (tinted) or the effect's own
               video, and the transparent overlays on top (never zoomed). -->
          <canvas
            bind:this={holdCanvas}
            class="fx-hold"
            class:show={hold?.def.clip === "freeze"}
            aria-hidden="true"
            style:filter={hold?.def.tint === "sepia" ? "sepia(1)" : undefined}
          ></canvas>
          {#if hold?.def.clip === "replace" && hold.def.videoUrl}
            <!-- svelte-ignore a11y_media_has_caption -->
            <video class="fx-replace" src={hold.def.videoUrl} autoplay muted playsinline></video>
          {:else if pinShown?.def.clip === "replace" && pinShown.def.videoUrl}
            <!-- svelte-ignore a11y_media_has_caption -->
            <video class="fx-replace" src={pinShown.def.videoUrl} muted playsinline preload="auto"></video>
          {/if}
          <div class="fx-layer" aria-hidden="true">
            {#if hold?.def.overlayUrl}
              {#key hold.index}
                <video class="fx-overlay" src={hold.def.overlayUrl} crossorigin="anonymous" autoplay muted playsinline></video>
              {/key}
            {:else if pinShown?.def.overlayUrl}
              <video class="fx-overlay" src={pinShown.def.overlayUrl} muted playsinline preload="auto"></video>
            {/if}
            {#each running as r (r.key)}
              <video class="fx-overlay" src={r.fx.def.overlayUrl} crossorigin="anonymous" autoplay muted playsinline></video>
            {/each}
          </div>
          <!-- Drawn like the export (src-tauri/src/subtitles.rs): sized from the picture's height,
               never zoomed or blurred. -->
          {#if shownSubtitle}
            <p
              class="subtitle"
              style:--h="{videoRect.height}px"
              style:--w="{videoRect.width}px"
              style:--size="{subtitleFontPx(videoRect.height)}px"
            >
              {shownSubtitle.text}
            </p>
          {/if}
          {#if editingSubtitle !== null && subtitles[editingSubtitle]}
            <input
              class="subtitle subtitle-input"
              bind:this={subtitleInput}
              style:--h="{videoRect.height}px"
              style:--w="{videoRect.width}px"
              style:--size="{subtitleFontPx(videoRect.height)}px"
              value={subtitles[editingSubtitle].text}
              maxlength={MAX_SUBTITLE_CHARS * 2}
              placeholder={t("editor.subtitlePlaceholder")}
              aria-label={t("editor.subtitleAria")}
              spellcheck="false"
              use:focusText
              onkeydown={ontextkey}
              onblur={(e) => closeSubtitleText(e.currentTarget.value)}
            />
          {/if}
        </div>
        {#if clipInputs && inputDisplay?.on && !mediaError}
          <InputDisplayView
            layout={clipInputs.layout}
            presses={clipInputs.presses}
            display={inputDisplay}
            rect={videoRect}
            positionMs={position}
            editable={!editLocked}
            onmove={moveInputs}
            ongesture={(active) => (active ? gestures.start("inputs") : gestures.end("inputs"))}
          />
        {/if}
        {#if placingZoom && selectedZoom !== null && zooms[selectedZoom] && !editLocked && !mediaError}
          <ZoomBox zoom={zooms[selectedZoom]} rect={videoRect} onchange={onzoombox} ongesture={onzoomgesture} />
        {/if}
        {#if mediaError}
          <div class="media-error">
            <Icon name="alert" size={28} />
            <p>{t("editor.cantPlay")}</p>
            <button class="btn btn-sm" onclick={retryMedia}><Icon name="retry" size={15} /> {t("common.retry")}</button>
          </div>
        {/if}
      </div>
      <div class="rail rail-side">
        <label class="advanced" title={t("editor.advancedTitle")}>
          <input type="checkbox" role="switch" checked={advanced} onchange={toggleAdvanced} />
          <span class="switch" aria-hidden="true"></span>
          {t("editor.advanced")}
        </label>
        <div class="playback">
          <span class="clock">
            <strong>{formatTenths(readoutMs(fxPlaying, position, holdMs))}</strong>
            <span>/ {formatClock(duration + fxAdded)}</span>
          </span>
          <div class="steps">
            <button class="btn btn-ghost btn-icon" onclick={() => stepBy(-frameMs)} aria-label={t("editor.prevFrame")} title={t("editor.prevFrameKey")}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M6 5h2v14H6zM18.2 5.6v12.8a.7.7 0 0 1-1.1.6L9.4 12.6a.7.7 0 0 1 0-1.2l7.7-6.4a.7.7 0 0 1 1.1.6z" />
              </svg>
            </button>
            <button
              class="btn btn-primary btn-icon play"
              onclick={togglePlay}
              disabled={(mediaError || !canPlay) && !playing}
              aria-label={playing || hold ? t("player.pause") : t("player.play")}
              title={!canPlay ? t("editor.audio.loading") : playing ? t("editor.pauseKey") : t("editor.playKey")}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                {#if playing || hold}
                  <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />
                {:else}
                  <path d="M8 5.5v13a.8.8 0 0 0 1.2.7l10.4-6.5a.8.8 0 0 0 0-1.4L9.2 4.8A.8.8 0 0 0 8 5.5z" />
                {/if}
              </svg>
            </button>
            <button class="btn btn-ghost btn-icon" onclick={() => stepBy(frameMs)} aria-label={t("editor.nextFrame")} title={t("editor.nextFrameKey")}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M16 5h2v14h-2zM5.8 5.6v12.8a.7.7 0 0 0 1.1.6l7.7-6.4a.7.7 0 0 0 0-1.2L6.9 5a.7.7 0 0 0-1.1.6z" />
              </svg>
            </button>
          </div>
          <span class="kept">{t("editor.kept")} <strong>{formatClock(keptLength(pieces, trim) + fxAdded)}</strong>{#if fxAdded > 0}<span class="fx-added">{t("effects.added", { s: (fxAdded / 1000).toFixed(1) })}</span>{/if}</span>
        </div>
        <label class="master" title={t("editor.masterTitle")}>
          <Icon name="volume" size={17} />
          <input
            class="range"
            type="range"
            min="0"
            max="100"
            step="1"
            value={masterVolume}
            disabled={editLocked}
            style:--fill="{masterVolume}%"
            aria-label={t("editor.masterVolume")}
            oninput={(e) => {
              if (!editLocked) masterVolume = Number(e.currentTarget.value);
            }}
          />
          <output>{masterVolume === 0 ? t("common.off") : `${masterVolume}%`}</output>
        </label>
      </div>
    </div>

    <!-- The divider: drag it to give the preview or the timeline more room (a focusable window
         splitter: the arrows move it). -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="splitter"
      role="separator"
      aria-orientation="horizontal"
      aria-label={t("editor.resizeTimeline")}
      aria-valuenow={Math.round(timelineShare * 100)}
      aria-valuemin={20}
      aria-valuemax={75}
      title={t("editor.resizeTimelineTitle")}
      tabindex="0"
      onpointerdown={splitDown}
      onpointermove={splitMove}
      onpointerup={splitUp}
      onpointercancel={splitUp}
      onlostpointercapture={splitUp}
      ondblclick={() => {
        timelineShare = DEFAULT_TIMELINE_SHARE;
        saveTimelineShare(timelineShare);
      }}
      onkeydown={splitKey}
    >
      <span></span>
    </div>

    <div class="timeline" style:max-height="{timelineMax}px">
      {#if advanced && clipInputs && inputDisplay?.on}
        <div class="inputs-bar">
          <span class="muted">{t("editor.inputsSize")}</span>
          <div class="segmented" role="group" aria-label={t("editor.inputsSize")}>
            {#each ["s", "m", "l"] as const as size (size)}
              <button
                type="button"
                class:active={inputDisplay.size === size}
                aria-pressed={inputDisplay.size === size}
                disabled={editLocked}
                onclick={() => sizeInputs(size)}>{size.toUpperCase()}</button
              >
            {/each}
          </div>
          <span class="muted">{t("editor.inputsTiming")}</span>
          <button type="button" class="btn btn-sm btn-ghost" disabled={editLocked} onclick={() => nudgeInputs(-1)}>
            {t("editor.inputsEarlier")}
          </button>
          <output class="offset">{t("editor.inputsOffset", { ms: inputDisplay.offsetMs > 0 ? `+${inputDisplay.offsetMs}` : `${inputDisplay.offsetMs}` })}</output>
          <button type="button" class="btn btn-sm btn-ghost" disabled={editLocked} onclick={() => nudgeInputs(1)}>
            {t("editor.inputsLater")}
          </button>
          <small class="muted">{t("editor.inputsDrag")}</small>
        </div>
      {/if}
      {#snippet fxLabel()}
        <span class="name">{t("effects.lane")}</span>
        <label class="fx-volume" title={t("effects.volumeTitle")}>
          <input
            class="range"
            type="range"
            min="0"
            max="200"
            step="1"
            value={effectsVolume}
            disabled={editLocked}
            style:--fill="{effectsVolume / 2}%"
            aria-label={t("effects.volume")}
            onpointerdown={() => gestures.start("slider")}
            oninput={(e) => {
              if (!editLocked) effectsVolume = Number(e.currentTarget.value);
            }}
          />
          <output>{effectsVolume === 0 ? t("common.off") : `${effectsVolume}%`}</output>
        </label>
      {/snippet}
      {#snippet fxLane()}
        <EffectsLane
          view={timelineView}
          {effects}
          pack={fxPack}
          {kept}
          selected={selectedEffect}
          locked={editLocked}
          download={fx && !fx.localHash && fx.server ? { size: packSize(fx.server.size), progress: fxProgress } : null}
          onselect={selectEffect}
          onchange={(next, i) => {
            if (editLocked) return;
            effects = next;
            selectedEffect = i;
          }}
          ongesture={(active) => (active ? gestures.start("effect") : gestures.end("effect"))}
          onremove={removeEffectAt}
          onpick={(ms) => {
            seek(ms);
            effectHere();
          }}
          onseek={seek}
          ondownload={() => void downloadEffects()}
        />
      {/snippet}
      <TrackLanes
        {duration}
        {trim}
        {pieces}
        {position}
        tracks={laneTracks}
        blur={blurVideo}
        locked={editLocked}
        {onvolume}
        {onmute}
        onblur={(b) => {
          if (!editLocked) blurVideo = b;
        }}
        onseek={seek}
        {onscrubstart}
        {onscrubend}
        {zooms}
        {selectedZoom}
        onzoomselect={(i) => {
          selectedZoom = i;
          if (i !== null) {
            selectedBlur = null;
            selectedSubtitle = null;
            selectedPart = null;
          }
        }}
        onzoomchange={(next) => {
          if (!editLocked) zooms = next;
        }}
        {onzoomgesture}
        onzoomremove={removeZoomAt}
        {blurs}
        {selectedBlur}
        onblurselect={selectBlur}
        onblurchange={(next) => {
          if (!editLocked) blurs = next;
        }}
        onblurgesture={(active) => (active ? gestures.start("blur") : gestures.end("blur"))}
        onblurremove={removeBlurAt}
        {subtitles}
        {selectedSubtitle}
        onsubtitleselect={(i) => {
          selectedSubtitle = i;
          if (i !== null) {
            selectedZoom = null;
            selectedBlur = null;
            selectedPart = null;
          }
        }}
        onsubtitlechange={(next) => {
          if (!editLocked) subtitles = next;
        }}
        onsubtitlegesture={(active) => (active ? gestures.start("subtitle") : gestures.end("subtitle"))}
        onsubtitleremove={removeSubtitleAt}
        onsubtitleedit={editSubtitle}
        {onlanedown}
        {audioParts}
        {selectedPart}
        onpartselect={selectPart}
        onpartchange={(next) => {
          if (!editLocked) audioParts = next;
        }}
        onpartgesture={(active) => (active ? gestures.start("part") : gestures.end("part"))}
        onpartremove={removePartAt}
        onpartlevel={cyclePartLevel}
        onpartadd={partHere}
        view={timelineView}
        onview={(v) => (timelineView = v)}
        {advanced}
        onvolumegesture={(active) => (active ? gestures.start("volume") : gestures.end("volume"))}
        effectsLabel={showEffects ? fxLabel : undefined}
        effectsLane={showEffects ? fxLane : undefined}
      >
        {#snippet video()}
          <TrimBar
            {duration}
            bind:start={trim.start}
            bind:end={trim.end}
            bind:thumb
            noThumb={thumbImage}
            bind:pieces
            {position}
            strip={data ? { dir: data.filmstrip.dir, ready: stripFrames } : null}
            onseek={seek}
            {onhandlemove}
            {onscrubstart}
            {onscrubend}
            locked={editLocked}
            view={timelineView}
            onview={(v) => (timelineView = v)}
          />
        {/snippet}
      </TrackLanes>
      {#if showHints}
      <p class="hints">
        <span><kbd>Space</kbd> {t("editor.hint.play")}</span>
        <span><kbd>I</kbd><kbd>O</kbd> {t("editor.hint.trim")}</span>
        <span><kbd>S</kbd> {t("editor.hint.split")}</span>
        {#if advanced}
          <span>{t("editor.hint.volume")}</span>
          <span><kbd>Z</kbd> {t("editor.hint.zoom")}</span>
          <span><kbd>T</kbd> {t("editor.hint.subtitle")}</span>
          <span><kbd>B</kbd> {t("editor.hint.blur")}</span>
          <span><kbd>Shift</kbd>+{t("editor.hint.mute")}</span>
        {/if}
        <span><kbd>←</kbd><kbd>→</kbd> {t("editor.hint.frame")}</span>
        <span><kbd>Shift</kbd>+<kbd>←</kbd><kbd>→</kbd> {t("editor.hint.second")}</span>
        <span><kbd>+</kbd><kbd>−</kbd> {t("editor.hint.or")} <kbd>Ctrl</kbd>+{t("editor.hint.timelineZoom")}</span>
        <span><kbd>Ctrl</kbd>+<kbd>Z</kbd> {t("editor.hint.undo")}</span>
      </p>
      {/if}
    </div>
  {/if}
</section>

{#if uploadOpen && data}
  <UploadDialog clip={data.clip} onclose={() => (uploadOpen = false)} />
{/if}

{#if picking}
  <Modal title={t("effects.pickTitle")} onclose={() => (picking = false)} width="40rem">
    <ul class="fx-picker">
      {#each fx?.effects ?? [] as e (e.id)}
        <li>
          <button type="button" class="fx-pick" onclick={() => placeEffect(e.id)} title={e.name}>
            {#if e.thumbUrl}
              <img src={e.thumbUrl} alt="" loading="lazy" />
            {:else}
              <span class="fx-pick-blank"><Icon name="film" size={22} /></span>
            {/if}
            <span class="fx-pick-name">{e.name}</span>
            <small class="muted">{addedMs(e) > 0 ? `+${(e.durationMs / 1000).toFixed(1)} s` : `${(e.durationMs / 1000).toFixed(1)} s`}</small>
          </button>
        </li>
      {/each}
    </ul>
  </Modal>
{/if}

{#if parting}
  <Modal title={t("editor.part.title")} onclose={() => parting && !parting.making && (parting = null)}>
    <form id="editor-part-form" onsubmit={makePart}>
      <label class="field">
        <span>{t("common.title")}</span>
        <!-- svelte-ignore a11y_autofocus -->
        <input class="input" bind:value={parting.title} maxlength="100" autofocus disabled={parting.making} />
      </label>
    </form>
    <p class="part-info">
      {formatClock(trim.start)} – {formatClock(trim.end)} · {t("editor.part.long", { length: formatTenths(keptLength(pieces, trim)) })}
      {t("editor.part.body", { game: gameName ?? t("editor.part.unknown") })}
    </p>
    {#snippet footer()}
      <button class="btn" onclick={() => (parting = null)} disabled={parting?.making}>{t("common.cancel")}</button>
      <button class="btn btn-primary" type="submit" form="editor-part-form" disabled={parting?.making || !parting?.title.trim()}>
        {#if parting?.making}<span class="spinner"></span> {t("editor.part.making")}{:else}{t("editor.part.make")}{/if}
      </button>
    {/snippet}
  </Modal>
{/if}

{#if exportChoice}
  <Modal title={t("editor.exportTitle")} onclose={() => (exportChoice = null)}>
    <form id="editor-export-form" onsubmit={onexport}>
      <fieldset class="qualities">
        <legend>{t("editor.exportQuality")} <span class="optional">{t("editor.exportQualityNote")}</span></legend>
        {#each EXPORT_QUALITIES as q (q.value)}
          <label class="quality" class:selected={exportChoice.quality === q.value}>
            <input type="radio" name="export-quality" value={q.value} bind:group={exportChoice.quality} />
            <span class="q-text">
              <strong>{q.label}</strong>
              <small>{q.detail}</small>
            </span>
            <span class="ring" aria-hidden="true"></span>
          </label>
        {/each}
      </fieldset>
    </form>
    {#snippet footer()}
      <button class="btn" onclick={() => (exportChoice = null)}>{t("common.cancel")}</button>
      <button class="btn btn-primary" type="submit" form="editor-export-form"><Icon name="film" size={16} /> {t("editor.export")}</button>
    {/snippet}
  </Modal>
{/if}

{#if labeling && data}
  <LabelPicker
    stateOf={(id) => (data?.clip.labels.includes(id) ? "all" : "none")}
    ontoggle={setLabel}
    ondeleted={(id) => data && (data.clip = { ...data.clip, labels: data.clip.labels.filter((l) => l !== id) })}
    onclose={() => (labeling = false)}
  />
{/if}

{#if gifDialog}
  {@const dialog = gifDialog}
  <Modal title={dialog.made ? t("editor.gifReady") : t("editor.gifDialogTitle")} onclose={() => { if (dialog.progress === null) gifDialog = null; }}>
    {#if dialog.made}
      {@const made = dialog.made}
      <div class="gif-made">
        <img src={made.url} alt={made.title} width={made.width} height={made.height} />
        <code class="gif-url">{made.url}</code>
      </div>
    {:else}
      <form id="editor-gif-form" onsubmit={ongif}>
        <label class="field">
          <span>{t("common.title")}</span>
          <!-- svelte-ignore a11y_autofocus -->
          <input class="input" bind:value={dialog.title} maxlength="200" disabled={dialog.progress !== null} autofocus />
        </label>
        <p class="gif-help">{t("editor.gifHelp", { seconds: (keptMs / 1000).toFixed(1) })}</p>
        {#if dialog.progress !== null}
          <div class="gif-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(dialog.progress * 100)}>
            <span style:width="{Math.round(dialog.progress * 100)}%"></span>
          </div>
        {/if}
      </form>
    {/if}
    {#snippet footer()}
      {#if dialog.made}
        {@const url = dialog.made.url}
        <button class="btn" onclick={() => (gifDialog = null)}>{t("common.done")}</button>
        <button class="btn btn-primary" onclick={() => copyGifLink(url)}><Icon name="link" size={16} /> {t("common.copyLink")}</button>
      {:else}
        <button class="btn" onclick={() => (gifDialog = null)} disabled={dialog.progress !== null}>{t("common.cancel")}</button>
        <button class="btn btn-primary" type="submit" form="editor-gif-form" disabled={dialog.progress !== null}>
          {#if dialog.progress !== null}
            <span class="spinner"></span> {t("editor.makingGif")} {Math.round(dialog.progress * 100)}%
          {:else}
            <Icon name="gif" size={16} /> {t("editor.makeGif")}
          {/if}
        </button>
      {/if}
    {/snippet}
  </Modal>
{/if}

{#if tagging}
  <Modal title={t("library.setGame")} onclose={() => (tagging = null)}>
    <form id="editor-game-form" onsubmit={submitGame}>
      <label class="field">
        <span>{t("common.game")}</span>
        <GameInput bind:value={tagging.value} games={tagging.games} placeholder={t("common.unknownGame")} autofocus />
      </label>
    </form>
    {#snippet footer()}
      <button class="btn" onclick={() => (tagging = null)}>{t("common.cancel")}</button>
      <button class="btn btn-primary" type="submit" form="editor-game-form">{t("common.save")}</button>
    {/snippet}
  </Modal>
{/if}

{#if removing}
  <DeleteClipDialog
    local={[{ title: removing.title, fileMissing: removing.fileMissing, uploaded: !!removing.serverClipId }]}
    busy={deleting}
    onconfirm={confirmDelete}
    onclose={() => (removing = null)}
  />
{/if}

<style>
  .editor {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    height: 100%;
    padding: 1.1rem 2rem 1.5rem;
    /* The editor is a tool, not a page: dragging across it must not
       highlight labels and rows. Text fields keep their selection. */
    -webkit-user-select: none;
    user-select: none;
  }

  .editor :global(:is(input, textarea)) {
    -webkit-user-select: text;
    user-select: text;
  }

  .bar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
  }

  .back {
    flex: none;
    padding-left: 0.5rem;
  }

  .title {
    display: flex;
    align-items: baseline;
    gap: 0.85rem;
    min-width: 0;
  }

  h1 {
    overflow: hidden;
    font-size: 1.45rem;
    font-weight: 750;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .game {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 0.45rem;
    padding: 0.2rem 0.45rem 0.2rem 0.55rem;
    border: 1px solid transparent;
    border-radius: 999px;
    background: none;
    color: var(--text-muted);
    font: inherit;
    font-size: 0.9rem;
    cursor: pointer;
    transition:
      border-color 0.15s,
      color 0.15s;
  }

  .game:hover,
  .game:focus-visible {
    border-color: var(--border-strong);
    color: var(--text);
  }

  .unknown {
    font-style: italic;
  }

  .qualities {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    border: 0;
  }

  .qualities legend {
    margin-bottom: 0.5rem;
    font-weight: 600;
  }

  .qualities .optional {
    margin-left: 0.35rem;
    color: var(--text-faint);
    font-size: 0.85rem;
    font-weight: 400;
  }

  .quality {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.8rem;
    padding: 0.7rem 0.9rem;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--bg);
    cursor: pointer;
    transition:
      border-color 0.15s,
      background 0.15s,
      box-shadow 0.15s;
  }

  .quality:hover {
    border-color: var(--border-strong);
  }

  .quality.selected {
    border-color: color-mix(in srgb, var(--accent) 70%, transparent);
    background: var(--accent-softer);
    box-shadow: 0 0 0 3px var(--accent-softer);
  }

  /* The radio is drawn by `.ring`; the real one stays for keyboard and screen readers. */
  .quality input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .quality:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .q-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.1rem;
  }

  .q-text small {
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .ring {
    flex: none;
    width: 1.15rem;
    height: 1.15rem;
    border: 2px solid var(--border-strong);
    border-radius: 50%;
    transition:
      border-color 0.15s,
      box-shadow 0.15s;
  }

  .quality.selected .ring {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 3px var(--bg), inset 0 0 0 10px var(--accent);
  }

  .part-info {
    margin-top: 0.75rem;
    color: var(--text-muted);
    font-size: 0.9rem;
    line-height: 1.45;
  }

  .actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 0.5rem;
    margin-left: auto;
  }

  .save-status {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    margin-right: 0.35rem;
    color: var(--text-muted);
    font-size: 0.85rem;
    white-space: nowrap;
  }

  .save-status .spinner {
    width: 14px;
    height: 14px;
  }

  .save-status.warn {
    color: var(--warning);
  }

  .save-status.failed {
    color: var(--danger-text, var(--danger));
  }

  .more {
    position: relative;
  }

  .star {
    display: inline-flex;
    flex: none;
    align-self: center;
    margin-left: -0.45rem;
    padding: 0.2rem;
    border: none;
    border-radius: 6px;
    background: none;
    color: var(--text-muted);
    cursor: pointer;
    transition: color 0.15s, transform 0.15s;
  }

  .star:hover {
    color: var(--text);
    transform: scale(1.08);
  }

  .star.on {
    color: #ffc53d;
  }

  .labels {
    display: inline-flex;
    flex: none;
    align-self: center;
    gap: 0.25rem;
    max-width: 18rem;
    margin-left: -0.55rem;
    padding: 0.2rem;
    overflow: hidden;
    border: none;
    border-radius: 6px;
    background: none;
    color: var(--text-muted);
    cursor: pointer;
  }

  .labels:hover {
    color: var(--text);
    background: var(--surface-2);
  }

  .pill {
    padding: 0.05rem 0.45rem;
    border: 1px solid color-mix(in srgb, var(--c) 45%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--c) 14%, transparent);
    color: color-mix(in srgb, var(--c) 70%, var(--text));
    font-size: 0.75rem;
    font-weight: 600;
    white-space: nowrap;
  }

  .menu {
    position: absolute;
    top: calc(100% + 0.4rem);
    right: 0;
    z-index: 30;
    display: flex;
    flex-direction: column;
    min-width: 12rem;
    padding: 0.35rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: var(--shadow);
    animation: menu-in 0.15s var(--ease-out);
  }

  @keyframes menu-in {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }

  .menu button {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.5rem 0.6rem;
    border: none;
    border-radius: 8px;
    background: none;
    color: var(--text-muted);
    text-align: left;
    cursor: pointer;
  }

  .menu button:hover:not(:disabled) {
    background: var(--surface-3);
    color: var(--text);
  }

  .menu button:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .menu .danger {
    color: var(--danger-text, var(--danger));
  }

  .menu .danger:hover:not(:disabled) {
    background: var(--danger-soft);
    color: var(--danger-text, var(--danger));
  }

  .prep-title {
    color: var(--text);
    font-weight: 650;
  }

  .prep {
    width: min(320px, 70%);
  }

  .prep-step {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    margin-top: 0.55rem;
    font-size: 0.85rem;
  }

  .center {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.9rem;
    color: var(--text-muted);
    text-align: center;
  }

  .row {
    display: flex;
    gap: 0.5rem;
  }

  /* The preview row: the tools on the left, the picture, the switch and volume on the right. The
     picture is limited by its height, so the rails sit in room it couldn't use anyway. */
  .preview {
    display: flex;
    flex: 1;
    gap: 1rem;
    min-height: 12rem;
    container: preview / size;
  }

  .stage {
    position: relative;
    display: grid;
    flex: 1;
    place-items: center;
    min-width: 0;
    overflow: hidden;
  }

  /* A short preview: the rails scroll rather than push the timeline down. */
  .rail {
    display: flex;
    flex: none;
    flex-direction: column;
    align-items: stretch;
    justify-content: safe center;
    gap: 0.5rem;
    width: 4.75rem;
    min-height: 0;
    overflow-y: auto;
    scrollbar-width: none;
  }

  /* A tool: its icon over a short label. */
  .tool {
    flex-direction: column;
    gap: 0.3rem;
    height: auto;
    padding: 0.6rem 0.1rem 0.5rem;
    font-size: 0.72rem;
    line-height: 1.15;
  }

  .tool-label {
    max-width: 100%;
    /* Room for the tails of letters like "p", which the hidden overflow would cut. */
    margin-bottom: -0.15rem;
    padding-bottom: 0.15rem;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .rail-side {
    align-items: center;
    gap: 1.5rem;
    width: 7.5rem;
  }

  /* The picture itself carries the card look (rounded, outlined, lifted), so the room the
     letterbox would take stays the page's own background. */
  .frame {
    position: absolute;
    overflow: hidden;
    border-radius: var(--radius-lg);
    background: #000;
    box-shadow:
      0 0 0 1px var(--border),
      0 24px 60px -30px color-mix(in srgb, var(--accent) 35%, transparent);
  }

  /* Spread over the whole stage and faded out before its edges, so it never ends in a line. */
  .glow {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    filter: blur(40px) saturate(1.3);
    opacity: 0.4;
    mask-image: radial-gradient(closest-side, #000 45%, transparent);
    -webkit-mask-image: radial-gradient(closest-side, #000 45%, transparent);
    pointer-events: none;
  }
  .frame > :is(video, .freeze, .scrub, .fx-hold) {
    transform: scale(var(--zoom, 1));
    transform-origin: var(--zoom-origin, 50% 50%);
  }
  .freeze,
  .scrub {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    pointer-events: none;
  }
  .freeze {
    visibility: hidden;
  }
  /* The export's fixed style: font size from `subtitleFontPx`, outline 0.35% of the height (at
     least 2 px), 11% from the bottom, 5% side margins. The line box is libass's (ascent + descent,
     1.519 em). The stroke is centred on the outline, so it is drawn twice as wide. */
  .subtitle {
    position: absolute;
    right: calc(var(--w) * 0.05);
    bottom: calc(var(--h) * 0.11);
    left: calc(var(--w) * 0.05);
    margin: 0;
    color: #fff;
    font-family: "Klipt Subtitles", "Klipt Subtitles Emoji", sans-serif;
    font-size: var(--size);
    font-weight: 700;
    line-height: 1.519;
    text-align: center;
    overflow-wrap: anywhere;
    -webkit-text-stroke: calc(max(2px, var(--h) * 0.0035) * 2) #000;
    paint-order: stroke fill;
    pointer-events: none;
  }
  .subtitle-input {
    width: calc(var(--w) * 0.9);
    box-sizing: border-box;
    padding: 0.1em 0.3em;
    border: 1px dashed rgba(255, 255, 255, 0.7);
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.35);
    outline: none;
    pointer-events: auto;
  }
  .subtitle-input::placeholder {
    color: rgba(255, 255, 255, 0.55);
    -webkit-text-stroke: 0;
  }
  .freeze.show {
    visibility: visible;
  }
  video {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    cursor: pointer;
  }

  .media-error {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    max-width: 24rem;
    color: var(--warning);
    text-align: center;
  }

  .media-error p {
    color: var(--text-muted);
  }

  .timeline {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    flex: none;
    min-height: 0;
  }

  /* Only the lanes give way when the timeline is held to its height: they scroll. */
  .timeline > :global(*) {
    flex: none;
  }

  .timeline > :global(.lanes) {
    flex: 0 1 auto;
    min-height: 0;
  }

  /* Between the preview and the timeline; the editor's gap is around it. */
  .splitter {
    display: grid;
    flex: none;
    place-items: center;
    height: 0.6rem;
    margin: -0.8rem 0 -0.4rem;
    border-radius: 4px;
    cursor: ns-resize;
    touch-action: none;
  }

  .splitter span {
    width: 3rem;
    height: 4px;
    border-radius: 999px;
    background: var(--border-strong);
    transition: background 0.15s, width 0.15s;
  }

  .splitter:hover span,
  .splitter:focus-visible span {
    width: 4.5rem;
    background: var(--accent);
  }

  .splitter:focus-visible {
    outline: none;
  }

  /* The Advanced switch, at the top of the right rail. */
  .advanced {
    position: relative;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    color: var(--text-muted);
    font-size: 0.72rem;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
  }

  .advanced:hover {
    color: var(--text);
  }

  .advanced input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .switch {
    position: relative;
    flex: none;
    width: 2.1rem;
    height: 1.2rem;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    background: var(--surface-3);
    transition:
      background 0.2s,
      border-color 0.2s;
  }

  .switch::after {
    content: "";
    position: absolute;
    top: 0.15rem;
    left: 0.15rem;
    width: 0.8rem;
    height: 0.8rem;
    border-radius: 50%;
    background: var(--text-muted);
    transition:
      transform 0.2s var(--ease-out),
      background 0.2s;
  }

  .advanced input:checked + .switch {
    border-color: transparent;
    background: var(--accent);
  }

  .advanced input:checked + .switch::after {
    transform: translateX(0.9rem);
    background: #fff;
  }

  .advanced input:focus-visible + .switch {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  /* Under the tools, apart from them: the switch for the shortcuts list under the timeline. */
  .shortcuts {
    margin-top: 0.75rem;
    color: var(--text-muted);
  }

  /* Playback, in the middle of the right rail: the clock, the buttons, the kept length. */
  .playback {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    text-align: center;
  }

  .steps {
    display: flex;
    align-items: center;
    gap: 0.2rem;
  }

  .steps .btn-icon:not(.play) {
    width: 2rem;
  }

  /* The master volume, standing upright in the right rail: louder is up. */
  .master {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    color: var(--text-muted);
  }

  @container preview (min-height: 22rem) {
    .master .range {
      width: 1.25rem;
      height: 7.5rem;
      writing-mode: vertical-lr;
      direction: rtl;
    }

    .master .range::-webkit-slider-runnable-track {
      width: 6px;
      height: 100%;
      background: linear-gradient(0deg, var(--accent) var(--fill, 0%), var(--surface-3) var(--fill, 0%));
    }

    .master .range::-webkit-slider-thumb {
      margin-top: 0;
      margin-left: -5px;
    }
  }

  .master output {
    font-size: 0.78rem;
    font-variant-numeric: tabular-nums;
  }

  .play {
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 50%;
  }

  /* A lower preview (the default window): tighter rails, so every tool still shows. */
  @container preview (max-height: 32rem) {
    .rail-tools {
      gap: 0.3rem;
    }

    .rail-side {
      gap: 1rem;
    }

    .tool {
      gap: 0.2rem;
      padding-block: 0.35rem 0.3rem;
    }

    .shortcuts {
      margin-top: 0;
    }
  }

  /* A very low one (the smallest window): the tools are icons in two columns (their names stay in
     the tooltips), and the volume lies flat. */
  @container preview (max-height: 21.99rem) {
    .rail-tools {
      display: grid;
      grid-template-columns: 1fr 1fr;
      align-content: safe center;
    }

    .tool {
      padding-block: 0.5rem;
    }

    .tool-label {
      position: absolute;
      width: 1px;
      height: 1px;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    .rail-side {
      gap: 0.6rem;
    }

    .playback,
    .master {
      gap: 0.25rem;
    }

    .master .range {
      width: 6rem;
    }
  }

  .clock,
  .kept {
    color: var(--text-muted);
    font-size: 0.8rem;
    font-variant-numeric: tabular-nums;
  }

  .clock {
    display: flex;
    flex-direction: column;
    line-height: 1.25;
  }

  .clock strong {
    font-size: 1.05rem;
  }

  .clock strong,
  .kept strong {
    color: var(--text);
    font-weight: 650;
  }

  .hints {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.3rem 1.1rem;
    color: var(--text-faint);
    font-size: 0.78rem;
  }

  kbd {
    display: inline-block;
    min-width: 1.4rem;
    margin-right: 0.2rem;
    padding: 0.05rem 0.35rem;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--surface-2);
    color: var(--text-muted);
    font: inherit;
    font-size: 0.74rem;
    text-align: center;
  }

  :is(.tool, .shortcuts).on {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
  }

  /* The input display's size and timing, while it's on. */
  .inputs-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding: 0.25rem 0.75rem 0.5rem;
    font-size: 0.85rem;
  }
  .inputs-bar .offset {
    min-width: 4.5rem;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }

  .gif-help {
    margin: 0.75rem 0 0;
    color: var(--text-muted);
    font-size: 0.88rem;
  }

  .gif-progress {
    height: 6px;
    margin-top: 0.9rem;
    border-radius: 3px;
    background: var(--surface-3);
    overflow: hidden;
  }

  .gif-progress span {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 0.2s;
  }

  .gif-made {
    display: grid;
    justify-items: center;
    gap: 0.4rem;
  }

  .gif-made img {
    max-width: 100%;
    max-height: 300px;
    width: auto;
    height: auto;
    border-radius: var(--radius);
    background: var(--surface-2);
  }

  .gif-url {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-faint);
    font-size: 0.8rem;
  }

  /* Meme effects in the preview. */
  .fx-hold {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    visibility: hidden;
    pointer-events: none;
  }
  .fx-hold.show {
    visibility: visible;
  }
  .fx-replace {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #000;
    pointer-events: none;
  }
  .fx-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .fx-overlay {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: fill;
  }
  .fx-added {
    display: block;
    color: var(--text-muted);
    font-weight: normal;
  }
  .fx-volume {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
  }
  .fx-volume .range {
    flex: 1;
    min-width: 0;
  }
  .fx-volume output {
    min-width: 2.6rem;
    font-size: 0.75rem;
    text-align: right;
  }
  .fx-picker {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr));
    gap: 0.6rem;
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 60vh;
    overflow-y: auto;
  }
  .fx-pick {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    width: 100%;
    padding: 0.4rem;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .fx-pick:hover,
  .fx-pick:focus-visible {
    border-color: var(--accent);
  }
  .fx-pick img,
  .fx-pick-blank {
    display: grid;
    place-items: center;
    width: 100%;
    aspect-ratio: 16 / 9;
    object-fit: cover;
    border-radius: 5px;
    background: #000;
  }
  .fx-pick-name {
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
