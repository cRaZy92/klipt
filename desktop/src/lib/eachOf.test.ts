import { describe, expect, it } from "vitest";
import { eachOf } from "./eachOf";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("eachOf", () => {
  it("runs every item, a few at a time", async () => {
    const items = Array.from({ length: 40 }, (_, i) => i);
    const done: number[] = [];
    let running = 0;
    let most = 0;
    const result = await eachOf(items, async (i) => {
      most = Math.max(most, ++running);
      await wait(1);
      running--;
      done.push(i);
    });
    expect(done.sort((a, b) => a - b)).toEqual(items);
    expect(most).toBe(6);
    expect(result).toEqual({ failed: [], error: null });
  });

  it("goes on after a failure, and says which failed and why the first one did", async () => {
    const done: string[] = [];
    const result = await eachOf(["a", "b", "c", "d"], async (item) => {
      if (item === "b" || item === "c") throw new Error(`no ${item}`);
      done.push(item);
    });
    expect(done).toEqual(["a", "d"]);
    expect(result.failed).toEqual(["b", "c"]);
    expect(result.error).toEqual(new Error("no b"));
  });

  it("does nothing for no items", async () => {
    expect(await eachOf([], () => Promise.reject(new Error("called")))).toEqual({ failed: [], error: null });
  });
});
