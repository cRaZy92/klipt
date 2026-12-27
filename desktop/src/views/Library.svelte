<script lang="ts">
  import GameInput from "../components/GameInput.svelte";
  import { t } from "../lib/i18n.svelte";
  import { untrack } from "svelte";
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import { pickThumbnailImage } from "../lib/thumbnailImage";
  import { checkFolder, importing } from "../lib/imports.svelte";
  import ImportPanel from "../components/ImportPanel.svelte";
  import { api, errorMessage, fileUrl, on, type ClipView, type MyUpload, type Sort, type Visibility } from "../lib/api";
  import { nextVisibilityToast, toVisibility, VISIBILITY } from "../lib/visibility";
  import { bufferLabel, groupByDay, uploadTitle } from "../lib/format";
  import { recordingLabel } from "../lib/elapsed";
  import type { RemoveWhere } from "../lib/removal";
  import { combinable, MAX_COMBINE } from "../lib/combine";
  import { keepShown, selectClick } from "../lib/selection";
  import { isBusy, uploadInTurn, uploads as uploadJobs } from "../lib/uploads.svelte";
  import { WHERE, bulkLabelState, gameCounts, labelsOf, libraryView, matchesPlace, mergeClips, NO_LABELS, type LabelFilter, type MediaKind, type Place } from "../lib/myClips";
  import { labels, loadLabels } from "../lib/labels.svelte";
  import { stickyTop } from "../lib/stickyTop";
  import { eachOf } from "../lib/eachOf";
  import { keepUnchanged } from "../lib/keepUnchanged";
  import { nearEnd, REVEAL_PAGE, takeGroups } from "../lib/reveal";
  import { toast } from "../lib/toasts.svelte";
  import ClipCard from "../components/ClipCard.svelte";
  import ClipPlayer from "../components/ClipPlayer.svelte";
  import CombineDialog from "../components/CombineDialog.svelte";
  import AlbumDialog from "../components/AlbumDialog.svelte";
  import AlbumPicker from "../components/AlbumPicker.svelte";
  import DeleteClipDialog from "../components/DeleteClipDialog.svelte";
  import { mergeTrash } from "../lib/trash";
  import GameFilter from "../components/GameFilter.svelte";
  import LabelFilterRow from "../components/LabelFilter.svelte";
  import LabelPicker from "../components/LabelPicker.svelte";
  import ImageViewer from "../components/ImageViewer.svelte";
  import Icon, { type IconName } from "../components/Icon.svelte";
  import Keys from "../components/Keys.svelte";
  import LazySlot from "../components/LazySlot.svelte";
  import Modal from "../components/Modal.svelte";
  import SearchInput from "../components/SearchInput.svelte";
  import OnlineClipCard from "../components/OnlineClipCard.svelte";
  import UploadDialog from "../components/UploadDialog.svelte";
  import DropLinksDialog from "../components/DropLinksDialog.svelte";
  import { me } from "../lib/me.svelte";

  let {
    active = true,
    hotkey,
    bufferSeconds,
    onedit,
    ontrash,
    cleanupDeletesFavorites = false,
  }: {
    /** This is the screen shown (it's kept alive, hidden, while another one is). */
    active?: boolean;
    /** The save shortcut as the user should press it, e.g. "Alt + `". */
    hotkey: string;
    bufferSeconds: number;
    /** Opens the editor (Task 11); without it cards don't offer Edit. */
    onedit?: (clip: ClipView) => void;
    /** Opens Recently deleted. */
    ontrash?: () => void;
    /** The automatic cleanup is on and may delete favorites (the star's tooltip says so). */
    cleanupDeletesFavorites?: boolean;
  } = $props();

  // My clips = the clips on this PC plus your uploads on the server (myClips.ts merges them).
  // Back from the editor (or another tab): start from what was shown, then refresh it.
  // Raw (not deeply reactive): every field of a thousand clips tracked one by one made each
  // filter, sort and reload slow. They're only ever replaced, never changed in place.
  let local = $state.raw<ClipView[]>([]);
  /** Your uploads; null when logged out (or not loaded yet). */
  let uploads = $state.raw<MyUpload[] | null>(null);
  let uploadsError = $state<string | null>(null);
  let place = $state<Place>("all");
  /** The drop links dialog is open. */
  let showDrops = $state(false);
  let game = $state<string | null>(null);
  let sort = $state<Sort>("newestFirst");
  let search = $state("");
  let media = $state<MediaKind>("all");
  /** The screenshot shown full size. */
  let viewing = $state<ClipView | null>(null);
  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  let now = $state(Date.now());

  let uploading = $state<ClipView | null>(null);
  let renaming = $state<{ kind: "local" | "online"; id: string; value: string } | null>(null);
  /** Setting the game of one clip or several. */
  let tagging = $state<{ clips: ClipView[]; value: string; skipped: number } | null>(null);
  /** Deleting one clip or several: from the library only, also the files on this PC, or also the uploads. */
  let removing = $state<{
    local: { clip: ClipView; served: MyUpload | null }[];
    online: MyUpload[];
  } | null>(null);
  let deleting = $state(false);
  let bulkUpload = $state<{ clips: ClipView[]; visibility: Visibility; albums: string[] } | null>(null);
  /** Joining the selected clips into one new clip. */
  let combining = $state<ClipView[] | null>(null);
  /** "Add to album": the server clips going in, and how many picked ones aren't uploaded. */
  let albuming = $state<{ ids: string[]; skipped: number } | null>(null);
  /** The Labels row's filter. */
  let labelFilter = $state<LabelFilter>(NO_LABELS);
  /** The clips (keys) the label picker is open for. */
  let labeling = $state.raw<ReadonlySet<string> | null>(null);
  /** Cards picked for a bulk action, by `MyClip.key`; `anchor` is the last one clicked (for Shift). */
  let selected = $state<Set<string>>(new Set());
  let anchor: string | null = null;
  let deletingOnline = $state<MyUpload | null>(null);
  /** The upload playing, and the clip on this PC it was opened from (its star is the local one). */
  let playing = $state<{ upload: MyUpload; localId: string | null } | null>(null);
  const playingLocal = $derived(playing?.localId ? (local.find((c) => c.id === playing!.localId) ?? null) : null);
  const playingUpload = $derived(playing ? (uploads?.find((u) => u.id === playing!.upload.id) ?? playing.upload) : null);
  let downloading = $state<Set<string>>(new Set());
  let saving = $state(false);
  /** When the running full recording started (Unix ms), or null. */
  let recordingSince = $state<number | null>(null);
  /** The running recording's file size so far, once known. */
  let recordingBytes = $state<number | null>(null);
  /** Debounces the Record button between a press and the recorder's answer. */
  let recordPending = $state(false);
  let recordClock = $state(Date.now());
  /** Bumped when a clip's thumbnail file is made again, so its picture reloads. */
  let thumbVersion = $state<Record<string, number>>({});

  const items = $derived(mergeClips(local, uploads ?? []));
  /** A local clip's uploaded copy, by server id: its card plays that copy and shows its compression. */
  const uploadById = $derived(new Map((uploads ?? []).map((u) => [u.id, u])));
  /** Ids of your labels: a clip's other ids (a label deleted meanwhile) don't count. */
  const knownLabels = $derived(labels.list.map((l) => l.id));
  /** The cards, the game chips and the Labels row's counts, filtered in one go (myClips.ts). */
  const view = $derived(libraryView(items, place, game, sort, search, media, labelFilter, knownLabels));
  /** The game chips: their counts follow every other filter (myClips.ts). */
  const games = $derived(view.games);
  /** The "All games" chip's count: what would show with no game picked, every other filter applied. */
  const allGamesCount = $derived(view.allGamesCount);
  /** Every game with a clip in this place: the "Set game" suggestions, and whether the game filter still has anything. */
  const placeGames = $derived(gameCounts(items.filter((i) => matchesPlace(i, place))));
  const visible = $derived(view.visible);
  /** The Labels row's counts follow every other filter. */
  const labelTally = $derived(view.labelTally);
  const labelFiltered = $derived(labelFilter.only.length > 0 || labelFilter.hide.length > 0 || labelFilter.none);
  $effect(() => {
    // A deleted label leaves the filter too (else it would hide everything, unseen).
    const known = knownLabels;
    const f = untrack(() => labelFilter);
    if (f.only.some((id) => !known.includes(id)) || f.hide.some((id) => !known.includes(id))) {
      labelFilter = { ...f, only: f.only.filter((id) => known.includes(id)), hide: f.hide.filter((id) => known.includes(id)) };
    }
  });
  $effect(() => {
    void loadLabels();
  });
  const groups = $derived(groupByDay(visible, (i) => i.at, now));
  /** The cards in the order they're shown, for Shift+click runs and "Select all". */
  const order = $derived(groups.flatMap((g) => g.items.map((i) => i.key)));
  /** How many cards are drawn; more as you scroll near the end (reveal.ts). */
  let revealed = $state(REVEAL_PAGE);
  const shownGroups = $derived(takeGroups(groups, revealed));
  $effect(() => {
    // Another filter or sort: start again from the top's first page.
    void [place, game, sort, search, media, labelFilter];
    revealed = REVEAL_PAGE;
  });
  const picked = $derived.by(() => {
    const chosen = visible.filter((i) => selected.has(i.key));
    return {
      local: chosen.flatMap((i) =>
        i.kind === "local" ? [{ clip: i.clip, served: (i.clip.serverClipId && uploadById.get(i.clip.serverClipId)) || null }] : [],
      ),
      online: chosen.flatMap((i) => (i.kind === "online" ? [i.upload] : [])),
    };
  });
  /** Selected clips that can be uploaded now: on this PC, not uploaded, not already uploading. */
  const uploadable = $derived(
    picked.local.map((p) => p.clip).filter((c) => !c.fileMissing && !c.shareUrl && !isBusy(uploadJobs[c.id])),
  );
  /** Selected clips that can be joined into one: clips (not screenshots) on this PC, oldest first. */
  const joinable = $derived(combinable(picked.local.map((p) => p.clip)));
  /** The selected clips that are on the server (an album holds those), each once. */
  const albumable = $derived([
    ...new Set([...picked.local.flatMap((p) => (p.clip.serverClipId ? [p.clip.serverClipId] : [])), ...picked.online.map((u) => u.id)]),
  ]);
  const allStarred = $derived(
    picked.local.every((p) => p.clip.favorite) && picked.online.every((u) => u.favorite !== false),
  );

  $effect(() => {
    // Filtered out or deleted: no longer selected (actions only touch what you can see).
    const kept = keepShown(selected, order);
    if (kept !== selected) selected = kept;
  });

  function toggleSelect(key: string, e: MouseEvent) {
    selected = selectClick(selected, order, key, anchor, e.shiftKey);
    anchor = key;
  }

  function clearSelection() {
    selected = new Set();
    anchor = null;
  }

  /** Puts every filter back to showing everything (sort stays). */
  function clearFilters() {
    place = "all";
    game = null;
    search = "";
    media = "all";
    labelFilter = NO_LABELS;
  }

  const dialogOpen = $derived(
    !!(uploading || playing || viewing || renaming || tagging || removing || deletingOnline || bulkUpload || combining || albuming || labeling),
  );

  let searchInput = $state<HTMLInputElement>();

  function onkeydown(e: KeyboardEvent) {
    if (!active || dialogOpen) return;
    const typing = (e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable]");
    if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      searchInput?.focus();
      searchInput?.select();
    } else if (e.key === "Escape" && selected.size > 0) {
      clearSelection();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && !typing) {
      e.preventDefault();
      selected = new Set(order);
    }
  }

  $effect(() => {
    // A filter for a game with no clips left (in this place) would show nothing forever.
    if (game !== null && !placeGames.some((g) => g.name === game)) game = null;
  });

  // Shown (again): refresh both lists quietly, keeping what's on screen meanwhile. The editor
  // may have changed a clip while this screen was hidden.
  $effect(() => {
    if (active) untrack(load);
  });

  // Hidden: stop anything playing.
  $effect(() => {
    if (!active) {
      playing = null;
      viewing = null;
    }
  });

  // Bumped to drop answers from older requests.
  let localRequest = 0;
  let uploadsRequest = 0;
  /** The clips on this PC are being listed right now. */
  let localLoading = false;

  async function loadLocal() {
    const mine = ++localRequest;
    localLoading = true;
    try {
      const list = await api.listClips({ game: null, sort: "newestFirst" });
      if (mine !== localRequest) return;
      local = keepUnchanged(local, list, (c) => c.id);
      loadError = null;
    } catch (e) {
      if (mine === localRequest) loadError = errorMessage(e);
    } finally {
      if (mine === localRequest) {
        loaded = true;
        localLoading = false;
      }
    }
  }

  /** A clip that was just made goes on top. A list asked for before that doesn't have it: ask again. */
  function showNew(clip: ClipView) {
    local = [clip, ...local.filter((c) => c.id !== clip.id)];
    if (localLoading) void loadLocal();
  }

  async function loadUploads() {
    const mine = ++uploadsRequest;
    try {
      const list = await api.myUploads();
      if (mine !== uploadsRequest) return;
      uploads = list && keepUnchanged(uploads, list, (u) => u.id);
      uploadsError = null;
      // Listing the uploads synced the labels too.
      if (list) void loadLabels();
      // Edits and deletes made elsewhere that it copied into clips on this PC arrive as
      // `local-clips-synced`.
    } catch (e) {
      if (mine === uploadsRequest) uploadsError = errorMessage(e);
    }
  }

  function load() {
    void loadLocal();
    void loadUploads();
    void loadTrashCount();
  }

  /** How many rows Recently deleted has (the header button shows it, and hides at 0). */
  let trashCount = $state(0);
  async function loadTrashCount() {
    try {
      const [pc, online] = await Promise.all([api.localTrash(), api.serverTrash().catch(() => null)]);
      trashCount = mergeTrash(pc, online ?? []).length;
    } catch {
      // Not worth a message: the button just doesn't show.
    }
  }

  $effect(() => {
    const timer = setInterval(() => (now = Date.now()), 30_000);
    const stops = [
      on("clip-saved", (clip) => {
        now = Date.now();
        showNew(clip);
      }),
      on("clip-imported", showNew),
      on("upload-done", load),
      on("clips-moved", load),
      on("local-clips-synced", () => void loadLocal()),
      on("clips-redated", load),
      on("thumbnail-changed", ({ id }) => (thumbVersion = { ...thumbVersion, [id]: Date.now() })),
      on("clips-cleaned", ({ deleted }) => {
        void loadLocal();
        toast(t("library.cleanedUp", { count: deleted }), "info");
      }),
    ];
    return () => {
      clearInterval(timer);
      stops.forEach((stop) => stop());
    };
  });

  // Klipt starts with the PC, often before the network is up: while loading the uploads fails,
  // keep trying (sooner when the connection comes back) so the error clears on its own.
  $effect(() => {
    if (!uploadsError) return;
    let delay = 5_000;
    let timer: ReturnType<typeof setTimeout>;
    const retry = () => {
      timer = setTimeout(() => {
        void loadUploads();
        delay = Math.min(delay * 2, 120_000);
        retry();
      }, delay);
    };
    retry();
    const online = () => void loadUploads();
    window.addEventListener("online", online);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", online);
    };
  });

  // While the server compresses one of your uploads or prepares its link, check back so its
  // "Queued" / "Processing" pill goes away and its Copy link turns on once it's done.
  $effect(() => {
    if (!uploads?.some((u) => u.processing === "queued" || u.processing === "running" || u.shareReady === false)) return;
    const timer = setInterval(() => void loadUploads(), 15_000);
    return () => clearInterval(timer);
  });

  async function act(action: () => Promise<unknown>, success?: string) {
    try {
      await action();
      if (success) toast(success, "success");
      return true;
    } catch (e) {
      toast(errorMessage(e), "error");
      return false;
    }
  }

  let recordPendingTimer: ReturnType<typeof setTimeout> | undefined;

  function setRecordPending(pending: boolean) {
    clearTimeout(recordPendingTimer);
    recordPending = pending;
    // The recorder answers with `full-recording-started` / `-stopped` or `recorder-error`; it may
    // first wait a few seconds for the recorder to get ready, and a second press then would cancel.
    if (pending) recordPendingTimer = setTimeout(() => (recordPending = false), 20_000);
  }

  async function toggleRecording() {
    setRecordPending(true);
    if (!(await act(() => api.toggleFullRecording()))) setRecordPending(false);
  }

  $effect(() => {
    // A window opened mid-recording shows the running timer.
    let answered = false;
    void api
      .getFullRecording()
      .then((since) => {
        // An event that arrived meanwhile is newer than this answer.
        if (!answered) recordingSince = since;
      })
      .catch(() => {});
    const stops = [
      on("full-recording-started", ({ startedAtMs }) => {
        answered = true;
        recordingSince = startedAtMs;
        recordingBytes = null;
        setRecordPending(false);
      }),
      on("full-recording-status", ({ sizeBytes }) => (recordingBytes = sizeBytes)),
      on("full-recording-stopped", () => {
        answered = true;
        recordingSince = null;
        recordingBytes = null;
        setRecordPending(false);
      }),
      on("recorder-error", () => setRecordPending(false)),
    ];
    return () => {
      clearTimeout(recordPendingTimer);
      stops.forEach((stop) => stop());
    };
  });

  $effect(() => {
    if (recordingSince === null) return;
    recordClock = Date.now();
    const timer = setInterval(() => (recordClock = Date.now()), 1000);
    return () => clearInterval(timer);
  });

  async function saveNow() {
    saving = true;
    await act(() => api.saveClipNow());
    // The clip arrives through `clip-saved`; this only debounces the button.
    setTimeout(() => (saving = false), 1500);
  }

  /** Shows server clips as starred or not in the uploads list. */
  function markUploads(ids: Set<string>, favorite: boolean) {
    if (uploads && ids.size > 0) uploads = uploads.map((u) => (ids.has(u.id) ? { ...u, favorite } : u));
  }

  /** Clips on this PC: starred locally (the cleanup keeps them) and, once uploaded, on the server too. */
  async function setFavorite(clips: ClipView[], favorite: boolean) {
    if (clips.length === 0) return;
    const ids = new Set(clips.map((c) => c.id));
    // Shown at once; put back if the library refuses.
    local = local.map((c) => (ids.has(c.id) ? { ...c, favorite } : c));
    markUploads(new Set(clips.flatMap((c) => c.serverClipId ?? [])), favorite);
    // The library sends the stars to the server copies itself (and again later if it's offline).
    const ok = await act(() => api.setClipsFavorite([...ids], favorite));
    if (!ok) load();
  }
  const toggleFavorite = (clip: ClipView) => setFavorite([clip], !clip.favorite);

  /** Uploads with no copy on this PC: starred on the server. */
  async function setOnlineFavorite(clips: MyUpload[], favorite: boolean) {
    if (clips.length === 0) return;
    markUploads(new Set(clips.map((u) => u.id)), favorite);
    const { failed, error } = await eachOf(clips, (u) => api.setServerFavorite(u.id, favorite));
    if (failed.length === 0) return;
    markUploads(new Set(failed.map((u) => u.id)), !favorite);
    toast(errorMessage(error), "error");
  }
  const toggleOnlineFavorite = (upload: MyUpload) => setOnlineFavorite([upload], !upload.favorite);

  /** The clips the label picker is for, as they are now. */
  const labelingItems = $derived.by(() => {
    const keys = labeling;
    return keys ? items.filter((i) => keys.has(i.key)) : [];
  });

  /** Puts label `id` on every clip in the picker, or takes it off (shown at once; reloaded if refused). */
  async function setLabel(id: string, on: boolean) {
    const order = labels.list.map((l) => l.id);
    // What each clip that changes gets, by its id: clips on this PC, and uploads without one.
    const here = new Map<string, string[]>();
    const online = new Map<string, string[]>();
    for (const item of labelingItems) {
      const now = labelsOf(item);
      if (now.includes(id) === on) continue;
      const wanted = order.filter((l) => (l === id ? on : now.includes(l)));
      if (item.kind === "local") here.set(item.clip.id, wanted);
      else online.set(item.upload.id, wanted);
    }
    const relabel = <T extends { id: string }>(list: T[], changed: Map<string, string[]>) =>
      changed.size === 0 ? list : list.map((c) => (changed.has(c.id) ? { ...c, labels: changed.get(c.id)! } : c));
    local = relabel(local, here);
    if (uploads) uploads = relabel(uploads, online);
    const [saved, sent] = await Promise.all([
      here.size === 0 || act(() => api.setClipsLabels(Object.fromEntries(here))),
      eachOf([...online], ([uploadId, wanted]) => api.setUploadLabels(uploadId, wanted)),
    ]);
    if (sent.failed.length > 0) toast(errorMessage(sent.error), "error");
    if (!saved || sent.failed.length > 0) load();
  }

  /** A label was deleted: it's off every clip (the core did it for clips on this PC and the server will for uploads). */
  function labelDeleted(id: string) {
    local = local.map((c) => (c.labels.includes(id) ? { ...c, labels: c.labels.filter((l) => l !== id) } : c));
    if (uploads) uploads = uploads.map((u) => (u.labels?.includes(id) ? { ...u, labels: u.labels.filter((l) => l !== id) } : u));
  }

  /** Stars every selected clip, or unstars them when they all are starred already. */
  async function starSelected() {
    const favorite = !allStarred;
    await Promise.all([
      setFavorite(picked.local.map((p) => p.clip).filter((c) => c.favorite !== favorite), favorite),
      setOnlineFavorite(picked.online.filter((u) => u.favorite !== undefined && u.favorite !== favorite), favorite),
    ]);
  }

  async function startBulkUpload() {
    if (!bulkUpload) return;
    const { clips, visibility, albums } = bulkUpload;
    bulkUpload = null;
    clearSelection();
    // The core announces them when the last one ends ("3 clips uploaded").
    await uploadInTurn(
      clips.map((c) => ({ id: c.id, title: uploadTitle(c) })),
      visibility,
      albums,
    );
  }

  /** A combine finished: show the new clip, and open its upload when that was asked for. */
  function combined(clip: ClipView, upload: boolean) {
    showNew(clip);
    // Hidden while it ran: the selection may be a new one by now.
    if (combining) clearSelection();
    combining = null;
    if (upload) uploading = clip;
    else toast(t("library.combinedInto", { title: clip.title }), "success");
  }

  /** Picks a folder (ShadowPlay, OBS, Medal…) and imports the clips in it. */
  async function importClips() {
    const folder = await openDialog({ directory: true, title: t("library.importPick") });
    if (typeof folder === "string") await checkFolder(folder);
  }

  async function copyLink(clip: ClipView) {
    await act(() => api.copyShareLink(clip.id), t("common.linkCopied"));
  }

  /** Puts the server's answer in place of the upload it updates. */
  function replaceUpload(updated: MyUpload) {
    if (uploads) uploads = uploads.map((u) => (u.id === updated.id ? updated : u));
  }

  async function submitRename(e: SubmitEvent) {
    e.preventDefault();
    if (!renaming || !renaming.value.trim()) return;
    const { kind, id, value } = renaming;
    const done =
      kind === "local"
        ? await act(() => api.renameClip(id, value))
        : await act(async () => replaceUpload(await api.updateUpload(id, { title: value })));
    if (done) {
      renaming = null;
      if (kind === "local") void loadLocal();
    }
  }

  async function submitGame(e: SubmitEvent) {
    e.preventDefault();
    if (!tagging) return;
    const name = tagging.value.trim() || null;
    const ids = tagging.clips.map((c) => c.id);
    if (await act(() => api.setClipsGame(ids, name))) tagging = null;
    void loadLocal();
  }

  async function confirmRemove(where: RemoveWhere) {
    if (!removing) return;
    const { local: clips, online } = removing;
    deleting = true;
    const total = clips.length + online.length;
    let failed = 0;
    let firstError = "";
    const attempt = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (e) {
        failed++;
        firstError ||= errorMessage(e);
      }
    };
    for (const { clip, served } of clips) {
      await attempt(async () => {
        // This PC first: its entry goes to Recently deleted still linked to the upload, so one
        // Restore brings both back (deleting the upload only unlinks clips still in My clips).
        // A clip whose file is gone goes there too, as an entry only.
        await api.deleteClip(clip.id, where !== "library");
        if (where === "everywhere" && served) await api.deleteUpload(served.id);
      });
    }
    if (where === "everywhere") for (const upload of online) await attempt(() => api.deleteUpload(upload.id));
    const done = where === "everywhere" ? total : clips.length;
    if (failed === 0) {
      if (where === "library") toast(total === 1 ? t("library.removedFromLibrary") : t("library.removedMany", { count: done }), "success");
      else
        toast(total === 1 ? t("trash.moved") : t("trash.movedMany", { count: done }), "success", {
          label: t("common.view"),
          run: () => ontrash?.(),
        });
      removing = null;
      clearSelection();
    } else {
      toast(total === 1 ? firstError : t("library.someNotDeleted", { failed, done, reason: firstError }), "error");
      removing = null;
    }
    deleting = false;
    load();
  }

  /** Opens the delete dialog for these clips. */
  function askRemove(local: { clip: ClipView; served: MyUpload | null }[], online: MyUpload[]) {
    removing = { local, online };
  }




  async function setVisibility(upload: MyUpload, visibility: Visibility) {
    if (upload.visibility === visibility) return;
    await act(async () => replaceUpload(await api.updateUpload(upload.id, { visibility })), nextVisibilityToast(visibility));
  }

  /** "Change thumbnail…" on an online clip: a picture you pick becomes its thumbnail. */
  async function changeThumbnail(upload: MyUpload) {
    const path = await pickThumbnailImage();
    if (path) await act(async () => replaceUpload(await api.setUploadThumbnail(upload, path)), t("library.thumbnailChanged"));
  }

  /** An uploaded clip on this PC: Link only, Friends or Public, same upload and link. */
  async function setLocalVisibility(clip: ClipView, visibility: Visibility) {
    const id = clip.serverClipId;
    if (!id || toVisibility(clip.visibility) === visibility) return;
    await act(async () => {
      replaceUpload(await api.updateUpload(id, { visibility }));
      // The server's answer is copied into the clip on this PC: show it.
      await loadLocal();
    }, nextVisibilityToast(visibility));
  }

  async function download(upload: MyUpload) {
    downloading = new Set(downloading).add(upload.id);
    if (await act(() => api.downloadUpload(upload.id), t("library.downloaded"))) await loadLocal();
    const rest = new Set(downloading);
    rest.delete(upload.id);
    downloading = rest;
  }

  async function confirmDeleteOnline() {
    if (!deletingOnline) return;
    const { id } = deletingOnline;
    if (await act(() => api.deleteUpload(id), t("library.deletedFromServer"))) {
      deletingOnline = null;
      if (uploads) uploads = uploads.filter((u) => u.id !== id);
      void loadLocal();
      void loadTrashCount();
    }
  }

  const PLACES = $derived<{ value: Place; label: string; icon?: IconName }[]>([
    { value: "all", label: t("library.place.all") },
    { value: "localOnly", ...WHERE.localOnly },
    { value: "both", ...WHERE.both },
    { value: "online", ...WHERE.online },
    { value: "favorites", label: t("library.place.favorites"), icon: "star" },
  ]);

  const MEDIA = $derived<{ value: MediaKind; label: string }[]>([
    { value: "all", label: t("library.media.all") },
    { value: "clip", label: t("library.media.clips") },
    { value: "screenshot", label: t("library.media.screenshots") },
  ]);
</script>

<section class="page">
  <div class="page-top" use:stickyTop>
    <header class="page-head">
      <div>
        <h1>{t("library.title")}</h1>
        {#if hotkey}
          <p class="subtitle flow">{t("library.subtitleBefore")} <Keys shortcut={hotkey} /> {t("library.subtitleAfter", { length: bufferLabel(bufferSeconds) })}</p>
        {/if}
      </div>
      <div class="page-tools">
        <button
          class="btn btn-ghost"
          onclick={() => (sort = sort === "newestFirst" ? "oldestFirst" : "newestFirst")}
          title={t("library.changeOrder")}
        >
          <Icon name="sort" size={16} />
          {sort === "newestFirst" ? t("library.newestFirst") : t("library.oldestFirst")}
        </button>
        <button
          class="btn btn-ghost"
          onclick={importClips}
          disabled={importing.phase !== "idle"}
          title={t("library.importTitle")}
        >
          <Icon name="folder" size={16} /> {t("library.import")}
        </button>
        {#if trashCount > 0 && ontrash}
          <button class="btn btn-ghost" onclick={ontrash} title={t("trash.title")}>
            <Icon name="trash" size={16} /> {t("trash.button", { count: trashCount })}
          </button>
        {/if}
        {#if me.username}
          <button class="btn btn-ghost" onclick={() => (showDrops = true)} title={t("drops.buttonTitle")}>
            <Icon name="link" size={16} /> {t("drops.button")}
          </button>
        {/if}
        <button class="btn" onclick={() => act(() => api.takeScreenshot())} title={t("library.screenshotTitle")}>
          <Icon name="image" size={16} /> {t("library.screenshot")}
        </button>
        <button
          class="btn"
          class:btn-rec={recordingSince === null}
          class:recording={recordingSince !== null}
          onclick={toggleRecording}
          disabled={recordPending}
          title={recordingSince === null
            ? t("library.recordTitle")
            : t("library.stopTitle")}
        >
          {#if recordingSince !== null}
            <span class="stop-square"></span> {t("library.stop")} · {recordingLabel(recordClock - recordingSince, recordingBytes)}
          {:else}
            <Icon name="record" size={16} /> {t("library.record")}
          {/if}
        </button>
        <button class="btn btn-rec" onclick={saveNow} disabled={saving}>
          <span class="rec-dot"></span> {t("library.saveNow")}
        </button>
      </div>
    </header>

    <div class="filters">
      <div class="segmented" role="group" aria-label={t("library.showClips")}>
        {#each PLACES as p (p.value)}
          <button class:active={place === p.value} aria-pressed={place === p.value} onclick={() => (place = p.value)}>
            {#if p.icon}<Icon name={p.icon} size={15} />{/if}
            {p.label}
          </button>
        {/each}
      </div>
      <div class="segmented" role="group" aria-label={t("library.clipsOrScreenshots")}>
        {#each MEDIA as m (m.value)}
          <button class:active={media === m.value} aria-pressed={media === m.value} onclick={() => (media = m.value)}>
            {m.label}
          </button>
        {/each}
      </div>
      <SearchInput bind:value={search} bind:input={searchInput} shortcut="/" placeholder={t("library.searchPlaceholder")} label={t("library.searchLabel")} />
      {#if uploadsError}
        <p class="uploads-error">
          <Icon name="alert" size={15} /> {t("library.uploadsFailed")}
          <button class="link" onclick={loadUploads}>{t("common.tryAgain")}</button>
        </p>
      {/if}
    </div>

    {#if games.length > 0}
      <GameFilter {games} allCount={allGamesCount} selected={game} onselect={(g) => (game = g)} />
    {/if}
    {#if labels.list.length > 0}
      <LabelFilterRow filter={labelFilter} counts={labelTally.perLabel} none={labelTally.none} onchange={(f) => (labelFilter = f)} />
    {/if}
  </div>

  <ImportPanel />

  {#if loadError}
    <div class="empty">
      <div class="empty-icon error"><Icon name="alert" size={28} /></div>
      <p>{loadError}</p>
      <button class="btn" onclick={load}><Icon name="retry" size={16} /> {t("common.tryAgain")}</button>
    </div>
  {:else if loaded && visible.length === 0 && (game || place !== "all" || search.trim() || media !== "all" || labelFiltered)}
    <div class="empty">
      <div class="empty-icon"><Icon name={place === "favorites" && !search.trim() ? "star" : "film"} size={28} /></div>
      {#if search.trim()}
        <p>{t("library.empty.search", { search: search.trim() })}</p>
      {:else if media === "screenshot"}
        <p>{t("library.empty.screenshots")}</p>
      {:else if place === "favorites"}
        <p>{t("library.empty.favorites")}</p>
      {:else if place === "online" && uploads === null && !uploadsError}
        <p>{t("library.empty.logIn")}</p>
      {:else if game}
        <p>{t("library.empty.gameHere")}</p>
      {:else if place === "online"}
        <p>{t("library.empty.online")}</p>
      {:else if place === "both"}
        <p>{t("library.empty.both")}</p>
      {:else if place === "localOnly"}
        <p>{t("library.empty.localOnly")}</p>
      {:else}
        <p>{t("library.empty.pc")}</p>
      {/if}
      <button class="btn" onclick={clearFilters}><Icon name="close" size={16} /> {t("common.clearFilters")}</button>
    </div>
  {:else if loaded && visible.length === 0}
    {#if game}
      <div class="empty">
        <div class="empty-icon"><Icon name="film" size={28} /></div>
        <p>{t("library.empty.game")}</p>
      </div>
    {:else}
      <div class="empty first-run">
        {#if hotkey}
          <div class="hero-keys"><Keys shortcut={hotkey} size="lg" /></div>
        {:else}
          <div class="empty-icon"><Icon name="film" size={28} /></div>
        {/if}
        <h2>{t("library.first.title")}</h2>
        <p>
          {t("library.first.press")} {#if hotkey}<strong>{hotkey}</strong>{:else}{t("library.first.theHotkey")}{/if}. {t("library.first.saves", { length: bufferLabel(bufferSeconds) })}
        </p>
        <ol class="steps">
          <li><span>1</span> {t("library.first.step1")}</li>
          <li><span>2</span> {t("library.first.step2")}</li>
          <li><span>3</span> {t("library.first.step3")}</li>
        </ol>
        <p class="import-hint">
          {t("library.first.haveClips")}
          <button class="link" onclick={importClips} disabled={importing.phase !== "idle"}>{t("library.first.importThem")}</button>
        </p>
      </div>
    {/if}
  {:else}
    <div class="clip-groups">
      {#each shownGroups as group (group.key)}
        <section aria-label={group.label}>
          <h2 class="group-label">{group.label}</h2>
          <div class="clip-grid">
            {#each group.items as item, i (item.key)}
              <LazySlot>
                {#if item.kind === "local"}
                  {@const clip = item.clip}
                  {@const served = clip.serverClipId ? uploadById.get(clip.serverClipId) : undefined}
                  <ClipCard
                    {clip}
                    {now}
                    index={i}
                    onupload={() => (uploading = clip)}
                    onedit={clip.kind === "screenshot" ? undefined : onedit ? () => onedit(clip) : undefined}
                    onview={clip.kind === "screenshot" ? () => (viewing = clip) : undefined}
                    onplay={served ? () => (playing = { upload: served, localId: clip.id }) : undefined}
                    processing={served?.processing}
                    onrename={() => (renaming = { kind: "local", id: clip.id, value: clip.title })}
                    onsetgame={() => (tagging = { clips: [clip], value: clip.gameName ?? "", skipped: 0 })}
                    onremove={() => askRemove([{ clip, served: served ?? null }], [])}
                    selected={selected.has(item.key)}
                    selecting={selected.size > 0}
                    onselect={(e) => toggleSelect(item.key, e)}
                    onfavorite={() => toggleFavorite(clip)}
                    {cleanupDeletesFavorites}
                    thumbVersion={thumbVersion[clip.id] ?? clip.thumbnailMs ?? 0}
                    onshowfolder={() => act(() => api.showInFolder(clip.id))}
                    oncopy={() => copyLink(clip)}
                    onvisibility={clip.serverClipId ? (v) => setLocalVisibility(clip, v) : undefined}
                    onalbum={clip.serverClipId ? () => (albuming = { ids: [clip.serverClipId!], skipped: 0 }) : undefined}
                    onlabels={() => (labeling = new Set([item.key]))}
                  />
                {:else}
                  {@const upload = item.upload}
                  <OnlineClipCard
                    {upload}
                    {now}
                    index={i}
                    downloading={downloading.has(upload.id)}
                    onplay={() => (playing = { upload, localId: null })}
                    oncopy={() => act(() => api.copyText(upload.shareUrl), t("common.linkCopied"))}
                    onopenweb={() => act(() => api.openWebsite(upload.shareUrl))}
                    onrename={() => (renaming = { kind: "online", id: upload.id, value: upload.title })}
                    onvisibility={(v) => setVisibility(upload, v)}
                    ondownload={() => download(upload)}
                    ondelete={() => (deletingOnline = upload)}
                    onfavorite={upload.favorite === undefined ? undefined : () => toggleOnlineFavorite(upload)}
                    onalbum={() => (albuming = { ids: [upload.id], skipped: 0 })}
                    onlabels={upload.labels === undefined ? undefined : () => (labeling = new Set([item.key]))}
                    onthumbnail={upload.kind === "screenshot" ? undefined : () => changeThumbnail(upload)}
                    selected={selected.has(item.key)}
                    selecting={selected.size > 0}
                    onselect={(e) => toggleSelect(item.key, e)}
                  />
                {/if}
              </LazySlot>
            {/each}
          </div>
        </section>
      {/each}
      {#if revealed < visible.length}
        <div class="reveal-more" aria-hidden="true" use:nearEnd={{ key: revealed, onnear: () => (revealed += REVEAL_PAGE) }}></div>
      {/if}
    </div>
  {/if}

  {#if selected.size > 0}
    <div class="bulk-bar" role="toolbar" aria-label={t("library.bulk.aria")}>
      <span class="bulk-count">{t("library.bulk.selected", { count: selected.size })}</span>
      {#if selected.size < order.length}
        <button class="btn btn-sm btn-ghost" onclick={() => (selected = new Set(order))} title="Ctrl+A">
          {t("library.bulk.selectAll", { count: order.length })}
        </button>
      {/if}
      <span class="bulk-sep" aria-hidden="true"></span>
      <button class="btn btn-sm btn-ghost" onclick={() => (labeling = new Set(selected))}>
        <Icon name="label" size={15} /> {t("labels.bulk")}
      </button>
      <button class="btn btn-sm btn-ghost" onclick={starSelected}>
        <Icon name={allStarred ? "star" : "starFilled"} size={15} />
        {allStarred ? t("library.bulk.unstar") : t("library.bulk.star")}
      </button>
      <button
        class="btn btn-sm btn-ghost"
        disabled={picked.local.length === 0}
        title={picked.local.length === 0 ? t("library.bulk.setGameOnlyLocal") : undefined}
        onclick={() =>
          (tagging = {
            clips: picked.local.map((p) => p.clip),
            value: picked.local.every((p) => p.clip.gameName === picked.local[0].clip.gameName)
              ? (picked.local[0].clip.gameName ?? "")
              : "",
            skipped: picked.online.length,
          })}
      >
        <Icon name="tag" size={15} /> {t("library.setGame")}
      </button>
      <button
        class="btn btn-sm btn-ghost"
        disabled={uploadable.length === 0}
        title={uploadable.length === 0 ? t("library.bulk.nothingToUpload") : undefined}
        onclick={async () => {
          // Your profile setting is the default, as in the single upload.
          const account = await api.getAccount().catch(() => null);
          bulkUpload = { clips: uploadable, visibility: account?.profileVisibility ?? "friends", albums: [] };
        }}
      >
        <Icon name="upload" size={15} /> {t("common.upload")}{uploadable.length > 0 && uploadable.length < selected.size
          ? ` ${uploadable.length}`
          : ""}
      </button>
      <button
        class="btn btn-sm btn-ghost"
        disabled={joinable.length < 2 || joinable.length > MAX_COMBINE}
        title={joinable.length < 2
          ? t("library.bulk.combinePickTwo")
          : joinable.length > MAX_COMBINE
            ? t("library.bulk.combineMax", { max: MAX_COMBINE })
            : t("library.bulk.combineTitle")}
        onclick={() => (combining = joinable)}
      >
        <Icon name="combine" size={15} /> {t("library.bulk.combine")}
      </button>
      <button
        class="btn btn-sm btn-ghost"
        disabled={albumable.length === 0}
        title={albumable.length === 0 ? t("library.bulk.albumOnlyUploaded") : t("library.bulk.albumTitle")}
        onclick={() => (albuming = { ids: albumable, skipped: Math.max(0, selected.size - albumable.length) })}
      >
        <Icon name="album" size={15} /> {t("library.bulk.album")}
      </button>
      <button class="btn btn-sm btn-ghost bulk-danger" onclick={() => askRemove(picked.local, picked.online)}>
        <Icon name="trash" size={15} /> {t("common.delete")}
      </button>
      <button class="btn btn-sm btn-ghost btn-icon" onclick={clearSelection} aria-label={t("library.bulk.clear")} title={t("library.bulk.clearEsc")}>
        <Icon name="close" size={16} />
      </button>
    </div>
  {/if}
</section>

<svelte:window {onkeydown} />

{#if bulkUpload}
  {@const b = bulkUpload}
  <Modal title={t("library.bulkUpload.title", { count: b.clips.length })} onclose={() => (bulkUpload = null)}>
    <p class="muted">{t("library.bulkUpload.body", { example: uploadTitle(b.clips[0]) })}</p>
    <div class="pick-list" role="radiogroup" aria-label={t("library.bulkUpload.who")}>
      {#each VISIBILITY as v (v.value)}
        <label class="pick">
          <input type="radio" bind:group={bulkUpload.visibility} value={v.value} />
          <span><strong>{v.label}</strong><small>{v.hint}</small></span>
        </label>
      {/each}
    </div>
    <div class="bulk-albums">
      <AlbumPicker bind:selected={bulkUpload.albums} count={b.clips.length} />
    </div>
    {#snippet footer()}
      <button class="btn" onclick={() => (bulkUpload = null)}>{t("common.cancel")}</button>
      <button class="btn btn-primary" onclick={startBulkUpload}><Icon name="upload" size={16} /> {t("common.upload")}</button>
    {/snippet}
  </Modal>
{/if}

{#if labeling}
  <LabelPicker
    stateOf={(id) => bulkLabelState(labelingItems, id)}
    ontoggle={setLabel}
    ondeleted={labelDeleted}
    onclose={() => (labeling = null)}
  />
{/if}

{#if albuming}
  <AlbumDialog clipIds={albuming.ids} skipped={albuming.skipped} onclose={() => (albuming = null)} />
{/if}

{#if combining}
  <CombineDialog clips={combining} onclose={() => (combining = null)} ondone={combined} />
{/if}

{#if uploading}
  <UploadDialog clip={uploading} onclose={() => (uploading = null)} />
{/if}

{#if showDrops}
  <DropLinksDialog onclose={() => (showDrops = false)} />
{/if}

{#if playing && playingUpload}
  <ClipPlayer
    clip={playingUpload}
    {now}
    own
    onclose={() => (playing = null)}
    favorite={playingLocal ? playingLocal.favorite : !!playingUpload.favorite}
    onfavorite={playingLocal
      ? () => toggleFavorite(playingLocal)
      : playingUpload.favorite !== undefined
        ? () => toggleOnlineFavorite(playingUpload)
        : undefined}
  />
{/if}

{#if viewing}
  <ImageViewer src={fileUrl(viewing.path)} title={viewing.title} onclose={() => (viewing = null)} />
{/if}

{#if deletingOnline}
  <Modal title={t("library.deleteOnline.title")} onclose={() => (deletingOnline = null)}>
    <p>
      <strong>{deletingOnline.title}</strong> {t("library.deleteOnline.body")}
      {#if local.some((c) => c.serverClipId === deletingOnline?.id && !c.fileMissing)}{t("library.deleteOnline.copyStays")}{/if}
    </p>
    {#snippet footer()}
      <button class="btn" onclick={() => (deletingOnline = null)}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={confirmDeleteOnline}>{t("common.delete")}</button>
    {/snippet}
  </Modal>
{/if}

{#if renaming}
  <Modal title={t("library.rename.title")} onclose={() => (renaming = null)}>
    <form id="rename-form" onsubmit={submitRename}>
      <label class="field">
        <span>{t("common.title")}</span>
        <!-- svelte-ignore a11y_autofocus -->
        <input class="input" bind:value={renaming.value} maxlength="100" autofocus />
      </label>
    </form>
    {#snippet footer()}
      <button class="btn" onclick={() => (renaming = null)}>{t("common.cancel")}</button>
      <button class="btn btn-primary" type="submit" form="rename-form" disabled={!renaming?.value.trim()}>{t("common.save")}</button>
    {/snippet}
  </Modal>
{/if}

{#if tagging}
  <Modal
    title={tagging.clips.length === 1 ? t("library.setGame") : t("library.setGameOf", { count: tagging.clips.length })}
    onclose={() => (tagging = null)}
  >
    <form id="game-form" onsubmit={submitGame}>
      <label class="field">
        <span>{t("common.game")}</span>
        <GameInput bind:value={tagging.value} games={gameCounts(items)} placeholder={t("common.unknownGame")} autofocus />
      </label>
      {#if tagging.clips.length === 1 && !tagging.clips[0].gameName && tagging.clips[0].exe && tagging.clips[0].steamAppId === null}
        <p class="muted hint">{t("library.rememberGame")}</p>
      {/if}
      {#if tagging.skipped > 0}
        <p class="muted hint">{t("library.onlineKeepGame", { count: tagging.skipped })}</p>
      {/if}
    </form>
    {#snippet footer()}
      <button class="btn" onclick={() => (tagging = null)}>{t("common.cancel")}</button>
      <button class="btn btn-primary" type="submit" form="game-form">{t("common.save")}</button>
    {/snippet}
  </Modal>
{/if}

{#if removing}
  <DeleteClipDialog
    local={removing.local.map((p) => ({ title: p.clip.title, fileMissing: p.clip.fileMissing, uploaded: !!p.served }))}
    online={removing.online}
    busy={deleting}
    onconfirm={confirmRemove}
    onclose={() => (removing = null)}
  />
{/if}

<style>
  /* Watched to draw the next page of cards (reveal.ts); keeps a little room under the last row. */
  .reveal-more {
    height: 1px;
  }

  .bulk-albums {
    margin-top: 1rem;
  }

  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1rem;
    margin-bottom: 0.75rem;
  }

  .import-hint {
    margin-top: 1rem;
    color: var(--text-muted);
    font-size: 0.9rem;
  }

  .uploads-error {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    color: var(--warning);
    font-size: 0.86rem;
  }

  .link {
    padding: 0;
    border: none;
    background: none;
    color: var(--accent-text);
    font: inherit;
    text-decoration: underline;
    cursor: pointer;
  }

  .first-run {
    gap: 0.9rem;
    padding-top: 3.5rem;
  }

  .first-run p {
    max-width: 28rem;
  }

  .first-run strong {
    color: var(--text);
  }

  .hero-keys {
    margin-bottom: 0.75rem;
    animation: float 4s ease-in-out infinite;
  }

  @keyframes float {
    50% {
      transform: translateY(-5px);
    }
  }

  .steps {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.6rem;
    margin: 0.75rem 0 0;
    padding: 0;
    list-style: none;
  }

  .steps li {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.45rem 0.85rem 0.45rem 0.45rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    color: var(--text);
    font-size: 0.88rem;
    font-weight: 600;
  }

  .steps span {
    display: grid;
    place-items: center;
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 50%;
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: 0.78rem;
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .hint {
    font-size: 0.85rem;
  }

  .bulk-bar {
    position: sticky;
    bottom: 1.25rem;
    z-index: 6;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    align-self: center;
    gap: 0.25rem;
    max-width: 100%;
    padding: 0.4rem 0.45rem 0.4rem 1rem;
    border: 1px solid var(--border-strong);
    border-radius: 14px;
    background: color-mix(in srgb, var(--surface-2) 92%, transparent);
    backdrop-filter: blur(12px);
    box-shadow: var(--shadow);
    animation: bar-in 0.18s var(--ease-out);
  }

  @keyframes bar-in {
    from {
      opacity: 0;
      transform: translateY(8px);
    }
  }

  .bulk-count {
    margin-right: 0.35rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .bulk-sep {
    width: 1px;
    height: 1.4rem;
    margin: 0 0.3rem;
    background: var(--border-strong);
  }

  .bulk-danger {
    color: var(--danger-text, var(--danger));
  }

  .bulk-danger:hover:not(:disabled) {
    background: var(--danger-soft);
  }


  /* Record while a full recording runs: red, with a stop square and the running time. */
  .recording {
    border-color: rgba(255, 77, 109, 0.45);
    background: var(--rec-soft);
    font-variant-numeric: tabular-nums;
  }

  .stop-square {
    width: 0.65rem;
    height: 0.65rem;
    border-radius: 2px;
    background: var(--rec);
  }
</style>
