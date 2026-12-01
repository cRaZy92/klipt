import { describe, expect, it } from "vitest";
import { gameIconUrl } from "./gameIcon";

describe("gameIconUrl", () => {
  it("needs a server and a game", () => {
    expect(gameIconUrl(null, "CS2", 730)).toBeNull();
    expect(gameIconUrl("https://k.x", null, 730)).toBeNull();
  });

  it("encodes the name and leaves out a missing Steam id", () => {
    expect(gameIconUrl("https://k.x", "Tom & Jerry®", null)).toBe("https://k.x/game-icon?name=Tom+%26+Jerry%C2%AE");
    expect(gameIconUrl("https://k.x/", "Counter-Strike 2", 730)).toBe("https://k.x/game-icon?steam=730&name=Counter-Strike+2");
  });
});
