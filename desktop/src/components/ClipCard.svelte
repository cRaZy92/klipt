<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import GameIcon from "./GameIcon.svelte";
  import { api, fileUrl, type ClipView, type Visibility } from "../lib/api";
  import { toVisibility, VISIBILITY } from "../lib/visibility";
  import { editedLength } from "../lib/cuts";
  import { WHERE } from "../lib/myClips";
  import { formatDuration, hueOf, relativeDate } from "../lib/format";
  import { forgetUpload, fraction, isBusy, retryUpload, statusLabel, transferLabel, uploads } from "../lib/uploads.svelte";
  import { menu } from "../lib/a11y";
  import { releaseVideo } from "../lib/releaseVideo";
  import Icon from "./Icon.svelte";
  import LabelPills from "./LabelPills.svelte";
  import ProcessingPill from "./ProcessingPill.svelte";
  import "./clip-card.css";

  let {
    clip,
    now,
    index = 0,
    onupload,
    onedit,
    onrename,
    onsetgame,
    onremove,
    onshowfolder,
    oncopy,
    onvisibility,
    onfavorite,
    onalbum,
    onlabels,
    onview,
    onplay,
    processing = null,
    thumbVersion = 0,
    selected = false,
    selecting = false,
    onselect,
    cleanupDeletesFavorites = false,
  }: {
    clip: ClipView;
    /** The time relative dates are counted from (ticks once a minute). */
    now: number;
    /** Position in its group, to stagger the cards' entrance. */
    index?: number;
    onupload: () => void;
    /** The editor (Task 11). The Edit action is hidden until it's wired. */
    onedit?: () => void;
    onrename: () => void;
    onsetgame: () => void;
    onremove: () => void;
    onshowfolder: () => void;
    oncopy: () => void;
    /** Uploaded: changes who finds the upload (Link only / Friends / Public), in place (same link). */
    onvisibility?: (v: Visibility) => void;
    /** Stars or unstars the clip; without it there's no star. */
    onfavorite?: () => void;
    /** Uploaded: "Add to album". */
    onalbum?: () => void;
    /** "Labels…". */
    onlabels?: () => void;
    /** Changes when the thumbnail file is rewritten, so the cached picture isn't shown. */
    thumbVersion?: number;
    /** Shows a screenshot full size (screenshots have no editor). */
    onview?: () => void;
    /** Plays the uploaded copy (what friends see); once a clip is uploaded, the picture plays it. */
    onplay?: () => void;
    /** The server is still compressing the uploaded copy. */
    processing?: "queued" | "running" | null;
    /** Picked for a bulk action. */
    selected?: boolean;
    /** Something is selected: clicking the picture selects instead of opening. */
    selecting?: boolean;
    /** Toggles the selection (the event says whether Shift was held). */
    onselect?: (e: MouseEvent) => void;
    /** The automatic cleanup is on and may delete favorites: the star stops promising they're kept. */
    cleanupDeletesFavorites?: boolean;
  } = $props();

  let menuOpen = $state(false);
  let menuWrap = $state<HTMLElement>();
  let thumbFailed = $state(false);

  const job = $derived(uploads[clip.id]);
  const busy = $derived(isBusy(job));
  const uploaded = $derived(!!clip.shareUrl);
  const thumb = $derived(
    !clip.fileMissing && clip.thumbPath && !thumbFailed
      ? `${fileUrl(clip.thumbPath)}${thumbVersion ? `?v=${thumbVersion}` : ""}`
      : null,
  );
  const progress = $derived(job ? fraction(job) : null);
  /** What the edit leaves (what uploads and exports get); shown when it differs from the recording. */
  const length = $derived(formatDuration(editedLength(clip, clip.durationMs)));
  const recorded = $derived(formatDuration(clip.durationMs));

  // Hover preview: resting on the picture plays the clip muted (its kept part, looping), to find
  // "the one where…" without opening it. Not for screenshots, missing files, or while selecting.
  const HOVER_DELAY_MS = 450;
  let previewUrl = $state<string | null>(null);
  let previewPlaying = $state(false);
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  const keptFrom = $derived((clip.trimStartMs ?? 0) / 1000);
  const keptTo = $derived(clip.trimEndMs === null ? null : clip.trimEndMs / 1000);

  function startHover() {
    if (clip.kind === "screenshot" || clip.fileMissing || selecting || busy) return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(async () => {
      try {
        const url = await api.clipPreviewUrl(clip.id);
        if (hoverTimer !== undefined) previewUrl = url;
      } catch {
        // No preview; the picture stays.
      }
    }, HOVER_DELAY_MS);
  }

  let previewVideo = $state<HTMLVideoElement>();

  function stopHover() {
    clearTimeout(hoverTimer);
    hoverTimer = undefined;
    releaseVideo(previewVideo);
    previewUrl = null;
    previewPlaying = false;
  }

  $effect(() => () => clearTimeout(hoverTimer));

  function previewLoaded(e: Event) {
    (e.currentTarget as HTMLVideoElement).currentTime = keptFrom;
  }

  /** Loops the kept part instead of the whole recording. */
  function previewTime(e: Event) {
    const video = e.currentTarget as HTMLVideoElement;
    if (keptTo !== null && video.currentTime >= keptTo) video.currentTime = keptFrom;
  }

  function closeMenuOutside(e: MouseEvent) {
    if (menuOpen && !menuWrap?.contains(e.target as Node)) menuOpen = false;
  }

  // Only an open menu listens for clicks elsewhere: a thousand cards each listening slowed every click.
  $effect(() => {
    if (!menuOpen) return;
    // After the click or right-click that opened it has finished, so that one doesn't close it.
    const start = setTimeout(() => {
      window.addEventListener("click", closeMenuOutside);
      window.addEventListener("contextmenu", closeMenuOutside);
    });
    return () => {
      clearTimeout(start);
      window.removeEventListener("click", closeMenuOutside);
      window.removeEventListener("contextmenu", closeMenuOutside);
    };
  });

  /** Opens the clip, or selects it while selecting or with Ctrl/Shift held. */
  function open(e: MouseEvent, action: () => void) {
    if (onselect && (selecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
      e.preventDefault();
      onselect(e);
    } else {
      // The card's screen is hidden, not removed, so a preview left running would play on behind.
      stopHover();
      action();
    }
  }

  /** Right-click: the same menu as ⋯ (a card without one keeps the usual right-click). */
  function oncontextmenu(e: MouseEvent) {
    if (clip.fileMissing) return;
    e.preventDefault();
    menuOpen = true;
  }

  function pick(action: () => void) {
    menuOpen = false;
    action();
  }
  const pickVisibility = (v: Visibility) => pick(() => onvisibility?.(v));
</script>


{#snippet linkOnly()}
  <button
    class="link-only"
    onclick={(e) => {
      e.stopPropagation();
      onvisibility?.("friends");
    }}
    disabled={busy || !onvisibility}
    title={t("card.linkOnlyTitle")}
  >
    {t("visibility.link")}
  </button>
{/snippet}

{#snippet selectPill()}
  <Icon name="check" size={15} />
  {selected ? t("card.unselect") : t("card.select")}
{/snippet}

<article class="card clip-card rise" class:missing={clip.fileMissing} class:menu-open={menuOpen} class:selected class:selecting class:previewing={previewPlaying} style:--i={index} {oncontextmenu}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="thumb" onmouseenter={startHover} onmouseleave={stopHover}>
    {#if onselect}
      <button
        class="select"
        role="checkbox"
        aria-checked={selected}
        aria-label={t("card.selectAria", { title: clip.title })}
        title={selected ? t("card.selected") : t("card.selectTitle")}
        onclick={onselect}
      >
        <Icon name="check" size={14} />
      </button>
    {/if}
    {#if thumb}
      <img src={thumb} alt="" loading="lazy" decoding="async" onerror={() => (thumbFailed = true)} />
    {:else}
      <div class="placeholder"><Icon name={clip.fileMissing ? "alert" : "film"} size={30} /></div>
    {/if}
    {#if previewUrl}
      <video
        bind:this={previewVideo}
        class="preview"
        class:shown={previewPlaying}
        src={previewUrl}
        muted
        autoplay
        loop
        playsinline
        disablepictureinpicture
        onloadedmetadata={previewLoaded}
        onplaying={() => (previewPlaying = true)}
        ontimeupdate={previewTime}
      ></video>
    {/if}
    {#if onview && !clip.fileMissing}
      <button class="open" onclick={(e) => open(e, onview)} aria-label={t("card.viewAria", { title: clip.title })}>
        <span class="open-pill">{#if selecting}{@render selectPill()}{:else}<Icon name="image" size={15} /> {t("common.view")}{/if}</span>
      </button>
    {:else if onplay}
      <button class="open" onclick={(e) => open(e, onplay)} aria-label={t("common.playTitle", { title: clip.title })}>
        <span class="open-pill">{#if selecting}{@render selectPill()}{:else}<Icon name="play" size={15} /> {t("player.play")}{/if}</span>
      </button>
    {:else if onedit && !clip.fileMissing}
      <!-- Not uploaded yet: the whole picture opens the editor, which is also where the clip plays. -->
      <button class="open" onclick={(e) => open(e, onedit)} disabled={busy && !selecting} aria-label={t("card.editAria", { title: clip.title })}>
        <span class="open-pill">{#if selecting}{@render selectPill()}{:else}<Icon name="scissors" size={15} /> {t("card.edit")}{/if}</span>
      </button>
    {/if}
    {#if clip.fileMissing}
      <span class="badge badge-missing"><Icon name="alert" size={13} /> {t("card.fileMissing")}</span>
    {:else}
      {@const where = WHERE[uploaded ? "both" : "localOnly"]}
      <span class="badge badge-icon {uploaded ? 'badge-uploaded' : 'badge-local'}" role="img" aria-label={where.title} title={where.title}>
        <Icon name={where.icon} size={14} />
      </span>
    {/if}
    {#if uploaded && clip.visibility === "link" && !clip.fileMissing}
      {@render linkOnly()}
    {:else if uploaded && clip.visibility === "public" && !clip.fileMissing}
      <span class="link-only public" title={t("card.publicTitle")}><Icon name="globe" size={12} /> {t("visibility.public")}</span>
    {/if}
    <ProcessingPill state={processing} />
    {#if clip.kind === "screenshot"}
      <span class="duration" title={t("card.screenshot")}><Icon name="image" size={13} /></span>
    {:else}
      <span class="duration" class:edited={length !== recorded} title={clip.isRecording ? t("card.recording") : undefined}>
        {#if clip.isRecording}<Icon name="record" size={12} />{/if}
        {#if length !== recorded}
          <Icon name="scissors" size={12} />
          {length}
          <s aria-label={t("card.recorded", { length: recorded })}>{recorded}</s>
        {:else}
          {length}
        {/if}
      </span>
    {/if}
    {#if onfavorite}
      <button
        class="star"
        class:on={clip.favorite}
        onclick={onfavorite}
        aria-pressed={clip.favorite}
        aria-label={clip.favorite ? t("common.unfavorite") : t("common.favorite")}
        title={clip.favorite
          ? cleanupDeletesFavorites
            ? t("card.favorite")
            : t("card.favoriteKept")
          : t("common.favorite")}
      >
        <Icon name={clip.favorite ? "starFilled" : "star"} size={16} />
      </button>
    {/if}

    {#if job && (busy || job.status === "failed" || job.status === "needsLogin")}
      <div class="overlay">
        <span class="status" class:failed={job.status === "failed"}>{statusLabel(job)}</span>
        {#if job.status === "queued"}
          <div class="overlay-actions">
            <button class="btn btn-sm" onclick={() => forgetUpload(clip.id)}>{t("card.dontUpload")}</button>
          </div>
        {:else if busy}
          <div class="progress" class:indeterminate={progress === null} style:--value={progress ?? undefined}>
            <div></div>
          </div>
          {#if transferLabel(job)}<span class="transfer">{transferLabel(job)}</span>{/if}
        {:else if job.status === "failed"}
          <div class="overlay-actions">
            <button class="btn btn-sm btn-primary" onclick={() => retryUpload(clip.id)}>
              <Icon name="retry" size={15} /> {t("common.tryAgain")}
            </button>
            <button class="btn btn-sm" onclick={() => forgetUpload(clip.id)}>{t("admin.dismiss")}</button>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  <div class="info">
    <h3 title={clip.title}>{clip.title}</h3>
    <p class="meta">
      {#if clip.gameName}<GameIcon name={clip.gameName} steamAppId={clip.steamAppId} size="1rem"><span class="game-dot" style:--hue={hueOf(clip.gameName)}></span></GameIcon>{/if}
      <span class="game" class:unknown={!clip.gameName}>{clip.gameName ?? t("common.unknownGame")}</span>
      <span aria-hidden="true">·</span>
      <span class="when">{relativeDate(clip.createdAt, now)}</span>
    </p>
    <LabelPills ids={clip.labels} />
  </div>

  <div class="actions">
    {#if clip.fileMissing}
      {#if uploaded}
        <button class="btn btn-sm grow" onclick={oncopy}><Icon name="link" size={15} /> {t("common.copyLink")}</button>
        <button class="btn btn-sm btn-ghost btn-icon" onclick={onremove} aria-label={t("card.removeFromLibrary")} title={t("card.removeFromLibrary")}>
          <Icon name="trash" size={16} />
        </button>
      {:else}
        <button class="btn btn-sm grow" onclick={onremove}><Icon name="trash" size={15} /> {t("card.removeFromLibrary")}</button>
      {/if}
    {:else}
      {#if uploaded}
        <button class="btn btn-sm grow" onclick={oncopy}><Icon name="link" size={15} /> {t("common.copyLink")}</button>
      {:else if onedit}
        <!-- Clips are trimmed before they're shared, so editing leads; a straight upload is in the menu. -->
        <button class="btn btn-sm btn-soft grow" onclick={onedit} disabled={busy} title={t("card.editTitle")}>
          <Icon name="scissors" size={15} /> {t("card.edit")}
        </button>
      {:else}
        <button class="btn btn-sm btn-soft grow" onclick={onupload} disabled={busy}>
          <Icon name="upload" size={15} /> {t("common.upload")}
        </button>
      {/if}
      {#if onedit && uploaded}
        <button class="btn btn-sm btn-ghost btn-icon" onclick={onedit} disabled={busy} aria-label={t("card.edit")} title={t("card.editTitle")}>
          <Icon name="scissors" size={16} />
        </button>
      {/if}
      <div class="menu-wrap" bind:this={menuWrap}>
        <button
          class="btn btn-sm btn-ghost btn-icon"
          aria-label={t("common.moreActions")}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onclick={() => (menuOpen = !menuOpen)}
        >
          <Icon name="more" />
        </button>
        {#if menuOpen}
          <div class="menu" role="menu" use:menu={{ close: () => (menuOpen = false) }}>
            <button role="menuitem" onclick={() => pick(onrename)}><Icon name="rename" size={16} /> {t("card.rename")}</button>
            <button role="menuitem" onclick={() => pick(onsetgame)}><Icon name="tag" size={16} /> {t("library.setGame")}</button>
            {#if onlabels}
              <button role="menuitem" onclick={() => pick(onlabels)}><Icon name="label" size={16} /> {t("labels.menu")}</button>
            {/if}
            <button role="menuitem" onclick={() => pick(onshowfolder)}>
              <Icon name="folder" size={16} /> {t("common.showInFolder")}
            </button>
            {#if uploaded && onvisibility}
              <hr />
              {#each VISIBILITY as v (v.value)}
              <button role="menuitemradio" aria-checked={toVisibility(clip.visibility) === v.value} onclick={() => pickVisibility(v.value)} disabled={busy}>
                <Icon name={v.icon} size={16} />
                {v.label}{#if toVisibility(clip.visibility) === v.value} <Icon name="check" size={14} />{/if}
              </button>
            {/each}
              <hr />
            {/if}
            {#if uploaded && onalbum}
              <button role="menuitem" onclick={() => pick(onalbum)}><Icon name="album" size={16} /> {t("card.addToAlbum")}</button>
            {/if}
            {#if uploaded}
              <button role="menuitem" onclick={() => pick(onupload)} disabled={busy}>
                <Icon name="upload" size={16} /> {t("card.uploadAgain")}
              </button>
            {:else if onedit}
              <button role="menuitem" onclick={() => pick(onupload)} disabled={busy}>
                <Icon name="upload" size={16} /> {t("card.uploadFull")}
              </button>
            {/if}
            <hr />
            <button role="menuitem" class="danger" onclick={() => pick(onremove)} disabled={busy}>
              <Icon name="trash" size={16} /> {t("card.remove")}
            </button>
          </div>
        {/if}
      </div>
    {/if}
  </div>
</article>
