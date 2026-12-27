<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import type { GameCount } from "../lib/api";
  import { menu } from "../lib/a11y";
  import { fitChips, type ChipRow } from "../lib/chipFit";
  import { hueOf } from "../lib/format";
  import GameIcon from "./GameIcon.svelte";
  import Icon from "./Icon.svelte";

  let {
    games,
    allCount,
    selected,
    onselect,
  }: {
    games: GameCount[];
    /** Shown on the "All games" chip when given. */
    allCount?: number;
    selected: string | null;
    onselect: (game: string | null) => void;
  } = $props();

  // One line of chips; whatever doesn't fit goes behind "+N more". A hidden selection is pinned
  // next to it so the active filter is always on screen. Widths come from an invisible copy of
  // every chip, re-measured when the row resizes or the games change. Only ever from the
  // ResizeObserver: it runs right after the browser's own layout and before the frame is drawn, so
  // reading sizes there is free. Read any earlier, they made the browser lay out the whole page
  // again for each list that arrives while the app starts.

  let row = $state<HTMLElement>();
  let measure = $state<HTMLElement>();
  /** The measured widths; null until the first layout. */
  let sizes = $state.raw<Omit<ChipRow, "selected"> | null>(null);
  let open = $state(false);
  let query = $state("");
  let moreWrap = $state<HTMLElement>();
  // The menu hangs from the chip's left edge, unless that would run it past the right side of
  // the window; then it hangs from the chip's right edge instead.
  let alignEnd = $state(false);

  const selectedIndex = $derived(games.findIndex((g) => g.name === selected));
  const fit = $derived(sizes ? fitChips({ ...sizes, selected: selectedIndex }) : Infinity);
  const shown = $derived(games.slice(0, fit));
  const pinned = $derived(selectedIndex >= fit ? games[selectedIndex] : null);
  const hidden = $derived(games.slice(fit).filter((g) => g !== pinned));
  const matches = $derived(
    query.trim() ? hidden.filter((g) => g.name.toLowerCase().includes(query.trim().toLowerCase())) : hidden,
  );

  function relayout() {
    if (!row || !measure) return;
    const chips = [...measure.children] as HTMLElement[];
    const more = chips.pop()!;
    const all = chips.shift()!;
    sizes = {
      widths: chips.map((c) => c.getBoundingClientRect().width),
      allWidth: all.getBoundingClientRect().width,
      moreWidth: more.getBoundingClientRect().width,
      gap: parseFloat(getComputedStyle(row).columnGap) || 0,
      available: row.clientWidth,
    };
  }

  $effect(() => {
    // Watching starts with a report, so other games are measured again even at the same total width.
    void games;
    if (!row || !measure) return;
    const ro = new ResizeObserver(relayout);
    ro.observe(row);
    ro.observe(measure);
    return () => ro.disconnect();
  });

  $effect(() => {
    if (hidden.length === 0) open = false;
  });

  function toggle() {
    if (!open && moreWrap) {
      const menuWidth = 16 * parseFloat(getComputedStyle(document.documentElement).fontSize);
      const left = moreWrap.getBoundingClientRect().left;
      alignEnd = left + menuWidth > document.documentElement.clientWidth - 8;
    }
    open = !open;
    query = "";
  }

  function pick(name: string) {
    open = false;
    onselect(name);
  }

  function closeOutside(e: MouseEvent) {
    if (open && !moreWrap?.contains(e.target as Node)) open = false;
  }

  // After `use:menu` has focused the first item, put the cursor in the search field instead.
  function focusLater(node: HTMLInputElement) {
    queueMicrotask(() => node.focus());
  }
</script>

<svelte:window onclick={closeOutside} />

{#snippet chip(game: GameCount)}
  <button
    class="chip"
    class:active={selected === game.name}
    aria-pressed={selected === game.name}
    style:--hue={hueOf(game.name)}
    onclick={() => onselect(game.name)}
  >
    <GameIcon name={game.name} steamAppId={game.steamAppId} size="1.5rem"><span class="game-dot"></span></GameIcon>
    <span class="name">{game.name}</span>
    <span class="count">{game.count}</span>
  </button>
{/snippet}

<div class="filter" role="group" aria-label={t("games.filter")} bind:this={row}>
  <button class="chip all" class:active={selected === null} aria-pressed={selected === null} onclick={() => onselect(null)}>
    {t("common.allGames")}
    {#if allCount !== undefined}<span class="count">{allCount}</span>{/if}
  </button>
  {#each shown as game (game.name)}
    {@render chip(game)}
  {/each}
  {#if pinned}
    {@render chip(pinned)}
  {/if}
  {#if hidden.length > 0}
    <div class="more-wrap" bind:this={moreWrap}>
      <button class="chip more" class:open aria-haspopup="menu" aria-expanded={open} onclick={toggle}>
        {t("games.more", { n: hidden.length })} <Icon name="chevronDown" size={14} />
      </button>
      {#if open}
        <div class="menu" class:end={alignEnd} role="menu" aria-label={t("games.moreAria")} use:menu={{ close: () => (open = false) }}>
          {#if hidden.length > 6}
            <div class="search">
              <Icon name="search" size={14} />
              <input bind:value={query} placeholder={t("games.find")} aria-label={t("games.find")} use:focusLater />
            </div>
          {/if}
          <div class="items">
            {#each matches as game (game.name)}
              <button role="menuitem" style:--hue={hueOf(game.name)} onclick={() => pick(game.name)}>
                <GameIcon name={game.name} steamAppId={game.steamAppId} size="1.25rem"><span class="game-dot"></span></GameIcon>
                <span class="name">{game.name}</span>
                <span class="count">{game.count}</span>
              </button>
            {:else}
              <p class="none">{t("games.noMatch", { query: query.trim() })}</p>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  {/if}

  <div class="measure-box" aria-hidden="true">
    <div class="measure" bind:this={measure}>
      <span class="chip all">{t("common.allGames")}{#if allCount !== undefined}<span class="count">{allCount}</span>{/if}</span>
      {#each games as game (game.name)}
        <span class="chip">
          <GameIcon name={game.name} steamAppId={game.steamAppId} size="1.5rem"><span class="game-dot"></span></GameIcon>
          <span class="name">{game.name}</span>
          <span class="count">{game.count}</span>
        </span>
      {/each}
      <span class="chip more">+{games.length} more <Icon name="chevronDown" size={14} /></span>
    </div>
  </div>
</div>

<style>
  .filter {
    position: relative;
    display: flex;
    flex-wrap: nowrap;
    gap: 0.5rem;
    min-width: 0;
  }

  /* Zero-size and clipped, so the full-length copy can't widen the page. */
  .measure-box {
    position: absolute;
    top: 0;
    left: 0;
    width: 0;
    height: 0;
    overflow: hidden;
  }

  .measure {
    display: flex;
    width: max-content;
    gap: 0.5rem;
    white-space: nowrap;
    visibility: hidden;
    pointer-events: none;
  }

  .chip {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 0.5rem;
    height: 2.1rem;
    padding: 0 0.6rem 0 0.85rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    color: var(--text-muted);
    font-size: 0.88rem;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background 0.15s,
      color 0.15s,
      border-color 0.15s,
      box-shadow 0.15s;
  }

  /* The round game icon sits close to the chip's edge, as the dot's padding would be too wide. */
  .chip:has(:global(.game-icon)) {
    padding-left: 0.3rem;
  }

  .chip.all {
    padding-right: 0.85rem;
  }

  .chip.all:has(.count) {
    padding-right: 0.6rem;
  }

  .chip.more {
    gap: 0.3rem;
    padding: 0 0.65rem 0 0.85rem;
  }

  .chip:hover,
  .chip.more.open {
    border-color: var(--border-strong);
    color: var(--text);
  }

  /* A game chip glows in its game's colour; "All games" (no --hue) in the accent. Without --hue,
     --tint is invalid, so var(--tint, var(--accent)) falls back to the accent. */
  .chip.active {
    --tint: hsl(var(--hue) 80% 62%);
    border-color: color-mix(in srgb, var(--tint, var(--accent)) 70%, transparent);
    background: color-mix(in srgb, var(--tint, var(--accent)) 14%, transparent);
    box-shadow: 0 0 18px -6px color-mix(in srgb, var(--tint, var(--accent)) 70%, transparent);
    color: var(--text);
  }

  .name {
    max-width: 14rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .count {
    min-width: 1.4rem;
    padding: 0.05rem 0.4rem;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.07);
    color: var(--text-muted);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }

  .chip.active .count {
    background: color-mix(in srgb, var(--tint, var(--accent)) 30%, transparent);
    color: var(--text);
  }

  .more-wrap {
    position: relative;
    flex-shrink: 0;
  }

  .menu {
    position: absolute;
    top: calc(100% + 0.4rem);
    left: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    width: 16rem;
    padding: 0.35rem;
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    background: var(--surface-2);
    box-shadow: var(--shadow);
    animation: menu-in 0.15s var(--ease-out);
  }

  .menu.end {
    right: 0;
    left: auto;
  }

  @keyframes menu-in {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }

  .search {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    margin-bottom: 0.3rem;
    padding: 0 0.6rem;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    color: var(--text-muted);
  }

  .search input {
    flex: 1;
    min-width: 0;
    height: 2rem;
    border: none;
    outline: none;
    background: none;
    color: var(--text);
    font: inherit;
    font-size: 0.88rem;
  }

  .search:focus-within {
    border-color: var(--border-strong);
  }

  .items {
    display: flex;
    flex-direction: column;
    max-height: 18rem;
    overflow-y: auto;
  }

  .items button {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 0.55rem;
    padding: 0.5rem 0.6rem;
    border: none;
    border-radius: 8px;
    background: none;
    color: var(--text-muted);
    font-size: 0.88rem;
    font-weight: 600;
    text-align: left;
    cursor: pointer;
  }

  .items button .name {
    flex: 1;
    max-width: none;
  }

  .items button:hover,
  .items button:focus-visible {
    background: var(--surface-3);
    color: var(--text);
    outline: none;
  }

  .none {
    padding: 0.5rem 0.6rem;
    color: var(--text-muted);
    font-size: 0.85rem;
  }
</style>
