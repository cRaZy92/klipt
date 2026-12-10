import { describe, expect, it } from "vitest";
import type { ClipView, MyUpload } from "./api";
import { bulkLabelState, gameChips, gameCounts, isUploaded, labelCounts, labelsOf, libraryView, matchesSearch, mergeClips, NO_LABELS, visibleClips, whereOf } from "./myClips";

function local(id: string, at: number, extra: Partial<ClipView> = {}): ClipView {
  return {
    id, path: `/clips/${id}.mp4`, createdAt: at, durationMs: 1000, width: 1920, height: 1080, hasMic: false,
    gameName: "Deadlock", steamAppId: 1, exe: null, title: id, trimStartMs: null, trimEndMs: null, removedRanges: [],
    gameVolume: 1, micVolume: 1, serverClipId: null, shareUrl: null, visibility: null, uploadId: null,
    uploadOffset: null, favorite: false, thumbnailMs: null, hasVoice: false, voiceVolume: 1, masterVolume: 1, kind: "clip", isRecording: false, fileMissing: false, thumbPath: null, labels: [], ...extra,
  };
}

function upload(id: string, at: number, extra: Partial<MyUpload> = {}): MyUpload {
  return {
    id, title: id, gameName: "Deadlock", steamAppId: 1, durationMs: 1000, width: 1920, height: 1080,
    createdAt: new Date(at).toISOString(), owner: { username: "adam" }, shareUrl: `https://k/c/${id}`,
    videoUrl: `https://k/media/${id}.mp4`, thumbnailUrl: `https://k/media/${id}.jpg`, visibility: "friends", views: 0, ...extra,
  };
}

describe("mergeClips", () => {
  it("lists an uploaded local clip once, as the local clip", () => {
    const items = mergeClips([local("a", 1, { serverClipId: "S1", shareUrl: "https://k/c/S1" })], [upload("S1", 1)]);
    expect(items.map((i) => i.key)).toEqual(["l:a"]);
    expect(isUploaded(items[0])).toBe(true);
  });

  it("shows uploads with no local copy, or whose local file is gone, as online clips", () => {
    const items = mergeClips(
      [local("gone", 2, { serverClipId: "S2", shareUrl: "https://k/c/S2", fileMissing: true }), local("mine", 3)],
      [upload("S1", 1), upload("S2", 2)],
    );
    expect(items.map((i) => i.key).sort()).toEqual(["l:mine", "s:S1", "s:S2"]);
  });

  it("keeps a missing local clip that isn't online, so it can be removed", () => {
    const items = mergeClips([local("lost", 1, { fileMissing: true })], []);
    expect(items.map((i) => i.key)).toEqual(["l:lost"]);
  });
});

describe("visibleClips", () => {
  const items = mergeClips(
    [local("new", 30), local("up", 20, { serverClipId: "S9", shareUrl: "https://k/c/S9", gameName: "CS2" })],
    [upload("S9", 20), upload("old", 10)],
  );

  it("filters by place: each clip is in exactly one of the three", () => {
    const keys = (place: "all" | "localOnly" | "both" | "online") =>
      visibleClips(items, place, null, "newestFirst").map((i) => i.key);
    expect(keys("all")).toEqual(["l:new", "l:up", "s:old"]);
    expect(keys("localOnly")).toEqual(["l:new"]);
    expect(keys("both")).toEqual(["l:up"]);
    expect(keys("online")).toEqual(["s:old"]);
    expect(items.map(whereOf)).toEqual(["localOnly", "both", "online"]);
  });

  it("filters by game and sorts both ways", () => {
    expect(visibleClips(items, "all", "CS2", "newestFirst").map((i) => i.key)).toEqual(["l:up"]);
    expect(visibleClips(items, "all", null, "oldestFirst").map((i) => i.key)).toEqual(["s:old", "l:up", "l:new"]);
  });

  it("counts games for the chips, most clips first", () => {
    expect(gameCounts(items)).toEqual([
      { name: "Deadlock", steamAppId: 1, count: 2 },
      { name: "CS2", steamAppId: 1, count: 1 },
    ]);
  });
});

describe("favorites and search", () => {
  it("Favorites shows only starred clips on this PC", () => {
    const items = mergeClips([local("star", 2, { favorite: true }), local("plain", 1)], [upload("S1", 1)]);
    expect(visibleClips(items, "favorites", null, "newestFirst").map((i) => i.key)).toEqual(["l:star"]);
  });

  it("Favorites includes online-only clips starred on the server", () => {
    const items = mergeClips([local("plain", 2)], [upload("S1", 1, { favorite: true }), upload("S2", 1)]);
    expect(visibleClips(items, "favorites", null, "newestFirst").map((i) => i.key)).toEqual(["s:S1"]);
  });

  it("an uploaded local clip starred on the server (e.g. on the website) shows as starred", () => {
    const items = mergeClips(
      [local("a", 2, { serverClipId: "S1", shareUrl: "https://k/c/S1" })],
      [upload("S1", 2, { favorite: true })],
    );
    expect(items[0].kind === "local" && items[0].clip.favorite).toBe(true);
    expect(visibleClips(items, "favorites", null, "newestFirst").map((i) => i.key)).toEqual(["l:a"]);
  });

  it("matches every word in the title or game, ignoring case and accents", () => {
    const items = mergeClips(
      [local("a", 3, { title: "Clutch ACE", gameName: "Counter-Strike 2" }), local("b", 2, { title: "Útek z väzenia", gameName: null })],
      [upload("S1", 1, { title: "Team wipe", gameName: "Active Matter" })],
    );
    const keys = (q: string) => visibleClips(items, "all", null, "newestFirst", q).map((i) => i.key);
    expect(keys("ace")).toEqual(["l:a"]);
    expect(keys("counter clutch")).toEqual(["l:a"]);
    expect(keys("matter")).toEqual(["s:S1"]);
    expect(keys("utek vazenia")).toEqual(["l:b"]);
    expect(keys("ace wipe")).toEqual([]);
    expect(keys("  ")).toHaveLength(3);
  });

  it("matchesSearch works on plain text", () => {
    expect(matchesSearch(["Žltý Kôň", null], "zlty kon")).toBe(true);
    expect(matchesSearch(["x"], "y")).toBe(false);
  });
});

describe("clips and screenshots", () => {
  it("filters by what an entry is", () => {
    const items = mergeClips(
      [local("vid", 3), local("pic", 2, { kind: "screenshot" })],
      [upload("S1", 1, { kind: "screenshot" }), upload("S2", 0)],
    );
    const keys = (media: "all" | "clip" | "screenshot") =>
      visibleClips(items, "all", null, "newestFirst", "", media).map((i) => i.key);
    expect(keys("all")).toEqual(["l:vid", "l:pic", "s:S1", "s:S2"]);
    expect(keys("clip")).toEqual(["l:vid", "s:S2"]);
    expect(keys("screenshot")).toEqual(["l:pic", "s:S1"]);
  });
});

describe("gameChips", () => {
  const items = mergeClips(
    [
      local("w1", 1, { gameName: "WARDOGS", kind: "screenshot" }),
      local("w2", 2, { gameName: "WARDOGS", kind: "screenshot" }),
      local("d1", 3, { title: "ace" }),
      local("d2", 4, { kind: "screenshot" }),
    ],
    [],
  );

  it("counts only what the media filter shows", () => {
    expect(gameChips(items, "all", null, "", "clip")).toEqual([{ name: "Deadlock", steamAppId: 1, count: 1 }]);
    expect(gameChips(items, "all", null, "", "screenshot").map((c) => [c.name, c.count])).toEqual([
      ["WARDOGS", 2],
      ["Deadlock", 1],
    ]);
  });

  it("counts only what the search finds", () => {
    expect(gameChips(items, "all", null, "ace")).toEqual([{ name: "Deadlock", steamAppId: 1, count: 1 }]);
  });

  it("keeps the picked game's chip at 0 when the other filters hide all of it", () => {
    expect(gameChips(items, "all", "WARDOGS", "", "clip")).toEqual([
      { name: "Deadlock", steamAppId: 1, count: 1 },
      { name: "WARDOGS", steamAppId: 1, count: 0 },
    ]);
  });
});

describe("labels", () => {
  const items = mergeClips(
    [
      local("used", 4, { labels: ["U"] }),
      local("both", 3, { labels: ["U", "E"] }),
      local("plain", 2),
      local("up", 1, { serverClipId: "S1", shareUrl: "https://k/c/S1", labels: ["E"] }),
    ],
    [upload("S1", 1, { labels: ["U"] }), upload("S2", 0, { labels: ["E"] }), upload("S3", 0)],
  );
  const keys = (f = NO_LABELS) => visibleClips(items, "all", null, "newestFirst", "", "all", f).map((i) => i.key);

  it("reads a local clip's own labels, and an online clip's from the server", () => {
    // The local copy is kept in step with the server by the core; it wins.
    expect(labelsOf(items.find((i) => i.key === "l:up")!)).toEqual(["E"]);
    expect(labelsOf(items.find((i) => i.key === "s:S2")!)).toEqual(["E"]);
    expect(labelsOf(items.find((i) => i.key === "s:S3")!)).toEqual([]);
  });

  it("shows clips with every picked label", () => {
    expect(keys()).toEqual(["l:used", "l:both", "l:plain", "l:up", "s:S2", "s:S3"]);
    expect(keys({ only: ["U"], hide: [], none: false })).toEqual(["l:used", "l:both"]);
    expect(keys({ only: ["U", "E"], hide: [], none: false })).toEqual(["l:both"]);
  });

  it("hides clips with a hidden label", () => {
    expect(keys({ only: [], hide: ["U"], none: false })).toEqual(["l:plain", "l:up", "s:S2", "s:S3"]);
    expect(keys({ only: ["E"], hide: ["U"], none: false })).toEqual(["l:up", "s:S2"]);
  });

  it("No label shows unlabelled clips only, and ignores unknown label ids", () => {
    expect(keys({ only: [], hide: [], none: true })).toEqual(["l:plain", "s:S3"]);
    expect(keys({ only: [], hide: ["U"], none: true })).toEqual(["l:plain", "s:S3"]);
    const stale = mergeClips([local("old", 1, { labels: ["GONE"] })], []);
    expect(visibleClips(stale, "all", null, "newestFirst", "", "all", { only: [], hide: [], none: true }, ["U"]).length).toBe(1);
  });

  it("counts clips per label and unlabelled ones", () => {
    const { perLabel, none } = labelCounts(items, ["U", "E"]);
    expect(Object.fromEntries(perLabel)).toEqual({ U: 2, E: 3 });
    expect(none).toBe(2);
  });

  it("says whether all, some or none of a selection have a label", () => {
    const pick = (...k: string[]) => items.filter((i) => k.includes(i.key));
    expect(bulkLabelState(pick("l:used", "l:both"), "U")).toBe("all");
    expect(bulkLabelState(pick("l:used", "l:plain"), "U")).toBe("some");
    expect(bulkLabelState(pick("l:plain"), "U")).toBe("none");
  });
});

describe("libraryView", () => {
  const items = mergeClips(
    [
      local("a", 5, { gameName: "Deadlock", labels: ["U"], favorite: true }),
      local("Útek", 4, { gameName: "CS2", labels: ["E"] }),
      local("shot", 3, { gameName: "CS2", kind: "screenshot" }),
      local("up", 2, { serverClipId: "S1", shareUrl: "https://k/c/S1", gameName: null }),
    ],
    [upload("S1", 2), upload("S2", 1, { gameName: "WARDOGS", labels: ["U"] })],
  );
  const known = ["U", "E"];

  it("gives what visibleClips, gameChips and labelCounts give for the same filters", () => {
    const places = ["all", "localOnly", "both", "online", "favorites"] as const;
    const filters = [NO_LABELS, { only: ["U"], hide: [], none: false }, { only: [], hide: ["E"], none: false }, { only: [], hide: [], none: true }];
    for (const place of places)
      for (const game of [null, "CS2", "Gone"])
        for (const sort of ["newestFirst", "oldestFirst"] as const)
          for (const search of ["", "utek", "s"])
            for (const media of ["all", "clip", "screenshot"] as const)
              for (const labels of filters) {
                const view = libraryView(items, place, game, sort, search, media, labels, known);
                expect(view.visible).toEqual(visibleClips(items, place, game, sort, search, media, labels, known));
                expect(view.games).toEqual(gameChips(items, place, game, search, media, labels, known));
                expect(view.allGamesCount).toBe(visibleClips(items, place, null, sort, search, media, labels, known).length);
                expect(view.labelTally).toEqual(labelCounts(visibleClips(items, place, game, sort, search, media), known));
              }
  });

  it("finds a clip renamed since the last search", () => {
    const clip = local("x", 1, { title: "Before" });
    expect(libraryView(mergeClips([clip], []), "all", null, "newestFirst", "before", "all", NO_LABELS, []).visible).toHaveLength(1);
    const renamed = mergeClips([{ ...clip, title: "After" }], []);
    expect(libraryView(renamed, "all", null, "newestFirst", "after", "all", NO_LABELS, []).visible).toHaveLength(1);
    expect(libraryView(renamed, "all", null, "newestFirst", "before", "all", NO_LABELS, []).visible).toHaveLength(0);
  });

  it("merging again keeps a server-starred clip the same object", () => {
    const clips = [local("a", 1, { serverClipId: "S1", shareUrl: "https://k/c/S1" })];
    const ups = [upload("S1", 1, { favorite: true })];
    const first = mergeClips(clips, ups)[0];
    const second = mergeClips(clips, ups)[0];
    expect(first.kind === "local" && second.kind === "local" && first.clip === second.clip).toBe(true);
    expect(first.kind === "local" && first.clip.favorite).toBe(true);
  });
});
