//! Linux detection: Steam sets `SteamAppId`/`SteamGameId` in the environment of every game it
//! launches, so a `/proc/*/environ` scan finds the running game.

use std::collections::HashMap;
use std::fs;

use super::discord::{DiscordGame, Table};

/// The Steam app id in a raw `environ` blob (NUL-separated `KEY=VALUE`). `SteamAppId` wins over
/// `SteamGameId`; zero and unparsable values count as absent.
pub fn parse_environ(bytes: &[u8]) -> Option<u32> {
    let find = |key: &str| {
        bytes.split(|&b| b == 0).find_map(|var| {
            let var = std::str::from_utf8(var).ok()?;
            let id: u32 = var.strip_prefix(key)?.strip_prefix('=')?.parse().ok()?;
            (id != 0).then_some(id)
        })
    };
    find("SteamAppId").or_else(|| find("SteamGameId"))
}

fn ppid_of(pid: u32) -> Option<u32> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The comm field may contain spaces and parens; the fields after the last ')' are stable.
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(1)?.parse().ok()
}

/// True for our own pid and anything we spawned (for example the recorder).
fn in_our_tree(pid: u32, ours: u32, parents: &mut HashMap<u32, Option<u32>>) -> bool {
    let mut cur = pid;
    for _ in 0..64 {
        if cur == ours {
            return true;
        }
        if cur <= 1 {
            return false;
        }
        let parent = *parents.entry(cur).or_insert_with(|| ppid_of(cur));
        match parent {
            Some(p) => cur = p,
            None => return false,
        }
    }
    false
}

/// A running Steam game: its app id and the executable's file name, when readable.
pub struct SteamProcess {
    pub app_id: u32,
    pub exe: Option<String>,
}

/// Programs that run a game rather than being it: Steam's launch helpers, the Steam Runtime
/// container, Proton/Wine, shells and wrappers from launch options. Every game of their kind runs
/// under the same ones, so a clip tagged or a mapping keyed with one would apply to all of them.
const WRAPPERS: &[&str] = &[
    "reaper", "steam-launch-wrapper", "steam-runtime-launch-client", "steam-runtime-launcher-service",
    "pressure-vessel-wrap", "pressure-vessel-adverb", "pv-bwrap", "srt-bwrap", "bwrap", "proton",
    "wine", "wine64", "wine-preloader", "wine64-preloader", "wineserver", "gamemoderun", "gamescope",
    "mangohud", "sh", "bash", "dash", "python", "python3", "steam", "steam.exe",
];

/// The game's executable name for one process, or None for a wrapper. Proton games run as
/// `wine64-preloader` with the Windows path (`Z:\...\Game.exe`) as the first argument, so that
/// path wins when it names an `.exe`; Wine's own Windows programs (`C:\windows\...`) are wrappers.
pub fn game_exe(exe_link: Option<&str>, argv0: Option<&str>) -> Option<String> {
    if let Some(arg) = argv0.filter(|a| a.to_ascii_lowercase().ends_with(".exe")) {
        if arg.to_ascii_lowercase().replace('/', "\\").contains("\\windows\\") {
            return None;
        }
        let name = arg.rsplit(['\\', '/']).next()?;
        return (!name.is_empty() && !is_wrapper(name)).then(|| name.to_string());
    }
    let name = exe_link?.rsplit('/').next()?;
    (!name.is_empty() && !is_wrapper(name)).then(|| name.to_string())
}

fn is_wrapper(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    // python3.12, pressure-vessel-launch, ... count as their family.
    WRAPPERS.iter().any(|w| name == *w || name.strip_prefix(w).is_some_and(|rest| rest.starts_with(['.', '-'])))
}

/// Resident memory in pages, for picking the game among its helpers (the game is the big one).
fn resident_pages(pid: u32) -> u64 {
    fs::read_to_string(format!("/proc/{pid}/statm"))
        .ok()
        .and_then(|s| s.split_whitespace().nth(1)?.parse().ok())
        .unwrap_or(0)
}

pub fn find_steam_game() -> Option<SteamProcess> {
    let ours = std::process::id();
    let mut parents = HashMap::new();
    // The first app id found, and the biggest non-wrapper process of it so far.
    let mut found: Option<(u32, Option<(u64, String)>)> = None;
    for entry in fs::read_dir("/proc").ok()?.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        // Other users' processes are unreadable; skip them quietly.
        let Ok(environ) = fs::read(format!("/proc/{pid}/environ")) else { continue };
        // Idle/overlay apps (Bongo Cat, Wallpaper Engine…) also carry a SteamAppId: keep looking.
        let Some(app_id) = parse_environ(&environ).filter(|id| !super::known::is_idle_app(*id)) else { continue };
        // Only for processes with an app id: it reads a file per ancestor.
        if in_our_tree(pid, ours, &mut parents) {
            continue;
        }
        let (game_id, best) = found.get_or_insert((app_id, None));
        if *game_id != app_id {
            continue;
        }
        let exe_link = fs::read_link(format!("/proc/{pid}/exe")).ok();
        let cmdline = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
        let argv0 = cmdline.split(|&b| b == 0).next().map(String::from_utf8_lossy);
        let Some(exe) = game_exe(exe_link.as_deref().and_then(|p| p.to_str()), argv0.as_deref()) else { continue };
        let pages = resident_pages(pid);
        if best.as_ref().is_none_or(|(most, _)| pages > *most) {
            *best = Some((pages, exe));
        }
    }
    let (app_id, best) = found?;
    Some(SteamProcess { app_id, exe: best.map(|(_, exe)| exe) })
}

/// The path to match against Discord's list for one process, or None for a wrapper. Under
/// Wine/Proton the game's Windows path (`Z:\…\Game.exe`) is the first argument; Wine's own
/// programs (`C:\windows\…`) don't count.
pub fn listed_exe(exe_link: Option<&str>, argv0: Option<&str>) -> Option<String> {
    if let Some(arg) = argv0.filter(|a| a.to_ascii_lowercase().ends_with(".exe")) {
        if arg.to_ascii_lowercase().replace('/', "\\").contains("\\windows\\") {
            return None;
        }
        let name = arg.rsplit(['\\', '/']).next()?;
        if name.is_empty() || is_wrapper(name) {
            return None;
        }
        // A bare "Game.exe" argument says less than the real executable's path.
        if !arg.contains(['\\', '/']) {
            if let Some(link) = exe_link.filter(|l| l.rsplit('/').next().is_some_and(|n| n.eq_ignore_ascii_case(name))) {
                return Some(link.to_string());
            }
        }
        return Some(arg.to_string());
    }
    let link = exe_link?;
    let name = link.rsplit('/').next()?;
    (!name.is_empty() && !is_wrapper(name)).then(|| link.to_string())
}

/// Minecraft: Java Edition. It runs as a plain `java` process (from a launcher's own Java
/// runtime), so neither Steam nor Discord's list knows it; its arguments name it: the main class
/// (vanilla, Fabric, Quilt, Forge), the launcher's entry point (Prism, MultiMC), or Mojang's
/// libraries on the classpath.
pub fn is_minecraft(exe_link: Option<&str>, cmdline: &[u8]) -> bool {
    let mut args = cmdline.split(|&b| b == 0);
    let argv0 = args.next().map(String::from_utf8_lossy).unwrap_or_default();
    let program = exe_link.unwrap_or(&argv0).rsplit('/').next().unwrap_or_default().to_ascii_lowercase();
    if program != "java" && program != "javaw" {
        return false;
    }
    const MARKERS: [&str; 7] = [
        "minecraft",
        "mojang",
        "org.prismlauncher.entrypoint",
        "org.multimc.entrypoint",
        "net.fabricmc.loader",
        "org.quiltmc.loader",
        "cpw.mods.bootstraplauncher",
    ];
    args.map(|a| String::from_utf8_lossy(a).to_ascii_lowercase()).any(|a| MARKERS.iter().any(|m| a.contains(m)))
}

/// A running Minecraft (not started by Klipt): its Java executable's path. Several → the one using
/// the most memory.
pub fn find_minecraft() -> Option<String> {
    let ours = std::process::id();
    let mut parents = HashMap::new();
    let mut best: Option<(u64, String)> = None;
    for entry in fs::read_dir("/proc").ok()?.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        let Some(exe_link) = fs::read_link(format!("/proc/{pid}/exe")).ok().and_then(|p| p.to_str().map(String::from)) else { continue };
        if !matches!(exe_link.rsplit('/').next(), Some("java" | "javaw")) {
            continue;
        }
        let cmdline = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
        if !is_minecraft(Some(&exe_link), &cmdline) || in_our_tree(pid, ours, &mut parents) {
            continue;
        }
        let pages = resident_pages(pid);
        if best.as_ref().is_none_or(|(most, _)| pages > *most) {
            best = Some((pages, exe_link));
        }
    }
    best.map(|(_, path)| path)
}

/// A running game from Discord's list that Steam didn't start: the matched path and the game.
/// Several matches → the one using the most memory (the game, not a helper of it).
pub fn find_listed_game(table: &Table) -> Option<(String, DiscordGame)> {
    let ours = std::process::id();
    let mut parents = HashMap::new();
    let mut best: Option<(u64, String, DiscordGame)> = None;
    for entry in fs::read_dir("/proc").ok()?.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        let exe_link = fs::read_link(format!("/proc/{pid}/exe")).ok();
        let cmdline = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
        let argv0 = cmdline.split(|&b| b == 0).next().map(String::from_utf8_lossy);
        let Some(path) = listed_exe(exe_link.as_deref().and_then(|p| p.to_str()), argv0.as_deref()) else { continue };
        let Some(game) = table.match_path(&path) else { continue };
        if in_our_tree(pid, ours, &mut parents) {
            continue;
        }
        let pages = resident_pages(pid);
        if best.as_ref().is_none_or(|(most, _, _)| pages > *most) {
            best = Some((pages, path, game.clone()));
        }
    }
    best.map(|(_, path, game)| (path, game))
}

/// Whether process `pid` is a game: Steam started it (and it isn't an idle app), or its
/// executable is in Discord's list. For the input display's focus check.
pub fn is_game_pid(pid: u32, table: &Table) -> bool {
    is_game_pid_in(std::path::Path::new("/proc"), pid, table)
}

fn is_game_pid_in(proc_root: &std::path::Path, pid: u32, table: &Table) -> bool {
    let dir = proc_root.join(pid.to_string());
    let Ok(environ) = fs::read(dir.join("environ")) else { return false };
    if parse_environ(&environ).is_some_and(|id| !super::known::is_idle_app(id)) {
        return true;
    }
    let exe_link = fs::read_link(dir.join("exe")).ok();
    let cmdline = fs::read(dir.join("cmdline")).unwrap_or_default();
    if is_minecraft(exe_link.as_deref().and_then(|p| p.to_str()), &cmdline) {
        return true;
    }
    let argv0 = cmdline.split(|&b| b == 0).next().map(String::from_utf8_lossy);
    listed_exe(exe_link.as_deref().and_then(|p| p.to_str()), argv0.as_deref()).is_some_and(|path| table.match_path(&path).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_proc(root: &std::path::Path, pid: u32, environ: &[u8], cmdline: &[u8]) {
        let dir = root.join(pid.to_string());
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("environ"), environ).unwrap();
        fs::write(dir.join("cmdline"), cmdline).unwrap();
    }

    #[test]
    fn is_game_pid_by_steam_id_or_listed_exe() {
        let root = tempfile::tempdir().unwrap();
        let table = super::super::discord::Table::parse(br#"[{"n":"ETS2","d":"2","i":null,"s":null,"x":["eurotrucks2.exe"]}]"#).unwrap();
        fake_proc(root.path(), 10, b"HOME=/h\0SteamAppId=730\0", b"");
        fake_proc(root.path(), 11, b"SteamAppId=223850\0", b""); // 3DMark: an idle app
        fake_proc(root.path(), 12, b"HOME=/h\0", b"/usr/bin/firefox\0");
        fake_proc(root.path(), 13, b"HOME=/h\0", b"Z:\\Games\\ETS2\\eurotrucks2.exe\0");
        assert!(is_game_pid_in(root.path(), 10, &table));
        assert!(!is_game_pid_in(root.path(), 11, &table));
        assert!(!is_game_pid_in(root.path(), 12, &table));
        assert!(is_game_pid_in(root.path(), 13, &table));
        assert!(!is_game_pid_in(root.path(), 99, &table), "a pid that's gone");
    }

    #[test]
    fn minecraft_java_is_recognised_by_its_arguments() {
        let prism = b"/home/a/.local/share/PrismLauncher/java/java-runtime-epsilon/bin/java\0-Xmx8192m\0-cp\0/usr/share/PrismLauncher/NewLaunch.jar:/libs/lwjgl-freetype-3.4.3-mojang-2.15.0.3.jar\0org.prismlauncher.EntryPoint\0";
        assert!(is_minecraft(None, prism));
        let vanilla = b"/home/a/.minecraft/runtime/java-runtime-delta/bin/java\0-cp\0/x/client.jar\0net.minecraft.client.main.Main\0";
        assert!(is_minecraft(Some("/home/a/.minecraft/runtime/java-runtime-delta/bin/java"), vanilla));
        let fabric = b"javaw\0net.fabricmc.loader.impl.launch.knot.KnotClient\0--gameDir\0/x/.minecraft\0";
        assert!(is_minecraft(None, fabric));
        assert!(!is_minecraft(Some("/usr/bin/java"), b"/usr/bin/java\0-jar\0/opt/idea/lib/app.jar\0"), "other Java apps aren't games");
        assert!(!is_minecraft(Some("/usr/bin/vim"), b"vim\0minecraft-notes.txt\0"), "only Java processes");
    }

    #[test]
    fn is_game_pid_finds_minecraft() {
        let root = tempfile::tempdir().unwrap();
        let table = super::super::discord::Table::parse(b"[]").unwrap();
        fake_proc(root.path(), 20, b"HOME=/h\0", b"/opt/java/bin/java\0-cp\0/l/lwjgl-3.4.3-mojang.jar\0org.prismlauncher.EntryPoint\0");
        assert!(is_game_pid_in(root.path(), 20, &table));
    }

    #[test]
    fn steam_shortcut_ids_are_not_steam_games() {
        // Non-Steam games added to Steam: SteamAppId=0 and a 64-bit SteamGameId.
        assert_eq!(parse_environ(b"SteamAppId=0\0SteamGameId=13464178385372676096\0"), None);
    }

    #[test]
    fn listed_exe_prefers_the_windows_path_under_wine() {
        assert_eq!(
            listed_exe(Some("/usr/bin/wine64-preloader"), Some(r"Z:\home\a\Games\ETS2\eurotrucks2.exe")).as_deref(),
            Some(r"Z:\home\a\Games\ETS2\eurotrucks2.exe")
        );
        assert_eq!(
            listed_exe(Some("/home/a/Games/hades/x64/Hades.exe"), Some("Hades.exe")).as_deref(),
            Some("/home/a/Games/hades/x64/Hades.exe")
        );
        assert_eq!(listed_exe(Some("/usr/bin/wine64-preloader"), Some(r"C:\windows\system32\services.exe")), None);
        assert_eq!(listed_exe(Some("/usr/bin/bash"), Some("bash")), None);
        assert_eq!(listed_exe(None, None), None);
    }

    #[test]
    fn finds_steam_app_id() {
        assert_eq!(parse_environ(b"HOME=/home/a\0SteamAppId=2887580\0PATH=/bin\0"), Some(2887580));
    }

    #[test]
    fn zero_is_none() {
        assert_eq!(parse_environ(b"SteamAppId=0\0"), None);
    }

    #[test]
    fn falls_back_to_steam_game_id_and_prefers_app_id() {
        assert_eq!(parse_environ(b"SteamGameId=730\0"), Some(730));
        assert_eq!(parse_environ(b"SteamGameId=730\0SteamAppId=5\0"), Some(5));
        assert_eq!(parse_environ(b"SteamAppId=0\0SteamGameId=730\0"), Some(730));
    }

    #[test]
    fn ignores_lookalikes_and_garbage() {
        assert_eq!(parse_environ(b"XSteamAppId=5\0SteamAppIdent=6\0SteamAppId=abc\0"), None);
        assert_eq!(parse_environ(b""), None);
    }

    #[test]
    fn steam_and_proton_wrappers_are_not_the_game() {
        let home = "/home/a/.local/share/Steam";
        for (link, argv0) in [
            (format!("{home}/steamrt64/reaper"), format!("{home}/steamrt64/reaper")),
            ("/usr/bin/steam-runtime-launch-client".into(), "steam-runtime-launch-client".into()),
            ("/usr/lib/pressure-vessel/from-host/bin/pressure-vessel-adverb".into(), "pressure-vessel-adverb".into()),
            ("/usr/bin/python3.12".into(), "python3".into()),
            ("/proton/files/bin/wineserver".into(), "wineserver".into()),
            ("/proton/files/bin/wine64-preloader".into(), r"C:\windows\system32\services.exe".into()),
            ("/proton/files/bin/wine64-preloader".into(), r"c:\windows\system32\steam.exe".into()),
        ] {
            assert_eq!(game_exe(Some(&link), Some(&argv0)), None, "{link} {argv0}");
        }
    }

    #[test]
    fn the_game_exe_is_found_behind_wrappers() {
        assert_eq!(
            game_exe(Some("/proton/files/bin/wine64-preloader"), Some(r"Z:\games\ActiveMatter\Game\AM.exe")),
            Some("AM.exe".into()),
            "Proton: the Windows exe in argv[0]"
        );
        assert_eq!(
            game_exe(Some("/lib/steamapps/common/BongoCat/BongoCat.x86_64"), Some("/lib/steamapps/common/BongoCat/BongoCat.x86_64")),
            Some("BongoCat.x86_64".into()),
            "native game"
        );
        assert_eq!(game_exe(Some("/x/cs2"), None), Some("cs2".into()));
        assert_eq!(game_exe(None, None), None);
    }

    #[test]
    fn our_own_process_and_children_are_in_our_tree() {
        let ours = std::process::id();
        let mut cache = HashMap::new();
        assert!(in_our_tree(ours, ours, &mut cache));
        let mut child = std::process::Command::new("sleep").arg("5").spawn().unwrap();
        let in_tree = in_our_tree(child.id(), ours, &mut cache);
        let _ = child.kill();
        let _ = child.wait();
        assert!(in_tree);
        assert!(!in_our_tree(1, ours, &mut cache));
    }
}
