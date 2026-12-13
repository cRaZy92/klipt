<script lang="ts">
  import TopReaction from "./TopReaction.svelte";
  import { t } from "../lib/i18n.svelte";
  import GameIcon from "./GameIcon.svelte";
  import type { MyUpload, Visibility } from "../lib/api";
  import { VISIBILITY } from "../lib/visibility";
  import { menu } from "../lib/a11y";
  import { formatDuration, hueOf, clipWhen, clipWhenTitle, viewsLabel } from "../lib/format";
  import Icon from "./Icon.svelte";
  import LabelPills from "./LabelPills.svelte";
  import { WHERE } from "../lib/myClips";
  import ProcessingPill from "./ProcessingPill.svelte";
  import PreviewVideo from "./PreviewVideo.svelte";
  import { HoverPreview, serverPreviewUrl } from "../lib/hoverPreview.svelte";
  import "./clip-card.css";

  // One of your uploads that isn't on this PC: it plays from the server and can be downloaded.
  let {
    upload,
    now,
    index = 0,
    downloading = false,
    onplay,
    oncopy,
    onopenweb,
    onrename,
    onvisibility,
    ondownload,
    ondelete,
    onfavorite,
    onalbum,
    onlabels,
    onthumbnail,
    selected = false,
    selecting = false,
    onselect,
  }: {
    upload: MyUpload;
    now: number;
    index?: number;
    /** A download of this clip is running. */
    downloading?: boolean;
    onplay: () => void;
    oncopy: () => void;
    onopenweb: () => void;
    onrename: () => void;
    /** Changes who finds it (Link only / Friends / Public), in place (same link). */
    onvisibility: (v: Visibility) => void;
    ondownload: () => void;
    ondelete: () => void;
    /** Stars it on the server; missing for servers without favorites. */
    onfavorite?: () => void;
    /** "Add to album". */
    onalbum?: () => void;
    /** "Labels…"; missing for servers without labels. */
    onlabels?: () => void;
    /** "Change thumbnail…" (video clips only). */
    onthumbnail?: () => void;
    /** Picked for a bulk action. */
    selected?: boolean;
    /** Something is selected: clicking the picture selects instead of playing. */
    selecting?: boolean;
    onselect?: (e: MouseEvent) => void;
  } = $props();

  function open(e: MouseEvent) {
    if (onselect && (selecting || e.ctrlKey || e.metaKey || e.shiftKey)) {
      e.preventDefault();
      onselect(e);
    } else {
      preview.stop();
      onplay();
    }
  }

  // Hover preview from the server's small copy of the clip (the one link embeds use); a clip without
  // one (or an older server) keeps its picture.
  const preview = new HoverPreview();

  function startHover() {
    const url = upload.previewUrl;
    if (!url || upload.kind === "screenshot" || selecting) return;
    preview.start(() => serverPreviewUrl(url));
  }

  let menuOpen = $state(false);
  let menuWrap = $state<HTMLElement>();
  let thumbFailed = $state(false);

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

  /** Right-click: the same menu as ⋯ (a card without one keeps the usual right-click). */
  function oncontextmenu(e: MouseEvent) {
    e.preventDefault();
    menuOpen = true;
  }

  function pick(action: () => void) {
    menuOpen = false;
    action();
  }
  const pickVisibility = (v: Visibility) => pick(() => onvisibility(v));
</script>


<article class="card clip-card rise" class:menu-open={menuOpen} class:selected class:selecting class:previewing={preview.playing} style:--i={index} {oncontextmenu}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="thumb" onmouseenter={startHover} onmouseleave={() => preview.stop()}>
    {#if onselect}
      <button
        class="select"
        role="checkbox"
        aria-checked={selected}
        aria-label={t("card.selectAria", { title: upload.title })}
        title={selected ? t("card.selected") : t("card.selectTitle")}
        onclick={onselect}
      >
        <Icon name="check" size={14} />
      </button>
    {/if}
    {#if !thumbFailed}
      <img src={upload.thumbnailUrl} alt="" loading="lazy" decoding="async" onerror={() => (thumbFailed = true)} />
    {:else}
      <div class="placeholder"><Icon name="film" size={30} /></div>
    {/if}
    <PreviewVideo {preview} />
    <button class="open" onclick={open} aria-label={t("common.playTitle", { title: upload.title })}>
      <span class="open-pill">
        {#if selecting}<Icon name="check" size={15} /> {selected ? t("card.unselect") : t("card.select")}{:else}<Icon name="play" size={15} /> {t("player.play")}{/if}
      </span>
    </button>
    <span class="badge badge-icon badge-online" role="img" aria-label={WHERE.online.title} title={WHERE.online.title}>
      <Icon name={WHERE.online.icon} size={14} />
    </span>
    {#if upload.visibility === "link"}
      <button
        class="link-only"
        onclick={(e) => {
          e.stopPropagation();
          onvisibility("friends");
        }}
        title={t("card.linkOnlyTitle")}
      >
        {t("visibility.link")}
      </button>
    {:else if upload.visibility === "public"}
      <span class="link-only public" title={t("card.publicTitle")}><Icon name="globe" size={12} /> {t("visibility.public")}</span>
    {/if}
    <ProcessingPill state={upload.processing} />
    {#if onfavorite}
      <button
        class="star"
        class:on={upload.favorite}
        onclick={onfavorite}
        aria-pressed={!!upload.favorite}
        aria-label={upload.favorite ? t("common.unfavorite") : t("common.favorite")}
        title={upload.favorite ? t("common.inFavorites") : t("common.favorite")}
      >
        <Icon name={upload.favorite ? "starFilled" : "star"} size={16} />
      </button>
    {/if}
    <span class="duration">{upload.kind === "screenshot" ? t("card.screenshot") : formatDuration(upload.durationMs)}</span>
    {#if downloading}
      <div class="overlay">
        <span class="status">{t("card.downloading")}</span>
        <div class="progress indeterminate"><div></div></div>
      </div>
    {/if}
  </div>

  <div class="info">
    <h3 title={upload.title}>{upload.title}</h3>
    <p class="meta">
      {#if upload.gameName}<GameIcon name={upload.gameName} steamAppId={upload.steamAppId} size="1rem"><span class="game-dot" style:--hue={hueOf(upload.gameName)}></span></GameIcon>{/if}
      <span class="game" class:unknown={!upload.gameName}>{upload.gameName ?? t("common.unknownGame")}</span>
      <span aria-hidden="true">·</span>
      <span class="when" title={clipWhenTitle(upload)}>{clipWhen(upload, now)}</span>
      {#if upload.views > 0}
        <span aria-hidden="true">·</span>
        <span class="when">{viewsLabel(upload.views)}</span>
      {/if}
      {#if upload.reactions}
        <TopReaction counts={upload.reactions.counts} />
      {/if}
    </p>
    <LabelPills ids={upload.labels ?? []} />
  </div>

  <div class="actions">
    {#if upload.shareReady === false}
      <button class="btn btn-sm grow" disabled title={t("player.preparingLinkTitle")}>
        <Icon name="link" size={15} /> {t("upload.status.preparing")}
      </button>
    {:else}
      <button class="btn btn-sm grow" onclick={oncopy}><Icon name="link" size={15} /> {t("common.copyLink")}</button>
    {/if}
    <button
      class="btn btn-sm btn-ghost btn-icon"
      onclick={ondownload}
      disabled={downloading}
      aria-label={t("card.download")}
      title={t("card.downloadTitle")}
    >
      <Icon name="download" size={16} />
    </button>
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
          <button role="menuitem" onclick={() => pick(onopenweb)}><Icon name="external" size={16} /> {t("profile.openOnWebsite")}</button>
          <button role="menuitem" onclick={() => pick(onrename)}><Icon name="rename" size={16} /> {t("card.rename")}</button>
          {#if onlabels}
            <button role="menuitem" onclick={() => pick(onlabels)}><Icon name="label" size={16} /> {t("labels.menu")}</button>
          {/if}
          {#if onalbum}
            <button role="menuitem" onclick={() => pick(onalbum)}><Icon name="album" size={16} /> {t("card.addToAlbum")}</button>
          {/if}
          {#if onthumbnail}
            <button role="menuitem" onclick={() => pick(onthumbnail)}><Icon name="image" size={16} /> {t("card.changeThumbnail")}</button>
          {/if}
          <hr />
          {#each VISIBILITY as v (v.value)}
            <button role="menuitemradio" aria-checked={upload.visibility === v.value} onclick={() => pickVisibility(v.value)}>
              <Icon name={v.icon} size={16} />
              {v.label}{#if upload.visibility === v.value} <Icon name="check" size={14} />{/if}
            </button>
          {/each}
          <hr />
          <button role="menuitem" onclick={() => pick(ondownload)} disabled={downloading}>
            <Icon name="download" size={16} /> {t("card.download")}
          </button>
          <hr />
          <button role="menuitem" class="danger" onclick={() => pick(ondelete)} disabled={downloading}>
            <Icon name="trash" size={16} /> {t("card.deleteFromServer")}
          </button>
        </div>
      {/if}
    </div>
  </div>
</article>
