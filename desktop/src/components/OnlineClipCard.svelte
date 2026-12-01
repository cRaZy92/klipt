<script lang="ts">
  import GameIcon from "./GameIcon.svelte";
  import type { MyUpload, Visibility } from "../lib/api";
  import { VISIBILITY } from "../lib/visibility";
  import { menu } from "../lib/a11y";
  import { formatDuration, hueOf, clipWhen, clipWhenTitle, viewsLabel } from "../lib/format";
  import Icon from "./Icon.svelte";
  import { WHERE } from "../lib/myClips";
  import ProcessingPill from "./ProcessingPill.svelte";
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
      onplay();
    }
  }

  let menuOpen = $state(false);
  let menuWrap = $state<HTMLElement>();
  let thumbFailed = $state(false);

  function closeMenuOutside(e: MouseEvent) {
    if (menuOpen && !menuWrap?.contains(e.target as Node)) menuOpen = false;
  }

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

<svelte:window onclick={closeMenuOutside} oncontextmenu={closeMenuOutside} />

<article class="card clip-card rise" class:menu-open={menuOpen} class:selected class:selecting style:--i={index} {oncontextmenu}>
  <div class="thumb">
    {#if onselect}
      <button
        class="select"
        role="checkbox"
        aria-checked={selected}
        aria-label="Select {upload.title}"
        title={selected ? "Selected" : "Select (or Ctrl+click the picture)"}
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
    <button class="open" onclick={open} aria-label="Play {upload.title}">
      <span class="open-pill">
        {#if selecting}<Icon name="check" size={15} /> {selected ? "Unselect" : "Select"}{:else}<Icon name="play" size={15} /> Play{/if}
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
        title="Only people with the link can see it. Click to show it to your friends"
      >
        Link only
      </button>
    {:else if upload.visibility === "public"}
      <span class="link-only public" title="Public: anyone can find it on your profile"><Icon name="globe" size={12} /> Public</span>
    {/if}
    <ProcessingPill state={upload.processing} />
    {#if onfavorite}
      <button
        class="star"
        class:on={upload.favorite}
        onclick={onfavorite}
        aria-pressed={!!upload.favorite}
        aria-label={upload.favorite ? "Remove from favorites" : "Add to favorites"}
        title={upload.favorite ? "In your favorites" : "Add to favorites"}
      >
        <Icon name={upload.favorite ? "starFilled" : "star"} size={16} />
      </button>
    {/if}
    <span class="duration">{upload.kind === "screenshot" ? "Screenshot" : formatDuration(upload.durationMs)}</span>
    {#if downloading}
      <div class="overlay">
        <span class="status">Downloading…</span>
        <div class="progress indeterminate"><div></div></div>
      </div>
    {/if}
  </div>

  <div class="info">
    <h3 title={upload.title}>{upload.title}</h3>
    <p class="meta">
      {#if upload.gameName}<GameIcon name={upload.gameName} steamAppId={upload.steamAppId} size="1rem"><span class="game-dot" style:--hue={hueOf(upload.gameName)}></span></GameIcon>{/if}
      <span class="game" class:unknown={!upload.gameName}>{upload.gameName ?? "Unknown game"}</span>
      <span aria-hidden="true">·</span>
      <span class="when" title={clipWhenTitle(upload)}>{clipWhen(upload, now)}</span>
      {#if upload.views > 0}
        <span aria-hidden="true">·</span>
        <span class="when">{viewsLabel(upload.views)}</span>
      {/if}
    </p>
  </div>

  <div class="actions">
    {#if upload.shareReady === false}
      <button class="btn btn-sm grow" disabled title="The link works in a few minutes, once its Discord preview is made">
        <Icon name="link" size={15} /> Preparing link…
      </button>
    {:else}
      <button class="btn btn-sm grow" onclick={oncopy}><Icon name="link" size={15} /> Copy link</button>
    {/if}
    <button
      class="btn btn-sm btn-ghost btn-icon"
      onclick={ondownload}
      disabled={downloading}
      aria-label="Download to this PC"
      title="Download to this PC (to trim it or keep a copy)"
    >
      <Icon name="download" size={16} />
    </button>
    <div class="menu-wrap" bind:this={menuWrap}>
      <button
        class="btn btn-sm btn-ghost btn-icon"
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onclick={() => (menuOpen = !menuOpen)}
      >
        <Icon name="more" />
      </button>
      {#if menuOpen}
        <div class="menu" role="menu" use:menu={{ close: () => (menuOpen = false) }}>
          <button role="menuitem" onclick={() => pick(onopenweb)}><Icon name="external" size={16} /> Open on website</button>
          <button role="menuitem" onclick={() => pick(onrename)}><Icon name="rename" size={16} /> Rename</button>
          {#if onalbum}
            <button role="menuitem" onclick={() => pick(onalbum)}><Icon name="album" size={16} /> Add to album</button>
          {/if}
          {#if onthumbnail}
            <button role="menuitem" onclick={() => pick(onthumbnail)}><Icon name="image" size={16} /> Change thumbnail…</button>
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
            <Icon name="download" size={16} /> Download to this PC
          </button>
          <hr />
          <button role="menuitem" class="danger" onclick={() => pick(ondelete)} disabled={downloading}>
            <Icon name="trash" size={16} /> Delete from server
          </button>
        </div>
      {/if}
    </div>
  </div>
</article>
