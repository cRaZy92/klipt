//! Discord's list of games it detects, as slimmed by the Klipt server (`/api/games/detectable`):
//! exe path endings → game. A copy is built into the app; a newer one is saved in the app data
//! dir whenever the server has one.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde::Deserialize;

use crate::errors::{AppError, Result};

const BUNDLED: &[u8] = include_bytes!("detectable.json.gz");
const BUNDLED_VERSION: &str = include_str!("detectable.version");
pub const SAVED_FILE: &str = "detectable.json";
pub const SAVED_VERSION_FILE: &str = "detectable.version";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscordGame {
    pub name: String,
    pub steam_app_id: Option<u32>,
}

#[derive(Deserialize)]
struct Slim {
    n: String,
    s: Option<u32>,
    x: Vec<String>,
}

/// Patterns indexed by their last path component (the exe file name).
#[derive(Default)]
pub struct Table {
    by_exe: HashMap<String, Vec<(String, usize)>>,
    games: Vec<DiscordGame>,
}

impl Table {
    pub fn parse(json: &[u8]) -> Option<Table> {
        let slim: Vec<Slim> = serde_json::from_slice(json).ok()?;
        let mut table = Table::default();
        for g in slim {
            let index = table.games.len();
            table.games.push(DiscordGame { name: g.n, steam_app_id: g.s });
            for pattern in g.x {
                let pattern = normalize(&pattern);
                let Some(exe) = pattern.rsplit('/').next().filter(|e| !e.is_empty()) else { continue };
                table.by_exe.entry(exe.to_string()).or_default().push((pattern.clone(), index));
            }
        }
        Some(table)
    }

    pub fn len(&self) -> usize {
        self.games.len()
    }

    pub fn is_empty(&self) -> bool {
        self.games.is_empty()
    }

    /// The game whose pattern ends this path on whole components (`\` or `/`, any case).
    pub fn match_path(&self, path: &str) -> Option<&DiscordGame> {
        let path = normalize(path);
        let exe = path.rsplit('/').next()?;
        let candidates = self.by_exe.get(exe)?;
        // The longest matching pattern is the most specific one.
        candidates
            .iter()
            .filter(|(p, _)| path == *p || (path.ends_with(p.as_str()) && path[..path.len() - p.len()].ends_with('/')))
            .max_by_key(|(p, _)| p.len())
            .map(|(_, i)| &self.games[*i])
    }
}

/// Lower case, `/` separators, no repeated or trailing separators.
fn normalize(path: &str) -> String {
    path.to_lowercase().replace('\\', "/").split('/').filter(|c| !c.is_empty()).collect::<Vec<_>>().join("/")
}

fn gunzip(bytes: &[u8]) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(bytes).read_to_end(&mut out).ok()?;
    Some(out)
}

fn bundled() -> Table {
    gunzip(BUNDLED).and_then(|json| Table::parse(&json)).expect("the built-in game list parses")
}

/// The saved copy and its version when both are readable, else the built-in list.
fn load_from(data_dir: &Path) -> (Table, String) {
    let saved = std::fs::read(data_dir.join(SAVED_FILE)).ok().and_then(|json| Table::parse(&json));
    let version = std::fs::read_to_string(data_dir.join(SAVED_VERSION_FILE)).ok().map(|v| v.trim().to_string());
    match (saved, version) {
        (Some(table), Some(version)) if !table.is_empty() && !version.is_empty() => (table, version),
        _ => (bundled(), BUNDLED_VERSION.trim().to_string()),
    }
}

static TABLE: RwLock<Option<(Arc<Table>, String)>> = RwLock::new(None);

fn install(table: Table, version: String) {
    *TABLE.write().unwrap_or_else(|e| e.into_inner()) = Some((Arc::new(table), version));
}

/// Loads the saved copy from `data_dir` when it parses, else the built-in one.
pub fn init(data_dir: &Path) {
    let (table, version) = load_from(data_dir);
    install(table, version);
}

/// The list in use (the built-in one until `init` ran).
pub fn current() -> Arc<Table> {
    if let Some((table, _)) = TABLE.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return table.clone();
    }
    install(bundled(), BUNDLED_VERSION.trim().to_string());
    current()
}

pub fn version() -> Option<String> {
    TABLE.read().unwrap_or_else(|e| e.into_inner()).as_ref().map(|(_, v)| v.clone())
}

fn write_atomic(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    let temp = dir.join(format!("{name}.tmp"));
    std::fs::write(&temp, bytes)?;
    std::fs::rename(temp, dir.join(name))
}

/// Asks `server` for a newer list; true when one was saved and is now in use. A server without
/// the endpoint (older Klipt) or without a list yet answers 404/503: nothing changes.
pub async fn refresh(data_dir: &Path, server: &str) -> Result<bool> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| AppError::Network(e.to_string()))?;
    let url = format!("{}/api/games/detectable", server.trim_end_matches('/'));
    let mut req = http.get(url);
    if let Some(v) = version() {
        req = req.header("if-none-match", format!("\"{v}\""));
    }
    let resp = req.send().await.map_err(|e| AppError::Network(e.to_string()))?;
    if resp.status() != reqwest::StatusCode::OK {
        return Ok(false);
    }
    let Some(new_version) = resp
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim_start_matches("W/").trim_matches('"').to_string())
        .filter(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric()))
    else {
        return Ok(false);
    };
    let body = resp.bytes().await.map_err(|e| AppError::Network(e.to_string()))?;
    // The server sends gzip; a proxy may already have unpacked it.
    let json = if body.starts_with(&[0x1f, 0x8b]) { gunzip(&body) } else { Some(body.to_vec()) };
    let Some(table) = json.as_deref().and_then(Table::parse).filter(|t| !t.is_empty()) else {
        return Ok(false);
    };
    let json = json.unwrap();
    let dir = data_dir.to_path_buf();
    let version = new_version.clone();
    tokio::task::spawn_blocking(move || {
        write_atomic(&dir, SAVED_FILE, &json)?;
        write_atomic(&dir, SAVED_VERSION_FILE, version.as_bytes())
    })
    .await
    .map_err(|e| AppError::Network(e.to_string()))??;
    crate::elog!("klipt: game list updated to {new_version} ({} games)", table.len());
    install(table, new_version);
    Ok(true)
}

#[cfg(test)]
pub fn set_for_test(table: Table) {
    *TABLE.write().unwrap() = Some((Arc::new(table), "test".into()));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t() -> Table {
        Table::parse(
            br#"[{"n":"CS2","d":"1","i":null,"s":730,"x":["win64/cs2.exe"]},
                 {"n":"ETS2","d":"2","i":null,"s":227300,"x":["eurotrucks2.exe"]}]"#,
        )
        .unwrap()
    }

    #[test]
    fn suffix_needs_the_folder() {
        assert_eq!(t().match_path(r"C:\Games\CS2\game\bin\WIN64\cs2.exe").unwrap().steam_app_id, Some(730));
        assert!(t().match_path(r"C:\Games\cs2.exe").is_none());
        assert!(t().match_path(r"C:\Games\xwin64\cs2.exe").is_none());
    }

    #[test]
    fn bare_name_matches_a_whole_component_only() {
        assert_eq!(t().match_path(r"Z:\home\a\Games\ETS2\EuroTrucks2.exe").unwrap().name, "ETS2");
        assert_eq!(t().match_path("eurotrucks2.exe").unwrap().name, "ETS2");
        assert!(t().match_path("/x/foo-eurotrucks2.exe").is_none());
        assert!(t().match_path("/x/eurotrucks2.exe/other").is_none());
    }

    #[test]
    fn odd_paths_dont_panic() {
        for p in ["", "/", "\\\\", "C:\\Hry\\Žluťoučký kůň\\game.exe", "a//b//"] {
            let _ = t().match_path(p);
        }
    }

    #[test]
    fn junk_json_is_none() {
        assert!(Table::parse(b"{oops").is_none());
        assert!(Table::parse(br#"{"n":"x"}"#).is_none());
    }

    #[test]
    fn bundled_copy_parses_and_knows_cs2() {
        let b = bundled();
        assert!(b.len() > 5000, "{}", b.len());
        assert_eq!(b.match_path(r"D:\Steam\steamapps\common\Counter-Strike Global Offensive\game\bin\win64\cs2.exe").unwrap().steam_app_id, Some(730));
    }

    #[test]
    fn bad_saved_file_falls_back_to_bundled() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SAVED_FILE), "{oops").unwrap();
        std::fs::write(dir.path().join(SAVED_VERSION_FILE), "x").unwrap();
        assert!(load_from(dir.path()).0.len() > 5000);
    }

    #[test]
    fn good_saved_file_wins() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SAVED_FILE), r#"[{"n":"Mine","d":"9","i":null,"s":null,"x":["mine.exe"]}]"#).unwrap();
        std::fs::write(dir.path().join(SAVED_VERSION_FILE), "v9").unwrap();
        let (table, version) = load_from(dir.path());
        assert_eq!(table.len(), 1);
        assert_eq!(version, "v9");
    }
}
