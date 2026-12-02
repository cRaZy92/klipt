//! Text the core shows (tray menu, notifications, error messages) in the user's language.
//!
//! The catalogs are `locales/<code>.json`: a flat map from a key to its text, or to its plural
//! forms (`{"one": …, "few": …, "other": …}`, the CLDR categories the language uses). `{name}`
//! in a text is filled from the arguments. A key missing from a catalog falls back to English.
//! The UI has its own catalogs (`src/locales`); it asks the core which language is in use.

use std::collections::HashMap;
use std::fmt::Display;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;

use serde::Deserialize;

/// The languages Klipt speaks, English first (the fallback).
pub const LANGUAGES: &[&str] = &["en", "sk"];

const CATALOG_SOURCES: &[&str] = &[include_str!("../locales/en.json"), include_str!("../locales/sk.json")];

/// Index into `LANGUAGES`.
static CURRENT: AtomicUsize = AtomicUsize::new(0);

#[derive(Deserialize)]
#[serde(untagged)]
enum Entry {
    Text(String),
    Plural(HashMap<String, String>),
}

type Catalog = HashMap<String, Entry>;

fn catalogs() -> &'static [Catalog] {
    static CATALOGS: OnceLock<Vec<Catalog>> = OnceLock::new();
    CATALOGS.get_or_init(|| {
        CATALOG_SOURCES
            .iter()
            .map(|source| serde_json::from_str(source).expect("a locale catalog is valid JSON"))
            .collect()
    })
}

/// The language a setting stands for: a known code as is; "system" or anything unknown (a code
/// from a newer Klipt) follows the PC's language, English when Klipt doesn't speak it.
pub fn resolve(setting: &str) -> &'static str {
    if let Some(code) = LANGUAGES.iter().find(|code| **code == setting) {
        return code;
    }
    let system = sys_locale::get_locales().next().unwrap_or_default();
    from_locale(&system)
}

/// "sk-SK", "sk_SK.UTF-8" → "sk"; anything Klipt doesn't speak → "en".
fn from_locale(locale: &str) -> &'static str {
    let lang = locale.split(['-', '_', '.', '@']).next().unwrap_or("").to_ascii_lowercase();
    LANGUAGES.iter().find(|code| **code == lang).copied().unwrap_or("en")
}

/// Switches the core's text to the language a setting stands for.
pub fn set(setting: &str) {
    let code = resolve(setting);
    let index = LANGUAGES.iter().position(|c| *c == code).unwrap_or(0);
    CURRENT.store(index, Ordering::Relaxed);
}

/// The language in use ("en", "sk").
pub fn current() -> &'static str {
    LANGUAGES[CURRENT.load(Ordering::Relaxed)]
}

fn lookup(key: &str, count: Option<u64>) -> String {
    let index = CURRENT.load(Ordering::Relaxed);
    let all = catalogs();
    let entry = all[index].get(key).or_else(|| all[0].get(key));
    match entry {
        Some(Entry::Text(text)) => text.clone(),
        Some(Entry::Plural(forms)) => {
            let category = plural_category(LANGUAGES[index], count.unwrap_or(0));
            forms.get(category).or_else(|| forms.get("other")).cloned().unwrap_or_else(|| key.to_string())
        }
        None => key.to_string(),
    }
}

/// The CLDR plural category of a whole number.
fn plural_category(lang: &str, n: u64) -> &'static str {
    match (lang, n) {
        (_, 1) => "one",
        ("sk", 2..=4) => "few",
        _ => "other",
    }
}

fn fill(mut text: String, args: &[(&str, &dyn Display)]) -> String {
    for (name, value) in args {
        text = text.replace(&format!("{{{name}}}"), &value.to_string());
    }
    text
}

/// The text for `key`.
pub fn t(key: &str) -> String {
    lookup(key, None)
}

/// The text for `key` with `{name}`s filled in.
pub fn tf(key: &str, args: &[(&str, &dyn Display)]) -> String {
    fill(lookup(key, None), args)
}

/// The plural form for `count` (also available as `{count}`), with `{name}`s filled in.
pub fn tn(key: &str, count: u64, args: &[(&str, &dyn Display)]) -> String {
    let text = fill(lookup(key, Some(count)), args);
    text.replace("{count}", &count.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn placeholders(text: &str) -> BTreeSet<String> {
        let mut found = BTreeSet::new();
        let mut rest = text;
        while let Some(start) = rest.find('{') {
            let Some(end) = rest[start..].find('}') else { break };
            found.insert(rest[start + 1..start + end].to_string());
            rest = &rest[start + end + 1..];
        }
        found
    }

    fn texts(entry: &Entry) -> Vec<&String> {
        match entry {
            Entry::Text(t) => vec![t],
            Entry::Plural(forms) => forms.values().collect(),
        }
    }

    #[test]
    fn every_catalog_has_every_key_with_the_same_placeholders() {
        let all = catalogs();
        for (index, catalog) in all.iter().enumerate() {
            let lang = LANGUAGES[index];
            for (key, english) in &all[0] {
                let entry = catalog.get(key).unwrap_or_else(|| panic!("{lang} is missing {key}"));
                let want: BTreeSet<_> = texts(english).iter().flat_map(|t| placeholders(t)).collect();
                for text in texts(entry) {
                    let got = placeholders(text);
                    assert!(got.is_subset(&want) || want.contains("count"), "{lang} {key}: {got:?} vs {want:?}");
                }
                if let Entry::Plural(forms) = entry {
                    assert!(forms.contains_key("other"), "{lang} {key} has no `other` form");
                    if lang == "sk" {
                        assert!(forms.contains_key("few"), "sk {key} has no `few` form");
                    }
                }
            }
            for key in catalog.keys() {
                assert!(all[0].contains_key(key), "{lang} has {key}, English doesn't");
            }
        }
    }

    /// Every key the code asks for is in the English catalog.
    #[test]
    fn every_key_in_the_code_exists() {
        let english = &catalogs()[0];
        let mut missing = vec![];
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut dirs = vec![src];
        while let Some(dir) = dirs.pop() {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    dirs.push(path);
                    continue;
                }
                if path.extension().is_none_or(|e| e != "rs") || path.ends_with("i18n.rs") {
                    continue;
                }
                let code = std::fs::read_to_string(&path).unwrap();
                for call in ["t(\"", "tf(\"", "tn(\""] {
                    for (at, _) in code.match_indices(call) {
                        let before = code[..at].chars().last();
                        if before.is_some_and(|c| c.is_alphanumeric() || c == '_') {
                            continue;
                        }
                        let rest = &code[at + call.len()..];
                        let key = &rest[..rest.find('"').unwrap()];
                        if !english.contains_key(key) {
                            missing.push(format!("{}: {key}", path.display()));
                        }
                    }
                }
            }
        }
        assert!(missing.is_empty(), "keys missing from locales/en.json: {missing:#?}");
    }

    #[test]
    fn system_locales_map_to_a_language() {
        assert_eq!(from_locale("sk-SK"), "sk");
        assert_eq!(from_locale("sk_SK.UTF-8"), "sk");
        assert_eq!(from_locale("en-US"), "en");
        assert_eq!(from_locale("de-DE"), "en");
        assert_eq!(from_locale(""), "en");
        assert_eq!(resolve("sk"), "sk");
        assert_eq!(resolve("en"), "en");
    }

    #[test]
    fn slovak_plurals() {
        assert_eq!(plural_category("sk", 1), "one");
        assert_eq!(plural_category("sk", 3), "few");
        assert_eq!(plural_category("sk", 5), "other");
        assert_eq!(plural_category("sk", 0), "other");
        assert_eq!(plural_category("en", 3), "other");
    }
}
