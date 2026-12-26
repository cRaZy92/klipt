//! Game detection: which game is running, for tagging clips and for "record only while a game
//! runs". Order: Steam (env on Linux, install path on Windows), manual mappings, known exes,
//! Discord's game list (any `.exe`, also Wine/Proton processes outside Steam on Linux).

pub mod discord;
pub mod known;
pub mod mappings;
#[cfg(target_os = "linux")]
pub mod proc_linux;
#[cfg(windows)]
pub mod proc_windows;
pub mod steam;

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use steam::AppManifest;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detected {
    pub game_name: Option<String>,
    pub steam_app_id: Option<u32>,
    pub exe: Option<String>,
}

/// Minecraft: Java Edition's name, as Discord's list has it (so clips group with Windows ones).
#[cfg(target_os = "linux")]
const MINECRAFT: &str = "Minecraft";

/// The game running right now (the foreground one on Windows), or an all-None `Detected`.
/// `data_dir` is the app data dir that holds `mappings.json`.
pub fn detect_now(data_dir: &Path) -> Detected {
    detect_platform(data_dir, &steam::installed_games()).unwrap_or_default()
}

/// True if any game is running. Backs the "record only while a game runs" mode.
pub fn is_game_running(data_dir: &Path) -> bool {
    running_platform(data_dir)
}

#[cfg(target_os = "linux")]
fn detect_platform(data_dir: &Path, manifests: &[AppManifest]) -> Option<Detected> {
    let Some(p) = proc_linux::find_steam_game() else {
        // Not started by Steam (Lutris, Heroic, a Steam shortcut to a non-Steam game…).
        let table = discord::current();
        if let Some((path, _)) = proc_linux::find_listed_game(&table) {
            return listed_process(&path, manifests, data_dir, &table);
        }
        // Minecraft: Java Edition, a `java` process no list knows.
        let exe = proc_linux::find_minecraft()?;
        let name = mappings::get(data_dir, &exe).unwrap_or_else(|| MINECRAFT.into());
        return Some(Detected { game_name: Some(name), steam_app_id: None, exe: Some(exe) });
    };
    let name = manifests
        .iter()
        .find(|m| m.appid == p.app_id)
        .map(|m| m.name.clone())
        .or_else(|| p.exe.as_deref().and_then(|e| known::lookup(e).map(|k| k.name.clone())))
        .or_else(|| p.exe.as_deref().and_then(|e| mappings::get(data_dir, e)));
    Some(Detected { game_name: name, steam_app_id: Some(p.app_id), exe: p.exe })
}

#[cfg(target_os = "linux")]
fn running_platform(_data_dir: &Path) -> bool {
    proc_linux::find_steam_game().is_some()
        || proc_linux::find_listed_game(&discord::current())
            .is_some_and(|(_, g)| !g.steam_app_id.is_some_and(known::is_idle_app))
        || proc_linux::find_minecraft().is_some()
}

#[cfg(windows)]
fn detect_platform(data_dir: &Path, manifests: &[AppManifest]) -> Option<Detected> {
    identify_exe_path(&proc_windows::foreground_exe_path()?.to_string_lossy(), manifests, data_dir)
}

#[cfg(windows)]
fn running_platform(data_dir: &Path) -> bool {
    // Read once, not for each of the hundreds of processes.
    let (manifests, mapped, listed) = (steam::installed_games(), mappings::load(data_dir), discord::current());
    proc_windows::running_exe_paths()
        .iter()
        .any(|p| identify_with(&p.to_string_lossy(), &manifests, &mapped, &listed).is_some())
}

#[cfg(not(any(target_os = "linux", windows)))]
fn detect_platform(_: &Path, _: &[AppManifest]) -> Option<Detected> {
    None
}

#[cfg(not(any(target_os = "linux", windows)))]
fn running_platform(_: &Path) -> bool {
    false
}

/// Matches an executable path against Steam installs, then manual mappings, then known games,
/// then Discord's game list. Accepts `\` or `/` separators. None means "not a game we recognize".
pub fn identify_exe_path(path: &str, manifests: &[AppManifest], data_dir: &Path) -> Option<Detected> {
    identify_with(path, manifests, &mappings::load(data_dir), &discord::current())
}

/// `mapped`: the user's own names, by lowercase exe name (see `mappings`).
fn identify_with(path: &str, manifests: &[AppManifest], mapped: &HashMap<String, String>, listed: &discord::Table) -> Option<Detected> {
    let parts: Vec<&str> = path.split(['\\', '/']).filter(|s| !s.is_empty()).collect();
    let exe = parts.last()?.to_string();

    let install_dir = parts.windows(3).find_map(|w| {
        (w[0].eq_ignore_ascii_case("steamapps") && w[1].eq_ignore_ascii_case("common")).then_some(w[2])
    });
    // A bare "steamapps\common\<exe>" has no game folder: the third part must not be the exe itself.
    if let Some(dir) = install_dir.filter(|d| *d != exe) {
        if let Some(m) = manifests.iter().find(|m| m.installdir.eq_ignore_ascii_case(dir)) {
            if known::is_idle_app(m.appid) {
                return None;
            }
            return Some(Detected { game_name: Some(m.name.clone()), steam_app_id: Some(m.appid), exe: Some(exe) });
        }
    }
    // The user's own mapping wins over any list.
    if let Some(name) = mapped.get(&exe.to_lowercase()) {
        return Some(Detected { game_name: Some(name.clone()), steam_app_id: None, exe: Some(exe) });
    }
    if let Some(k) = known::lookup(&exe) {
        return Some(Detected { game_name: Some(k.name.clone()), steam_app_id: k.steam_app_id, exe: Some(exe) });
    }
    let game = listed.match_path(path)?;
    from_listed(game, manifests, exe)
}

/// A game the Linux scan found through Discord's list: named the same way as on Windows (manual
/// mappings, then known names, then the list).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn listed_process(path: &str, manifests: &[AppManifest], data_dir: &Path, table: &discord::Table) -> Option<Detected> {
    identify_with(path, manifests, &mappings::load(data_dir), table)
}

/// A Discord-list match as a detection: the local Steam name when the game is installed through
/// Steam (so its clips group with ones Steam detection tagged), else Discord's name.
fn from_listed(game: &discord::DiscordGame, manifests: &[AppManifest], exe: String) -> Option<Detected> {
    if game.steam_app_id.is_some_and(known::is_idle_app) {
        return None;
    }
    let name = game
        .steam_app_id
        .and_then(|id| manifests.iter().find(|m| m.appid == id))
        .map(|m| m.name.clone())
        .unwrap_or_else(|| game.name.clone());
    Some(Detected { game_name: Some(name), steam_app_id: game.steam_app_id, exe: Some(exe) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_steam_apps_are_not_games() {
        let manifests = vec![AppManifest { appid: 3419430, name: "Bongo Cat".into(), installdir: "BongoCat".into() }];
        let dir = tempfile::tempdir().unwrap();
        let path = r"C:\Steam\steamapps\common\BongoCat\BongoCat.exe";
        assert_eq!(identify_exe_path(path, &manifests, dir.path()), None);
    }

    #[test]
    fn background_steam_tools_dont_count_as_a_running_game() {
        // Wallpaper Engine runs all day from steamapps\common: it mustn't keep game mode recording.
        let manifests = vec![
            AppManifest { appid: 431960, name: "Wallpaper Engine".into(), installdir: "wallpaper_engine".into() },
            AppManifest {
                appid: 228980,
                name: "Steamworks Common Redistributables".into(),
                installdir: "Steamworks Shared".into(),
            },
        ];
        let dir = tempfile::tempdir().unwrap();
        for path in [
            r"C:\Steam\steamapps\common\wallpaper_engine\wallpaper64.exe",
            r"C:\Steam\steamapps\common\wallpaper_engine\bin\webwallpaper32.exe",
            r"C:\Steam\steamapps\common\Steamworks Shared\_CommonRedist\vcredist\2022\VC_redist.x64.exe",
        ] {
            assert_eq!(identify_exe_path(path, &manifests, dir.path()), None, "{path}");
        }
    }

    fn active_matter() -> Vec<AppManifest> {
        vec![AppManifest { appid: 2887580, name: "Active Matter".into(), installdir: "ActiveMatter".into() }]
    }

    #[test]
    fn steam_install_path_resolves_through_manifests() {
        let dir = tempfile::tempdir().unwrap();
        let d = identify_exe_path(
            r"D:\SteamLibrary\steamapps\common\activematter\Game\AM.exe",
            &active_matter(),
            dir.path(),
        )
        .unwrap();
        assert_eq!(d.game_name.as_deref(), Some("Active Matter"));
        assert_eq!(d.steam_app_id, Some(2887580));
        assert_eq!(d.exe.as_deref(), Some("AM.exe"));
    }

    #[test]
    fn known_then_mapped_then_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let known = identify_exe_path(r"C:\Riot\VALORANT-Win64-Shipping.exe", &[], dir.path()).unwrap();
        assert_eq!(known.game_name.as_deref(), Some("Valorant"));
        assert!(identify_exe_path(r"C:\x\mine.exe", &[], dir.path()).is_none());
        mappings::set(dir.path(), "Mine.exe", "My Game").unwrap();
        let mapped = identify_exe_path(r"C:\x\mine.exe", &[], dir.path()).unwrap();
        assert_eq!(mapped.game_name.as_deref(), Some("My Game"));
        assert_eq!(mapped.steam_app_id, None);
    }

    #[test]
    fn unmatched_steam_dir_falls_through_to_known() {
        let dir = tempfile::tempdir().unwrap();
        let d = identify_exe_path("/lib/steamapps/common/Counter-Strike Global Offensive/cs2.exe", &[], dir.path())
            .unwrap();
        assert_eq!(d.steam_app_id, Some(730));
    }

    fn listed() -> discord::Table {
        discord::Table::parse(
            br#"[{"n":"Counter-Strike 2 (Discord)","d":"1","i":null,"s":730,"x":["win64/cs2.exe"]},
                 {"n":"VALORANT","d":"2","i":null,"s":null,"x":["valorant-win64-shipping.exe"]},
                 {"n":"Rocket League","d":"3","i":null,"s":252950,"x":["win64/rocketleague.exe"]},
                 {"n":"Bongo Cat","d":"4","i":null,"s":3419430,"x":["bongocat/bongocat.exe"]},
                 {"n":"Hades","d":"5","i":null,"s":null,"x":["x64/hades.exe"]}]"#,
        )
        .unwrap()
    }

    #[test]
    fn manual_mapping_beats_known_and_the_list() {
        let dir = tempfile::tempdir().unwrap();
        mappings::set(dir.path(), "cs2.exe", "Mine").unwrap();
        let d = identify_with(r"C:\g\win64\cs2.exe", &[], &mappings::load(dir.path()), &listed()).unwrap();
        assert_eq!(d.game_name.as_deref(), Some("Mine"));
    }

    #[test]
    fn known_names_beat_the_list() {
        let dir = tempfile::tempdir().unwrap();
        let d = identify_with(r"C:\Riot\VALORANT-Win64-Shipping.exe", &[], &mappings::load(dir.path()), &listed()).unwrap();
        assert_eq!(d.game_name.as_deref(), Some("Valorant"));
    }

    #[test]
    fn listed_game_takes_the_local_steam_name_when_installed() {
        let dir = tempfile::tempdir().unwrap();
        let manifests = vec![AppManifest { appid: 252950, name: "Rocket League®".into(), installdir: "rocketleague".into() }];
        let d = identify_with(r"D:\Epic\rocketleague\Binaries\Win64\RocketLeague.exe", &manifests, &mappings::load(dir.path()), &listed())
            .unwrap();
        assert_eq!(d.game_name.as_deref(), Some("Rocket League®"));
        assert_eq!(d.steam_app_id, Some(252950));
        assert_eq!(d.exe.as_deref(), Some("RocketLeague.exe"));
    }

    #[test]
    fn listed_game_without_steam_keeps_discords_name() {
        let dir = tempfile::tempdir().unwrap();
        let d = identify_with(r"Z:\home\a\Games\Hades\x64\Hades.exe", &[], &mappings::load(dir.path()), &listed()).unwrap();
        assert_eq!(d.game_name.as_deref(), Some("Hades"));
        assert_eq!(d.steam_app_id, None);
    }

    #[test]
    fn listed_idle_apps_are_not_games() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(identify_with(r"C:\Apps\BongoCat\BongoCat.exe", &[], &mappings::load(dir.path()), &listed()), None);
    }

    #[test]
    fn creative_and_background_tools_from_the_list_are_not_games() {
        // Discord lists these, but they run all day next to (or instead of) a game.
        let dir = tempfile::tempdir().unwrap();
        let bundled = discord::bundled_for_test();
        for path in [
            r"C:\Program Files\Krita (x64)\bin\krita.exe",
            r"C:\Tools\Aseprite\aseprite.exe",
        ] {
            assert_eq!(identify_with(path, &[], &mappings::load(dir.path()), &bundled), None, "{path}");
        }
    }

    #[test]
    fn a_listed_process_on_linux_gets_the_same_name_as_on_windows() {
        // Found by the Linux scan (Wine, outside Steam): mappings and known names still win.
        let dir = tempfile::tempdir().unwrap();
        let valorant = listed_process(r"Z:\home\a\Riot\VALORANT-Win64-Shipping.exe", &[], dir.path(), &listed());
        assert_eq!(valorant.unwrap().game_name.as_deref(), Some("Valorant"));
        mappings::set(dir.path(), "hades.exe", "My Hades").unwrap();
        let hades = listed_process(r"Z:\home\a\Games\Hades\x64\Hades.exe", &[], dir.path(), &listed());
        assert_eq!(hades.unwrap().game_name.as_deref(), Some("My Hades"));
    }

    #[test]
    fn detected_serializes_camel_case() {
        let json = serde_json::to_value(Detected { game_name: Some("A".into()), steam_app_id: Some(1), exe: None })
            .unwrap();
        assert_eq!(json["gameName"], "A");
        assert_eq!(json["steamAppId"], 1);
    }

    #[test]
    fn detect_now_never_panics() {
        let dir = tempfile::tempdir().unwrap();
        let _ = detect_now(dir.path());
        let _ = is_game_running(dir.path());
    }
}
