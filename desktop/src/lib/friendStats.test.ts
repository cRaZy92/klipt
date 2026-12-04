import { describe, expect, it } from "vitest";
import { daysLeft, friendActivity, sortFriends } from "./friendStats";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4, 12);
const clip = (owner: string, daysAgo: number, game: string | null = "CS2", steamAppId: number | null = 730) => ({
  owner: { username: owner },
  createdAt: new Date(NOW - daysAgo * DAY).toISOString(),
  gameName: game,
  steamAppId,
});

describe("friendActivity", () => {
  it("counts each friend's clips this week, their latest and their usual game", () => {
    const a = friendActivity(
      [clip("marek", 0.5), clip("marek", 2, "Tarkov", null), clip("marek", 3), clip("zuzi", 10, "Minecraft", null), clip("adam", 1)],
      NOW,
    );
    expect(a.byUser.get("marek")).toEqual({
      week: 3,
      lastAt: NOW - 0.5 * DAY,
      game: { name: "CS2", steamAppId: 730 },
    });
    expect(a.byUser.get("zuzi")).toEqual({ week: 0, lastAt: NOW - 10 * DAY, game: { name: "Minecraft", steamAppId: null } });
    expect(a.weekClips).toBe(4);
  });

  it("names the most active friend this week, among the given friends only", () => {
    const a = friendActivity([clip("adam", 1), clip("adam", 1), clip("zuzi", 1)], NOW, ["zuzi", "marek"]);
    expect(a.mostActive).toEqual({ username: "zuzi", week: 1 });
    expect(a.weekClips).toBe(1);
  });

  it("has no most active friend in a quiet week", () => {
    expect(friendActivity([clip("zuzi", 9)], NOW).mostActive).toBeNull();
  });

  it("matches usernames regardless of case", () => {
    expect(friendActivity([clip("Zuzi", 1)], NOW, ["zuzi"]).byUser.get("zuzi")?.week).toBe(1);
  });

  it("ignores clips without a game for the usual game", () => {
    expect(friendActivity([clip("zuzi", 1, null, null), clip("zuzi", 2, null, null)], NOW).byUser.get("zuzi")?.game).toBeNull();
  });
});

describe("sortFriends", () => {
  const people = [
    { username: "zuzi", displayName: "Zuzi" },
    { username: "marek", displayName: "Marek" },
    { username: "tomas", displayName: "Tomáš" },
  ];
  const activity = friendActivity([clip("tomas", 3), clip("zuzi", 1)], NOW);

  it("puts the most recently active first, then by name", () => {
    expect(sortFriends(people, "recent", activity, new Map()).map((p) => p.username)).toEqual(["zuzi", "tomas", "marek"]);
  });

  it("sorts by name", () => {
    expect(sortFriends(people, "name", activity, new Map()).map((p) => p.username)).toEqual(["marek", "tomas", "zuzi"]);
  });

  it("sorts by clip count, unknown counts last", () => {
    const clips = new Map([
      ["marek", 40],
      ["zuzi", 2],
    ]);
    expect(sortFriends(people, "clips", activity, clips).map((p) => p.username)).toEqual(["marek", "zuzi", "tomas"]);
  });
});

describe("daysLeft", () => {
  it("counts started days, so a link made now has 14", () => {
    expect(daysLeft(new Date(NOW + 14 * DAY).toISOString(), NOW)).toBe(14);
    expect(daysLeft(new Date(NOW + 1.2 * DAY).toISOString(), NOW)).toBe(2);
  });

  it("is 0 on its last day and after it ran out", () => {
    expect(daysLeft(new Date(NOW + 3_600_000).toISOString(), NOW)).toBe(0);
    expect(daysLeft(new Date(NOW - DAY).toISOString(), NOW)).toBe(0);
  });
});
