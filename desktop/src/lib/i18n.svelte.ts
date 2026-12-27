// The window's text in the user's language. Catalogs are `src/locales/<code>.json`: a flat map
// from a key to its text or plural forms (`{ "one": …, "few": …, "other": … }`, the CLDR
// categories of the language). `{name}` is filled from the params; plurals use `{count}`.
// The core decides the language (the setting, or the PC's for "system"); `t` reads it as
// state, so everything on screen follows a switch at once.

import en from "../locales/en.json";
import sk from "../locales/sk.json";

export type Key = keyof typeof en;
export type Lang = "en" | "sk";
/** A language setting: one of the languages, or the PC's. */
export type LangSetting = "system" | Lang;
type Entry = string | Partial<Record<Intl.LDMLPluralRule, string>>;
type Params = Record<string, string | number>;

/** Each language under its own name, for the picker. */
export const LANGUAGES: { code: Lang; name: string }[] = [
  { code: "en", name: "English" },
  { code: "sk", name: "Slovenčina" },
];

const CATALOGS: Record<Lang, Record<string, Entry>> = { en, sk };
/** Locale tags for dates and numbers. */
const LOCALES: Record<Lang, string> = { en: "en-GB", sk: "sk-SK" };

let current = $state<Lang>("en");
/** The saved setting ("system" or a language), for the pickers. */
const setting = $state({ value: "system" });

/** The language setting as saved; set at start and by `chooseLanguage`. */
export function languageSetting(): string {
  return setting.value;
}

export function initLanguageSetting(value: string | undefined) {
  setting.value = value || "system";
}

/** Saves and applies a language setting at once; `save` asks the core (returns what it shows). */
export async function chooseLanguage(value: string, save: (value: string) => Promise<string>): Promise<void> {
  const before = setting.value;
  setting.value = value;
  try {
    setLang(await save(value));
  } catch (e) {
    setting.value = before;
    throw e;
  }
}

export function setLang(lang: string) {
  current = lang === "sk" ? "sk" : "en";
  if (typeof document !== "undefined") document.documentElement.lang = current;
}

/** The language on screen. */
export function lang(): Lang {
  return current;
}

/** The locale for `Intl` and `toLocale…` calls. */
export function locale(): string {
  return LOCALES[current];
}

const rules = new Map<Lang, Intl.PluralRules>();
function pluralOf(lang: Lang, count: number): Intl.LDMLPluralRule {
  let r = rules.get(lang);
  if (!r) rules.set(lang, (r = new Intl.PluralRules(LOCALES[lang])));
  return r.select(count);
}

function fill(text: string, params?: Params): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (name in params ? String(params[name]) : all));
}

/** The text for `key` in the current language (English when it's missing there). */
export function t(key: Key, params?: Params): string {
  const lang = current;
  const entry = CATALOGS[lang][key] ?? CATALOGS.en[key];
  if (entry === undefined) return key;
  if (typeof entry === "string") return fill(entry, params);
  const count = Number(params?.count ?? 0);
  const form = entry[pluralOf(lang, count)] ?? entry.other ?? "";
  return fill(form, { ...params, count: formatNumber(count) });
}

/** The text for `key` when the catalogs have it, else `fallback` (names the server sends in
 * English, for ids this version of Klipt doesn't know). */
export function tOr(key: string, fallback: string, params?: Params): string {
  return key in CATALOGS.en ? t(key as Key, params) : fallback;
}

const plainNumbers = new Map<Lang, Intl.NumberFormat>();

/** 12345 → "12,345" / "12 345". */
export function formatNumber(n: number, options?: Intl.NumberFormatOptions): string {
  if (options) return n.toLocaleString(locale(), options);
  // Kept per language: every card shows counts, and making a formatter costs far more than using it.
  let f = plainNumbers.get(current);
  if (!f) plainNumbers.set(current, (f = new Intl.NumberFormat(locale())));
  return f.format(n);
}
