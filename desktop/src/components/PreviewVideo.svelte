<script lang="ts">
  import type { HoverPreview } from "../lib/hoverPreview.svelte";

  // A card's hover preview, over its picture once it plays. Loops `from`–`to` (seconds; `to` null
  // is the end), so an edited local clip shows only what it keeps.
  let { preview, from = 0, to = null }: { preview: HoverPreview; from?: number; to?: number | null } = $props();

  // The card is going: no timer or player left behind.
  $effect(() => () => preview.stop());

  function loaded(e: Event) {
    if (from > 0) (e.currentTarget as HTMLVideoElement).currentTime = from;
  }

  /**
   * Loops by hand: WebKitGTK's `loop` jumps back to the start a couple of seconds in, then plays on
   * with its position off (tested on 2.54; without `loop` the same file plays through cleanly).
   */
  function again(e: Event) {
    const video = e.currentTarget as HTMLVideoElement;
    video.currentTime = from;
    video.play().catch(() => {});
  }

  function time(e: Event) {
    const video = e.currentTarget as HTMLVideoElement;
    if (to !== null && video.currentTime >= to) video.currentTime = from;
  }
</script>

{#if preview.url}
  <video
    bind:this={preview.video}
    class="preview"
    class:shown={preview.playing}
    src={preview.url}
    muted
    autoplay
    playsinline
    disablepictureinpicture
    onloadedmetadata={loaded}
    onplaying={() => (preview.playing = true)}
    ontimeupdate={time}
    onended={again}
  ></video>
{/if}

<style>
  .preview {
    position: absolute;
    /* A pixel past every edge (the card clips it), so the thumbnail can't show
       through a rounding gap at the fractional edge of a 16:9 box. */
    inset: -1px;
    width: calc(100% + 2px);
    height: calc(100% + 2px);
    object-fit: cover;
    background: #000;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s;
  }

  .preview.shown {
    opacity: 1;
  }
</style>
