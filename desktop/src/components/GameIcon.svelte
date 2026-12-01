<script lang="ts">
  import type { Snippet } from "svelte";
  import { failedIcons, gameIconUrl } from "../lib/gameIcon";
  import { me } from "../lib/me.svelte";

  // A game's round icon (Steam's, else Discord's, via the server). Shows `children` instead
  // while logged out, for games without an icon, and when the picture fails to load.
  let {
    name,
    steamAppId,
    size,
    children,
  }: { name: string | null; steamAppId: number | null; size: string; children?: Snippet } = $props();

  const url = $derived(gameIconUrl(me.server, name, steamAppId));
  let failed = $state(false);
  $effect(() => {
    failed = !!url && failedIcons.has(url);
  });

  function fail() {
    if (url) failedIcons.add(url);
    failed = true;
  }
</script>

{#if url && !failed}
  <img class="game-icon" src={url} alt="" style:--size={size} onerror={fail} />
{:else}
  {@render children?.()}
{/if}

<style>
  .game-icon {
    flex: none;
    display: block;
    width: var(--size);
    height: var(--size);
    border-radius: 50%;
    object-fit: cover;
    background: var(--surface-3);
  }
</style>
