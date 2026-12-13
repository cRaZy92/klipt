<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { nameOf, type FeedClip } from "../lib/api";
  import { formatDuration, clipWhen, clipWhenTitle, viewsLabel } from "../lib/format";
  import { failedIcons, gameIconUrl } from "../lib/gameIcon";
  import { me } from "../lib/me.svelte";
  import { openProfile, userHover } from "../lib/profiles.svelte";
  import Avatar from "./Avatar.svelte";
  import TopReaction from "./TopReaction.svelte";
  import Icon from "./Icon.svelte";
  import ProcessingPill from "./ProcessingPill.svelte";
  import PreviewVideo from "./PreviewVideo.svelte";
  import { HoverPreview, serverPreviewUrl } from "../lib/hoverPreview.svelte";

  // A server clip on the Feed or a profile; `clip` null draws its loading placeholder. The owner's
  // picture and name open their profile and show their hover card, unless `ownerLink` is false
  // (on that person's own profile).
  let {
    clip,
    now = Date.now(),
    index = 0,
    isNew = false,
    ownerLink = true,
    onplay,
    onfavorite,
  }: {
    clip: FeedClip | null;
    now?: number;
    /** Its place in the group, for the staggered rise. */
    index?: number;
    /** Shows the "New" dot. */
    isNew?: boolean;
    ownerLink?: boolean;
    onplay?: () => void;
    onfavorite?: () => void;
  } = $props();

  // The game's icon leads the card with the owner's picture as a badge on it; without a game or
  // an icon, the owner's picture alone.
  const iconUrl = $derived(clip ? gameIconUrl(me.server, clip.gameName, clip.steamAppId) : null);
  let iconFailed = $state(false);
  $effect(() => {
    iconFailed = !!iconUrl && failedIcons.has(iconUrl);
  });

  // Hover preview from the server's small copy of the clip (the one link embeds use); a clip without
  // one (or an older server) keeps its picture.
  const preview = new HoverPreview();

  function startHover() {
    const url = clip?.previewUrl;
    if (!url || clip?.kind === "screenshot") return;
    preview.start(() => serverPreviewUrl(url));
  }

  function play() {
    preview.stop();
    onplay?.();
  }

  function iconError() {
    if (iconUrl) failedIcons.add(iconUrl);
    iconFailed = true;
  }
</script>

{#if !clip}
  <div class="card ghost">
    <div class="skeleton thumb-ghost"></div>
    <div class="body">
      <div class="skeleton dot"></div>
      <div class="lines">
        <div class="skeleton line"></div>
        <div class="skeleton line short"></div>
      </div>
    </div>
  </div>
{:else}
  {@const owner = nameOf(clip.owner)}
  <article class="card rise" style:--i={index}>
    <button
      class="thumb"
      class:previewing={preview.playing}
      onclick={play}
      onmouseenter={startHover}
      onmouseleave={() => preview.stop()}
      aria-label={t("common.playTitle", { title: clip.title })}
    >
      <img src={clip.thumbnailUrl} alt="" loading="lazy" decoding="async" />
      <PreviewVideo {preview} />
      <span class="play"><Icon name={clip.kind === "screenshot" ? "image" : "play"} size={22} /></span>
      <ProcessingPill state={clip.processing} />
      <span class="dur">{clip.kind === "screenshot" ? t("card.screenshot") : formatDuration(clip.durationMs)}</span>
    </button>
    {#if clip.favorite !== undefined && onfavorite}
      <button
        class="star"
        class:on={clip.favorite}
        onclick={onfavorite}
        aria-pressed={clip.favorite}
        aria-label={clip.favorite ? t("common.unfavorite") : t("common.favorite")}
        title={clip.favorite ? t("common.inFavorites") : t("common.favorite")}
      >
        <Icon name={clip.favorite ? "starFilled" : "star"} size={16} />
      </button>
    {/if}
    <div class="body">
      {#snippet lead()}
        {#if iconUrl && !iconFailed}
          <span class="lead">
            <img class="lead-icon" src={iconUrl} alt="" onerror={iconError} />
            <span class="badge"><Avatar name={owner} url={clip.owner.avatarUrl} size={20} /></span>
          </span>
        {:else}
          <Avatar name={owner} url={clip.owner.avatarUrl} frame={clip.owner.frame} size={32} />
        {/if}
      {/snippet}
      {#if ownerLink}
        <button class="avatar-link" tabindex="-1" aria-hidden="true" use:userHover={clip.owner.username} onclick={() => openProfile(clip.owner.username)}>
          {@render lead()}
        </button>
      {:else}
        {@render lead()}
      {/if}
      <div class="text">
        <div class="title" title={clip.title}>
          {#if isNew}
            <span class="new-dot" role="img" aria-label={t("feed.new")} title={t("feed.newTitle")}></span>
          {/if}
          {clip.title}
        </div>
        <div class="meta">
          {#if ownerLink}
            <button class="who who-link" use:userHover={clip.owner.username} onclick={() => openProfile(clip.owner.username)}>{owner}</button>
          {:else}
            <span class="who">{owner}</span>
          {/if}
          {#if clip.gameName}
            <span aria-hidden="true">·</span>
            <span class="game">{clip.gameName}</span>
          {/if}
          <span aria-hidden="true">·</span>
          <span title={clipWhenTitle(clip)}>{clipWhen(clip, now)}</span>
          {#if clip.views > 0}
            <span aria-hidden="true">·</span>
            <span>{viewsLabel(clip.views)}</span>
          {/if}
          {#if clip.reactions}
            <TopReaction counts={clip.reactions.counts} />
          {/if}
        </div>
      </div>
    </div>
  </article>
{/if}

<style>
  /* Favorite star: always shown when starred, on hover or focus otherwise (like My clips). */
  .star {
    position: absolute;
    top: 0.45rem;
    right: 0.45rem;
    z-index: 2;
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    padding: 0;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 50%;
    background: rgba(12, 10, 20, 0.82);
    color: #fff;
    cursor: pointer;
    opacity: 0;
    transition:
      opacity 0.15s,
      color 0.15s;
  }

  .card:hover .star,
  .star:focus-visible,
  .star.on {
    opacity: 1;
  }

  .star.on {
    color: #ffc53d;
  }

  .card {
    position: relative;
    isolation: isolate;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    transition:
      border-color 0.2s,
      box-shadow 0.2s,
      transform 0.2s var(--ease-out);
  }

  .card:not(.ghost):hover {
    border-color: var(--border-strong);
    box-shadow: 0 16px 36px -18px rgba(0, 0, 0, 0.8);
    transform: translateY(-2px);
  }

  .thumb {
    content-visibility: auto;
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 16 / 9;
    overflow: hidden;
    padding: 0;
    border: 0;
    background: #000;
    cursor: pointer;
  }

  .thumb::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(rgba(5, 4, 10, 0.4), transparent 35%, transparent 60%, rgba(5, 4, 10, 0.5));
    pointer-events: none;
  }

  .thumb:focus-visible {
    outline-offset: -3px;
  }

  .thumb img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    transition: transform 0.45s var(--ease-out);
  }

  .card:hover .thumb img {
    transform: scale(1.05);
  }

  .play {
    position: absolute;
    top: 50%;
    left: 50%;
    z-index: 1;
    display: grid;
    place-items: center;
    width: 3.25rem;
    height: 3.25rem;
    padding-left: 3px;
    border-radius: 50%;
    border: 1px solid rgba(255, 255, 255, 0.18);
    background: rgba(10, 9, 15, 0.62);
    backdrop-filter: blur(6px);
    color: #fff;
    opacity: 0;
    transform: translate(-50%, -50%) scale(0.85);
    transition:
      opacity 0.2s,
      transform 0.2s var(--ease-out);
  }

  .thumb:hover .play,
  .thumb:focus-visible .play {
    opacity: 1;
    transform: translate(-50%, -50%);
  }

  /* A playing hover preview shows the clip itself: the play button steps aside. */
  .thumb.previewing .play {
    opacity: 0;
  }

  .dur {
    position: absolute;
    right: 0.55rem;
    bottom: 0.5rem;
    z-index: 1;
    padding: 0.1rem 0.45rem;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.6);
    color: #fff;
    font-size: 0.78rem;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
  }

  .body {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    padding: 0.75rem 0.9rem 0.85rem;
  }

  .text {
    flex: 1;
    min-width: 0;
  }

  .title {
    overflow: hidden;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .new-dot {
    display: inline-block;
    width: 0.5rem;
    height: 0.5rem;
    margin-right: 0.3rem;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
    vertical-align: 0.12em;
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

  .who {
    color: var(--text);
    font-weight: 600;
  }

  /* Loading placeholders */
  .thumb-ghost {
    aspect-ratio: 16 / 9;
    border-radius: 0;
  }

  .dot {
    flex: none;
    width: 32px;
    height: 32px;
    border-radius: 50%;
  }

  .lines {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.45rem;
  }

  .line {
    height: 0.75rem;
    border-radius: 4px;
  }

  .line.short {
    width: 55%;
  }

  /* The game's icon with the owner's picture on its corner. */
  .lead {
    position: relative;
    display: block;
    flex: none;
    width: 38px;
    height: 38px;
  }

  .lead-icon {
    display: block;
    width: 38px;
    height: 38px;
    border-radius: 50%;
    object-fit: cover;
    background: var(--surface-3);
  }

  .badge {
    position: absolute;
    right: -4px;
    bottom: -4px;
    display: grid;
    border-radius: 50%;
    box-shadow: 0 0 0 2.5px var(--surface);
  }

  .game {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .who-link:hover,
  .who-link:focus-visible {
    text-decoration: underline;
    text-decoration-color: var(--accent);
    text-underline-offset: 3px;
  }
</style>
