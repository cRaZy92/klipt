<script lang="ts">
  // The Effects lane's time area: `play` effects are blocks as long as the effect, freezes and
  // replacements are pins at their moment (labelled with the time they add), and an effect the
  // downloaded pack doesn't have is a grey "Effect missing" block. Effects can be dragged, not
  // stretched. Without a downloaded pack, the lane offers the download instead.
  import type { EffectAt, EffectView } from "../lib/api";
  import { moveEffect } from "../lib/effects";
  import { viewMs, viewPct, type TimeView } from "../lib/timelineView";
  import type { TrimRange } from "../lib/trim";
  import { t } from "../lib/i18n.svelte";
  import Icon from "./Icon.svelte";

  let {
    view,
    effects,
    pack,
    kept,
    selected,
    locked,
    download,
    onselect,
    onchange,
    ongesture,
    onremove,
    onpick,
    onseek,
    ondownload,
  }: {
    view: TimeView;
    effects: EffectAt[];
    /** The downloaded pack's effects by id (empty without a pack). */
    pack: Map<string, EffectView>;
    kept: TrimRange[];
    selected: number | null;
    locked: boolean;
    /** No pack here yet: the download's size, and its progress (0–1) while it runs. */
    download: { size: string; progress: number | null } | null;
    onselect: (i: number | null) => void;
    /** The effects after a drag (and the dragged one's new index). */
    onchange: (effects: EffectAt[], index: number) => void;
    /** A drag started (true) or ended (false): one drag is one undo step. */
    ongesture: (active: boolean) => void;
    onremove: (i: number) => void;
    /** The empty part of the lane was clicked at `ms`: open the picker there. */
    onpick: (ms: number) => void;
    onseek: (ms: number) => void;
    ondownload: () => void;
  } = $props();

  let area = $state<HTMLElement>();
  let drag: { i: number; offset: number; moved: boolean } | null = $state(null);

  const pct = (ms: number) => viewPct(ms, view);

  function msAt(e: PointerEvent): number {
    const rect = area!.getBoundingClientRect();
    return viewMs(e.clientX - rect.left, rect.width, view);
  }

  function down(e: PointerEvent, i: number) {
    if (e.button !== 0 || !area) return;
    e.preventDefault();
    e.stopPropagation();
    onselect(i);
    if (locked) {
      onseek(effects[i].atMs);
      return;
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { i, offset: msAt(e) - effects[i].atMs, moved: false };
    ongesture(true);
  }

  function move(e: PointerEvent) {
    if (!drag) return;
    const next = moveEffect(effects, drag.i, msAt(e) - drag.offset, kept);
    if (next.effects !== effects) {
      drag = { ...drag, i: next.index, moved: true };
      onchange(next.effects, next.index);
    }
  }

  function up() {
    if (!drag) return;
    const { i } = drag;
    drag = null;
    ongesture(false);
    if (effects[i]) onseek(effects[i].atMs);
  }

  function key(e: KeyboardEvent, i: number) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      onselect(i);
      onseek(effects[i].atMs);
    }
  }

  function areaDown(e: PointerEvent) {
    if (e.button !== 0 || !area) return;
    onselect(null);
    if (locked || download) return;
    onpick(msAt(e));
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="fx-area" bind:this={area} onpointerdown={areaDown}>
  {#if download}
    <button
      class="btn btn-sm fx-download"
      disabled={download.progress !== null}
      onpointerdown={(e) => e.stopPropagation()}
      onclick={ondownload}
    >
      {#if download.progress !== null}
        {t("effects.downloading", { pct: Math.round(download.progress * 100) })}
      {:else}
        <Icon name="download" size={13} /> {t("effects.download", { size: download.size })}
      {/if}
    </button>
  {/if}
  {#each effects as e, i (i)}
    {@const def = pack.get(e.effectId)}
    {@const pin = !def || def.clip !== "play"}
    {@const missing = !download && !def}
    {#if !download || def}
      <div
        class="fx"
        class:pin={pin && !missing}
        class:missing
        class:selected={selected === i}
        class:moving={drag?.i === i}
        role="button"
        tabindex="0"
        aria-label={missing ? t("effects.missing") : t("effects.aria", { name: def!.name, at: (e.atMs / 1000).toFixed(1) })}
        aria-pressed={selected === i}
        title={missing ? t("effects.missingTitle") : def!.name}
        style:left="{pct(e.atMs)}%"
        style:width={!pin && def ? `${pct(e.atMs + def.durationMs) - pct(e.atMs)}%` : undefined}
        onpointerdown={(ev) => down(ev, i)}
        onpointermove={move}
        onpointerup={up}
        onpointercancel={up}
        onlostpointercapture={up}
        onkeydown={(ev) => key(ev, i)}
      >
        {#if missing}
          <span class="fx-text">{t("effects.missing")}</span>
        {:else if pin}
          <span class="fx-text"><span class="mark" aria-hidden="true">▼</span>+{(def!.durationMs / 1000).toFixed(1)}s {def!.name}</span>
        {:else}
          <span class="fx-text"><Icon name="volume" size={11} /> {def!.name}</span>
        {/if}
        {#if selected === i && !locked}
          <button
            class="fx-remove"
            aria-label={t("effects.remove")}
            title={t("effects.removeKey")}
            onpointerdown={(ev) => ev.stopPropagation()}
            onclick={(ev) => {
              ev.stopPropagation();
              onremove(i);
            }}
          >
            <Icon name="close" size={11} />
          </button>
        {/if}
      </div>
    {/if}
  {/each}
</div>

<style>
  .fx-area {
    position: absolute;
    inset: 0;
    cursor: pointer;
    touch-action: none;
  }

  .fx-download {
    position: absolute;
    top: 50%;
    left: 0.25rem;
    transform: translateY(-50%);
    height: 1.6rem;
    z-index: 2;
  }

  .fx {
    position: absolute;
    top: 0.35rem;
    bottom: 0.35rem;
    display: flex;
    align-items: center;
    gap: 0.2rem;
    min-width: 6px;
    box-sizing: border-box;
    overflow: visible;
    border: 1px solid var(--accent);
    border-radius: 6px;
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: 0.72rem;
    white-space: nowrap;
    cursor: grab;
    touch-action: none;
  }

  /* A pin: a line at its moment, its label to the right. */
  .fx.pin {
    width: 2px;
    margin-left: -1px;
    padding: 0;
    border: none;
    border-radius: 0;
    background: var(--accent);
  }

  .fx.pin .fx-text {
    position: absolute;
    left: 4px;
    padding: 0 0.3rem;
    border-radius: 4px;
    background: var(--accent-soft);
  }

  .fx.missing {
    width: 7rem;
    border-color: var(--border);
    background: var(--surface-2, rgba(128, 128, 128, 0.25));
    color: var(--text-muted);
  }

  .fx:not(.pin) .fx-text {
    overflow: hidden;
    padding: 0 0.35rem;
    text-overflow: ellipsis;
  }

  .fx.selected {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
    z-index: 1;
  }

  .fx.moving {
    cursor: grabbing;
  }

  .mark {
    font-size: 0.6rem;
  }

  .fx-remove {
    position: absolute;
    top: -0.45rem;
    right: -0.45rem;
    display: grid;
    place-items: center;
    width: 1rem;
    height: 1rem;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: var(--accent);
    color: #fff;
    cursor: pointer;
    z-index: 2;
  }

  .fx.pin .fx-remove {
    right: auto;
    left: -0.45rem;
  }
</style>
