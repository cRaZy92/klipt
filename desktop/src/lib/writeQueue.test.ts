import { describe, expect, it } from "vitest";
import { writeQueue } from "./writeQueue";

/** A call that ends when told to. */
function call(log: string[], name: string) {
  let end!: (fail?: boolean) => void;
  const done = new Promise<string>((resolve, reject) => {
    end = (fail) => (fail ? reject(new Error(name)) : resolve(name));
  });
  return { run: () => (log.push(name), done), end };
}
const settle = () => new Promise((r) => setTimeout(r));

describe("writeQueue", () => {
  it("starts at once with nothing being written", () => {
    const log: string[] = [];
    const q = writeQueue();
    void q.after(call(log, "read").run);
    void q.write(call(log, "write").run);
    expect(log).toEqual(["read", "write"]);
  });

  it("keeps writes in order, and reads after the writes before them", async () => {
    const log: string[] = [];
    const q = writeQueue();
    const [a, b, read] = ["a", "b", "read"].map((n) => call(log, n));
    void q.write(a.run);
    void q.write(b.run);
    const got = q.after(read.run);
    await settle();
    expect(log).toEqual(["a"]);
    a.end();
    await settle();
    expect(log).toEqual(["a", "b"]);
    b.end();
    read.end();
    expect(await got).toBe("read");
    expect(log).toEqual(["a", "b", "read"]);
  });

  it("goes on after a failed write, whose caller hears of it", async () => {
    const log: string[] = [];
    const q = writeQueue();
    const [bad, next] = ["bad", "next"].map((n) => call(log, n));
    const failed = q.write(bad.run);
    const ok = q.write(next.run);
    bad.end(true);
    next.end();
    await expect(failed).rejects.toThrow("bad");
    expect(await ok).toBe("next");
  });
});
