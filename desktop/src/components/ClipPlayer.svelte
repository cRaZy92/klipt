<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { openProfile, userHover } from "../lib/profiles.svelte";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { api, errorMessage, nameOf, type FeedClip } from "../lib/api";
  import { navKey } from "../lib/clipNav";
  import { hueOf, clipWhen, clipWhenTitle, viewsLabel } from "../lib/format";
  import { loadPlayerPrefs, playerKey, startAction } from "../lib/player";
  import { releaseVideo } from "../lib/releaseVideo";
  import { toast } from "../lib/toasts.svelte";
  import AlbumDialog from "./AlbumDialog.svelte";
  import ReportDialog from "./ReportDialog.svelte";
  import TagFriendsDialog from "./TagFriendsDialog.svelte";
  import Modal from "./Modal.svelte";
  import { isMe, me } from "../lib/me.svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import PlayerBar from "./PlayerBar.svelte";
  import ReactionRow from "./ReactionRow.svelte";
  import { pick } from "../lib/reactions";
  import type { ClipReactions, ClipReactor, ReactionEmoji } from "@klipt/shared";

  // Plays a clip from the server (the Feed, or your uploads in My clips) over the page, with
  // Klipt's own controls. With `onnavigate`, ← / → and the header arrows move to `prev` / `next`,
  // and when the clip ends the next one is offered (never played on its own).
  let {
    clip,
    now,
    onclose,
    prev = null,
    next = null,
    onnavigate,
    own = false,
    favorite = false,
    onfavorite,
  }: {
    clip: FeedClip;
    now: number;
    onclose: () => void;
    prev?: FeedClip | null;
    next?: FeedClip | null;
    onnavigate?: (clip: FeedClip) => void;
    /** Your own upload: show which friends watched it. */
    own?: boolean;
    /** Whether the clip is starred (as its card shows it). */
    favorite?: boolean;
    /** Stars or unstars it; without it there's no star. */
    onfavorite?: () => void;
  } = $props();

  // Keyed on these, not on `clip`: a new clip object for the same clip (starred, say) mustn't
  // reload the video.
  const clipId = $derived(clip.id);
  const videoUrl = $derived(clip.videoUrl);
  const isShot = $derived(clip.kind === "screenshot");

  // The first play of each clip counts as a view (the server ignores your own clips).
  let counted: string | null = null;
  function countView() {
    if (counted === clip.id) return;
    counted = clip.id;
    api.recordView(clip.id).catch(() => {});
  }

  let viewers = $state<string[] | null>(null);
  $effect(() => {
    const id = clipId;
    viewers = null;
    if (!own) return;
    api
      .clipViewers(id)
      .then((list) => {
        if (clip.id === id) viewers = list.map((v) => nameOf(v));
      })
      .catch(() => {});
  });

  // "My honest reaction": yours to pick on others' clips; on your own, who reacted.
  let reactions = $state<ClipReactions | null>(null);
  let reactors = $state<ClipReactor[]>([]);
  $effect(() => {
    const id = clipId;
    reactions = clip.reactions ?? null;
    reactors = [];
    // Yours however it was opened (My clips, or the Feed).
    if (!(own || isMe(clip.owner.username))) return;
    api
      .clipReactors(id)
      .then((list) => {
        if (clip.id === id) reactors = list;
      })
      .catch(() => {});
  });
  async function react(emoji: ReactionEmoji) {
    if (!reactions) return;
    const id = clip.id;
    const before = reactions;
    reactions = pick(before, emoji);
    try {
      const now = await api.setReaction(id, reactions.mine);
      if (clip.id === id) reactions = now;
    } catch (e) {
      if (clip.id === id) reactions = before;
      toast(t("player.reactionFailed"), "error");
    }
  }
  function reactorLine(r: ClipReactor): string {
    const parts = [r.users.map((u) => nameOf(u)).join(", ")];
    if (r.visitors > 0) parts.push(t("player.reactors.visitors", { count: r.visitors }));
    return `${r.emoji} ${parts.filter(Boolean).join(" · ")}`;
  }

  let video = $state<HTMLVideoElement>();
  let ended = $state(false);
  let paused = $state(true);

  // A new clip starts fresh, without the previous one's "Up next".
  $effect(() => {
    void clipId;
    ended = false;
    wake();
  });

  // The video comes through the app's read-ahead cache (WebKit reads server videos in small
  // requests, each a round trip, so it starts slowly from the server directly); the server's own
  // URL if the cache can't be used.
  let src = $state<string | null>(null);
  let cached = false;
  /** The clip couldn't be played from any source: an error with Retry shows. */
  let failed = $state(false);
  /** Bumped by Retry: asks the cache for the clip again. */
  let attempt = $state(0);
  $effect(() => {
    const direct = videoUrl;
    void attempt;
    src = null;
    cached = false;
    failed = false;
    covered = true;
    if (isShot) return;
    let live = true;
    api.playerVideoUrl(direct).then(
      (url) => {
        if (!live) return;
        src = url;
        cached = true;
        armStart();
      },
      () => {
        if (!live) return;
        src = direct;
        armStart();
      },
    );
    return () => {
      live = false;
      disarmStart();
      // Let go of this clip's player now: WebKitGTK keeps a pipeline (and its connection to the
      // media server) until garbage collection, and left-behind ones made later clips stay black.
      if (video) releaseVideo(video);
    };
  });

  // Closed: free the player at once too.
  $effect(() => {
    const v = video;
    return () => releaseVideo(v);
  });

  /** Tries the next source: the server's own URL after the cache, then an error with Retry. */
  function failOver() {
    disarmStart();
    // The next source goes on from here, behind the last frame.
    if (video && video.currentTime > 0) resumeAt = video.currentTime;
    holdFrame();
    if (cached) {
      cached = false;
      src = clip.videoUrl;
      // A new source: it gets its own reload.
      lastReload = -Infinity;
      armStart(started);
      return;
    }
    if (video) releaseVideo(video);
    failed = true;
  }

  function onvideoerror() {
    // Errors while no source is set (a released player) mean nothing.
    if (!src || !video?.error) return;
    failOver();
  }

  function retry() {
    attempt++;
  }

  // Getting a clip going. WebKitGTK sometimes drops the first play() or never starts a pipeline,
  // so until the clip really plays, a watch asks again, reloads it once, then fails over (see
  // `startAction`). It ends once the clip plays, or when the user pauses after that.
  let starting = false;
  let started = false;
  let lastPlay = 0;
  let lastProgress = 0;
  let lastTime = -1;
  let reloads = 0;
  /** When the clip was last reloaded. */
  let lastReload = -Infinity;
  const RELOAD_FORGIVEN_MS = 30_000;
  /** A watch started mid-clip ends once the clip plays past this (s); -1: on the first move. */
  let watchUntil = -1;
  const MID_CLIP_RECOVERED_S = 2;
  let startWatch: ReturnType<typeof setInterval> | undefined;

  /**
   * Watches the clip until it plays. `midClip`: it played already and stalled (or a source failed
   * part way); a pause from the user still ends the watch then.
   */
  function armStart(midClip = false) {
    disarmStart();
    starting = true;
    started = midClip;
    // A source that keeps stalling soon after a reload fails over instead of reloading forever;
    // one that played well for a while gets its reload back.
    if (!midClip || performance.now() - lastReload > RELOAD_FORGIVEN_MS) reloads = 0;
    // Mid-clip, a stall is often noticed while the clip still plays out what it has: the watch
    // ends only once it has got well past where it was.
    watchUntil = midClip && video ? video.currentTime + MID_CLIP_RECOVERED_S : -1;
    lastTime = -1;
    lastPlay = lastProgress = performance.now();
    startWatch = setInterval(checkStart, 250);
  }

  function disarmStart() {
    starting = false;
    clearInterval(startWatch);
    startWatch = undefined;
  }

  /** Data arrived or the clip moved: it isn't stuck. */
  function progressed() {
    lastProgress = performance.now();
  }

  function askPlay() {
    if (!video) return;
    lastPlay = performance.now();
    video.play().catch(() => {}); // refused or cut short by the next clip: the watch asks again
  }

  function checkStart() {
    if (!starting || !video) return;
    const now = performance.now();
    const time = video.currentTime;
    if (time !== lastTime) {
      // Moving on while not paused: it plays.
      if (lastTime >= 0 && time > lastTime && !video.paused && time >= watchUntil) {
        started = true;
        disarmStart();
        return;
      }
      lastTime = time;
      progressed();
    }
    const action = startAction({ now, lastPlay, lastProgress, paused: video.paused, reloads });
    if (action === "play") askPlay();
    else if (action === "reload") {
      reloads++;
      lastReload = now;
      lastProgress = now;
      resumeAt = video.currentTime;
      holdFrame();
      video.load(); // loadedmetadata plays it again
    } else if (action === "give-up") failOver();
  }

  /** Where a reloaded clip goes on from. */
  let resumeAt = 0;

  // Started from here: WebKit's `autoplay` doesn't always start it.
  function onloadedmetadata() {
    if (!video) return;
    progressed();
    const prefs = loadPlayerPrefs();
    video.volume = prefs.volume;
    video.muted = prefs.muted;
    if (resumeAt > 0) {
      video.currentTime = resumeAt;
      resumeAt = 0;
    }
    if (starting) askPlay();
  }

  /** More of the clip is ready: if it should be playing and isn't, ask again now. */
  function oncanplay() {
    progressed();
    if (starting && video?.paused && performance.now() - lastPlay > 300) askPlay();
  }

  // A clip that stops moving part way (data stopped coming, or WebKitGTK's pipeline hung) is
  // watched like a starting one: asked again, reloaded where it was, then failed over.
  let stillSince = 0;
  let stillAt = -1;
  const STALL_CHECK_MS = 4000;
  function checkPlaying() {
    if (!video || starting || !started || video.paused || video.ended || video.seeking) {
      stillAt = -1;
      return;
    }
    const now = performance.now();
    if (video.currentTime !== stillAt) {
      stillAt = video.currentTime;
      stillSince = now;
    } else if (now - stillSince >= STALL_CHECK_MS) {
      stillAt = -1;
      armStart(true);
    }
  }
  $effect(() => {
    const timer = setInterval(checkPlaying, 1000);
    return () => clearInterval(timer);
  });

  /** Waiting for data, or none arriving: watch it (it only acts if the clip stops moving). */
  function onwaiting() {
    if (!started || !video || video.paused) return;
    // Already watching: it has to get past this point too.
    if (starting) watchUntil = Math.max(watchUntil, video.currentTime + MID_CLIP_RECOVERED_S);
    else armStart(true);
  }

  function onpause() {
    paused = true;
    // Paused by the user once it played: don't start it again.
    if (started) disarmStart();
  }

  // The thumbnail stays over the video until its first frame is on screen (WebKitGTK shows black
  // in between), and the last frame stays up while a seek decodes the new one.
  let covered = $state(true);
  let freeze = $state<HTMLCanvasElement>();
  let frozen = $state(false);
  let unfreezeTimer: ReturnType<typeof setTimeout> | undefined;
  type FrameVideo = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };

  /** Calls `done` once the video has put a new frame on screen (or after `fallbackMs`). */
  function afterFrame(done: () => void, fallbackMs: number) {
    let called = false;
    const once = () => {
      if (called) return;
      called = true;
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(once, fallbackMs);
    (video as FrameVideo | undefined)?.requestVideoFrameCallback?.(() => requestAnimationFrame(once));
    return timer;
  }

  function onloadeddata() {
    progressed();
    if (frozen) {
      // Reloaded behind the last frame: drop it once the new one shows.
      clearTimeout(unfreezeTimer);
      unfreezeTimer = afterFrame(() => {
        if (!video?.seeking) frozen = false;
      }, 1500);
    }
    if (!covered) return;
    // Without frame callbacks the first `playing` + time update uncovers it instead.
    if ((video as FrameVideo | undefined)?.requestVideoFrameCallback) afterFrame(() => (covered = false), 4000);
  }

  function ontimeupdate() {
    if (covered && video && !video.paused && video.currentTime > 0 && !(video as FrameVideo).requestVideoFrameCallback) {
      covered = false;
    }
  }

  function onseeking() {
    holdFrame();
  }

  /** Puts the frame on screen over the video until a new one is painted (a seek or a reload). */
  function holdFrame() {
    if (!video || !freeze || frozen || covered || video.videoWidth === 0) return;
    freeze.width = video.videoWidth;
    freeze.height = video.videoHeight;
    try {
      freeze.getContext("2d")?.drawImage(video, 0, 0);
      frozen = true;
    } catch {
      // No snapshot: the seek shows what WebKit shows.
    }
  }

  function onseeked() {
    progressed();
    if (!frozen) return;
    clearTimeout(unfreezeTimer);
    unfreezeTimer = afterFrame(() => {
      if (!video?.seeking) frozen = false;
    }, 300);
  }

  $effect(() => () => {
    clearTimeout(unfreezeTimer);
    disarmStart();
  });

  function toggle() {
    if (!video) return;
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }

  // The bar hides 2 s after the mouse last moved, while playing.
  let idle = $state(false);
  let held = $state(false);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  function wake() {
    idle = false;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => (idle = true), 2000);
  }
  const barVisible = $derived(!idle || paused || held);
  $effect(() => () => clearTimeout(idleTimer));

  // Fullscreen: the Klipt window fills the screen and the player fills the window.
  let fullscreen = $state(false);
  /** The window was fullscreen already: leaving the player's fullscreen keeps it that way. */
  let windowWasFullscreen = false;
  async function setFullscreen(on: boolean) {
    if (on === fullscreen) return;
    fullscreen = on;
    try {
      const win = getCurrentWindow();
      if (on) windowWasFullscreen = await win.isFullscreen();
      if (!windowWasFullscreen) await win.setFullscreen(on);
    } catch {
      // The player still fills the window.
    }
  }
  // Closed some other way (the page changed): don't leave the window fullscreen.
  $effect(() => () => {
    if (fullscreen && !windowWasFullscreen) getCurrentWindow().setFullscreen(false).catch(() => {});
  });

  async function close() {
    await setFullscreen(false);
    onclose();
  }

  function go(target: FeedClip | null) {
    if (target && onnavigate) onnavigate(target);
  }

  function replay() {
    ended = false;
    if (!video) return;
    video.currentTime = 0;
    video.play().catch(() => {});
  }

  async function copyLink() {
    try {
      await api.copyText(clip.shareUrl);
      toast(t("common.linkCopied"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  function openOnWeb() {
    menuOpen = false;
    api.openWebsite(clip.shareUrl).catch((e) => toast(errorMessage(e), "error"));
  }

  let menuOpen = $state(false);
  let menuWrap = $state<HTMLDivElement>();
  function closeMenuOutside(e: MouseEvent) {
    if (menuOpen && !menuWrap?.contains(e.target as Node)) menuOpen = false;
  }

  /** "Add to album" is open over the player: the player's keys wait. */
  let albumOpen = $state(false);
  /** A dialog from the ••• menu is open over the player (its keys wait too). */
  let dialog = $state<"report" | "tag" | "delete" | null>(null);
  const mine = $derived(own || isMe(clip.owner.username));
  /** Tags saved from here, until the list behind the player reloads. */
  let retagged = $state<{ id: string; tagged: string[]; taggedNames: string[]; taggedGuests: string[] } | null>(null);
  const tagged = $derived(retagged?.id === clip.id ? retagged.tagged : (clip.tagged ?? []));
  const taggedNames = $derived(retagged?.id === clip.id ? retagged.taggedNames : clip.taggedNames);
  /** People in it who aren't on Klipt: just their names. */
  const taggedGuests = $derived(retagged?.id === clip.id ? retagged.taggedGuests : (clip.taggedGuests ?? []));
  /** Hidden by an admin from here (the clip itself says so once the list reloads). */
  let hiddenNow = $state<Record<string, boolean>>({});
  const hidden = $derived(hiddenNow[clip.id] ?? !!clip.hidden);

  function openDialog(which: "report" | "tag" | "delete") {
    menuOpen = false;
    dialog = which;
  }

  async function setHidden(on: boolean) {
    menuOpen = false;
    try {
      await api.adminSetClipHidden(clip.id, on);
      hiddenNow = { ...hiddenNow, [clip.id]: on };
      toast(on ? t("player.hiddenToast") : t("player.shownToast"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  async function adminDelete() {
    try {
      await api.adminDeleteClip(clip.id);
      dialog = null;
      toast(t("player.deletedToast", { title: clip.title }), "success");
      void close();
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  function onkeydown(e: KeyboardEvent) {
    if (albumOpen || dialog) return;
    const action = playerKey(e);
    if (action === "escape") {
      e.preventDefault();
      if (menuOpen) menuOpen = false;
      else if (fullscreen) void setFullscreen(false);
      else void close();
      return;
    }
    // Typing in a field (or moving the volume slider) keeps its own keys.
    const target = e.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
    if (action && video && clip.kind !== "screenshot") {
      e.preventDefault();
      wake();
      if (action === "toggle") toggle();
      else if (action === "mute") video.muted = !video.muted;
      else if (action === "fullscreen") void setFullscreen(!fullscreen);
      else {
        const end = Number.isFinite(video.duration) ? video.duration : video.currentTime + 5;
        video.currentTime = Math.min(end, Math.max(0, video.currentTime + (action === "back" ? -5 : 5)));
      }
      return;
    }
    const dir = onnavigate ? navKey(e) : null;
    const goTo = dir === "next" ? next : dir === "prev" ? prev : null;
    if (!goTo) return;
    // The video would seek on the same key.
    e.preventDefault();
    go(goTo);
  }
</script>

<svelte:window {onkeydown} onclick={closeMenuOutside} />

<div
  class="backdrop"
  class:fullscreen
  onclick={(e) => e.target === e.currentTarget && !fullscreen && close()}
  role="presentation"
>
  <div class="player" class:fullscreen role="dialog" aria-modal="true" aria-label={clip.title}>
    {#if !fullscreen}
      <div class="player-head">
        <button class="avatar-link" tabindex="-1" aria-hidden="true" use:userHover={clip.owner.username} onclick={() => openProfile(clip.owner.username)}>
          <Avatar name={nameOf(clip.owner)} url={clip.owner.avatarUrl} frame={clip.owner.frame} size={38} />
        </button>
        <div class="text">
          <div class="title">{clip.title}</div>
          <div class="meta">
            <button class="who who-link" use:userHover={clip.owner.username} onclick={() => openProfile(clip.owner.username)}>{nameOf(clip.owner)}</button>
            {#if clip.gameName}
              <span aria-hidden="true">·</span>
              <span class="game"><span class="game-dot" style:--hue={hueOf(clip.gameName)}></span>{clip.gameName}</span>
            {/if}
            <span aria-hidden="true">·</span>
            <span title={clipWhenTitle(clip)}>{clipWhen(clip, now)}</span>
            {#if clip.views > 0}
              <span aria-hidden="true">·</span>
              <span>{viewsLabel(clip.views)}</span>
            {/if}
          </div>
          {#if tagged.length || taggedGuests.length}
            <div class="seen-by">
              {t("player.with")}
              {#each tagged as u, i (u)}{#if i > 0},{/if}
                <button class="who-link tagged" use:userHover={u} onclick={() => openProfile(u)}>{taggedNames?.[i] ?? u}</button>{/each}{#each taggedGuests as g, i (g)}{#if i > 0 || tagged.length},{/if}
                <span class="guest" title={t("player.guestTitle")}>{g}</span>{/each}
            </div>
          {/if}
          {#if hidden}
            <div class="seen-by hidden-note">{mine ? t("player.hiddenMine") : t("player.hiddenOther")}</div>
          {/if}
          {#if viewers}
            <div class="seen-by">{viewers.length > 0 ? t("player.seenBy", { names: viewers.join(", ") }) : t("player.noViewers")}</div>
          {/if}
          {#each reactors as r (r.emoji)}
            <div class="seen-by">{reactorLine(r)}</div>
          {/each}
        </div>
        <div class="tools">
          {#if onnavigate}
            <button
              class="btn btn-sm btn-ghost btn-icon"
              aria-label={t("player.prev")}
              title={t("player.prevKey")}
              disabled={!prev}
              onclick={() => go(prev)}><Icon name="back" size={16} /></button>
            <button
              class="btn btn-sm btn-ghost btn-icon"
              aria-label={t("player.next")}
              title={t("player.nextKey")}
              disabled={!next}
              onclick={() => go(next)}><Icon name="forward" size={16} /></button>
          {/if}
          {#if onfavorite}
            <button
              class="btn btn-sm btn-ghost btn-icon star"
              class:on={favorite}
              onclick={onfavorite}
              aria-pressed={favorite}
              aria-label={favorite ? t("common.unfavorite") : t("common.favorite")}
              title={favorite ? t("common.inFavorites") : t("common.favorite")}
            >
              <Icon name={favorite ? "starFilled" : "star"} size={16} />
            </button>
          {/if}
          {#if clip.shareReady === false}
            <button class="btn btn-sm" disabled title={t("player.preparingLinkTitle")}>
              <Icon name="link" size={15} /> {t("upload.status.preparing")}
            </button>
          {:else}
            <button class="btn btn-sm" onclick={copyLink}><Icon name="link" size={15} /> {t("common.copyLink")}</button>
          {/if}
          <button class="btn btn-sm btn-ghost" onclick={() => (albumOpen = true)} title={t("player.albumTitle")}>
            <Icon name="album" size={15} /> {t("library.bulk.album")}
          </button>
          <div class="menu-wrap" bind:this={menuWrap}>
            <button
              class="btn btn-sm btn-ghost btn-icon"
              aria-label={t("common.more")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onclick={() => (menuOpen = !menuOpen)}><Icon name="more" size={16} /></button>
            {#if menuOpen}
              <div class="menu" role="menu">
                <button role="menuitem" onclick={openOnWeb}><Icon name="external" size={15} /> {t("player.openOnWeb")}</button>
                {#if mine}
                  <button role="menuitem" onclick={() => openDialog("tag")}><Icon name="users" size={15} /> {t("player.tagFriends")}</button>
                {:else if me.username}
                  <button role="menuitem" onclick={() => openDialog("report")}><Icon name="alert" size={15} /> {t("player.report")}</button>
                {/if}
                {#if me.isAdmin && !mine}
                  <button role="menuitem" onclick={() => setHidden(!hidden)}><Icon name="eye" size={15} /> {hidden ? t("player.unhideAdmin") : t("player.hideAdmin")}</button>
                  <button role="menuitem" class="danger" onclick={() => openDialog("delete")}><Icon name="trash" size={15} /> {t("player.deleteAdmin")}</button>
                {/if}
              </div>
            {/if}
          </div>
          <button class="btn btn-sm btn-ghost btn-icon" aria-label={t("common.close")} onclick={close}><Icon name="close" /></button>
        </div>
      </div>
    {/if}
    <!-- svelte-ignore a11y_media_has_caption -->
    <div class="stage" class:idle={!barVisible} onpointermove={wake} role="presentation">
      {#if clip.kind === "screenshot"}
        <img class="shot" src={clip.videoUrl} alt={clip.title} onload={countView} />
      {:else}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <video
          bind:this={video}
          src={src ?? undefined}
          poster={clip.thumbnailUrl}
          onclick={toggle}
          ondblclick={() => setFullscreen(!fullscreen)}
          {onloadedmetadata}
          {onloadeddata}
          {oncanplay}
          {ontimeupdate}
          {onseeking}
          {onseeked}
          onprogress={progressed}
          {onwaiting}
          onstalled={onwaiting}
          onerror={onvideoerror}
          onended={() => (ended = true)}
          onplay={() => {
            ended = false;
            paused = false;
            countView();
            wake();
          }}
          {onpause}
        ></video>
        <canvas bind:this={freeze} class="cover" class:show={frozen} aria-hidden="true"></canvas>
        {#if covered && clip.thumbnailUrl}
          <img class="cover show" src={clip.thumbnailUrl} alt="" aria-hidden="true" />
        {/if}
        {#if failed}
          <div class="play-failed" role="alert">
            <span>{t("player.cantPlay")}</span>
            <button class="btn btn-sm" onclick={retry}><Icon name="retry" size={15} /> {t("common.retry")}</button>
          </div>
        {/if}
        {#if video}
          <PlayerBar
            {video}
            {fullscreen}
            visible={barVisible && !(ended && next)}
            ontogglefullscreen={() => setFullscreen(!fullscreen)}
            onfocuschange={(f) => (held = f)}
          />
        {/if}
      {/if}
      {#if ended && next}
        <div class="up-next" role="group" aria-label={t("player.upNext")}>
          <span class="up-next-label">{t("player.upNext")}</span>
          <button class="next-card" onclick={() => go(next)}>
            <img src={next.thumbnailUrl} alt="" />
            <span class="next-text">
              <span class="next-title">{next.title}</span>
              <span class="next-meta">{nameOf(next.owner)}{next.gameName ? ` · ${next.gameName}` : ""}</span>
            </span>
          </button>
          <div class="up-next-actions">
            <button class="btn btn-primary" onclick={() => go(next)}><Icon name="play" size={15} /> {t("player.playNext")}</button>
            <button class="btn btn-ghost" onclick={replay}><Icon name="retry" size={15} /> {t("player.replay")}</button>
          </div>
        </div>
      {/if}
    </div>
    {#if reactions && !fullscreen}
      <ReactionRow {reactions} readonly={mine} onpick={react} />
    {/if}
  </div>
</div>

{#if albumOpen}
  <AlbumDialog clipIds={[clip.id]} onclose={() => (albumOpen = false)} />
{/if}

{#if dialog === "report"}
  <ReportDialog target={{ clipId: clip.id }} onclose={() => (dialog = null)} />
{:else if dialog === "tag"}
  <TagFriendsDialog
    clip={{ ...clip, tagged, taggedGuests }}
    onclose={() => (dialog = null)}
    onsaved={(c) => (retagged = { id: clip.id, tagged: c.tagged ?? [], taggedNames: c.taggedNames ?? c.tagged ?? [], taggedGuests: c.taggedGuests ?? [] })}
  />
{:else if dialog === "delete"}
  <Modal title={t("albums.deleteTitle", { title: clip.title })} onclose={() => (dialog = null)}>
    <p>{t("player.adminDeleteBody", { name: nameOf(clip.owner) })}</p>
    {#snippet footer()}
      <button class="btn" onclick={() => (dialog = null)}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={adminDelete}>{t("common.delete")}</button>
    {/snippet}
  </Modal>
{/if}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: grid;
    place-items: center;
    padding: 2rem;
    background: rgba(5, 4, 10, 0.82);
    backdrop-filter: blur(6px);
    animation: fade 0.18s ease-out;
  }

  @keyframes fade {
    from {
      opacity: 0;
    }
  }

  .player {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    width: min(1100px, 100%);
    padding: 0.9rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-lg);
    background: var(--surface);
    box-shadow: var(--shadow);
    animation: pop 0.22s var(--ease-out);
  }

  @keyframes pop {
    from {
      opacity: 0;
      transform: scale(0.97);
    }
  }

  .player-head {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    padding: 0 0.15rem;
  }

  .text {
    flex: 1;
    min-width: 0;
  }

  .title {
    overflow: hidden;
    font-family: var(--font-display);
    font-size: 1.1rem;
    font-weight: 700;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.1rem 0.4rem;
    margin-top: 0.1rem;
    color: var(--text-muted);
    font-size: 0.84rem;
  }

  .seen-by {
    margin-top: 0.15rem;
    overflow: hidden;
    color: var(--text-muted);
    font-size: 0.8rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .who {
    color: var(--text);
    font-weight: 600;
  }

  /* Someone not on Klipt: a name, no profile to open. */
  .guest {
    color: inherit;
    cursor: help;
  }

  .game {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .tools {
    display: flex;
    flex: none;
    align-items: center;
    gap: 0.35rem;
  }

  .stage {
    position: relative;
    overflow: hidden;
    border-radius: var(--radius);
  }

  .shot {
    display: block;
    width: 100%;
    max-height: calc(100vh - 12rem);
    object-fit: contain;
    background: #000;
    border-radius: var(--radius);
  }

  video {
    display: block;
    width: 100%;
    max-height: calc(100vh - 12rem);
    background: #000;
    border-radius: var(--radius);
  }

  /* Over the video's box: the thumbnail before the first frame, the last frame during a seek. */
  .cover {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #000;
    border-radius: var(--radius);
    pointer-events: none;
    visibility: hidden;
  }

  .cover.show {
    visibility: visible;
  }

  .play-failed {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    color: #fff;
    background: rgba(0, 0, 0, 0.7);
  }

  .up-next {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.9rem;
    padding: 1rem;
    border-radius: var(--radius);
    background: rgba(5, 4, 10, 0.78);
    backdrop-filter: blur(4px);
    animation: fade 0.2s ease-out;
  }

  .up-next-label {
    color: var(--text-muted);
    font-size: 0.8rem;
    font-weight: 650;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .next-card {
    display: flex;
    flex-direction: column;
    width: min(22rem, 100%);
    overflow: hidden;
    padding: 0;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: border-color 0.2s;
  }

  .next-card:hover {
    border-color: var(--accent);
  }

  .next-card img {
    display: block;
    width: 100%;
    aspect-ratio: 16 / 9;
    object-fit: cover;
    background: #000;
  }

  .next-text {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
    padding: 0.6rem 0.8rem 0.7rem;
  }

  .next-title {
    overflow: hidden;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .next-meta {
    overflow: hidden;
    color: var(--text-muted);
    font-size: 0.84rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .up-next-actions {
    display: flex;
    gap: 0.5rem;
  }

  /* Fullscreen: only the video and its bar, edge to edge. */
  .backdrop.fullscreen {
    padding: 0;
    background: #000;
    backdrop-filter: none;
  }

  .player.fullscreen {
    width: 100%;
    height: 100%;
    gap: 0;
    padding: 0;
    border: 0;
    border-radius: 0;
    box-shadow: none;
    background: #000;
    animation: none;
  }

  .player.fullscreen .stage {
    flex: 1;
    display: grid;
    place-items: center;
    border-radius: 0;
  }

  .player.fullscreen video {
    width: 100%;
    height: 100%;
    max-height: 100vh;
    border-radius: 0;
  }

  .stage.idle,
  .stage.idle video {
    cursor: none;
  }

  video {
    cursor: pointer;
  }

  .star.on {
    color: #ffc53d;
  }

  .menu-wrap {
    position: relative;
  }

  .menu {
    position: absolute;
    top: calc(100% + 0.4rem);
    right: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    min-width: 11rem;
    padding: 0.35rem;
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    background: var(--surface-2);
    box-shadow: var(--shadow);
  }

  .menu button.danger {
    color: var(--danger);
  }

  .hidden-note {
    color: var(--danger);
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
    font: inherit;
    font-size: 0.9rem;
    text-align: left;
    cursor: pointer;
  }

  .menu button:hover {
    background: var(--surface-3);
    color: var(--text);
  }
  .avatar-link {
    display: grid;
    flex: none;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: none;
    cursor: pointer;
  }
  .who-link {
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .who-link.who {
    color: var(--text);
    font-weight: 600;
  }
  .who-link:hover,
  .who-link:focus-visible {
    text-decoration: underline;
    text-decoration-color: var(--accent);
    text-underline-offset: 3px;
  }
</style>
