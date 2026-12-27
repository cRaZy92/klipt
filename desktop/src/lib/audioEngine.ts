// Plays every audio track through Web Audio on one clock, skipping removed parts exactly by
// scheduling each kept part as its own source. The editor follows `positionMs` with the video.

import { clipMsAt, schedule, segmentAt, type Segment, AUDIO_LEAD_MS } from "./playSchedule";
import type { TrimRange } from "./trim";
import { peaks, peaksInSteps, poolPeaks } from "./waveform";
import type { AudioRange } from "./api";
import { gainPoints } from "./audioParts";
import { PIECE_MS } from "./soundPieces";

/** The finest waveform kept per track; coarser ones are pooled from it (a multiple of 4096). */
export const FINE_PEAK_BUCKETS = 2 ** 18;

const LEAD_S = AUDIO_LEAD_MS / 1000;

/**
 * The most memory the decoded tracks may take together. Web Audio holds every track whole, as
 * 32-bit samples per channel: about 23 MB a minute per stereo track at 48 kHz, so an hour-long
 * full recording with game and mic needed close to 3 GB and could take the app down.
 */
export const DECODED_AUDIO_BUDGET = 768 * 1024 * 1024;
/** The lowest rate Web Audio is sure to accept. */
const MIN_SAMPLE_RATE = 8000;

/**
 * The sample rate to decode `tracks` tracks of `durationMs` at, to stay within
 * DECODED_AUDIO_BUDGET (counting them as stereo); undefined, the device's own rate, when that fits
 * anyway. Only the editor's preview sounds duller: uploads and exports use the file's sound.
 */
export function previewSampleRate(durationMs: number, tracks: number): number | undefined {
  const seconds = durationMs / 1000;
  if (!(seconds > 0) || tracks <= 0) return undefined;
  const rate = Math.floor(DECODED_AUDIO_BUDGET / (seconds * tracks * 2 * 4));
  return rate >= 48_000 ? undefined : Math.max(MIN_SAMPLE_RATE, rate);
}

/** A context at `sampleRate` when given and accepted, else at the device's rate. */
function defaultContext(sampleRate?: number): AudioContext {
  if (sampleRate) {
    try {
      return new AudioContext({ sampleRate });
    } catch {
      // Refused: the device's rate it is.
    }
  }
  return new AudioContext();
}

/** The rate of the raw samples of a piece (`PIECE_RATE` in the core's `ffmpeg.rs`). */
const PIECE_RATE = 48_000;

interface Track {
  /** All its samples; null while it loads. */
  buffer: AudioBuffer | null;
  /** Until then: pieces of `PIECE_MS`, by index. */
  pieces: Map<number, AudioBuffer>;
  /** The fader for its muted parts, and its volume. */
  parts: GainNode;
  gain: GainNode;
  /** What plays now. */
  sources: AudioBufferSourceNode[];
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private tracks = new Map<string, Track>();
  /** The muted and turned-down parts per track key (that track's own). */
  private partLists = new Map<string, AudioRange[]>();
  private peakCache = new Map<string, Float32Array>();
  /** Per track, its waveform (FINE_PEAK_BUCKETS) from the last time the clip was open. */
  private savedWaves = new Map<string, Float32Array>();
  /** Per track, the last part's peaks `peaksRange` made (one, so panning doesn't pile them up). */
  private windowCache = new Map<string, { id: string; peaks: Float32Array }>();
  private segments: Segment[] = [];
  private startedAt = 0;
  playing = false;
  /** Stops the loads still running when the engine is closed. */
  private loads = new AbortController();

  constructor(private makeContext: (sampleRate?: number) => AudioContext = defaultContext) {}

  /** The context, made at `sampleRate` (see `previewSampleRate`) the first time. */
  private context(sampleRate?: number): AudioContext {
    if (!this.ctx) {
      this.ctx = this.makeContext(sampleRate);
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  /**
   * Gets ready to play the tracks `keys`: from here on `play` works, and each track is heard as
   * soon as its sound is there (`load`, `addPiece`). Throws when there's no Web Audio.
   */
  open(keys: string[], sampleRate?: number) {
    this.context(sampleRate);
    for (const key of keys) this.track(key);
  }

  private track(key: string): Track {
    let track = this.tracks.get(key);
    if (!track) {
      const ctx = this.context();
      const gain = ctx.createGain();
      gain.connect(this.master!);
      const parts = ctx.createGain();
      parts.connect(gain);
      track = { buffer: null, pieces: new Map(), parts, gain, sources: [] };
      this.tracks.set(key, track);
    }
    return track;
  }

  /**
   * Piece `index` of track `key`, as interleaved 16-bit stereo samples: it plays until the track is
   * loaded whole, at once if the playhead is there. Nothing for a track that is, or isn't open.
   */
  addPiece(key: string, index: number, samples: Int16Array) {
    const track = this.tracks.get(key);
    const length = Math.floor(samples.length / 2);
    if (!track || track.buffer || length === 0) return;
    const buffer = this.context().createBuffer(2, length, PIECE_RATE);
    for (const channel of [0, 1]) {
      const out = buffer.getChannelData(channel);
      for (let i = 0; i < length; i++) out[i] = samples[2 * i + channel] / 32768;
    }
    track.pieces.set(index, buffer);
    if (this.playing) this.start(track, buffer, this.joinAt(), index * PIECE_MS, PIECE_MS);
  }

  /** The waveform of track `key` saved the last time: `peaks` has it before the track is loaded. */
  setWave(key: string, wave: Float32Array) {
    if (wave.length === FINE_PEAK_BUCKETS) this.savedWaves.set(key, wave);
  }

  hasSavedWave(key: string): boolean {
    return this.savedWaves.has(key);
  }

  /** Forgets piece `index` of every track (one that plays now plays on). */
  dropPiece(index: number) {
    for (const track of this.tracks.values()) track.pieces.delete(index);
  }

  /** When (on the context's clock) sound added while playing starts. */
  private joinAt(): number {
    return this.ctx!.currentTime + LEAD_S;
  }

  /**
   * Schedules `buffer`, the clip's sound from `fromMs` on (`lengthMs` of it), in every part of the
   * clip playing now, leaving out what plays before `notBefore` on the context's clock.
   */
  private start(track: Track, buffer: AudioBuffer, notBefore = 0, fromMs = 0, lengthMs = Infinity) {
    for (const seg of this.segments) {
      let from = Math.max(seg.from, fromMs);
      const to = Math.min(seg.to, fromMs + lengthMs);
      let when = this.startedAt + seg.at + (from - seg.from) / 1000;
      if (when < notBefore) {
        from += (notBefore - when) * 1000;
        when = notBefore;
      }
      if (to <= from) continue;
      const source = this.ctx!.createBufferSource();
      source.buffer = buffer;
      source.connect(track.parts);
      source.start(when, (from - fromMs) / 1000, (to - from) / 1000);
      track.sources.push(source);
    }
  }

  /** A track's whole sound is there: it takes over from the pieces, also while playing. */
  private takeOver(track: Track, buffer: AudioBuffer) {
    track.buffer = buffer;
    track.pieces.clear();
    if (!this.playing) return;
    const at = this.joinAt();
    stopAll(track.sources, at);
    track.sources = [];
    this.start(track, buffer, at);
  }

  /**
   * Loads the tracks whole, each playing (`takeOver`) as soon as it's decoded; returns the keys
   * that failed (they are skipped when playing).
   */
  async load(
    tracks: { key: string; url: string }[],
    onProgress?: (loaded: number, total: number | null) => void,
    sampleRate?: number,
  ): Promise<string[]> {
    const ctx = this.context(sampleRate);
    const { signal } = this.loads;
    // Bytes read and expected per track; the total is unknown until every size is.
    const loaded = tracks.map(() => 0);
    const sizes: (number | null)[] = tracks.map(() => null);
    const report = () => {
      const total = sizes.every((s) => s !== null) ? sizes.reduce<number>((a, s) => a + (s ?? 0), 0) : null;
      onProgress?.(loaded.reduce((a, b) => a + b, 0), total);
    };
    const results = await Promise.all(
      tracks.map(async ({ key, url }, i) => {
        try {
          const data = await readAll(await fetch(url, { signal }), (bytes, size) => {
            loaded[i] = bytes;
            sizes[i] = size;
            report();
          });
          const buffer = await ctx.decodeAudioData(data);
          // Closed meanwhile: a decoded track is far too big to keep around.
          signal.throwIfAborted();
          for (const id of [...this.peakCache.keys()]) {
            if (id.startsWith(`${key}:`)) this.peakCache.delete(id);
          }
          this.windowCache.delete(key);
          this.takeOver(this.track(key), buffer);
          // The waveform now, in steps: read all at once when it's first drawn, a long recording
          // froze the window.
          const wave =
            this.savedWaves.get(key) ??
            (await peaksInSteps(channelsOf(buffer), FINE_PEAK_BUCKETS, async () => {
              await nextTask();
              signal.throwIfAborted();
            }));
          this.peakCache.set(`${key}:${FINE_PEAK_BUCKETS}`, wave);
          return null;
        } catch {
          return key;
        }
      }),
    );
    return results.filter((k): k is string => k !== null);
  }

  /**
   * Waveform peaks of a track, cached per key and bucket count; null if it's neither loaded nor
   * has a saved waveform. `load` read the samples into FINE_PEAK_BUCKETS; a count that divides it is
   * pooled from that.
   */
  peaks(key: string, buckets: number): Float32Array | null {
    const id = `${key}:${buckets}`;
    const cached = this.peakCache.get(id);
    if (cached) return cached;
    const buffer = this.tracks.get(key)?.buffer;
    const fine = this.peakCache.get(`${key}:${FINE_PEAK_BUCKETS}`) ?? this.savedWaves.get(key);
    const made = (fine && poolPeaks(fine, buckets)) ?? (buffer ? peaks(channelsOf(buffer), buckets) : null);
    if (made) this.peakCache.set(id, made);
    return made;
  }

  /**
   * Waveform peaks of part of a loaded track, the share `from`–`to` (0–1) of it, read straight
   * from the samples: detail for a zoomed-in timeline finer than FINE_PEAK_BUCKETS over the whole
   * track gives (long recordings). The last part per track is cached; null if not loaded.
   */
  peaksRange(key: string, from: number, to: number, buckets: number): Float32Array | null {
    const buffer = this.tracks.get(key)?.buffer;
    if (!buffer) return null;
    const id = `${from}:${to}:${buckets}`;
    const hit = this.windowCache.get(key);
    if (hit?.id === id) return hit.peaks;
    const channels = channelsOf(buffer);
    const length = channels.reduce((max, c) => Math.max(max, c.length), 0);
    const start = Math.min(length, Math.max(0, Math.floor(from * length)));
    const end = Math.min(length, Math.max(start, Math.floor(to * length)));
    const result = peaks(
      channels.map((c) => c.subarray(start, end)),
      buckets,
    );
    this.windowCache.set(key, { id, peaks: result });
    return result;
  }

  setGain(key: string, gain: number) {
    const track = this.tracks.get(key);
    if (track) track.gain.gain.value = gain;
  }

  /**
   * The muted and turned-down parts of track `key` (its own only). While playing, the rest of the
   * playback follows them at once.
   */
  setParts(key: string, parts: AudioRange[]) {
    this.partLists.set(key, parts);
    const track = this.tracks.get(key);
    if (track) this.scheduleParts(track.parts, parts);
  }

  /**
   * Schedules `node`'s gain for `parts` over every part of the clip playing now, on the audio
   * clock: straight lines between the corners `gainPoints` gives, so it matches the export.
   */
  private scheduleParts(node: GainNode, parts: AudioRange[]) {
    const param = node.gain;
    param.cancelScheduledValues(0);
    if (!this.playing || parts.length === 0) {
      param.value = 1;
      return;
    }
    for (const seg of this.segments) {
      const at = (ms: number) => this.startedAt + seg.at + (ms - seg.from) / 1000;
      const points = gainPoints(parts, seg.from, seg.to);
      param.setValueAtTime(points[0].gain, at(points[0].ms));
      for (const point of points.slice(1)) param.linearRampToValueAtTime(point.gain, at(point.ms));
    }
  }

  setMaster(gain: number) {
    this.context();
    this.master!.gain.value = gain;
  }

  play(fromMs: number, kept: TrimRange[]) {
    this.stop();
    const ctx = this.context();
    void ctx.resume();
    this.segments = schedule(fromMs, kept);
    this.startedAt = ctx.currentTime + LEAD_S;
    for (const track of this.tracks.values()) {
      if (track.buffer) this.start(track, track.buffer);
      else for (const [index, piece] of track.pieces) this.start(track, piece, 0, index * PIECE_MS, PIECE_MS);
    }
    this.playing = true;
    for (const [key, track] of this.tracks) this.scheduleParts(track.parts, this.partLists.get(key) ?? []);
  }

  stop() {
    for (const track of this.tracks.values()) {
      stopAll(track.sources);
      track.sources = [];
    }
    this.segments = [];
    this.playing = false;
  }

  /** The clip position on the audio clock; null when stopped or past the end. */
  positionMs(): number | null {
    if (!this.playing || !this.ctx) return null;
    return clipMsAt(this.ctx.currentTime - this.startedAt, this.segments);
  }

  /** The segment playing now; null when stopped or past the end. */
  segment(): Segment | null {
    if (!this.playing || !this.ctx) return null;
    return segmentAt(this.ctx.currentTime - this.startedAt, this.segments);
  }

  /** The part that plays after the one playing now; null when stopped or on the last part. */
  nextSegment(): Segment | null {
    const seg = this.segment();
    return seg ? (this.segments[this.segments.indexOf(seg) + 1] ?? null) : null;
  }

  close() {
    this.stop();
    this.loads.abort();
    this.loads = new AbortController();
    void this.ctx?.close();
    this.ctx = null;
    this.master = null;
    this.tracks.clear();
    this.partLists.clear();
    this.peakCache.clear();
    this.savedWaves.clear();
    this.windowCache.clear();
  }
}

/**
 * Lets the window draw and answer, then carries on. A message, not a timer: those are slowed to
 * one a second while the window is hidden.
 */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

/** Stops `sources`, at `when` on the context's clock or now. */
function stopAll(sources: AudioBufferSourceNode[], when?: number) {
  for (const source of sources) {
    try {
      source.stop(when);
    } catch {
      // already ended
    }
  }
}

function channelsOf(buffer: AudioBuffer): Float32Array[] {
  return Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
}

/** A response's body, reporting the bytes read so far and its size (null when not given). */
async function readAll(response: Response, progress: (bytes: number, size: number | null) => void): Promise<ArrayBuffer> {
  const size = Number(response.headers.get("content-length")) || null;
  const reader = response.body?.getReader();
  if (!reader) {
    const data = await response.arrayBuffer();
    progress(data.byteLength, data.byteLength);
    return data;
  }
  // Read straight into one buffer of the right size: collected in pieces and joined at the end, a
  // long recording's sound took twice its size.
  let data = new Uint8Array(size ?? 0);
  let bytes = 0;
  progress(0, size);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.byteLength > data.byteLength) {
      const bigger = new Uint8Array(Math.max(bytes + value.byteLength, data.byteLength * 2));
      bigger.set(data.subarray(0, bytes));
      data = bigger;
    }
    data.set(value, bytes);
    bytes += value.byteLength;
    progress(bytes, size === null ? null : Math.max(size, bytes));
  }
  return bytes === data.byteLength ? data.buffer : data.buffer.slice(0, bytes);
}
