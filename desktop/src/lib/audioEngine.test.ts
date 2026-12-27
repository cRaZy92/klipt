import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioEngine, DECODED_AUDIO_BUDGET, FINE_PEAK_BUCKETS, previewSampleRate } from "./audioEngine";

const skip = [
  { start: 0, end: 2000 },
  { start: 3000, end: 5000 },
];

function fakeContext() {
  const starts: { url: string; when: number; offset: number; duration: number }[] = [];
  const stops: string[] = [];
  /** When each was told to stop (undefined: at once). */
  const stopTimes: (number | undefined)[] = [];
  type Param = { value: number; events: [string, number, number][] };
  const gains: { gain: Param; connected: unknown }[] = [];
  const ctx = {
    currentTime: 10,
    destination: { dest: true },
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    decodeAudioData: async (data: ArrayBuffer) => {
      const url = new TextDecoder().decode(data);
      if (url === "bad") throw new Error("decode");
      return {
        url,
        numberOfChannels: 1,
        getChannelData: () =>
          new Float32Array(url === "loud" ? [0.8, 0, 0, 0] : [0, 0.5, -1, 0.25]),
      };
    },
    createGain() {
      const gain: Param & Record<string, unknown> = {
        value: 1,
        events: [],
        cancelScheduledValues: () => (gain.events = []),
        setValueAtTime: (v: number, t: number) => gain.events.push(["set", v, t]),
        linearRampToValueAtTime: (v: number, t: number) => gain.events.push(["ramp", v, t]),
      };
      const g = { gain, connected: null as unknown, connect(n: unknown) { g.connected = n; } };
      gains.push(g);
      return g;
    },
    createBuffer(channels: number, length: number, sampleRate: number) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { url: `piece@${sampleRate}`, numberOfChannels: channels, getChannelData: (c: number) => data[c] };
    },
    createBufferSource() {
      const s = {
        buffer: null as { url: string } | null,
        connect() {},
        start(when: number, offset: number, duration: number) {
          starts.push({ url: s.buffer!.url, when, offset, duration });
        },
        stop(when?: number) {
          stops.push(s.buffer!.url);
          stopTimes.push(when);
        },
      };
      return s;
    },
  };
  return { ctx, starts, stops, stopTimes, gains };
}

function stubFetch() {
  vi.stubGlobal("fetch", async (url: string) => {
    const body = new TextEncoder().encode(url === "bad" ? "bad" : url);
    return new Response(body, { headers: { "content-length": String(body.byteLength) } });
  });
}

async function loaded(keys = ["game", "mic"], urls: Record<string, string> = {}) {
  stubFetch();
  const f = fakeContext();
  const engine = new AudioEngine(() => f.ctx as unknown as AudioContext);
  const failed = await engine.load(keys.map((key) => ({ key, url: urls[key] ?? key })));
  return { ...f, engine, failed };
}

afterEach(() => vi.unstubAllGlobals());

describe("AudioEngine", () => {
  it("skips a track that fails to load", async () => {
    const { engine, failed, starts } = await loaded(["game", "mic"], { mic: "bad" });
    expect(failed).toEqual(["mic"]);
    engine.setGain("mic", 0.3);
    engine.play(1500, skip);
    expect(starts.length).toBe(2);
    expect(starts.every((s) => s.url === "game")).toBe(true);
  });

  it("reports the bytes loaded, with the total once every size is known", async () => {
    stubFetch();
    const f = fakeContext();
    const engine = new AudioEngine(() => f.ctx as unknown as AudioContext);
    const seen: [number, number | null][] = [];
    await engine.load([{ key: "game", url: "game" }, { key: "mic", url: "mic" }], (l, t) => seen.push([l, t]));
    expect(seen.at(-1)).toEqual([7, 7]);
    expect(seen.every(([l, t]) => t === null || l <= t)).toBe(true);
  });

  it("reads a body in pieces, whatever size it was said to be", async () => {
    const f = fakeContext();
    for (const size of ["11", "4", "500", null]) {
      vi.stubGlobal("fetch", async () => {
        const body = new ReadableStream({
          start(c) {
            for (const piece of ["loud", "-and", "-on"]) c.enqueue(new TextEncoder().encode(piece));
            c.close();
          },
        });
        return new Response(body, size ? { headers: { "content-length": size } } : {});
      });
      const read: string[] = [];
      const ctx = { ...f.ctx, decodeAudioData: (d: ArrayBuffer) => (read.push(new TextDecoder().decode(d)), f.ctx.decodeAudioData(d)) };
      const engine = new AudioEngine(() => ctx as unknown as AudioContext);
      expect(await engine.load([{ key: "game", url: "game" }])).toEqual([]);
      expect(read).toEqual(["loud-and-on"]);
    }
  });

  it("closed while loading: stops the download and keeps no track", async () => {
    let signal: AbortSignal | undefined;
    let answer = () => {};
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      signal = init.signal!;
      return new Promise<Response>((resolve) => (answer = () => resolve(new Response(url))));
    });
    const f = fakeContext();
    const engine = new AudioEngine(() => f.ctx as unknown as AudioContext);
    const loading = engine.load([{ key: "game", url: "game" }]);
    engine.close();
    expect(signal!.aborted).toBe(true);
    answer();
    expect(await loading).toEqual(["game"]);
    expect(engine.peaks("game", 2)).toBeNull();
  });

  it("makes its context at the sample rate asked for", async () => {
    stubFetch();
    const f = fakeContext();
    const rates: (number | undefined)[] = [];
    const engine = new AudioEngine((rate) => {
      rates.push(rate);
      return f.ctx as unknown as AudioContext;
    });
    await engine.load([{ key: "game", url: "game" }], undefined, 22_050);
    expect(rates).toEqual([22_050]);
  });

  it("schedules one source per track per segment", async () => {
    const { engine, starts } = await loaded();
    engine.play(1500, skip);
    expect(starts.length).toBe(4);
    expect(engine.playing).toBe(true);
    const game = starts.filter((s) => s.url === "game");
    expect(game[0]).toMatchObject({ offset: 1.5, duration: 0.5 });
    expect(game[0].when).toBeCloseTo(10.05);
    expect(game[1]).toMatchObject({ offset: 3, duration: 2 });
    expect(game[1].when).toBeCloseTo(10.55);
  });

  it("sets gain values", async () => {
    const { engine, gains } = await loaded();
    engine.setGain("game", 0.5);
    engine.setMaster(0.8);
    const values = gains.map((g) => g.gain.value);
    expect(values).toContain(0.5);
    expect(values).toContain(0.8);
  });

  it("follows a track's muted parts on the audio clock, across a skipped part", async () => {
    const { engine, gains } = await loaded(["game"]);
    // The game's fader for parts is the one fed by its sources: the last gain made.
    const fader = gains.at(-1)!.gain;
    engine.setParts("game", [{ track: 0, startMs: 1800, endMs: 3500, level: 0 }]);
    expect(fader.events).toEqual([]);
    engine.play(1500, skip);
    const at = (s: number) => +s.toFixed(3);
    expect(fader.events.map(([k, v, t]) => [k, v, at(t)])).toEqual([
      // 1500–2000 plays from 10.05 s: the part starts at 1800 and fades down for 30 ms.
      ["set", 1, 10.05],
      ["ramp", 1, 10.35],
      ["ramp", 0, 10.38],
      ["ramp", 0, 10.55],
      // 3000–5000 from 10.55 s: still muted until 3470, back up at 3500.
      ["set", 0, 10.55],
      ["ramp", 0, 11.02],
      ["ramp", 1, 11.05],
      ["ramp", 1, 12.55],
    ]);
    // Removing the part while playing takes effect at once.
    engine.setParts("game", []);
    expect(fader.events).toEqual([]);
    expect(fader.value).toBe(1);
  });

  it("stops every source", async () => {
    const { engine, stops } = await loaded();
    engine.play(0, skip);
    engine.stop();
    expect(stops.length).toBe(4);
    expect(engine.playing).toBe(false);
    expect(engine.positionMs()).toBeNull();
    expect(engine.segment()).toBeNull();
  });

  it("reports the position and segment on the audio clock", async () => {
    const { engine, ctx } = await loaded();
    engine.play(1500, skip);
    ctx.currentTime = 10.05 + 0.25;
    expect(engine.positionMs()).toBe(1750);
    expect(engine.segment()).toEqual({ at: 0, from: 1500, to: 2000 });
    ctx.currentTime = 10.05 + 0.75;
    expect(engine.positionMs()).toBe(3250);
    expect(engine.segment()).toEqual({ at: 0.5, from: 3000, to: 5000 });
    ctx.currentTime = 10.05 + 3;
    expect(engine.positionMs()).toBeNull();
    expect(engine.segment()).toBeNull();
  });

  it("tells the part that plays after this one", async () => {
    const { engine, ctx } = await loaded();
    expect(engine.nextSegment()).toBeNull();
    engine.play(1500, skip);
    ctx.currentTime = 10.05 + 0.25;
    expect(engine.nextSegment()).toEqual({ at: 0.5, from: 3000, to: 5000 });
    ctx.currentTime = 10.05 + 0.75;
    expect(engine.nextSegment()).toBeNull();
  });
});

describe("a track still loading", () => {
  const whole = [{ start: 0, end: 600_000 }];
  const samples = new Int16Array([16384, -32768, 0, 8192]);

  function opened() {
    const f = fakeContext();
    const engine = new AudioEngine(() => f.ctx as unknown as AudioContext);
    engine.open(["game", "mic"]);
    return { ...f, engine };
  }

  it("plays on the clock without any sound yet", () => {
    const { engine, ctx, starts } = opened();
    engine.play(5000, whole);
    expect(starts).toEqual([]);
    ctx.currentTime = 10.05 + 2;
    expect(engine.positionMs()).toBe(7000);
  });

  it("plays its pieces where they belong, only within the kept parts", () => {
    const { engine, starts } = opened();
    engine.addPiece("game", 1, samples);
    engine.addPiece("nope", 1, samples);
    engine.play(20_000, [
      { start: 0, end: 40_000 },
      { start: 50_000, end: 100_000 },
    ]);
    expect(starts).toEqual([
      // 30–40 s of the clip comes 10 s after 20 s does, 50–60 s right after it.
      { url: "piece@48000", when: 20.05, offset: 0, duration: 10 },
      { url: "piece@48000", when: 30.05, offset: 20, duration: 10 },
    ]);
  });

  it("hears a piece that arrives while playing from the playhead on", () => {
    const { engine, ctx, starts } = opened();
    engine.play(0, whole);
    ctx.currentTime = 10.05 + 4;
    engine.addPiece("game", 0, samples);
    expect(starts).toHaveLength(1);
    expect(starts[0].when).toBeCloseTo(14.1);
    expect(starts[0].offset).toBeCloseTo(4.05);
    expect(starts[0].duration).toBeCloseTo(25.95);
    // Too late: the playhead is past it.
    ctx.currentTime = 10.05 + 31;
    engine.addPiece("mic", 0, samples);
    expect(starts).toHaveLength(1);
  });

  it("turns the raw samples into two channels", () => {
    const { engine } = opened();
    engine.addPiece("game", 0, samples);
    const { pieces } = (engine as unknown as { tracks: Map<string, { pieces: Map<number, AudioBuffer> }> }).tracks.get("game")!;
    expect(Array.from(pieces.get(0)!.getChannelData(0))).toEqual([0.5, 0]);
    expect(Array.from(pieces.get(0)!.getChannelData(1))).toEqual([-1, 0.25]);
    engine.addPiece("game", 1, new Int16Array(0));
    expect(pieces.size).toBe(1);
    engine.dropPiece(0);
    expect(pieces.size).toBe(0);
  });

  it("goes over from the pieces to the whole track without a gap or an overlap", async () => {
    stubFetch();
    const { engine, ctx, starts, stops, stopTimes } = opened();
    engine.setGain("game", 0.4);
    engine.addPiece("game", 0, samples);
    engine.play(0, whole);
    ctx.currentTime = 10.05 + 4;
    await engine.load([{ key: "game", url: "game" }]);
    expect(stops).toEqual(["piece@48000"]);
    const joined = starts.at(-1)!;
    expect(joined.url).toBe("game");
    expect(joined.when).toBe(stopTimes[0]);
    expect(joined.offset).toBeCloseTo(4.05);
    expect(joined.duration).toBeCloseTo(595.95);
    // Loaded whole, it needs no more pieces.
    engine.addPiece("game", 1, samples);
    expect(starts).toHaveLength(2);
  });
});

describe("peaks", () => {
  it("computes peaks from the decoded track", async () => {
    const { engine } = await loaded();
    expect(Array.from(engine.peaks("game", 2)!)).toEqual([0.5, 1]);
  });

  it("caches per key and bucket count", async () => {
    const { engine } = await loaded();
    expect(engine.peaks("game", 2)).toBe(engine.peaks("game", 2));
    expect(engine.peaks("game", 4)).not.toBe(engine.peaks("game", 2));
  });

  it("reads the samples while loading, not when the waveform is first drawn", async () => {
    const { engine } = await loaded();
    const { buffer } = (engine as unknown as { tracks: Map<string, { buffer: AudioBuffer }> }).tracks.get("game")!;
    const read = vi.spyOn(buffer, "getChannelData");
    expect(Array.from(engine.peaks("game", 2)!)).toEqual([0.5, 1]);
    expect(read).not.toHaveBeenCalled();
  });

  it("closed while reading the samples: keeps no track", async () => {
    stubFetch();
    const f = fakeContext();
    let engine: AudioEngine;
    const decodeAudioData = async () => ({
      numberOfChannels: 2,
      getChannelData: (channel: number) => {
        // Closed by the time the second channel's turn comes.
        if (channel === 1) queueMicrotask(() => engine.close());
        return new Float32Array(8);
      },
    });
    engine = new AudioEngine(() => ({ ...f.ctx, decodeAudioData }) as unknown as AudioContext);
    expect(await engine.load([{ key: "game", url: "game" }])).toEqual(["game"]);
    expect(engine.peaks("game", 2)).toBeNull();
  });

  it("shows a saved waveform before the track is loaded, and doesn't read the samples again", async () => {
    stubFetch();
    const f = fakeContext();
    const engine = new AudioEngine(() => f.ctx as unknown as AudioContext);
    const wave = new Float32Array(FINE_PEAK_BUCKETS);
    wave[FINE_PEAK_BUCKETS - 1] = 0.75;
    engine.setWave("game", wave);
    engine.setWave("mic", new Float32Array(3));
    expect([engine.hasSavedWave("game"), engine.hasSavedWave("mic")]).toEqual([true, false]);
    expect(Array.from(engine.peaks("game", 2)!)).toEqual([0, 0.75]);
    expect(engine.peaks("mic", 2)).toBeNull();
    // Part of it finer than that needs the samples.
    expect(engine.peaksRange("game", 0, 0.5, 2)).toBeNull();
    await engine.load([{ key: "game", url: "game" }, { key: "mic", url: "mic" }]);
    expect(Array.from(engine.peaks("game", 2)!)).toEqual([0, 0.75]);
    expect(Array.from(engine.peaks("mic", 2)!)).toEqual([0.5, 1]);
    engine.close();
    expect(engine.peaks("game", 2)).toBeNull();
  });

  it("recomputes when the key is reloaded with a different buffer", async () => {
    const { engine } = await loaded();
    const old = engine.peaks("game", 2)!;
    await engine.load([{ key: "game", url: "loud" }]);
    const fresh = engine.peaks("game", 2)!;
    expect(fresh).not.toBe(old);
    expect(Array.from(fresh)).toEqual([Math.fround(0.8), 0]);
  });

  it("reads part of a track for a zoomed-in timeline, caching the last part", async () => {
    const { engine } = await loaded();
    // Samples [0, 0.5, -1, 0.25]: the second half.
    expect(Array.from(engine.peaksRange("game", 0.5, 1, 2)!)).toEqual([1, 0.25]);
    expect(engine.peaksRange("game", 0.5, 1, 2)).toBe(engine.peaksRange("game", 0.5, 1, 2));
    expect(Array.from(engine.peaksRange("game", 0, 0.5, 1)!)).toEqual([0.5]);
    expect(engine.peaksRange("nope", 0, 1, 2)).toBeNull();
  });

  it("forgets tracks and cached peaks on close", async () => {
    const { engine } = await loaded();
    const old = engine.peaks("game", 2)!;
    engine.close();
    // Not observable through the public API: checks the cached arrays' memory is released.
    expect((engine as unknown as { peakCache: Map<string, unknown> }).peakCache.size).toBe(0);
    expect(engine.peaks("game", 2)).toBeNull();
    await engine.load([{ key: "game", url: "game" }]);
    const fresh = engine.peaks("game", 2)!;
    expect(fresh).not.toBe(old);
    expect(Array.from(fresh)).toEqual([0.5, 1]);
  });

  it("is null for a key that is not loaded", async () => {
    const { engine } = await loaded();
    expect(engine.peaks("nope", 2)).toBeNull();
  });
});

describe("previewSampleRate", () => {
  const minutes = (m: number) => m * 60_000;

  it("keeps the device's rate while the tracks fit", () => {
    expect(previewSampleRate(minutes(2), 3)).toBeUndefined();
    expect(previewSampleRate(minutes(10), 2)).toBeUndefined();
  });

  it("lowers the rate for a long recording so its tracks fit the budget", () => {
    const rate = previewSampleRate(minutes(60), 2)!;
    expect(rate).toBeLessThan(48_000);
    expect(minutes(60) / 1000 * 2 * 2 * 4 * rate).toBeLessThanOrEqual(DECODED_AUDIO_BUDGET);
  });

  it("never goes below what Web Audio accepts", () => {
    expect(previewSampleRate(minutes(24 * 60), 6)).toBe(8000);
  });

  it("ignores a missing length", () => {
    expect(previewSampleRate(0, 2)).toBeUndefined();
    expect(previewSampleRate(NaN, 2)).toBeUndefined();
  });
});
