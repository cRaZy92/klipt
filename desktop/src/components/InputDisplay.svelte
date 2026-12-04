<script lang="ts">
  // The input display over the editor's video: the keys used in the clip, lit while held. Drawn
  // like the export (src-tauri/src/inputs/ass.rs): sized from the picture's height, never
  // zoomed or blurred. Drag it to move it.
  import type { InputDisplay, InputLayout, Press } from "../lib/api";
  import { t } from "../lib/i18n.svelte";
  import { arrowPoints, clampDisplay, cornerRadius, DARK_EDGE, DARK_FILL, keyPx, labelPx, LIT_COLOUR, litAt } from "../lib/inputDisplay";

  let {
    layout,
    presses,
    display,
    rect,
    positionMs,
    editable,
    onmove,
    ongesture,
  }: {
    layout: InputLayout;
    presses: Press[];
    display: InputDisplay;
    /** Where the picture shows on the stage, in stage pixels. */
    rect: { left: number; top: number; width: number; height: number };
    /** The playhead, in ms into the file. */
    positionMs: number;
    editable: boolean;
    /** The display's new centre, as fractions of the frame. */
    onmove: (x: number, y: number) => void;
    /** A drag started (true) or ended (false): one drag is one undo step. */
    ongesture: (active: boolean) => void;
  } = $props();

  const unit = $derived(keyPx(display.size, rect.height));
  const centre = $derived(clampDisplay(display, layout, rect));
  const width = $derived(layout.width * unit);
  const height = $derived(layout.height * unit);
  const lit = $derived(litAt(presses, positionMs, display.offsetMs));
  const border = $derived(Math.max(1, Math.round(unit * 0.04)));

  let drag: { x: number; y: number; cx: number; cy: number } | null = null;

  function down(e: PointerEvent) {
    if (!editable || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, cx: centre.x, cy: centre.y };
    ongesture(true);
  }

  function move(e: PointerEvent) {
    if (!drag || !rect.width || !rect.height) return;
    const next = { ...display, x: drag.cx + (e.clientX - drag.x) / rect.width, y: drag.cy + (e.clientY - drag.y) / rect.height };
    const c = clampDisplay(next, layout, rect);
    onmove(c.x, c.y);
  }

  function up() {
    if (!drag) return;
    drag = null;
    ongesture(false);
  }
</script>

<div class="input-layer" style:left="{rect.left}px" style:top="{rect.top}px" style:width="{rect.width}px" style:height="{rect.height}px">
  <div
    class="keys"
    class:editable
    role="presentation"
    title={editable ? t("editor.inputsDrag") : undefined}
    style:left="{centre.x * rect.width - width / 2}px"
    style:top="{centre.y * rect.height - height / 2}px"
    style:width="{width}px"
    style:height="{height}px"
    onpointerdown={down}
    onpointermove={move}
    onpointerup={up}
    onpointercancel={up}
  >
    {#each layout.keys as k (k.key)}
      {@const on = lit.has(k.key)}
      <div
        class="key"
        style:left="{k.x * unit}px"
        style:top="{k.y * unit}px"
        style:width="{k.w * unit}px"
        style:height="{k.h * unit}px"
        style:background={on ? LIT_COLOUR : DARK_FILL}
        style:border="{border}px solid {on ? LIT_COLOUR : DARK_EDGE}"
        style:border-radius={cornerRadius(k.radii, unit)}
        style:font-size="{labelPx(k.label, unit, k.w * unit)}px"
      >
        {#if k.arrow}
          <svg viewBox="0 0 1 1" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
            <polygon points={arrowPoints(k.arrow)} fill="white" />
          </svg>
        {:else}
          {k.label}
        {/if}
      </div>
    {/each}
  </div>
</div>

<style>
  .input-layer {
    position: absolute;
    pointer-events: none;
  }
  .keys {
    position: absolute;
    pointer-events: none;
  }
  .keys.editable {
    pointer-events: auto;
    cursor: move;
    touch-action: none;
  }
  .key {
    position: absolute;
    box-sizing: border-box;
    display: grid;
    place-items: center;
    color: white;
    font-family: "Klipt Subtitles", sans-serif;
    font-weight: 700;
    line-height: 1;
    user-select: none;
  }
  .key svg {
    width: 100%;
    height: 100%;
  }
</style>
