<script lang="ts">
  import { topReaction, type ClipReactions } from "@klipt/shared";

  let { counts }: { counts: ClipReactions["counts"] } = $props();
  const top = $derived(topReaction(counts));
</script>

{#if top}
  <span class="top-rx">{top.emoji} {top.count}</span>
{/if}

<style>
  .top-rx {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0 8px 0 6px;
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--text);
    font-weight: 600;
  }
</style>
