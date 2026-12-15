import { api } from "./api";
import { releaseVideo } from "./releaseVideo";

/** How long the pointer rests on a card's picture before its preview loads: passing over loads nothing. */
export const HOVER_DELAY_MS = 450;

/**
 * A card's hover preview: resting on the picture plays the clip muted and looping over it, to find
 * "the one where…" without opening it. One per card, drawn by `PreviewVideo`; `stop()` when the
 * pointer leaves or the card opens its clip.
 */
export class HoverPreview {
  /** What the <video> plays; null while there's no preview. */
  url = $state<string | null>(null);
  /** It has started playing (until then the picture shows, not a black frame). */
  playing = $state(false);
  video = $state<HTMLVideoElement>();
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** After the delay, asks `source` what to play; a null or failed answer leaves the picture. */
  start(source: () => Promise<string | null>) {
    clearTimeout(this.#timer);
    const timer = setTimeout(async () => {
      try {
        const url = await source();
        // Only if the pointer is still there (no stop or newer start since).
        if (this.#timer === timer) this.url = url;
      } catch {
        // No preview; the picture stays.
      }
    }, HOVER_DELAY_MS);
    this.#timer = timer;
  }

  stop() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    releaseVideo(this.video);
    this.url = null;
    this.playing = false;
  }
}

/**
 * Where to play a server clip's preview copy (`previewUrl`) from: the app's read-ahead cache, once
 * the whole copy is in it. Null (no preview, the picture stays) when it can't be had: streamed
 * from the server instead, WebKit's player kept jumping back to the start.
 */
export async function serverPreviewUrl(url: string): Promise<string | null> {
  try {
    return await api.previewVideoUrl(url);
  } catch {
    return null;
  }
}
