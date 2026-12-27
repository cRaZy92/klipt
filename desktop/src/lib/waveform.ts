// Waveform peaks: per bucket, the loudest absolute sample over all channels.

/** Raises buckets `from`–`to` of `out` to the loudest sample of `channel` under each. */
function fill(out: Float32Array, channel: Float32Array, length: number, from: number, to: number) {
  const buckets = out.length;
  for (let b = from; b < to; b++) {
    const end = Math.min(channel.length, Math.floor(((b + 1) * length) / buckets));
    let max = out[b];
    for (let i = Math.floor((b * length) / buckets); i < end; i++) {
      const v = Math.abs(channel[i]);
      if (v > max) max = v;
    }
    out[b] = max;
  }
}

const longest = (channels: Float32Array[]) => channels.reduce((max, c) => Math.max(max, c.length), 0);

/** `buckets` values in 0–1; empty when there are no buckets or no samples. */
export function peaks(channels: Float32Array[], buckets: number): Float32Array {
  const length = longest(channels);
  if (buckets <= 0 || length === 0) return new Float32Array(0);
  const out = new Float32Array(buckets);
  for (const channel of channels) fill(out, channel, length, 0, buckets);
  return out;
}

/** The samples `peaksInSteps` reads at a time: a few milliseconds' work. */
export const STEP_SAMPLES = 2 ** 20;

/**
 * What `peaks` gives, read a step at a time with `pause` awaited between the steps, so the window
 * keeps drawing and answering meanwhile: an hour of sound is hundreds of millions of samples.
 * `pause` may throw to give up.
 */
export async function peaksInSteps(channels: Float32Array[], buckets: number, pause: () => Promise<void>): Promise<Float32Array> {
  const length = longest(channels);
  if (buckets <= 0 || length === 0) return new Float32Array(0);
  const out = new Float32Array(buckets);
  const step = Math.max(1, Math.floor((buckets * STEP_SAMPLES) / length));
  for (const channel of channels) {
    for (let b = 0; b < buckets; b += step) {
      if (b > 0 || channel !== channels[0]) await pause();
      fill(out, channel, length, b, Math.min(buckets, b + step));
    }
  }
  return out;
}

/**
 * `fine` peaks pooled down to `buckets` (the loudest of each group). Exactly what `peaks` would
 * give over the same samples when `fine.length` is a multiple of `buckets`; null otherwise.
 */
export function poolPeaks(fine: Float32Array, buckets: number): Float32Array | null {
  if (buckets <= 0 || fine.length < buckets || fine.length % buckets !== 0) return null;
  if (fine.length === buckets) return fine;
  const k = fine.length / buckets;
  const out = new Float32Array(buckets);
  for (let b = 0; b < buckets; b++) {
    let max = 0;
    for (let i = b * k; i < (b + 1) * k; i++) if (fine[i] > max) max = fine[i];
    out[b] = max;
  }
  return out;
}

/** Peaks as a byte each, to save them: finer than a lane can show. */
export function packPeaks(peaks: Float32Array): Uint8Array {
  return Uint8Array.from(peaks, (p) => Math.round(Math.min(1, p) * 255));
}

/** What `packPeaks` gave, as peaks again. */
export function unpackPeaks(bytes: Uint8Array): Float32Array {
  return Float32Array.from(bytes, (b) => b / 255);
}

/** `bytes` as base64, how they're sent to the core. */
export function toBase64(bytes: Uint8Array): string {
  let text = "";
  // In parts: a call takes only so many arguments.
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * One value per pixel for a lane `width` pixels wide showing the share `from`–`to` (0–1) of the
 * clip: the loudest bucket under each pixel, or the bucket a pixel falls in where there are fewer
 * buckets than pixels.
 */
export function windowPeaks(p: Float32Array, from: number, to: number, width: number): Float32Array {
  const out = new Float32Array(Math.max(0, Math.floor(width)));
  const n = p.length;
  if (!n || !out.length || !(to > from)) return out;
  const first = from * n;
  const per = ((to - from) * n) / out.length;
  for (let x = 0; x < out.length; x++) {
    const start = Math.min(n - 1, Math.max(0, Math.floor(first + x * per)));
    const end = Math.min(n, Math.max(start + 1, Math.floor(first + (x + 1) * per)));
    let max = 0;
    for (let i = start; i < end; i++) if (p[i] > max) max = p[i];
    out[x] = max;
  }
  return out;
}
