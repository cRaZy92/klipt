import { describe, expect, it, vi } from "vitest";
import type { TrashedClip, TrashedUpload } from "./api";
import { daysLeft, filterTrash, forgetRow, mergeTrash, restoreRow, TRASH_DAYS_MS } from "./trash";

const DAY = 24 * 60 * 60 * 1000;

function local(id: string, deletedAtMs: number, extra: Partial<TrashedClip> = {}): TrashedClip {
  return {
    id,
    title: `Local ${id}`,
    gameName: "CS2",
    kind: "clip",
    durationMs: 10_000,
    serverClipId: null,
    deletedAtMs,
    trashPath: `/clips/.trash/${id}.mp4`,
    sizeBytes: 5,
    fileMissing: false,
    thumbPath: null,
    ...extra,
  } as TrashedClip;
}

function upload(id: string, deletedAtMs: number, extra: Partial<TrashedUpload> = {}): TrashedUpload {
  return {
    id,
    title: `Upload ${id}`,
    gameName: "Valorant",
    kind: "clip",
    durationMs: 5_000,
    deletedAt: new Date(deletedAtMs).toISOString(),
    purgeAt: new Date(deletedAtMs + 30 * DAY).toISOString(),
    ...extra,
  } as TrashedUpload;
}

describe("mergeTrash", () => {
  it("merges a local row with its upload into one row", () => {
    const rows = mergeTrash([local("a", 1_000, { serverClipId: "srv1" })], [upload("srv1", 2_000)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Local a", deletedAtMs: 2_000, purgeAtMs: 1_000 + TRASH_DAYS_MS });
    expect(rows[0].local?.id).toBe("a");
    expect(rows[0].upload?.id).toBe("srv1");
    expect(filterTrash(rows, "pc", "all", "")).toHaveLength(1);
    expect(filterTrash(rows, "server", "all", "")).toHaveLength(1);
  });

  it("keeps unmatched rows separate and sorts newest first", () => {
    const rows = mergeTrash([local("a", 1_000), local("b", 3_000, { serverClipId: "gone" })], [upload("srv1", 2_000)]);
    expect(rows.map((r) => r.key)).toEqual(["local:b", "server:srv1", "local:a"]);
    expect(filterTrash(rows, "pc", "all", "").map((r) => r.key)).toEqual(["local:b", "local:a"]);
    expect(filterTrash(rows, "server", "all", "").map((r) => r.key)).toEqual(["server:srv1"]);
  });
});

describe("filterTrash", () => {
  it("filters by media and search over title and game", () => {
    const rows = mergeTrash(
      [local("a", 1_000, { title: "Ace on Mirage" }), local("s", 2_000, { title: "Sunset", kind: "screenshot", gameName: null })],
      [upload("u", 3_000, { title: "Clutch" })],
    );
    expect(filterTrash(rows, "all", "screenshot", "").map((r) => r.key)).toEqual(["local:s"]);
    expect(filterTrash(rows, "all", "clip", "").map((r) => r.key)).toEqual(["server:u", "local:a"]);
    expect(filterTrash(rows, "all", "all", "mirage").map((r) => r.key)).toEqual(["local:a"]);
    expect(filterTrash(rows, "all", "all", "valorant").map((r) => r.key)).toEqual(["server:u"]);
  });
});

describe("daysLeft", () => {
  it("counts down and never goes below 0", () => {
    const purge = 30 * DAY;
    expect(daysLeft(purge, 0)).toBe(30);
    expect(daysLeft(purge, 27 * DAY)).toBe(3);
    expect(daysLeft(purge, 27 * DAY + 1)).toBe(3);
    expect(daysLeft(purge, 31 * DAY)).toBe(0);
  });
});

describe("restoreRow", () => {
  it("restores both sides of a merged row and reports a failed side", async () => {
    const [row] = mergeTrash([local("a", 1_000, { serverClipId: "srv1" })], [upload("srv1", 2_000)]);
    const api = { restoreUpload: vi.fn().mockRejectedValue(new Error("offline")), restoreClip: vi.fn().mockResolvedValue({}) };
    expect(await restoreRow(row, api)).toEqual({ failed: ["server"], error: "offline" });
    expect(api.restoreClip).toHaveBeenCalledWith("a");
  });

  it("restores the server side first", async () => {
    const [row] = mergeTrash([local("a", 1_000, { serverClipId: "srv1" })], [upload("srv1", 2_000)]);
    const order: string[] = [];
    const api = {
      restoreUpload: vi.fn(async () => void order.push("server")),
      restoreClip: vi.fn(async () => void order.push("pc")),
    };
    expect(await restoreRow(row, api)).toEqual({ failed: [], error: null });
    expect(order).toEqual(["server", "pc"]);
  });
});

describe("forgetRow", () => {
  it("under the On this PC filter only deletes the PC side; under All, both", async () => {
    const [row] = mergeTrash([local("a", 1_000, { serverClipId: "srv1" })], [upload("srv1", 2_000)]);
    const api = { deleteUploadForever: vi.fn().mockResolvedValue(undefined), deleteClipForever: vi.fn().mockResolvedValue(undefined) };
    await forgetRow(row, api, "pc");
    expect(api.deleteClipForever).toHaveBeenCalledWith("a");
    expect(api.deleteUploadForever).not.toHaveBeenCalled();
    await forgetRow(row, api, "server");
    expect(api.deleteUploadForever).toHaveBeenCalledWith("srv1");
    expect(api.deleteClipForever).toHaveBeenCalledTimes(1);
    await forgetRow(row, api, "all");
    expect(api.deleteClipForever).toHaveBeenCalledTimes(2);
    expect(api.deleteUploadForever).toHaveBeenCalledTimes(2);
  });
});
