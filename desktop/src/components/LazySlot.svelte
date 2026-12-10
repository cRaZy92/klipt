<script lang="ts">
  import type { Snippet } from "svelte";
  import { nearScreen } from "../lib/offscreen";

  // A grid cell that draws its card only near the screen (offscreen.ts); far away it's an empty
  // box as tall as the card was, so the page keeps its length and the scroll position holds.
  let { children }: { children: Snippet } = $props();

  let near = $state(true);
  let height = $state(0);
  /** Drawn again after being away: no entrance animation this time. */
  let again = $state(false);
  let slot: HTMLElement;

  function onchange(isNear: boolean, h: number) {
    if (isNear === near) return;
    // Keep a card that has the keyboard focus (or an open menu inside it).
    if (!isNear && slot.contains(document.activeElement)) return;
    if (!isNear) height = h;
    else again = true;
    near = isNear;
  }
</script>

<div class="lazy-slot" class:again bind:this={slot} use:nearScreen={onchange} style:height={near ? null : `${height}px`}>
  {#if near}{@render children()}{/if}
</div>

<style>
  /* The card inside fills the cell, as when it was the grid's own child. Its one column must be
     allowed to shrink: an implicit (auto) column grows to the card's min-content width, wider than
     the cell, and the card then spills over its neighbour. */
  .lazy-slot {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    min-width: 0;
  }

  .lazy-slot.again > :global(.rise) {
    animation: none;
  }
</style>
