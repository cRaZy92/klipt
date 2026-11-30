import { afterEach, describe, expect, it, vi } from "vitest";
import { loadExportQuality, saveExportQuality } from "./exportQuality";

function memoryStorage() {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
}

afterEach(() => vi.unstubAllGlobals());

describe("export quality", () => {
  it("starts at Original", () => {
    vi.stubGlobal("localStorage", memoryStorage());
    expect(loadExportQuality()).toBe("original");
  });
  it("remembers the last pick", () => {
    vi.stubGlobal("localStorage", memoryStorage());
    saveExportQuality("low");
    expect(loadExportQuality()).toBe("low");
  });
  it("ignores an unknown value and blocked storage", () => {
    const storage = memoryStorage();
    storage.setItem("klipt.exportQuality", "ultra");
    vi.stubGlobal("localStorage", storage);
    expect(loadExportQuality()).toBe("original");
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(loadExportQuality()).toBe("original");
    expect(() => saveExportQuality("high")).not.toThrow();
  });
});
