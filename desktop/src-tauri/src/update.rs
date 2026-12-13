//! Update checks.
//!
//! Windows: checks GitHub Releases' `latest.json` at start and every 6 h. When a newer signed build
//! is there, the UI gets `update-available` and offers "Restart to install" (`install_update`).
//!
//! Linux: the package is built from source with `makepkg`, so Klipt can't install updates itself.
//! A package build stamps its commit (`KLIPT_COMMIT`, set by the PKGBUILD); at start and every 6 h
//! Klipt asks GitHub whether the latest release has commits that build lacks, and if so the UI gets
//! `update-available` with the command that rebuilds and installs the newest version. Dev builds
//! have no stamp and never check.
//!
//! The update channel (Settings → About, admins only) picks what "newest" means: Stable is the
//! newest release, Dev the newest build of `main` (Windows: CI's rolling `dev` pre-release; Linux:
//! `main` itself). Switching Dev → Stable lets the next check go back to the older release, once.

use std::time::Duration;

use tauri::AppHandle;

use crate::settings::UpdateChannel;

#[allow(unused_imports)] // AppError is only used off Windows.
use crate::errors::{AppError, Result};

#[allow(dead_code)] // Unused on macOS.
const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// How soon a failed check first runs again (doubling up to CHECK_EVERY): Klipt starts with the
/// PC, often before the network is up.
#[allow(dead_code)] // Unused on macOS.
const RETRY_AFTER: Duration = Duration::from_secs(60);

/// Payload of `update-available`.
#[derive(Clone, serde::Serialize)]
#[allow(dead_code)]
pub struct Available {
    version: String,
    /// Linux: the shell command that installs the update. Absent where Klipt installs it itself.
    command: Option<String>,
    /// The update is an older version: the way back to Stable after the Dev channel.
    downgrade: bool,
}

/// The newest update announced, so a window opened later (after it was released, see
/// `tray::hide_main_window`) still shows the banner.
#[derive(Default)]
pub struct Announced(std::sync::Mutex<Option<Available>>);

/// Tells the UI an update is out, and remembers it for [`pending_update`].
#[allow(dead_code)] // Unused on macOS.
fn announce(app: &AppHandle, available: Available) {
    use tauri::{Emitter, Manager};
    if let Some(announced) = app.try_state::<Announced>() {
        *crate::commands::lock(&announced.0) = Some(available.clone());
    }
    let _ = app.emit("update-available", available);
}

/// The update announced last, if any: the window asks when it opens.
#[tauri::command]
pub fn pending_update(app: AppHandle) -> Option<Available> {
    use tauri::Manager;
    app.try_state::<Announced>().and_then(|a| crate::commands::lock(&a.0).clone())
}

/// Set by a switch from Dev to Stable: the next check may offer the (older) release once.
#[derive(Default)]
pub struct LeavingDev(std::sync::atomic::AtomicBool);

impl LeavingDev {
    /// Whether a downgrade is allowed now; using it clears it.
    fn take(&self) -> bool {
        self.0.swap(false, std::sync::atomic::Ordering::SeqCst)
    }

    /// Puts it back after a check that failed, so the retry may still downgrade.
    #[allow(dead_code)] // Unused on macOS.
    fn restore(&self, leaving: bool) {
        if leaving {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

/// The bookkeeping of a channel switch: Dev → Stable arms one downgrade, any other change disarms
/// it, and an update announced for the old channel is forgotten.
fn note_channel_change(leaving: &LeavingDev, announced: &Announced, old: UpdateChannel, new: UpdateChannel) {
    if old == new {
        return;
    }
    leaving.0.store(old == UpdateChannel::Dev && new == UpdateChannel::Stable, std::sync::atomic::Ordering::SeqCst);
    *crate::commands::lock(&announced.0) = None;
}

/// The update channel in the saved settings.
#[allow(dead_code)] // Unused on macOS.
fn current_channel(app: &AppHandle) -> UpdateChannel {
    use tauri::Manager;
    app.try_state::<crate::state::AppState>()
        .map(|state| crate::commands::lock(&state.settings).update_channel)
        .unwrap_or_default()
}

/// The settings' update channel changed (`set_settings`): forget the old channel's update, hide its
/// banner (`update-cleared`) and check the new channel at once.
pub fn channel_changed(app: &AppHandle, old: UpdateChannel, new: UpdateChannel) {
    use tauri::{Emitter, Manager};
    if old == new {
        return;
    }
    if let (Some(leaving), Some(announced)) = (app.try_state::<LeavingDev>(), app.try_state::<Announced>()) {
        note_channel_change(&leaving, &announced, old, new);
    }
    #[cfg(windows)]
    imp::forget(app);
    let _ = app.emit("update-cleared", ());
    #[cfg(any(windows, target_os = "linux"))]
    {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            match check_once(&app).await {
                Ok(Some(available)) => announce(&app, available),
                Ok(None) => {}
                Err(e) => crate::elog!("klipt: update check after switching to {new:?} failed: {e}"),
            }
        });
    }
}

/// One check of the channel in the settings. `Ok(None)`: up to date. Linux builds without a commit
/// stamp never get here (see [`start`] and [`check_for_update`]).
#[cfg(any(windows, target_os = "linux"))]
async fn check_once(app: &AppHandle) -> std::result::Result<Option<Available>, String> {
    use tauri::Manager;
    let channel = current_channel(app);
    let leaving = app.try_state::<LeavingDev>().is_some_and(|l| l.take());
    let found = imp::check(app, channel, leaving).await;
    if found.is_err() {
        if let Some(l) = app.try_state::<LeavingDev>() {
            l.restore(leaving);
        }
    }
    found
}

#[cfg(windows)]
mod imp {
    use std::sync::Mutex;

    use tauri::{AppHandle, Manager};
    use tauri_plugin_updater::{Update, UpdaterExt};

    use super::{windows_feed, Available, CHECK_EVERY, RETRY_AFTER};
    use crate::errors::{AppError, Result};
    use crate::settings::UpdateChannel;

    /// The update found by the last check, waiting for the user.
    #[derive(Default)]
    pub struct Pending(Mutex<Option<Update>>);

    pub fn start(app: &AppHandle) {
        app.manage(Pending::default());
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut retry = RETRY_AFTER;
            loop {
                match super::check_once(&app).await {
                    Ok(Some(available)) => super::announce(&app, available),
                    Ok(None) => {}
                    Err(e) => {
                        crate::elog!("klipt: update check failed: {e}");
                        tokio::time::sleep(retry).await;
                        retry = (retry * 2).min(CHECK_EVERY);
                        continue;
                    }
                }
                retry = RETRY_AFTER;
                tokio::time::sleep(CHECK_EVERY).await;
            }
        });
    }

    /// Asks `channel`'s feed for an update (see [`windows_feed`]); a found one waits in [`Pending`].
    pub(super) async fn check(
        app: &AppHandle,
        channel: UpdateChannel,
        leaving_dev: bool,
    ) -> std::result::Result<Option<Available>, String> {
        let feed = windows_feed(channel, leaving_dev);
        let mut builder = app.updater_builder();
        if let Some(url) = feed.endpoint {
            let url = url.parse::<tauri::Url>().map_err(|e| format!("{url}: {e}"))?;
            builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
        }
        if feed.allow_downgrade {
            builder = builder.version_comparator(|current, remote| remote.version != current);
        }
        let updater = builder.build().map_err(|e| e.to_string())?;
        let Some(update) = updater.check().await.map_err(|e| e.to_string())? else { return Ok(None) };
        let version = update.version.clone();
        *app.state::<Pending>().0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(update);
        Ok(Some(Available { version, command: None, downgrade: feed.allow_downgrade }))
    }

    /// Drops an update found for the channel that was left.
    pub(super) fn forget(app: &AppHandle) {
        if let Some(pending) = app.try_state::<Pending>() {
            *pending.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        }
    }

    pub async fn install(app: &AppHandle) -> Result<()> {
        let update = app.state::<Pending>().0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        let Some(update) = update else { return Err(AppError::InvalidInput("no update is waiting".into())) };
        // The installer replaces Klipt's files: no filmstrip ffmpeg may still be running (or
        // holding a clip open). Stopping waits for ffmpeg to exit, so it runs off the async threads.
        let jobs_app = app.clone();
        if let Err(e) =
            tauri::async_runtime::spawn_blocking(move || jobs_app.state::<crate::filmstrip::Jobs>().stop_all()).await
        {
            crate::elog!("klipt: can't stop the filmstrip job before the update: {e}");
        }
        update
            .download_and_install(|_, _| {}, || {})
            .await
            .map_err(|e| AppError::Network(format!("couldn't install the update: {e}")))?;
        app.restart();
    }
}

/// GitHub's API for the repo releases come from.
#[allow(dead_code)]
const REPO_API: &str = "https://api.github.com/repos/cRaZy92/klipt";

/// Rebuilds and installs the newest Klipt (Linux package) by running the repo's newest
/// `packaging/aur/update.sh`: it asks for the password once at the start, clones, builds and
/// installs without further questions.
#[allow(dead_code)]
pub const LINUX_UPDATE_COMMAND: &str =
    "sh -c \"$(curl -fsSL https://raw.githubusercontent.com/cRaZy92/klipt/main/packaging/aur/update.sh)\"";

#[cfg(target_os = "linux")]
mod imp {
    use tauri::AppHandle;

    use super::{linux_check, linux_update_command, Available, CHECK_EVERY, REPO_API, RETRY_AFTER};
    use crate::settings::UpdateChannel;

    /// The commit this package was built from; `None` for `pnpm tauri dev` and unpackaged builds.
    pub(super) fn commit() -> Option<&'static str> {
        option_env!("KLIPT_COMMIT").filter(|c| !c.is_empty())
    }

    /// Whether `channel` has something this build lacks (see [`linux_check`]).
    pub(super) async fn check(
        _app: &AppHandle,
        channel: UpdateChannel,
        leaving_dev: bool,
    ) -> std::result::Result<Option<Available>, String> {
        let Some(commit) = commit() else { return Ok(None) };
        let found = linux_check(REPO_API, commit, channel, leaving_dev).await?;
        Ok(found.map(|version| Available {
            version,
            command: Some(linux_update_command(channel)),
            downgrade: leaving_dev && channel == UpdateChannel::Stable,
        }))
    }

    pub fn start(app: &AppHandle) {
        if commit().is_none() {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut retry = RETRY_AFTER;
            loop {
                match super::check_once(&app).await {
                    Ok(Some(available)) => super::announce(&app, available),
                    Ok(None) => {}
                    Err(e) => {
                        crate::elog!("klipt: update check failed: {e}");
                        tokio::time::sleep(retry).await;
                        retry = (retry * 2).min(CHECK_EVERY);
                        continue;
                    }
                }
                retry = RETRY_AFTER;
                tokio::time::sleep(CHECK_EVERY).await;
            }
        });
    }
}

/// The Dev channel's update feed on Windows: a rolling `dev` pre-release that CI replaces with the
/// newest signed build of `main` (.github/workflows/desktop-windows.yml).
#[allow(dead_code)]
pub(crate) const DEV_FEED: &str = "https://github.com/cRaZy92/klipt/releases/download/dev/latest.json";

/// What a Windows check asks the updater for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct Feed {
    /// `None`: the configured (stable) feed.
    pub endpoint: Option<&'static str>,
    /// Accept any version that differs from this one, older too.
    pub allow_downgrade: bool,
}

/// The feed for `channel`; `leaving_dev`: the first check after switching Dev → Stable, which may
/// go back to the (older) release.
#[allow(dead_code)]
pub(crate) fn windows_feed(channel: UpdateChannel, leaving_dev: bool) -> Feed {
    match channel {
        UpdateChannel::Stable => Feed { endpoint: None, allow_downgrade: leaving_dev },
        UpdateChannel::Dev => Feed { endpoint: Some(DEV_FEED), allow_downgrade: false },
    }
}

/// The Linux update command for `channel`: Dev makes `update.sh` build `main`.
#[allow(dead_code)]
pub(crate) fn linux_update_command(channel: UpdateChannel) -> String {
    match channel {
        UpdateChannel::Stable => LINUX_UPDATE_COMMAND.to_string(),
        UpdateChannel::Dev => format!("{LINUX_UPDATE_COMMAND} klipt-update dev"),
    }
}

#[derive(serde::Deserialize)]
struct Release {
    tag_name: String,
}

#[derive(serde::Deserialize)]
struct Comparison {
    /// `identical`, `ahead`, `behind` or `diverged` (the target compared with `commit`).
    #[serde(default)]
    status: String,
    /// Commits the target has that `commit` doesn't.
    ahead_by: u64,
}

#[derive(serde::Deserialize)]
struct Commit {
    sha: String,
}

/// What a Linux package built from `commit` should update to, if anything: the newest release
/// when it has commits this build lacks (Stable); when `leaving_dev`, the release whenever this
/// build isn't exactly it (the way back from Dev); `main (<sha>)` when `main` has commits this build
/// lacks (Dev). `api` is the repo's GitHub API base, e.g. `https://api.github.com/repos/owner/name`.
#[allow(dead_code)]
pub(crate) async fn linux_check(
    api: &str,
    commit: &str,
    channel: UpdateChannel,
    leaving_dev: bool,
) -> std::result::Result<Option<String>, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let http = reqwest::Client::builder()
        .user_agent("klipt-desktop")
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let get = |url: String| {
        let http = http.clone();
        async move {
            let res = http
                .get(&url)
                .header("Accept", "application/vnd.github+json")
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                return Err(format!("{url}: HTTP {}", res.status()));
            }
            Ok(res)
        }
    };
    if channel == UpdateChannel::Dev {
        let main: Commit = get(format!("{api}/commits/main")).await?.json().await.map_err(|e| e.to_string())?;
        let cmp: Comparison =
            get(format!("{api}/compare/{commit}...main")).await?.json().await.map_err(|e| e.to_string())?;
        let short: String = main.sha.chars().take(7).collect();
        return Ok((cmp.ahead_by > 0).then(|| format!("main ({short})")));
    }
    let release: Release = get(format!("{api}/releases/latest")).await?.json().await.map_err(|e| e.to_string())?;
    let tag = release.tag_name;
    let cmp: Comparison =
        get(format!("{api}/compare/{commit}...{tag}")).await?.json().await.map_err(|e| e.to_string())?;
    let offer = if leaving_dev { cmp.status != "identical" } else { cmp.ahead_by > 0 };
    Ok(offer.then(|| tag.trim_start_matches('v').to_string()))
}

/// Which Klipt this is, for Settings → About.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    /// `MAJOR.MINOR.PATCH` of the release; a Linux package built past it adds `+r<commits>.g<commit>`.
    version: String,
    /// The commit a Linux package was built from (short), if stamped.
    commit: Option<String>,
    /// A `pnpm tauri dev` build: its version means nothing.
    dev: bool,
    /// `linux` or `windows` (Rust's `std::env::consts::OS`).
    platform: &'static str,
}

#[tauri::command]
pub fn app_info(app: AppHandle) -> AppInfo {
    AppInfo {
        version: app.package_info().version.to_string(),
        commit: option_env!("KLIPT_COMMIT").filter(|c| !c.is_empty()).map(|c| c.chars().take(7).collect()),
        dev: cfg!(debug_assertions),
        platform: std::env::consts::OS,
    }
}

/// What a manual check ("Check for updates" in Settings) found.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum CheckResult {
    /// A newer version is out (the app's update banner shows it too).
    #[serde(rename_all = "camelCase")]
    Available { version: String, command: Option<String> },
    UpToDate,
    /// This build can't check; `reason` says why.
    Unsupported { reason: String },
}

/// Checks for an update now. A found update is also announced like the periodic check does, so
/// the banner comes back even after "Later".
#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> Result<CheckResult> {
    #[cfg(target_os = "linux")]
    if imp::commit().is_none() {
        let reason =
            if cfg!(debug_assertions) { crate::i18n::t("update.devBuild") } else { crate::i18n::t("update.notPackaged") };
        return Ok(CheckResult::Unsupported { reason });
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        return match check_once(&app).await {
            Ok(Some(available)) => {
                let (version, command) = (available.version.clone(), available.command.clone());
                announce(&app, available);
                Ok(CheckResult::Available { version, command })
            }
            Ok(None) => Ok(CheckResult::UpToDate),
            Err(e) => Err(AppError::Network(format!("couldn't check for updates: {e}"))),
        };
    }
    #[allow(unreachable_code)]
    {
        let _ = app;
        Ok(CheckResult::Unsupported { reason: crate::i18n::t("update.unsupported") })
    }
}

/// Starts the periodic update check (no-op on dev builds and other platforms).
pub fn start(app: &AppHandle) {
    tauri::Manager::manage(app, Announced::default());
    tauri::Manager::manage(app, LeavingDev::default());
    #[cfg(any(windows, target_os = "linux"))]
    imp::start(app);
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = app;
}

/// Downloads and installs the waiting update, then restarts Klipt.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<()> {
    #[cfg(windows)]
    return imp::install(&app).await;
    #[cfg(not(windows))]
    {
        let _ = app;
        Err(AppError::InvalidInput("run the update command shown in the app instead".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::CheckResult;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::{
        linux_check, linux_update_command, note_channel_change, windows_feed, Announced, Available, Feed, LeavingDev,
        DEV_FEED, LINUX_UPDATE_COMMAND,
    };
    use crate::settings::UpdateChannel::{Dev, Stable};

    async fn github(ahead_by: u64) -> MockServer {
        github_with(ahead_by, "ahead").await
    }

    /// GitHub with release v0.1.11, `main` at 0123456789abcdef, and both compared with abc123.
    async fn github_with(ahead_by: u64, status: &str) -> MockServer {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/releases/latest"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "tag_name": "v0.1.11" })))
            .mount(&server)
            .await;
        for target in ["v0.1.11", "main"] {
            Mock::given(method("GET"))
                .and(path(format!("/compare/abc123...{target}")))
                .respond_with(
                    ResponseTemplate::new(200)
                        .set_body_json(serde_json::json!({ "status": status, "ahead_by": ahead_by })),
                )
                .mount(&server)
                .await;
        }
        Mock::given(method("GET"))
            .and(path("/commits/main"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "sha": "0123456789abcdef" })))
            .mount(&server)
            .await;
        server
    }

    #[tokio::test]
    async fn reports_a_release_the_build_lacks() {
        let server = github(3).await;
        assert_eq!(linux_check(&server.uri(), "abc123", Stable, false).await, Ok(Some("0.1.11".into())));
    }

    #[tokio::test]
    async fn quiet_when_the_build_has_the_release() {
        let server = github(0).await;
        assert_eq!(linux_check(&server.uri(), "abc123", Stable, false).await, Ok(None));
    }

    #[test]
    fn check_results_serialize_for_the_ui() {
        let available = CheckResult::Available { version: "0.2.0".into(), command: Some("sh x".into()) };
        assert_eq!(
            serde_json::to_value(available).unwrap(),
            serde_json::json!({ "status": "available", "version": "0.2.0", "command": "sh x" })
        );
        assert_eq!(serde_json::to_value(CheckResult::UpToDate).unwrap(), serde_json::json!({ "status": "upToDate" }));
        assert_eq!(
            serde_json::to_value(CheckResult::Unsupported { reason: "r".into() }).unwrap(),
            serde_json::json!({ "status": "unsupported", "reason": "r" })
        );
    }

    #[tokio::test]
    async fn unknown_commit_is_an_error() {
        let server = github(0).await;
        assert!(linux_check(&server.uri(), "zzz", Stable, false).await.is_err());
    }

    #[test]
    fn windows_feed_picks_the_feed() {
        assert_eq!(windows_feed(Stable, false), Feed { endpoint: None, allow_downgrade: false });
        assert_eq!(windows_feed(Dev, false), Feed { endpoint: Some(DEV_FEED), allow_downgrade: false });
        assert_eq!(windows_feed(Stable, true), Feed { endpoint: None, allow_downgrade: true });
        assert_eq!(windows_feed(Dev, true), Feed { endpoint: Some(DEV_FEED), allow_downgrade: false });
    }

    #[test]
    fn linux_command_adds_dev() {
        assert_eq!(linux_update_command(Stable), LINUX_UPDATE_COMMAND);
        assert_eq!(linux_update_command(Dev), format!("{LINUX_UPDATE_COMMAND} klipt-update dev"));
    }

    #[tokio::test]
    async fn stable_leaving_dev_offers_the_release_when_not_identical() {
        let server = github_with(0, "behind").await;
        assert_eq!(linux_check(&server.uri(), "abc123", Stable, true).await, Ok(Some("0.1.11".into())));
        let server = github_with(0, "identical").await;
        assert_eq!(linux_check(&server.uri(), "abc123", Stable, true).await, Ok(None));
    }

    #[tokio::test]
    async fn dev_reports_newer_main() {
        let server = github(2).await;
        assert_eq!(linux_check(&server.uri(), "abc123", Dev, false).await, Ok(Some("main (0123456)".into())));
        let server = github(0).await;
        assert_eq!(linux_check(&server.uri(), "abc123", Dev, false).await, Ok(None));
    }

    #[tokio::test]
    async fn dev_check_errors_on_http_failure() {
        let server = MockServer::start().await;
        Mock::given(method("GET")).and(path("/commits/main")).respond_with(ResponseTemplate::new(403)).mount(&server).await;
        assert!(linux_check(&server.uri(), "abc123", Dev, false).await.is_err());
    }

    #[test]
    fn available_serializes_downgrade() {
        let a = Available { version: "1.15.1".into(), command: None, downgrade: true };
        assert_eq!(
            serde_json::to_value(a).unwrap(),
            serde_json::json!({ "version": "1.15.1", "command": null, "downgrade": true })
        );
    }

    fn some_update() -> Option<Available> {
        Some(Available { version: "9.9.9".into(), command: None, downgrade: false })
    }

    #[test]
    fn switching_dev_to_stable_arms_one_downgrade() {
        let (leaving, announced) = (LeavingDev::default(), Announced::default());
        note_channel_change(&leaving, &announced, Dev, Stable);
        assert!(leaving.take(), "the first check may go back to the release");
        assert!(!leaving.take(), "only once");
    }

    #[test]
    fn switching_back_to_dev_cancels_the_downgrade() {
        let (leaving, announced) = (LeavingDev::default(), Announced::default());
        note_channel_change(&leaving, &announced, Dev, Stable);
        note_channel_change(&leaving, &announced, Stable, Dev);
        assert!(!leaving.take());
    }

    #[test]
    fn switching_channel_forgets_the_announced_update() {
        let (leaving, announced) = (LeavingDev::default(), Announced::default());
        *announced.0.lock().unwrap() = some_update();
        note_channel_change(&leaving, &announced, Stable, Stable);
        assert!(announced.0.lock().unwrap().is_some(), "no change, nothing forgotten");
        note_channel_change(&leaving, &announced, Stable, Dev);
        assert!(announced.0.lock().unwrap().is_none());
    }
}
