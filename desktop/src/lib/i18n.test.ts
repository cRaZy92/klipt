import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import sk from "../locales/sk.json";
import { formatNumber, setLang, t, type Key } from "./i18n.svelte";

type Entry = string | Record<string, string>;
const texts = (e: Entry) => (typeof e === "string" ? [e] : Object.values(e));
const names = (text: string) => new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));

describe("catalogs", () => {
  it("Slovak has every English key, with the same placeholders and plural forms", () => {
    const english = en as Record<string, Entry>;
    const slovak = sk as Record<string, Entry>;
    for (const [key, entry] of Object.entries(english)) {
      expect(slovak[key], key).toBeDefined();
      const want = new Set(texts(entry).flatMap((x) => [...names(x)]));
      for (const text of texts(slovak[key])) {
        for (const name of names(text)) expect(want.has(name) || want.has("count"), `${key}: {${name}}`).toBe(true);
      }
      if (typeof entry !== "string") {
        expect(typeof slovak[key], key).toBe("object");
        const forms = slovak[key] as Record<string, string>;
        expect(forms.one && forms.few && forms.other, `${key} needs one/few/other`).toBeTruthy();
      }
    }
    for (const key of Object.keys(slovak)) expect(english[key], `sk has ${key}, en doesn't`).toBeDefined();
  });
});

describe("formatNumber", () => {
  it("groups digits as the language on screen does, also after a switch", () => {
    setLang("en");
    expect(formatNumber(12345)).toBe("12,345");
    setLang("sk");
    expect(formatNumber(12345)).toBe((12345).toLocaleString("sk-SK"));
    expect(formatNumber(12345)).not.toBe("12,345");
    setLang("en");
    expect(formatNumber(12345)).toBe("12,345");
    expect(formatNumber(12345, { notation: "compact" })).toBe((12345).toLocaleString("en-GB", { notation: "compact" }));
  });
});

describe("t", () => {
  it("fills params and picks Slovak plural forms", () => {
    const key = Object.keys(en).find((k) => typeof (en as Record<string, Entry>)[k] !== "string") as Key | undefined;
    setLang("en");
    if (!key) return;
    setLang("sk");
    const forms = (sk as unknown as Record<string, Record<string, string>>)[key];
    expect(t(key, { count: 1 })).toBe(forms.one.replace("{count}", "1"));
    expect(t(key, { count: 3 })).toBe(forms.few.replace("{count}", "3"));
    expect(t(key, { count: 7 })).toBe(forms.other.replace("{count}", "7"));
    setLang("en");
  });
});
