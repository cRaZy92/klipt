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
    loop
    playsinline
    disablepictureinpicture
    onloadedmetadata={loaded}
    onplaying={() => (preview.playing = true)}
    ontimeupdate={time}
  ></video>
{/if}

<style>
  .preview {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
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
