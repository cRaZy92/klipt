<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import type { LabelFilter } from "../lib/myClips";
  import { labelColor, labels } from "../lib/labels.svelte";
  import Icon from "./Icon.svelte";

  /**
   * The Labels row of My clips. Click a label: only clips with it (several: with all of them).
   * Right-click: hide clips with it. "No label": only clips without one.
   */
  let {
    filter,
    counts,
    none,
    onchange,
  }: {
    filter: LabelFilter;
    counts: Map<string, number>;
    /** Clips without a label. */
    none: number;
    onchange: (f: LabelFilter) => void;
  } = $props();

  const without = (list: string[], id: string) => list.filter((x) => x !== id);

  function click(id: string) {
    const only = filter.only.includes(id) ? without(filter.only, id) : [...filter.only, id];
    onchange({ only, hide: without(filter.hide, id), none: false });
  }

  function hide(e: MouseEvent, id: string) {
    e.preventDefault();
    const hidden = filter.hide.includes(id) ? without(filter.hide, id) : [...filter.hide, id];
    onchange({ ...filter, only: without(filter.only, id), hide: hidden });
  }

  function toggleNone() {
    onchange({ only: [], hide: filter.hide, none: !filter.none });
  }
</script>

<div class="filter" role="group" aria-label={t("labels.filter")}>
  <span class="lead"><Icon name="label" size={14} /> {t("labels.filter")}</span>
  {#each labels.list as label (label.id)}
    {@const on = filter.only.includes(label.id)}
    {@const hidden = filter.hide.includes(label.id)}
    <button
      class="chip"
      class:on
      class:hidden
      aria-pressed={on}
      style:--c={labelColor(label.color)}
      title={t("labels.hideTitle")}
      onclick={() => click(label.id)}
      oncontextmenu={(e) => hide(e, label.id)}
    >
      {#if hidden}<Icon name="eyeOff" size={13} />{:else}<span class="dot"></span>{/if}
      <span class="name">{label.name}</span>
      <span class="count">{counts.get(label.id) ?? 0}</span>
    </button>
  {/each}
  <button class="chip none" class:on={filter.none} aria-pressed={filter.none} onclick={toggleNone}>
    <span class="dot hollow"></span>
    {t("labels.none")}
    <span class="count">{none}</span>
  </button>
</div>

<style>
  .filter {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }

  .lead {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    margin-right: 0.2rem;
    color: var(--text-faint);
    font-size: 0.82rem;
    font-weight: 600;
  }

  .chip {
    --c: var(--text-faint);
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    height: 1.75rem;
    padding: 0 0.55rem 0 0.65rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    color: var(--text-muted);
    font-size: 0.82rem;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background 0.15s,
      color 0.15s,
      border-color 0.15s;
  }

  .chip:hover {
    border-color: var(--border-strong);
    color: var(--text);
  }

  .chip.on {
    border-color: color-mix(in srgb, var(--c) 70%, transparent);
    background: color-mix(in srgb, var(--c) 16%, transparent);
    color: var(--text);
  }

  .chip.hidden {
    color: var(--text-faint);
  }

  .chip.hidden .name {
    text-decoration: line-through;
  }

  .dot {
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 50%;
    background: var(--c);
  }

  .dot.hollow {
    border: 1.5px solid var(--text-faint);
    background: none;
  }

  .count {
    color: var(--text-faint);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
  }
</style>
