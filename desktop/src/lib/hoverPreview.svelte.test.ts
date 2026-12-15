import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ api: { previewVideoUrl: vi.fn() } }));

import { api } from "./api";
import { HOVER_DELAY_MS, HoverPreview, serverPreviewUrl } from "./hoverPreview.svelte";

describe("HoverPreview", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("loads only once the pointer has rested on the picture", async () => {
    const p = new HoverPreview();
    const source = vi.fn(async () => "x.mp4");
    p.start(source);
    await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS - 1);
    expect(source).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(p.url).toBe("x.mp4");
  });

  it("passing over loads nothing", async () => {
    const p = new HoverPreview();
    const source = vi.fn(async () => "x.mp4");
    p.start(source);
    p.stop();
    await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS * 2);
    expect(source).not.toHaveBeenCalled();
    expect(p.url).toBeNull();
  });

  it("an answer that comes after the pointer left is dropped", async () => {
    const p = new HoverPreview();
    let answer!: (url: string) => void;
    p.start(() => new Promise((r) => (answer = r)));
    await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS);
    p.stop();
    answer("late.mp4");
    await vi.advanceTimersByTimeAsync(0);
    expect(p.url).toBeNull();
  });

  it("a failed lookup leaves the picture", async () => {
    const p = new HoverPreview();
    p.start(async () => {
      throw new Error("gone");
    });
    await vi.advanceTimersByTimeAsync(HOVER_DELAY_MS);
    expect(p.url).toBeNull();
  });
});

describe("serverPreviewUrl", () => {
  it("plays the copy from the read-ahead cache once it's all there", async () => {
    vi.mocked(api.previewVideoUrl).mockResolvedValueOnce("http://127.0.0.1:1/t");
    expect(await serverPreviewUrl("https://k/media/a.embed.mp4")).toBe("http://127.0.0.1:1/t");
  });

  it("no preview when the cache can't have it (streaming it loops badly)", async () => {
    vi.mocked(api.previewVideoUrl).mockRejectedValueOnce(new Error("too slow"));
    expect(await serverPreviewUrl("https://k/media/a.embed.mp4")).toBeNull();
  });
});
