<script lang="ts">
  import { labelColor, labels } from "../lib/labels.svelte";

  /** A clip's labels as small coloured pills (ids of deleted labels are skipped). */
  let { ids }: { ids: string[] } = $props();

  const shown = $derived(labels.list.filter((l) => ids.includes(l.id)));
</script>

{#if shown.length > 0}
  <ul class="pills">
    {#each shown as label (label.id)}
      <li style:--c={labelColor(label.color)} title={label.name}>{label.name}</li>
    {/each}
  </ul>
{/if}

<style>
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    margin: 0.35rem 0 0;
    padding: 0;
    list-style: none;
  }

  li {
    overflow: hidden;
    max-width: 9rem;
    padding: 0.05rem 0.45rem;
    border: 1px solid color-mix(in srgb, var(--c) 45%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--c) 14%, transparent);
    color: color-mix(in srgb, var(--c) 70%, var(--text));
    font-size: 0.72rem;
    font-weight: 600;
    line-height: 1.35;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
