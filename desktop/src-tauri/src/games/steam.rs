//! Steam library discovery: Valve's KeyValues text files (`libraryfolders.vdf`,
//! `appmanifest_*.acf`) and the Steam root location.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppManifest {
    pub appid: u32,
    pub name: String,
    pub installdir: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Node {
    Str(String),
    Obj(Vec<(String, Node)>),
}

impl Node {
    fn get(&self, key: &str) -> Option<&Node> {
        match self {
            Node::Obj(items) => items.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v),
            Node::Str(_) => None,
        }
    }

    fn str(&self, key: &str) -> Option<&str> {
        match self.get(key)? {
            Node::Str(s) => Some(s),
            Node::Obj(_) => None,
        }
    }
}

/// Tolerant KeyValues parser: quoted or bare tokens, `{}` nesting, `//` comments, `\\` `\"` `\n` `\t`
/// escapes. Malformed input yields whatever parsed up to the problem.
fn parse_kv(text: &str) -> Node {
    let chars: Vec<char> = text.chars().collect();
    let mut pos = 0;
    Node::Obj(parse_items(&chars, &mut pos, 0))
}

enum Tok {
    Str(String),
    Open,
    Close,
}

fn next_tok(c: &[char], pos: &mut usize) -> Option<Tok> {
    loop {
        match *c.get(*pos)? {
            ch if ch.is_whitespace() => *pos += 1,
            '/' if c.get(*pos + 1) == Some(&'/') => {
                while c.get(*pos).is_some_and(|&ch| ch != '\n') {
                    *pos += 1;
                }
            }
            '{' => {
                *pos += 1;
                return Some(Tok::Open);
            }
            '}' => {
                *pos += 1;
                return Some(Tok::Close);
            }
            '"' => {
                *pos += 1;
                let mut s = String::new();
                while let Some(&ch) = c.get(*pos) {
                    *pos += 1;
                    match ch {
                        '"' => break,
                        '\\' => {
                            let esc = c.get(*pos).copied();
                            *pos += 1;
                            match esc {
                                Some('n') => s.push('\n'),
                                Some('t') => s.push('\t'),
                                Some(other) => s.push(other),
                                None => break,
                            }
                        }
                        _ => s.push(ch),
                    }
                }
                return Some(Tok::Str(s));
            }
            _ => {
                let mut s = String::new();
                while let Some(&ch) = c.get(*pos) {
                    if ch.is_whitespace() || ch == '{' || ch == '}' || ch == '"' {
                        break;
                    }
                    s.push(ch);
                    *pos += 1;
                }
                return Some(Tok::Str(s));
            }
        }
    }
}

fn parse_items(c: &[char], pos: &mut usize, depth: usize) -> Vec<(String, Node)> {
    let mut items = Vec::new();
    while let Some(tok) = next_tok(c, pos) {
        let key = match tok {
            Tok::Str(k) => k,
            Tok::Close => break,
            Tok::Open => continue,
        };
        match next_tok(c, pos) {
            Some(Tok::Str(v)) => items.push((key, Node::Str(v))),
            Some(Tok::Open) if depth < 32 => items.push((key, Node::Obj(parse_items(c, pos, depth + 1)))),
            _ => break,
        }
    }
    items
}

/// The Steam install folder, if there is one.
#[cfg(target_os = "linux")]
pub fn steam_root() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    [home.join(".local/share/Steam"), home.join(".steam/steam")].into_iter().find(|p| p.exists())
}

#[cfg(windows)]
pub fn steam_root() -> Option<PathBuf> {
    super::proc_windows::steam_path_from_registry()
}

#[cfg(not(any(target_os = "linux", windows)))]
pub fn steam_root() -> Option<PathBuf> {
    None
}

/// All Steam library folders (each holds a `steamapps` dir), from `steamapps/libraryfolders.vdf`.
/// If the file is missing or lists nothing, the Steam root itself is returned.
pub fn libraries(steam_root: &Path) -> Vec<PathBuf> {
    let text = fs::read_to_string(steam_root.join("steamapps/libraryfolders.vdf")).unwrap_or_default();
    let mut libs = Vec::new();
    if let Some(Node::Obj(entries)) = parse_kv(&text).get("libraryfolders") {
        for (_, entry) in entries {
            if let Some(path) = entry.str("path") {
                libs.push(PathBuf::from(path));
            }
        }
    }
    if libs.is_empty() {
        libs.push(steam_root.to_path_buf());
    }
    libs
}

/// Installed games in one library, from its `steamapps/appmanifest_*.acf` files.
pub fn manifests(lib: &Path) -> Vec<AppManifest> {
    let Ok(dir) = fs::read_dir(lib.join("steamapps")) else { return Vec::new() };
    let mut out: Vec<AppManifest> = dir
        .flatten()
        .filter(|e| {
            let n = e.file_name();
            let n = n.to_string_lossy();
            n.starts_with("appmanifest_") && n.ends_with(".acf")
        })
        .filter_map(|e| parse_manifest(&fs::read_to_string(e.path()).ok()?))
        .collect();
    out.sort_by_key(|m| m.appid);
    out
}

fn parse_manifest(text: &str) -> Option<AppManifest> {
    let root = parse_kv(text);
    let state = root.get("AppState")?;
    Some(AppManifest {
        appid: state.str("appid")?.parse().ok()?,
        name: state.str("name")?.to_string(),
        installdir: state.str("installdir").unwrap_or_default().to_string(),
    })
}

/// The installed games as last read, and what they were read from.
struct Installed {
    root: PathBuf,
    /// Each file or folder the list depends on, and when it last changed.
    stamps: Vec<(PathBuf, Option<SystemTime>)>,
    read_at: Instant,
    games: Arc<Vec<AppManifest>>,
}

/// The list is read again after this long whatever the stamps say: some drives (exFAT) don't
/// note when a folder's contents changed.
const REREAD_AFTER: Duration = Duration::from_secs(5 * 60);

fn modified(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|m| m.modified()).ok()
}

impl Installed {
    fn read(root: &Path) -> Installed {
        let list = root.join("steamapps/libraryfolders.vdf");
        // The stamps first: a game installed while reading shows as a change next time.
        let mut stamps = vec![(list.clone(), modified(&list))];
        let libs = libraries(root);
        stamps.extend(libs.iter().map(|l| l.join("steamapps")).map(|dir| (dir.clone(), modified(&dir))));
        let games = Arc::new(libs.iter().flat_map(|l| manifests(l)).collect());
        Installed { root: root.to_path_buf(), stamps, read_at: Instant::now(), games }
    }

    fn is_current(&self, root: &Path) -> bool {
        self.root == root
            && self.read_at.elapsed() < REREAD_AFTER
            && self.stamps.iter().all(|(path, at)| modified(path) == *at)
    }
}

/// Every installed Steam game (none without Steam). Looking for the running game asks for this
/// every few seconds and at each window switch while you play, and reading it takes a file per
/// installed game: it's only read again once a library changed.
pub fn installed_games() -> Arc<Vec<AppManifest>> {
    static INSTALLED: Mutex<Option<Installed>> = Mutex::new(None);
    match steam_root() {
        Some(root) => cached_games(&INSTALLED, &root),
        None => Arc::default(),
    }
}

fn cached_games(cache: &Mutex<Option<Installed>>, root: &Path) -> Arc<Vec<AppManifest>> {
    let mut cache = cache.lock().unwrap_or_else(PoisonError::into_inner);
    if !cache.as_ref().is_some_and(|c| c.is_current(root)) {
        *cache = Some(Installed::read(root));
    }
    cache.as_ref().map(|c| c.games.clone()).unwrap_or_default()
}

pub fn header_art_url(appid: u32) -> String {
    format!("https://cdn.cloudflare.steamstatic.com/steam/apps/{appid}/header.jpg")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_games_are_read_again_only_after_a_change() {
        let root = tempfile::tempdir().unwrap();
        let apps = root.path().join("steamapps");
        fs::create_dir(&apps).unwrap();
        let install = |id: u32| {
            let text = format!("\"AppState\" {{ \"appid\" \"{id}\" \"name\" \"Game {id}\" \"installdir\" \"g{id}\" }}");
            fs::write(apps.join(format!("appmanifest_{id}.acf")), text).unwrap();
        };
        install(10);
        let cache = Mutex::new(None);
        let first = cached_games(&cache, root.path());
        assert_eq!(first.len(), 1);
        assert!(Arc::ptr_eq(&first, &cached_games(&cache, root.path())), "nothing changed");
        // A file system may note times in steps of a few milliseconds.
        std::thread::sleep(Duration::from_millis(30));
        install(20);
        let ids: Vec<u32> = cached_games(&cache, root.path()).iter().map(|g| g.appid).collect();
        assert_eq!(ids, [10, 20]);
        assert!(cached_games(&cache, Path::new("/nowhere")).is_empty(), "another Steam folder");
    }

    fn fixtures() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/steam")
    }

    /// A fake Steam root whose steamapps holds the fixture vdf.
    fn fake_root() -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("steamapps")).unwrap();
        fs::copy(fixtures().join("libraryfolders.vdf"), root.path().join("steamapps/libraryfolders.vdf")).unwrap();
        root
    }

    #[test]
    fn parses_the_three_real_libraries() {
        let root = fake_root();
        assert_eq!(
            libraries(root.path()),
            [
                PathBuf::from("/home/adam/.local/share/Steam"),
                PathBuf::from("/speedy/SteamLibrary"),
                PathBuf::from("/random-disk/SteamLibrary"),
            ]
        );
    }

    #[test]
    fn missing_vdf_falls_back_to_the_root() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(libraries(root.path()), [root.path().to_path_buf()]);
    }

    #[test]
    fn parses_the_active_matter_manifest() {
        let lib = tempfile::tempdir().unwrap();
        fs::create_dir_all(lib.path().join("steamapps")).unwrap();
        fs::copy(fixtures().join("appmanifest_2887580.acf"), lib.path().join("steamapps/appmanifest_2887580.acf"))
            .unwrap();
        fs::write(lib.path().join("steamapps/appmanifest_1.acf"), "garbage {{").unwrap();
        assert_eq!(
            manifests(lib.path()),
            [AppManifest { appid: 2887580, name: "Active Matter".into(), installdir: "ActiveMatter".into() }]
        );
    }

    #[test]
    fn kv_parser_handles_comments_escapes_and_nesting() {
        let n = parse_kv(
            "// top\n\"a\" { \"path\" \"C:\\\\Games\\\\Steam\" \"q\" \"say \\\"hi\\\"\" bare 5 \"sub\" { \"x\" \"1\" } }",
        );
        let a = n.get("a").unwrap();
        assert_eq!(a.str("path"), Some("C:\\Games\\Steam"));
        assert_eq!(a.str("q"), Some("say \"hi\""));
        assert_eq!(a.str("bare"), Some("5"));
        assert_eq!(a.get("sub").unwrap().str("x"), Some("1"));
    }

    #[test]
    fn kv_parser_survives_truncated_input() {
        let n = parse_kv("\"a\" { \"b\" \"c");
        assert_eq!(n.get("a").unwrap().str("b"), Some("c"));
    }

    #[test]
    fn header_art_url_shape() {
        assert_eq!(header_art_url(730), "https://cdn.cloudflare.steamstatic.com/steam/apps/730/header.jpg");
    }
}
