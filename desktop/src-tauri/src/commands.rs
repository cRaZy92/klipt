//! Tauri commands for the UI: thin wrappers over the app core. Every command returns
//! `Result<T, AppError>`, which reaches the UI as `{ code, message }`.
//!
//! Uploads are long: `upload_clip` validates, starts a background task and returns at once. The
//! task reports through `upload-progress`, then `upload-done` or `upload-failed` (see [`events`]).

use std::collections::BTreeMap;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

use crate::cache::Cache;
use crate::editor;
use crate::upload_notice;
use crate::errors::{AppError, Result};
use crate::export::{self, Edit};
use crate::filmstrip;
use crate::ffmpeg::Tools;
use crate::games::mappings;
use crate::hotkey::{self, HotkeyHandle, HotkeyStatus, HotkeyStatusState};
use crate::library::{Clip, ClipView, GameCount, ListFilter};
use crate::recorder::{AudioDevice, Display, RecordConfig, SupervisorHandle};
use crate::settings::{Effects, FieldError, Settings};
use crate::state::AppState;
use crate::upload::auth::{self, Auth};
use crate::upload::{tus, ApiClient, ApiError, FinalizeRequest, Me, UploadQuality, Visibility};

/// Upload events the UI listens to.
pub mod events {
    /// Payload: `{ id, sent, total, phase }`, phase `exporting` | `uploading` | `finalizing`.
    /// While exporting, `sent`/`total` are thousandths of the export.
    pub const UPLOAD_PROGRESS: &str = "upload-progress";
    /// Payload: `{ id, shareUrl, copied, replaced, toast }`; `copied` says whether the link is on the
    /// clipboard; `toast` (`{ title, link, copied }` or null) is the notice for the window to show.
    pub const UPLOAD_DONE: &str = "upload-done";
    /// Payload: `{ id, code, message }`. `unauthorized` means the user must log in again;
    /// the upload resumes from where it stopped when `upload_clip` is called again.
    pub const UPLOAD_FAILED: &str = "upload-failed";
    /// Payload: `{ title, link, copied }`: the summary toast of uploads that ended with a failure.
    pub const UPLOAD_SUMMARY: &str = "upload-summary";
    /// Payload: `{ id, progress }`, progress 0..=1 of an "Export copy…".
    pub const EXPORT_PROGRESS: &str = "export-progress";
    /// Payload: progress 0..=1 of a "Combine" (one runs at a time from the UI).
    pub const COMBINE_PROGRESS: &str = "combine-progress";
    /// Payload: `{ id }`: the clip's thumbnail was made again (the editor picked a frame).
    pub const THUMBNAIL_CHANGED: &str = "thumbnail-changed";
    /// Payload: `{ id, frames }`: how many filmstrip frames of the open clip are readable now.
    pub const FILMSTRIP_PROGRESS: &str = "filmstrip-progress";
    /// Payload: `{ id, fraction }` while `load_editor_audio` copies a clip's audio tracks.
    pub const EDITOR_PROGRESS: &str = "editor-progress";
}

/// Server titles are 1–100 characters.
const MAX_TITLE_CHARS: usize = 100;

/// The longest the server address check may take.
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Runs `work` on a blocking thread and waits for it. A command that isn't `async` runs on the
/// main thread, which also draws the window: one that touches the library database, the disk or
/// another process (file manager, clipboard) froze the whole UI until it finished, and longer
/// while the library lock was held elsewhere (a sync push, cleanup). Such commands go through here.
pub(crate) async fn off_main<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| AppError::Internal(format!("background task failed: {e}")))
}

// ---------------------------------------------------------------------------------------------
// Pure helpers (unit-tested below)

/// Turns what the user typed into a server base URL: trimmed, `https://` added when there is no
/// scheme, no trailing slash. Only http(s) URLs with a host are accepted.
pub fn normalize_server_url(input: &str) -> Result<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidServerAddress);
    }
    let with_scheme = if trimmed.contains("://") { trimmed.to_string() } else { format!("https://{trimmed}") };
    let url = reqwest::Url::parse(&with_scheme).map_err(|_| AppError::InvalidServerAddress)?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none_or(str::is_empty) {
        return Err(AppError::InvalidServerAddress);
    }
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() {
        return Err(AppError::InvalidServerAddress);
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

/// The one Klipt server the app talks to unless a login says otherwise.
pub const DEFAULT_SERVER: &str = "https://klipt.adamko.tech";

/// The server a new login goes to: `KLIPT_SERVER` (for development) when set, else klipt.adamko.tech.
pub fn default_server() -> String {
    std::env::var("KLIPT_SERVER")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .and_then(|v| normalize_server_url(&v).ok())
        .unwrap_or_else(|| DEFAULT_SERVER.to_string())
}

/// The sign-up page of `server`, opened in the browser from the login screen (logged out, so it
/// can't go through `open_website`). Only https, or http on this machine for development.
pub fn signup_url(server: &str) -> Result<String> {
    let base = normalize_server_url(server)?;
    let url = reqwest::Url::parse(&base).map_err(|_| AppError::InvalidServerAddress)?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err(AppError::InvalidServerAddress);
    }
    Ok(format!("{base}/signup"))
}

/// True when both URLs have the same scheme, host and port.
pub fn same_origin(a: &str, b: &str) -> bool {
    match (reqwest::Url::parse(a), reqwest::Url::parse(b)) {
        (Ok(a), Ok(b)) => a.origin() == b.origin() && a.origin().is_tuple(),
        _ => false,
    }
}

/// The stored tus upload to resume, if it belongs to `server`. A stored URL on another host is
/// dropped: the login token must never be sent anywhere but the current server.
pub fn resume_point(stored_url: Option<&str>, stored_offset: Option<u64>, server: &str) -> Option<(String, u64)> {
    let url = stored_url?;
    same_origin(url, server).then(|| (url.to_string(), stored_offset.unwrap_or(0)))
}

/// Errors from the login request, as the login screen shows them.
pub fn login_error(e: ApiError) -> AppError {
    match e {
        // The server answers 401 for a wrong password and 400 for a malformed request (an empty
        // field): both mean "check what you typed", not "your session expired".
        ApiError::Unauthorized | ApiError::Server { status: 400, .. } => AppError::WrongCredentials,
        e => e.into(),
    }
}

/// The trimmed title, or `InvalidTitle`.
pub fn clean_title(title: &str) -> Result<String> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > MAX_TITLE_CHARS {
        return Err(AppError::InvalidTitle);
    }
    Ok(title.to_string())
}

/// The Steam app id to store when the user tags `clip` with `name`: another clip's id for the
/// same game, else the id detected for this clip if it had no name yet (Linux detection can know
/// the app id but not the name), else none.
pub fn steam_app_id_for(games: &[GameCount], clip: &Clip, name: Option<&str>) -> Option<u32> {
    let name = name?;
    games
        .iter()
        .find(|g| g.name == name)
        .and_then(|g| g.steam_app_id)
        .or_else(|| clip.game_name.is_none().then_some(clip.steam_app_id).flatten())
}

/// Whether tagging should also teach Klipt the clip's exe, so future clips of it are named.
/// Only for clips that were Unknown, have an exe and no Steam app id: on Linux the exe of a Steam
/// game is often a shared wrapper (Proton's wine64-preloader), and a mapping on it would name
/// every Proton game the same.
pub fn should_save_mapping(clip: &Clip, name: Option<&str>) -> bool {
    name.is_some() && clip.game_name.is_none() && clip.exe.is_some() && clip.steam_app_id.is_none()
}

/// The machine's name, sent as the login's device name so sessions are recognizable.
pub fn device_name() -> String {
    let name = gethostname::gethostname().to_string_lossy().trim().to_string();
    if name.is_empty() || name == "localhost" {
        std::env::var("COMPUTERNAME").ok().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "Klipt desktop".into())
    } else {
        name
    }
}

// ---------------------------------------------------------------------------------------------
// One upload per clip at a time

/// Clips with an upload or an "Export copy…" running. Exports of one clip share a temp file, so
/// a clip must never be exported twice at once, and its edit can't change mid-upload.
#[derive(Default, Clone)]
pub struct Uploads(Arc<Mutex<HashSet<String>>>);

/// Removes the clip from [`Uploads`] when dropped, however the upload (or export) ends.
pub struct UploadGuard {
    uploads: Uploads,
    id: String,
}

impl Uploads {
    pub fn try_begin(&self, id: &str) -> Result<UploadGuard> {
        if !lock(&self.0).insert(id.to_string()) {
            return Err(AppError::AlreadyUploading);
        }
        Ok(UploadGuard { uploads: self.clone(), id: id.to_string() })
    }

    pub fn is_active(&self, id: &str) -> bool {
        lock(&self.0).contains(id)
    }

    /// How many clips are uploading or exporting.
    pub fn count(&self) -> usize {
        lock(&self.0).len()
    }
}

impl Drop for UploadGuard {
    fn drop(&mut self) {
        lock(&self.uploads.0).remove(&self.id);
    }
}

// ---------------------------------------------------------------------------------------------
// Settings and account

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Settings {
    lock(&state.settings).clone()
}

/// What `set_settings` returns.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSaved {
    pub settings: Settings,
    /// The recorder restarted with the new settings, which cleared its buffer.
    pub recorder_restarted: bool,
    /// The new save-clip shortcut as the system reports it, when it was rebound.
    pub hotkey_display: Option<String>,
    /// The screenshot shortcut as the system reports it, when it was rebound.
    pub screenshot_hotkey_display: Option<String>,
    /// Why the screenshot shortcut couldn't be bound (the rest was saved).
    pub screenshot_hotkey_error: Option<String>,
    /// The start/stop recording shortcut as the system reports it, when it was rebound.
    pub record_hotkey_display: Option<String>,
    /// Why the recording shortcut couldn't be bound (the rest was saved).
    pub record_hotkey_error: Option<String>,
}

/// One settings save at a time: each diffs against the settings the previous one saved.
static SAVING_SETTINGS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// How long listing displays or microphones may take (the recorder may be busy starting).
const LIST_TIMEOUT: Duration = Duration::from_secs(15);

/// The settings to save: validated (as `invalid_settings` with per-field messages) and with the
/// hotkey in canonical form.
pub fn checked_settings(mut settings: Settings) -> Result<Settings> {
    let mut errors = settings.validate();
    if errors.iter().all(|e| e.field != "hotkey") {
        match hotkey::normalize(&settings.hotkey) {
            Ok(accel) => settings.hotkey = accel,
            Err(_) => errors.push(FieldError {
                field: "hotkey",
                message: crate::i18n::t("settings.badShortcut"),
            }),
        }
    }
    if errors.is_empty() {
        Ok(settings)
    } else {
        Err(AppError::InvalidSettings(errors))
    }
}

/// Validates, applies and saves. Applying: a new shortcut is bound first (a taken one fails
/// the whole save with `hotkey_taken` and the old shortcut stays), then the file is written,
/// then the recorder restarts if a recording setting changed and autostart follows
/// `startWithOs`. Save sound and notification are read live. The server address isn't
/// changed here (logging in sets it).
#[tauri::command]
pub async fn set_settings(app: AppHandle, settings: Settings) -> Result<SettingsSaved> {
    let mut new = checked_settings(settings)?;
    let _saving = SAVING_SETTINGS.lock().await;
    let state = app.state::<AppState>();
    let old = lock(&state.settings).clone();
    new.server_url = old.server_url.clone();
    let effects = Effects::between(&old, &new);
    if new.output_dir != old.output_dir {
        // Otherwise the recorder would fail later with only a generic "recording" error.
        if let Err(e) = check_writable_dir(&new.output_dir) {
            crate::elog!("klipt: can't use {} for clips: {e}", new.output_dir.display());
            return Err(AppError::InvalidSettings(vec![FieldError {
                field: "outputDir",
                message: crate::i18n::t("settings.badFolder"),
            }]));
        }
    }

    let (mut hotkey_display, mut screenshot_hotkey_display, mut screenshot_hotkey_error) = (None, None, None);
    let (mut record_hotkey_display, mut record_hotkey_error) = (None, None);
    if effects.rebind_hotkey {
        let key = rebind_hotkey(&app, hotkey::Keys::from_settings(&new)).await?;
        hotkey_display = Some(key.display);
        screenshot_hotkey_display = key.screenshot;
        screenshot_hotkey_error = key.screenshot_error;
        record_hotkey_display = key.record;
        record_hotkey_error = key.record_error;
    }
    let saved = {
        let mut current = lock(&state.settings);
        // A login may have changed the server address meanwhile; the language is changed only by
        // `set_language`.
        new.server_url = current.server_url.clone();
        new.language = current.language.clone();
        new.save(&state.data_dir).map(|()| *current = new.clone())
    };
    if let Err(e) = saved {
        if effects.rebind_hotkey {
            // The file still has the old shortcut: bind it again, so what works matches it.
            if let Err(e) = rebind_hotkey(&app, hotkey::Keys::from_settings(&old)).await {
                crate::elog!("klipt: can't restore the old shortcut after a failed save: {e}");
            }
        }
        return Err(e);
    }

    let cache = app.state::<Cache>().inner().clone();
    cache.set_limit(new.cache_bytes());
    if new.cache_gb < old.cache_gb {
        tauri::async_runtime::spawn_blocking(move || cache.trim());
    }
    crate::update::channel_changed(&app, old.update_channel, new.update_channel);
    allow_clip_folder(&app, &new.output_dir);
    crate::inputs::set_shortcuts(&[&new.hotkey, &new.screenshot_hotkey, &new.record_hotkey]);
    crate::inputs::apply(new.input_capture, new.buffer_seconds, &state.data_dir);
    if effects.restart_recorder {
        app.state::<SupervisorHandle>().configure(RecordConfig::from_settings(&new), new.recording_mode);
    }
    if effects.autostart {
        crate::apply_autostart(&app, new.start_with_os);
    }
    if new.cleanup_enabled {
        // Turned on or shortened: delete what's now too old without waiting for the next run.
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || crate::cleanup::run_now(&handle));
    }
    // While paused nothing restarts: the new settings apply on resume.
    let paused = app.try_state::<crate::tray::Tray>().is_some_and(|t| t.is_paused());
    Ok(SettingsSaved {
        settings: new,
        recorder_restarted: effects.restart_recorder && !paused,
        hotkey_display,
        screenshot_hotkey_display,
        screenshot_hotkey_error,
        record_hotkey_display,
        record_hotkey_error,
    })
}

/// The language the app shows ("en", "sk"): the setting, or the PC's language for "system".
#[tauri::command]
pub fn app_language() -> &'static str {
    crate::i18n::current()
}

/// Saves and applies the language setting ("system" or a code from `i18n::LANGUAGES`) right
/// away; returns the language now shown. The tray follows at once; the window switches itself.
#[tauri::command]
pub async fn set_language(app: AppHandle, language: String) -> Result<&'static str> {
    if language != "system" && !crate::i18n::LANGUAGES.contains(&language.as_str()) {
        return Err(AppError::InvalidInput(format!("unknown language {language}")));
    }
    let _saving = SAVING_SETTINGS.lock().await;
    let state = app.state::<AppState>();
    {
        let mut current = lock(&state.settings);
        let mut new = current.clone();
        new.language = language;
        new.save(&state.data_dir)?;
        crate::i18n::set(&new.language);
        *current = new;
    }
    if let Some(tray) = app.try_state::<crate::tray::Tray>() {
        tray.relabel();
    }
    Ok(crate::i18n::current())
}

/// Creates `dir` if needed and checks a file can be written in it.
pub fn check_writable_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let probe = dir.join(format!(".klipt-write-test-{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&probe, b"")?;
    std::fs::remove_file(&probe)
}

async fn rebind_hotkey(app: &AppHandle, keys: hotkey::Keys) -> Result<hotkey::BoundKey> {
    let handle = app.state::<HotkeyHandle>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || handle.rebind(&keys))
        .await
        .map_err(|e| AppError::Internal(format!("hotkey rebind task failed: {e}")))?
}

/// The displays the recorder can capture.
#[tauri::command]
pub async fn list_displays(app: AppHandle) -> Result<Vec<Display>> {
    tauri::async_runtime::spawn_blocking(move || app.state::<SupervisorHandle>().list_displays(LIST_TIMEOUT))
        .await
        .map_err(|e| AppError::Internal(format!("display listing failed: {e}")))?
}

/// The microphones the recorder can record from (the default one isn't listed).
#[tauri::command]
pub async fn list_audio_devices(app: AppHandle) -> Result<Vec<AudioDevice>> {
    tauri::async_runtime::spawn_blocking(move || app.state::<SupervisorHandle>().list_audio_devices(LIST_TIMEOUT))
        .await
        .map_err(|e| AppError::Internal(format!("microphone listing failed: {e}")))?
}

/// Takes a screenshot now (the "Screenshot" button); it arrives as `clip-saved`.
#[tauri::command]
pub fn take_screenshot(app: AppHandle) {
    crate::screenshot::take_in_background(&app);
}

/// Opens the clips folder in the file manager (creating it if needed).
#[tauri::command]
pub async fn open_clips_folder(app: AppHandle) -> Result<()> {
    off_main(move || {
        let dir = lock(&app.state::<AppState>().settings).output_dir.clone();
        std::fs::create_dir_all(&dir)?;
        app.opener()
            .open_path(dir.to_string_lossy(), None::<&str>)
            .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
    })
    .await?
}

/// How many bytes the clips folder (with its subfolders) takes on disk.
#[tauri::command]
pub async fn clips_folder_size(app: AppHandle) -> Result<u64> {
    let dir = lock(&app.state::<AppState>().settings).output_dir.clone();
    tauri::async_runtime::spawn_blocking(move || crate::cleanup::folder_size(&dir))
        .await
        .map_err(|e| AppError::Internal(format!("folder size failed: {e}")))
}

/// Lets the UI load files from the clips folder through the asset protocol. Not recursive: clips
/// are written flat, and a folder like `~` must not expose everything under it.
pub fn allow_clip_folder(app: &AppHandle, dir: &Path) {
    if let Err(e) = app.asset_protocol_scope().allow_directory(dir, false) {
        crate::elog!("klipt: can't allow {} in the asset scope: {e}", dir.display());
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub server_url: String,
    pub username: String,
    /// The name friends see: the display name, or the username without one.
    pub display_name: String,
    /// The display name as set (None: not set).
    pub custom_name: Option<String>,
    /// A server admin: may upload in high quality (kept as uploaded).
    pub is_admin: bool,
    /// The profile picture; None draws the initial.
    pub avatar_url: Option<String>,
    /// Equipped looks (`{accent, theme, frame, banner}`); None before the server sent any.
    pub looks: Option<serde_json::Value>,
    /// Who sees the profile in full ("friends" or "public"); the default for new uploads.
    pub profile_visibility: String,
    /// The Favorites album shows on the profile.
    pub show_favorites: bool,
}

impl Account {
    pub fn from_auth(a: &Auth) -> Account {
        Account {
            server_url: a.server_url.clone(),
            username: a.username.clone(),
            display_name: a.display_name.clone().unwrap_or_else(|| a.username.clone()),
            custom_name: a.display_name.clone(),
            is_admin: a.is_admin,
            avatar_url: a.avatar_url.clone(),
            looks: a.looks.clone(),
            profile_visibility: a.profile_visibility.clone().unwrap_or_else(|| "friends".into()),
            show_favorites: a.show_favorites.unwrap_or(true),
        }
    }
}

/// The saved login, if any. Doesn't contact the server: a revoked token shows up as
/// `unauthorized` on the next upload.
#[tauri::command]
pub async fn get_account(app: AppHandle) -> Option<Account> {
    let data_dir = app.state::<AppState>().data_dir.clone();
    off_main(move || auth::load(&data_dir).map(|a| Account::from_auth(&a))).await.ok().flatten()
}

/// The server the login screen uses when none is saved.
#[tauri::command]
pub fn get_default_server() -> String {
    default_server()
}

/// Opens the sign-up page of `server` in the browser.
#[tauri::command]
pub async fn open_signup(app: AppHandle, server: String) -> Result<()> {
    let url = signup_url(&server)?;
    app.opener().open_url(url, None::<&str>).map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

/// Checks that `server_url` is a Klipt server and returns its normalized address.
#[tauri::command]
pub async fn check_server(server_url: String) -> Result<String> {
    let base = normalize_server_url(&server_url)?;
    check_server_at(&base).await?;
    Ok(base)
}

pub async fn check_server_at(base: &str) -> Result<()> {
    let client = ApiClient::with_timeout(base, CHECK_TIMEOUT).map_err(|_| AppError::InvalidServerAddress)?;
    let not_found = |detail: String| AppError::ServerNotFound(detail);
    let resp = client.http.get(client.url("/api/health")).send().await.map_err(|e| not_found(e.without_url().to_string()))?;
    if !resp.status().is_success() {
        return Err(not_found(format!("health answered {}", resp.status())));
    }
    let body: serde_json::Value = resp.json().await.map_err(|_| not_found("health isn't JSON".into()))?;
    if body.get("ok") != Some(&serde_json::Value::Bool(true)) {
        return Err(not_found("health didn't say ok".into()));
    }
    Ok(())
}

#[tauri::command]
pub async fn login(app: AppHandle, server_url: String, username: String, password: String) -> Result<Account> {
    let base = normalize_server_url(&server_url)?;
    let client = ApiClient::new(&base).map_err(|_| AppError::InvalidServerAddress)?;
    let session = client.login(username.trim(), &password, &device_name()).await.map_err(login_error)?;
    save_login(&app, &base, session.token, session.me).await
}

/// Keeps a new login (`token` for `me` on server `base`): what logging in, signing up and a
/// recovery code all end with.
pub async fn save_login(app: &AppHandle, base: &str, token: String, me: Me) -> Result<Account> {
    let base = base.to_string();
    let Me { username, custom_name, is_admin, avatar_url, looks, profile_visibility, show_favorites, .. } = me;
    let state = app.state::<AppState>();
    let saved = Auth { server_url: base.clone(), token, username, display_name: custom_name, is_admin, avatar_url, looks, profile_visibility, show_favorites };
    auth::save(&state.data_dir, &saved)?;
    crate::account::report_device(app, &saved);
    // Activity saved while logged out, or the first report from this account.
    crate::activity::changed(app);
    // The same lock as Settings saves, and the change made to the current settings, so a save
    // finishing meanwhile isn't overwritten.
    let _saving = SAVING_SETTINGS.lock().await;
    {
        let mut current = lock(&state.settings);
        if current.server_url.as_deref() != Some(base.as_str()) {
            let mut next = current.clone();
            next.server_url = Some(base.clone());
            next.save(&state.data_dir)?;
            *current = next;
        }
    }
    Ok(Account::from_auth(&saved))
}

/// Forgets the login. Telling the server is best effort: logging out works offline too.
#[tauri::command]
pub async fn logout(app: AppHandle) -> Result<()> {
    let data_dir = app.state::<AppState>().data_dir.clone();
    if let Some(saved) = auth::load(&data_dir) {
        if let Ok(client) = ApiClient::with_timeout(&saved.server_url, CHECK_TIMEOUT) {
            if let Err(e) = client.logout(&saved.token).await {
                crate::elog!("klipt: server logout failed (logging out locally anyway): {e}");
            }
        }
    }
    forget_login(&app)
}

/// Forgets the login on this PC (logging out, or after deleting the account). Logging out means
/// "don't carry on": unfinished uploads aren't resumed at the next launch.
pub fn forget_login(app: &AppHandle) -> Result<()> {
    let state = app.state::<AppState>();
    if let Err(e) = lock(&state.library).clear_pending_uploads() {
        crate::elog!("klipt: can't forget unfinished uploads at logout: {e}");
    }
    auth::clear(&state.data_dir)
}

/// The presses saved with clip `id` and how the input display lays them out; None if it has none.
#[tauri::command]
/// Reading and parsing a long recording's presses takes a while: off the main thread, which
/// draws the window.
pub async fn clip_inputs(app: AppHandle, id: String) -> Result<Option<crate::inputs::ClipInputs>> {
    off_main(move || {
        let path = lock(&app.state::<AppState>().library).inputs_path(&id);
        crate::inputs::clip_inputs(&path)
    })
    .await
}

#[tauri::command]
pub fn input_capture_status() -> crate::inputs::Status {
    crate::inputs::shared().status()
}

#[tauri::command]
pub fn get_hotkey_status(status: State<'_, HotkeyStatusState>) -> HotkeyStatus {
    status.get()
}

#[tauri::command]
pub fn save_clip_now(recorder: State<'_, SupervisorHandle>) {
    recorder.save();
}

/// Starts a full recording, or stops the running one. The result arrives as
/// `full-recording-started` / `full-recording-stopped` (+ `clip-saved`) or `recorder-error`.
#[tauri::command]
pub fn toggle_full_recording(recorder: State<'_, SupervisorHandle>) {
    recorder.toggle_full_recording();
}

/// When the running full recording started (Unix ms), or null: a window opened mid-recording
/// shows the timer.
#[tauri::command]
pub async fn get_full_recording(app: AppHandle) -> Option<i64> {
    tauri::async_runtime::spawn_blocking(move || {
        app.try_state::<SupervisorHandle>()?.full_recording(std::time::Duration::from_secs(2))
    })
    .await
    .ok()
    .flatten()
}

// ---------------------------------------------------------------------------------------------
// Library

/// Also looks at each clip's video and thumbnail on disk, so it's slow on a big library or a
/// sleeping drive: off the main thread.
#[tauri::command]
pub async fn list_clips(app: AppHandle, filter: Option<ListFilter>) -> Result<Vec<ClipView>> {
    off_main(move || -> Result<Vec<ClipView>> {
        // The lock only for the database: looking at the files doesn't need it.
        let clips = lock(&app.state::<AppState>().library).list_unchecked(&filter.unwrap_or_default())?;
        Ok(clips.into_iter().map(crate::library::UncheckedClip::check).collect())
    })
    .await?
}

#[tauri::command]
pub async fn list_games(app: AppHandle) -> Result<Vec<GameCount>> {
    off_main(move || lock(&app.state::<AppState>().library).games()).await?
}

#[tauri::command]
pub async fn rename_clip(app: AppHandle, id: String, title: String) -> Result<()> {
    let title = clean_title(&title)?;
    off_main(move || edit_synced(&app, &app.state::<AppState>(), &[id], "title", |library, id| library.rename(id, &title)))
        .await?
}

/// Saves a local edit of the clips `ids`, in one go; for the uploaded ones, also marks `field` to
/// sync and sends it.
fn edit_synced(
    app: &AppHandle,
    state: &AppState,
    ids: &[String],
    field: &str,
    mut edit: impl FnMut(&crate::library::Library, &str) -> Result<()>,
) -> Result<()> {
    let library = lock(&state.library);
    let mut uploaded = false;
    let edited = library.edit_each(ids, |id| {
        edit(&library, id)?;
        library.mark_sync_pending(id, field)?;
        uploaded |= library.get(id)?.server_clip_id.is_some();
        Ok(())
    });
    drop(library);
    if uploaded {
        crate::server_clips::spawn_push(app.clone());
    }
    edited
}

/// Stars or unstars clips.
#[tauri::command]
pub async fn set_clips_favorite(app: AppHandle, ids: Vec<String>, favorite: bool) -> Result<()> {
    off_main(move || {
        edit_synced(&app, &app.state::<AppState>(), &ids, "favorite", |library, id| library.set_favorite(id, favorite))
    })
    .await?
}

/// Puts exactly the given labels (label ids) on each clip (by its id); uploaded clips send them to
/// their server copies.
#[tauri::command]
pub async fn set_clips_labels(app: AppHandle, labels: BTreeMap<String, Vec<String>>) -> Result<()> {
    off_main(move || {
        let ids: Vec<String> = labels.keys().cloned().collect();
        edit_synced(&app, &app.state::<AppState>(), &ids, "labels", |library, id| library.set_labels(id, &labels[id]))
    })
    .await?
}

/// Tags clips with a game (`None` or blank = Unknown). Tagging an Unknown clip also remembers
/// its exe, so the next clip of that game is named automatically.
#[tauri::command]
pub async fn set_clips_game(app: AppHandle, ids: Vec<String>, name: Option<String>) -> Result<()> {
    off_main(move || set_clips_game_now(&app, &app.state::<AppState>(), &ids, name)).await?
}

fn set_clips_game_now(app: &AppHandle, state: &AppState, ids: &[String], name: Option<String>) -> Result<()> {
    let name = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    let name = name.as_deref();
    let games = lock(&state.library).games()?;
    // Once one clip has a Steam app id for this game, the next ones get it too.
    let mut steam_app_id = None;
    let mut exes = std::collections::BTreeSet::new();
    let tagged = edit_synced(app, state, ids, "game", |library, id| {
        let clip = library.get(id)?;
        steam_app_id = steam_app_id.or_else(|| steam_app_id_for(&games, &clip, name));
        library.set_game(id, name, steam_app_id)?;
        if should_save_mapping(&clip, name) {
            exes.extend(clip.exe);
        }
        Ok(())
    });
    if let (Some(name), Ok(()) | Err(AppError::ClipNotFound(_))) = (name, &tagged) {
        for exe in &exes {
            if let Err(e) = mappings::set(&state.data_dir, exe, name) {
                crate::elog!("klipt: can't remember {exe} as {name}: {e}");
            }
        }
    }
    tagged
}

/// Removes a clip from My clips. With `delete_file` it goes to Recently deleted (its video into
/// the clips folder's `.trash/`); without, only the library entry goes and the file stays.
#[tauri::command]
pub async fn delete_clip(app: AppHandle, id: String, delete_file: bool) -> Result<()> {
    if app.state::<Uploads>().is_active(&id) {
        return Err(AppError::AlreadyUploading);
    }
    if delete_file {
        crate::move_clips::check_not_moving()?;
    }
    // Stops the clip's filmstrip ffmpeg first (it holds the video open, and writes into the cache
    // being deleted); that waits for ffmpeg to exit, so it all runs off the command thread.
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        app.state::<filmstrip::Jobs>().stop(&id);
        let state = app.state::<AppState>();
        let clips_dir = lock(&state.settings).output_dir.clone();
        let library = lock(&state.library);
        if delete_file {
            library.trash(&id, &clips_dir, now_ms())?;
        } else {
            library.remove(&id, false)?;
        }
        drop(library);
        if let Ok(cache) = cache_dir(&app) {
            editor::remove_edit_cache(&cache, &id);
        }
        Ok(())
    })
    .await
    .map_err(|e| AppError::Internal(format!("deleting the clip failed: {e}")))?
}

/// Recently deleted on this PC, the most recently deleted first.
#[tauri::command]
pub async fn local_trash(app: AppHandle) -> Result<Vec<crate::library::TrashedClip>> {
    off_main(move || lock(&app.state::<AppState>().library).trashed()).await?
}

/// Brings a clip back from Recently deleted on this PC.
#[tauri::command]
pub async fn restore_clip(app: AppHandle, id: String) -> Result<ClipView> {
    crate::move_clips::check_not_moving()?;
    off_main(move || {
        let state = app.state::<AppState>();
        let clips_dir = lock(&state.settings).output_dir.clone();
        let clip = lock(&state.library).restore(&id, &clips_dir)?;
        let thumb = lock(&state.library).thumb_path(&clip.id);
        Ok(ClipView { file_missing: !clip.path.is_file(), thumb_path: thumb.is_file().then_some(thumb), clip })
    })
    .await?
}

/// Removes a clip in Recently deleted on this PC for good.
#[tauri::command]
pub async fn delete_clip_forever(app: AppHandle, id: String) -> Result<()> {
    off_main(move || lock(&app.state::<AppState>().library).forget(&id)).await?
}

/// Removes these clips in Recently deleted on this PC for good; returns the bytes freed.
#[tauri::command]
pub async fn empty_local_trash(app: AppHandle, ids: Vec<String>) -> Result<u64> {
    off_main(move || {
        let state = app.state::<AppState>();
        let library = lock(&state.library);
        let sizes: std::collections::HashMap<String, u64> = library
            .trashed()?
            .into_iter()
            .map(|t| (t.view.clip.id, t.size_bytes))
            .collect();
        let mut freed = 0;
        for id in ids {
            match library.forget(&id) {
                Ok(()) => freed += sizes.get(&id).copied().unwrap_or(0),
                Err(e) => crate::elog!("klipt: can't remove clip {id} from the trash: {e}"),
            }
        }
        Ok(freed)
    })
    .await?
}

/// How many bytes the videos in Recently deleted on this PC take.
#[tauri::command]
pub async fn local_trash_size(app: AppHandle) -> Result<u64> {
    let dir = lock(&app.state::<AppState>().settings).output_dir.join(crate::library::TRASH_DIR);
    tauri::async_runtime::spawn_blocking(move || crate::cleanup::folder_size(&dir))
        .await
        .map_err(|e| AppError::Internal(format!("trash size failed: {e}")))
}

#[tauri::command]
pub async fn show_in_folder(app: AppHandle, id: String) -> Result<()> {
    off_main(move || {
        let clip = lock(&app.state::<AppState>().library).get(&id)?;
        if !clip.path.is_file() {
            return Err(AppError::FileMissing);
        }
        app.opener().reveal_item_in_dir(&clip.path).map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
    })
    .await?
}

/// A URL that plays the clip's picture without its sound, for the hover preview on its card. No
/// sound at all: a muted video would still open a (muted) system audio stream, which made
/// PipeWire start Klipt muted (see `MediaServer::url_for_video_only`).
#[tauri::command]
pub async fn clip_preview_url(app: AppHandle, id: String) -> Result<String> {
    off_main(move || {
        let clip = lock(&app.state::<AppState>().library).get(&id)?;
        if !clip.path.is_file() {
            return Err(AppError::FileMissing);
        }
        Ok(app.state::<crate::media_server::MediaServer>().url_for_video_only(&clip.path))
    })
    .await?
}

/// A local URL that plays a saved clip with its sound (the first-start shortcut test).
#[tauri::command]
pub async fn clip_play_url(app: AppHandle, id: String) -> Result<String> {
    off_main(move || {
        let clip = lock(&app.state::<AppState>().library).get(&id)?;
        if !clip.path.is_file() {
            return Err(AppError::FileMissing);
        }
        Ok(app.state::<crate::media_server::MediaServer>().url_for(&clip.path))
    })
    .await?
}

/// Whether `url` is a video on the server at `server_url` (same origin, under `/media/`).
fn is_server_media(server_url: &str, url: &str) -> bool {
    match (reqwest::Url::parse(server_url.trim()), reqwest::Url::parse(url)) {
        (Ok(server), Ok(media)) => server.origin() == media.origin() && media.path().starts_with("/media/"),
        _ => false,
    }
}

/// A local URL that plays a server clip through the read-ahead cache (see `player_cache`): WebKit
/// reads server videos in small requests, each a round trip, so they start slowly when loaded
/// directly. Only videos on the saved server go through it.
#[tauri::command]
pub async fn player_video_url(app: AppHandle, url: String) -> Result<String> {
    check_server_media(&app, &url).await?;
    Ok(app.state::<crate::media_server::MediaServer>().url_for_remote(&url))
}

/// The longest a hover preview waits for its copy to download.
const PREVIEW_WAIT: Duration = Duration::from_secs(20);

/// A local URL for a card's hover preview of a server clip (its small copy, `previewUrl`): the
/// copy downloaded whole into the read-ahead cache, then served from there picture-only, like a
/// local clip's preview (`clip_preview_url`).
///
/// Whole: played while it streamed in, WebKit took the end of what had arrived for the end of the
/// clip and looped back to the start, again and again. Picture-only: with its sound track the
/// muted preview opened a PipeWire stream, and closing it froze the page for seconds on every
/// hover-out (and risks PipeWire remembering Klipt as muted).
#[tauri::command]
pub async fn preview_video_url(app: AppHandle, url: String) -> Result<String> {
    check_server_media(&app, &url).await?;
    let cache = app.state::<crate::player_cache::PlayerCache>().inner().clone();
    let file = off_main(move || {
        let download = cache.open(&url);
        download.wait_done(PREVIEW_WAIT)?;
        Ok::<_, std::io::Error>(download.path())
    })
    .await?
    .map_err(AppError::Io)?;
    Ok(app.state::<crate::media_server::MediaServer>().url_for_video_only(&file))
}

/// Only videos on the saved server go through the cache.
async fn check_server_media(app: &AppHandle, url: &str) -> Result<()> {
    let data_dir = app.state::<AppState>().data_dir.clone();
    let auth = off_main(move || auth::load(&data_dir)).await?.ok_or(AppError::Unauthorized)?;
    if !is_server_media(&auth.server_url, url) {
        return Err(AppError::InvalidInput("not a video on your server".into()));
    }
    Ok(())
}

/// Copies the clip's share link to the clipboard and returns it.
#[tauri::command]
pub async fn copy_share_link(app: AppHandle, id: String) -> Result<String> {
    off_main(move || {
        let clip = lock(&app.state::<AppState>().library).get(&id)?;
        let url = clip.share_url.ok_or_else(|| AppError::InvalidInput("the clip isn't uploaded".into()))?;
        copy_text(&app, &url)?;
        Ok(url)
    })
    .await?
}

/// Copies any text (a feed clip's share link) to the clipboard.
#[tauri::command]
pub async fn copy_text_to_clipboard(app: AppHandle, text: String) -> Result<()> {
    off_main(move || copy_text(&app, &text)).await?
}

pub(crate) fn copy_text(app: &AppHandle, text: &str) -> Result<()> {
    app.clipboard().write_text(text).map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

// ---------------------------------------------------------------------------------------------
// Upload

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressEvent<'a> {
    id: &'a str,
    sent: u64,
    total: u64,
    phase: &'static str,
}

pub(crate) struct Job {
    clip: Clip,
    title: String,
    visibility: Visibility,
    /// Friends in the clip, by username.
    tagged: Vec<String>,
    /// People in the clip who aren't on Klipt, by name.
    guests: Vec<String>,
    /// The server clip whose video this upload replaces, keeping its link.
    replaces: Option<String>,
    auth: Auth,
    tools: Tools,
    data_dir: PathBuf,
    cache_dir: PathBuf,
    /// The window has more clips queued after this one (a bulk upload): no notice of its own.
    more: bool,
    /// Encoded with less loss and kept as uploaded by the server (admins only).
    high_quality: bool,
    /// Server albums to put the clip in, by id.
    albums: Vec<String>,
}

/// Starts uploading a clip: export (trim + mix), resumable upload, finalize. Returns once the
/// upload has started; the result arrives as `upload-done` or `upload-failed`.
#[tauri::command]
pub async fn upload_clip(
    app: AppHandle,
    id: String,
    title: String,
    visibility: Visibility,
    tagged: Option<Vec<String>>,
    replace: Option<bool>,
    more: Option<bool>,
    high_quality: Option<bool>,
    albums: Option<Vec<String>>,
    guests: Option<Vec<String>>,
) -> Result<()> {
    let high_quality = high_quality.unwrap_or(false);
    let options = UploadOptions { tagged, guests, replace, high_quality, albums };
    off_main(move || start_upload(app, id, title, visibility, options, more.unwrap_or(false))).await?
}

/// What the user picked for an upload besides its title and visibility.
pub(crate) struct UploadOptions {
    /// Friends in the clip, by username.
    pub tagged: Option<Vec<String>>,
    /// People in the clip who aren't on Klipt, by name.
    pub guests: Option<Vec<String>>,
    /// Replace the video at the clip's existing link.
    pub replace: Option<bool>,
    pub high_quality: bool,
    /// Server albums to put the clip in, by id.
    pub albums: Option<Vec<String>>,
}

fn start_upload(
    app: AppHandle,
    id: String,
    title: String,
    visibility: Visibility,
    options: UploadOptions,
    more: bool,
) -> Result<()> {
    let (mut job, guard) = prepare_upload(&app, &id, &title, visibility, options)?;
    job.more = more;
    tauri::async_runtime::spawn(run_job(app, job, guard));
    Ok(())
}

/// How an upload ended.
pub enum UploadEnd {
    Done { share_url: String, replaced: bool, title: String },
    Failed,
}

/// Checks a clip can upload, claims it and remembers the upload (so it carries on after a
/// restart). The job runs with [`run_job`].
pub(crate) fn prepare_upload(
    app: &AppHandle,
    id: &str,
    title: &str,
    visibility: Visibility,
    options: UploadOptions,
) -> Result<(Job, UploadGuard)> {
    let UploadOptions { tagged, guests, replace, high_quality, albums } = options;
    crate::move_clips::check_not_moving()?;
    let state = app.state::<AppState>();
    let uploads = app.state::<Uploads>();
    let title = clean_title(title)?;
    let tagged: Vec<String> =
        tagged.unwrap_or_default().into_iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).take(20).collect();
    let guests = upload_guest_names(guests.unwrap_or_default());
    let mut albums: Vec<String> = albums.unwrap_or_default().into_iter().filter(|a| !a.trim().is_empty()).take(20).collect();
    albums.sort();
    albums.dedup();
    let clip = lock(&state.library).get(id)?;
    if !clip.path.is_file() {
        return Err(AppError::FileMissing);
    }
    let tools = state.tools.clone().ok_or(AppError::ToolsMissing)?;
    let auth = auth::load(&state.data_dir).ok_or(AppError::Unauthorized)?;
    // The server refuses it from anyone else; the saved flag may be stale, so that's the check.
    let high_quality = high_quality && clip.kind == crate::library::ClipKind::Clip;
    let cache_dir = cache_dir(app)?;
    let guard = uploads.try_begin(id)?;
    let pending = crate::library::PendingUpload {
        clip_id: id.to_string(),
        title: title.clone(),
        visibility,
        tagged: tagged.clone(),
        guests: guests.clone(),
        replace: replace.unwrap_or(false),
        queued_at_ms: now_ms(),
        high_quality,
        albums: albums.clone(),
    };
    if let Err(e) = lock(&state.library).add_pending_upload(&pending) {
        crate::elog!("klipt: can't remember the upload of clip {id}: {e}");
    }
    // A screenshot's picture can't be swapped on the server: it goes up as a new one.
    let replaces = if replace.unwrap_or(false) && clip.kind == crate::library::ClipKind::Clip {
        clip.server_clip_id.clone()
    } else {
        None
    };
    let job = Job { clip, title, visibility, tagged, guests, replaces, auth, tools, data_dir: state.data_dir.clone(), cache_dir, more: false, high_quality, albums };
    Ok((job, guard))
}

/// Names of people who aren't on Klipt as the server takes them: spaces tidied, blank or too long
/// ones dropped, each once (case ignored), at most 20.
fn upload_guest_names(names: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in names {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        let len = name.chars().count();
        if len == 0 || len > crate::site::GUEST_NAME_MAX || out.iter().any(|o| o.to_lowercase() == name.to_lowercase()) {
            continue;
        }
        out.push(name);
        if out.len() == 20 {
            break;
        }
    }
    out
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn forget_pending_upload(app: &AppHandle, id: &str) {
    let result = lock(&app.state::<AppState>().library).remove_pending_upload(id);
    if let Err(e) = result {
        crate::elog!("klipt: can't forget the finished upload of clip {id}: {e}");
    }
}

fn emit_failed(app: &AppHandle, id: &str, e: &AppError, stale: bool) {
    emit(app, events::UPLOAD_FAILED, serde_json::json!({ "id": id, "code": e.code(), "message": e.user_message(), "stale": stale }));
}

/// `upload-failed` for an upload that ended before it ran (the resume pass found it can't).
pub(crate) fn emit_upload_failed(app: &AppHandle, id: &str, e: &AppError) {
    emit_failed(app, id, e, false);
}

/// Announces the uploads finished so far once nothing more is queued: a notification, or (the
/// window in front) the toast for the window to show, which is returned.
fn announce_finished(app: &AppHandle, more: bool, copied: bool) -> Option<serde_json::Value> {
    let resume_left = app.try_state::<crate::upload_resume::Resuming>().map(|r| r.left()).unwrap_or(0);
    let still_queued = upload_notice::still_queued(app.state::<Uploads>().count(), more, resume_left);
    let finished = app.state::<upload_notice::UploadBatch>().take_if_idle(still_queued)?;
    let focused = app.get_webview_window(crate::tray::MAIN_WINDOW).and_then(|w| w.is_focused().ok()).unwrap_or(false);
    // With the link copied by itself, only a single upload says so.
    let auto_copy = copied && finished.len() == 1;
    match upload_notice::finish_notice(&finished, 0, focused, auto_copy) {
        upload_notice::Notice::Toast { title, link, copied } => {
            Some(serde_json::json!({ "title": title, "link": link, "copied": copied }))
        }
        upload_notice::Notice::System { title, body, link, .. } => {
            crate::feedback::notify_with_copy(app, &title, &body, link);
            None
        }
        upload_notice::Notice::Nothing => None,
    }
}

/// Runs a prepared upload to its end and tells the UI (`upload-done` / `upload-failed`).
pub(crate) async fn run_job(app: AppHandle, job: Job, guard: UploadGuard) -> UploadEnd {
    let id = job.clip.id.clone();
    let title = job.title.clone();
    let more = job.more;
    let cache_dir = job.cache_dir.clone();
    let (data_dir, token) = (job.data_dir.clone(), job.auth.token.clone());
    let auth = job.auth.clone();
    let tracked = crate::jobs::Job::start(&app, crate::jobs::JobKind::Upload, &title, Some(&id));
    let steps = UploadSteps::new(&job);
    let reporter = tracked.reporter();
    // The work runs in its own task so a panic anywhere in it still ends in `upload-failed`
    // instead of a card stuck on "Uploading…".
    let worker_app = app.clone();
    let result = match tauri::async_runtime::spawn(async move { run_upload(&worker_app, &job, &steps, &reporter).await }).await {
        Ok(result) => result,
        Err(e) => Err(AppError::Internal(format!("upload task failed: {e}"))),
    };
    // Free the clip before telling the UI, so a "Try again" right away isn't refused.
    drop(guard);
    match result {
        Ok(Uploaded { share_url, replaced, server_id, compressing }) => {
            if compressing {
                tauri::async_runtime::spawn(follow_compression(tracked, steps, auth, server_id));
            } else {
                tracked.done(None);
            }
            forget_pending_upload(&app, &id);
            let auto_copy = lock(&app.state::<AppState>().settings).copy_link_on_upload;
            let copied = auto_copy
                && match copy_text(&app, &share_url) {
                    Ok(()) => true,
                    Err(e) => {
                        crate::elog!("klipt: can't copy the share link: {e}");
                        false
                    }
                };
            // The upload is the end of the clip's editing: its cached audio and strip go.
            // Waits for the strip's ffmpeg to stop first, so it can't hold files being deleted.
            let cleanup_app = app.clone();
            let (cleanup_id, cleanup_cache) = (id.clone(), cache_dir.clone());
            let cleanup = tauri::async_runtime::spawn_blocking(move || {
                cleanup_app.state::<crate::filmstrip::Jobs>().stop(&cleanup_id);
                editor::remove_edit_cache(&cleanup_cache, &cleanup_id);
            })
            .await;
            if let Err(e) = cleanup {
                crate::elog!("klipt: cleanup after the upload of clip {id} failed: {e}");
            }
            let batch = app.state::<upload_notice::UploadBatch>();
            batch.push(upload_notice::Finished { title: title.clone(), link: share_url.clone(), replaced });
            let toast = announce_finished(&app, more, copied);
            // The upload may have earned something (first upload, 10 clips…): report and announce it.
            crate::activity::changed(&app);
            emit(
                &app,
                events::UPLOAD_DONE,
                serde_json::json!({ "id": id, "shareUrl": share_url, "copied": copied, "replaced": replaced, "toast": toast }),
            );
            UploadEnd::Done { share_url, replaced, title }
        }
        Err(e) => {
            crate::elog!("klipt: upload of clip {id} failed: {e}");
            if !e.keeps_upload_queued() {
                forget_pending_upload(&app, &id);
            }
            // `stale`: the login this upload used was already replaced (another upload hit
            // 401 first and the user logged in again, or they logged out): the UI just
            // retries with the current login instead of asking for it again.
            let mut stale = false;
            if matches!(e, AppError::Unauthorized) {
                // The token is dead. The clip, its edit and the upload progress stay.
                match clear_auth_if_current(&data_dir, &token) {
                    Ok(cleared) => stale = !cleared,
                    Err(e) => crate::elog!("klipt: can't forget the expired login: {e}"),
                }
            }
            tracked.failed(e.user_message());
            emit_failed(&app, &id, &e, stale);
            // The last of several failed: the ones before it still get their summary.
            if let Some(toast) = announce_finished(&app, more, false) {
                emit(&app, events::UPLOAD_SUMMARY, toast);
            }
            UploadEnd::Failed
        }
    }
}

/// Forgets the saved login only if it is still the one with `token`; returns whether it did. An
/// upload that started with an older login must not log the user out of a newer one.
pub fn clear_auth_if_current(data_dir: &Path, token: &str) -> Result<bool> {
    match auth::load(data_dir) {
        Some(saved) if saved.token == token => auth::clear(data_dir).map(|()| true),
        _ => Ok(false),
    }
}

/// `<app cache>` (see `cache`).
fn cache_dir(app: &AppHandle) -> Result<PathBuf> {
    app.path().app_cache_dir().map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

fn emit(app: &AppHandle, event: &str, payload: impl Serialize + Clone) {
    if let Err(e) = app.emit(event, payload) {
        crate::elog!("klipt: can't send {event} to the window: {e}");
    }
}

fn progress(app: &AppHandle, id: &str, phase: &'static str, sent: u64, total: u64) {
    emit(app, events::UPLOAD_PROGRESS, ProgressEvent { id, sent, total, phase });
}

/// The chosen thumbnail frame as a time in the uploaded, trimmed video (kept inside the cut).
pub(crate) fn upload_thumbnail_ms(clip: &Clip) -> Option<u64> {
    let at = clip.thumbnail_ms?;
    let kept = export::kept_ranges(&editor::current_edit(clip), clip.duration_ms);
    Some(export::joined_time(at, &kept))
}

/// What a finished upload left on the server.
struct Uploaded {
    share_url: String,
    /// The video at an existing link was replaced.
    replaced: bool,
    server_id: String,
    /// The server compresses it next (the job follows that).
    compressing: bool,
}

/// The slices of the Jobs bar an upload's steps fill. The server's compression, when it will run,
/// gets the last quarter.
#[derive(Clone, Copy)]
pub(crate) struct UploadSteps {
    /// Room left for the compression after the upload itself.
    scale: f64,
}

impl UploadSteps {
    fn new(job: &Job) -> UploadSteps {
        let compresses = job.clip.kind == crate::library::ClipKind::Clip && !job.high_quality;
        UploadSteps { scale: if compresses { 0.75 } else { 1.0 } }
    }

    /// Label, slice and whether it's measured, for an upload phase. `exported`: the video was
    /// prepared first (not a screenshot or a resumed upload), so the upload starts later.
    fn of(self, phase: &str, exported: bool) -> (String, f64, f64, bool) {
        use crate::i18n::t;
        let s = self.scale;
        let upload_from = if exported { 0.4 } else { 0.0 };
        match phase {
            "exporting" => (t("job.preparingVideo"), 0.0, 0.4 * s, true),
            "uploading" => (t("job.uploading"), upload_from * s, 0.9 * s, true),
            "finalizing" => (t("job.finishingUp"), 0.9 * s, 0.95 * s, false),
            "preparing" => (t("job.gettingLink"), 0.95 * s, s, false),
            "queued" => (t("job.waitingForCompression"), s, s, false),
            _ => (t("job.compressing"), s, 1.0, true),
        }
    }
}

/// Moves the upload's job to `phase` (and tells the window's upload cards, as before).
fn upload_step(app: &AppHandle, id: &str, reporter: &crate::jobs::Reporter, steps: UploadSteps, phase: &'static str, exported: bool) {
    let (label, from, to, measured) = steps.of(phase, exported);
    reporter.step(&label, from, to, measured);
    progress(app, id, phase, 0, if phase == "exporting" { 1000 } else { 0 });
}

/// Follows the server's compression of a finished upload until it's done, so its job ends then.
/// The clip already plays and its link works meanwhile; this only fills the Jobs bar.
async fn follow_compression(job: crate::jobs::Job, steps: UploadSteps, auth: Auth, server_id: String) {
    const EVERY: Duration = Duration::from_secs(4);
    const AT_MOST: Duration = Duration::from_secs(3 * 60 * 60);
    let Ok(client) = ApiClient::new(&auth.server_url) else {
        return job.done(None);
    };
    let path = format!("/api/clips/{server_id}");
    let start = Instant::now();
    let mut phase = "";
    while start.elapsed() < AT_MOST {
        match client.get_json(&auth.token, &path, &[]).await {
            Ok(now) => {
                let progress = now.get("processingProgress").and_then(|v| v.as_f64());
                let next = match now.get("processing").and_then(|v| v.as_str()) {
                    Some("queued") => "queued",
                    Some("running") => "running",
                    _ => return job.done(None),
                };
                if next != phase {
                    phase = next;
                    let (label, from, to, measured) = steps.of(phase, false);
                    job.step(&label, from, to, measured);
                }
                if let Some(p) = progress {
                    job.progress(p);
                }
            }
            Err(ApiError::Unauthorized) => {
                return job.done(Some(crate::i18n::t("job.uploadedLoggedOut")));
            }
            Err(ApiError::Server { status: 404, .. }) => {
                return job.done(Some(crate::i18n::t("job.uploadedDeleted")));
            }
            Err(e) => crate::elog!("klipt: can't check the compression of clip {server_id}: {e}"),
        }
        tokio::time::sleep(EVERY).await;
    }
    job.done(Some(crate::i18n::t("job.uploadedStillCompressing")))
}

/// About how big a stream-copied export of `kept_ms` of a `duration_ms` file of `source_bytes` is.
fn copy_estimate(source_bytes: u64, kept_ms: u64, duration_ms: u64) -> u64 {
    (source_bytes as f64 * kept_ms.min(duration_ms) as f64 / duration_ms.max(1) as f64) as u64
}

/// The error for an export of `size` bytes over the server's `limit`. `done` is how far the export
/// got: one stopped at the limit (ffmpeg `-fs`) is reported at the size it was on course for.
fn too_big(size: u64, limit: Option<u64>, done: f32) -> Option<AppError> {
    let limit = limit.filter(|&limit| size > limit)?;
    let size = if done > 0.0 && done < 0.99 { (size as f64 / f64::from(done)) as u64 } else { size };
    Some(AppError::TooBig { size: Some(size), limit: Some(limit) })
}

/// Deletes an upload's export that won't go up (it can be gigabytes).
fn remove_export(path: &Path) {
    if let Err(e) = std::fs::remove_file(path) {
        crate::elog!("klipt: can't delete the export {}: {e}", path.display());
    }
}

/// The share link, and whether the upload replaced the video at an existing one.
async fn run_upload(app: &AppHandle, job: &Job, steps: &UploadSteps, reporter: &crate::jobs::Reporter) -> Result<Uploaded> {
    let steps = *steps;
    let clip = &job.clip;
    let id = clip.id.as_str();
    let server = job.auth.server_url.as_str();
    let client = ApiClient::new(server)?;
    let screenshot = clip.kind == crate::library::ClipKind::Screenshot;
    // A screenshot goes up as the PNG itself; a clip as its export (trim + mix).
    let exported = if screenshot { clip.path.clone() } else { editor::upload_export_path(&job.cache_dir, id) };

    // Resume only an upload of this very export on this very server; anything else starts over.
    let resume = resume_point(clip.upload_id.as_deref(), clip.upload_offset, server).filter(|_| exported.is_file());
    if resume.is_none() && clip.upload_id.is_some() {
        set_upload_progress(app, id, None);
    }
    let exported_now = resume.is_none() && !screenshot;
    // The server's limit, so a clip too big for it is turned down before (or while) it's prepared.
    let limit = if exported_now { tus::max_size(&client).await } else { None };
    if exported_now {
        let state = app.state::<AppState>();
        let (inputs_path, data_dir) = (lock(&state.library).inputs_path(id), state.data_dir.clone());
        let edit = editor::current_edit(clip).with_inputs(&inputs_path).with_effects(&data_dir);
        // A stream copy comes out about as big as the part of the file it keeps.
        if let (Some(limit), false) = (limit, export::reencodes(&edit)) {
            let kept_ms = export::kept_ranges(&edit, clip.duration_ms).iter().map(|(s, e)| e.saturating_sub(*s)).sum();
            let source = std::fs::metadata(&clip.path)?.len();
            let estimate = copy_estimate(source, kept_ms, clip.duration_ms);
            if estimate > limit + limit / 20 {
                return Err(AppError::TooBig { size: Some(estimate), limit: Some(limit) });
            }
        }
        upload_step(app, id, reporter, steps, "exporting", true);
        let (tools, input, cache_dir) = (job.tools.clone(), clip.path.clone(), job.cache_dir.clone());
        let (clip_id, tracks, export_app) = (clip.id.clone(), export::Tracks::of(clip), app.clone());
        let quality = if job.high_quality { export::Quality::High } else { export::Quality::Standard };
        let export_reporter = reporter.clone();
        // How far the export got (as f32 bits): an encode stopped at the limit says how big it'd be.
        let done = Arc::new(AtomicU32::new(0));
        let done_in = done.clone();
        tauri::async_runtime::spawn_blocking(move || {
            export::export(&tools, &input, &cache_dir, &clip_id, &edit, tracks, quality, limit, |p| {
                done_in.store(p.to_bits(), Ordering::Relaxed);
                export_reporter.progress(f64::from(p));
                progress(&export_app, &clip_id, "exporting", (p * 1000.0) as u64, 1000);
            })
        })
        .await
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))??;
        let size = std::fs::metadata(&exported)?.len();
        if let Some(e) = too_big(size, limit, f32::from_bits(done.load(Ordering::Relaxed))) {
            remove_export(&exported);
            return Err(e);
        }
    }

    let token = job.auth.token.as_str();
    let (label, from, to, _) = steps.of("uploading", exported_now);
    reporter.step(&label, from, to, true);
    let outcome = tus::upload(
        &client,
        token,
        &exported,
        resume,
        |sent, total| {
            reporter.bytes(sent, total);
            progress(app, id, "uploading", sent, total)
        },
        |url, offset| set_upload_progress(app, id, Some((url, offset))),
    )
    .await
    .map_err(|e| match AppError::from(e) {
        // The server's 413: say how big the clip is (and the limit, when it told us).
        AppError::TooBig { .. } => {
            let size = std::fs::metadata(&exported).ok().map(|m| m.len());
            if !screenshot {
                remove_export(&exported);
            }
            AppError::TooBig { size, limit }
        }
        e => e,
    })?;

    upload_step(app, id, reporter, steps, "finalizing", exported_now);
    let recorded_at = lock(&app.state::<AppState>().library).recorded_at(id).unwrap_or_else(|e| {
        crate::elog!("klipt: can't read when clip {id} was recorded: {e}");
        None
    });
    let request = FinalizeRequest {
        upload_id: outcome.upload_id,
        title: job.title.clone(),
        game_name: clip.game_name.clone(),
        steam_app_id: clip.steam_app_id,
        visibility: job.visibility,
        thumbnail_ms: if screenshot { None } else { upload_thumbnail_ms(clip) },
        tagged: job.tagged.clone(),
        guests: job.guests.clone(),
        replaces: job.replaces.clone(),
        quality: if job.high_quality { UploadQuality::High } else { UploadQuality::Standard },
        albums: job.albums.clone(),
        recorded_at: recorded_at.and_then(crate::upload::api::recorded_iso),
    };
    let mut server_clip = client.finalize(token, &request).await?;
    if !server_clip.share_ready {
        // A long clip's embed copy is still being made: a link posted now would show no embed in
        // Discord (which remembers that), so it's handed out only once it's ready.
        upload_step(app, id, reporter, steps, "preparing", exported_now);
        server_clip.share_url = wait_for_share_link(&client, token, &server_clip).await;
    }
    let replaced = job.replaces.as_deref() == Some(server_clip.id.as_str());
    let visibility = server_clip.visibility.as_str();
    {
        let state = app.state::<AppState>();
        let library = lock(&state.library);
        library.mark_uploaded(id, &server_clip.id, &server_clip.share_url, visibility)?;
        if let Err(e) = library.rename(id, &job.title) {
            crate::elog!("klipt: can't save the uploaded title of clip {id}: {e}");
        }
        // A server that didn't take the date (older than this app) gets it with a later sync.
        if request.recorded_at.is_some() && server_clip.recorded_at.is_none() {
            if let Err(e) = library.mark_sync_pending(id, "recorded") {
                crate::elog!("klipt: can't queue the recording date of clip {id}: {e}");
            }
        }
        // Uploads don't carry the star: it goes up with the next sync.
        if clip.favorite {
            if let Err(e) = library.mark_sync_pending(id, "favorite") {
                crate::elog!("klipt: can't queue the star of clip {id}: {e}");
            }
        }
        // Nor the labels.
        if !clip.labels.is_empty() {
            if let Err(e) = library.mark_sync_pending(id, "labels") {
                crate::elog!("klipt: can't queue the labels of clip {id}: {e}");
            }
        }
    }
    if !screenshot {
        // A picture chosen as the thumbnail replaces the frame the server took. Best effort: the
        // upload is done either way.
        let image = lock(&app.state::<AppState>().library).thumb_image_path(id);
        if image.is_file() {
            if let Err(e) = crate::thumb_image::send(&client, token, &server_clip.id, &image).await {
                crate::elog!("klipt: can't send the thumbnail picture of clip {id}: {e}");
            }
        }
        if let Err(e) = std::fs::remove_file(&exported) {
            crate::elog!("klipt: can't delete the uploaded export {}: {e}", exported.display());
        }
    }
    let compressing = steps.scale < 1.0 && server_clip.processing.is_some();
    Ok(Uploaded { share_url: server_clip.share_url, replaced, server_id: server_clip.id, compressing })
}

/// Asks the server every few seconds until the clip's share link is ready, then returns it. Gives
/// up after half an hour (the link works either way, just maybe without a video in its embed).
async fn wait_for_share_link(client: &ApiClient, token: &str, clip: &crate::upload::api::ServerClip) -> String {
    const EVERY: std::time::Duration = std::time::Duration::from_secs(3);
    const AT_MOST: std::time::Duration = std::time::Duration::from_secs(30 * 60);
    let path = format!("/api/clips/{}", clip.id);
    let start = std::time::Instant::now();
    while start.elapsed() < AT_MOST {
        tokio::time::sleep(EVERY).await;
        match client.get_json(token, &path, &[]).await {
            Ok(now) if now.get("shareReady").and_then(|v| v.as_bool()) != Some(false) => break,
            Ok(_) => {}
            // Logged out or the clip deleted meanwhile: there's nothing to wait for.
            Err(crate::upload::api::ApiError::Unauthorized | crate::upload::api::ApiError::Server { status: 404, .. }) => break,
            Err(e) => crate::elog!("klipt: can't check whether clip {} is ready to share: {e}", clip.id),
        }
    }
    clip.share_url.clone()
}

fn set_upload_progress(app: &AppHandle, id: &str, progress: Option<(&str, u64)>) {
    let state = app.state::<AppState>();
    let result = lock(&state.library).set_upload_progress(id, progress);
    if let Err(e) = result {
        crate::elog!("klipt: can't remember the upload progress of clip {id}: {e}");
    }
}

// ---------------------------------------------------------------------------------------------
// Editor

/// What the editor needs to show a clip and edit it. Its sound follows (`load_editor_audio`): a
/// file per audio track, so each has its own volume.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorData {
    pub clip: ClipView,
    pub video_path: PathBuf,
    /// Loopback HTTP URL for the media element (WebKitGTK can't stream media from `asset://`).
    pub video_url: String,
    /// The mic's audio track in the file (the game is track 0); None hides the Mic slider.
    pub mic_track: Option<u32>,
    /// The voice chat's track; None hides the Voice chat slider.
    pub voice_track: Option<u32>,
    /// The clip's other audio tracks (an imported clip's): the editor shows a slider for each.
    pub extra_tracks: Vec<u32>,
    /// The waveforms saved the last time (`save_editor_wave`), of the tracks that have one.
    pub waves: Vec<TrackUrl>,
    pub duration_ms: u64,
    /// The clip's frame rate (0 when unknown), for stepping one frame at a time.
    pub fps: f64,
    pub filmstrip: FilmstripInfo,
    /// A picture is the thumbnail (not a frame): the editor hides its thumbnail marker.
    pub thumb_image: bool,
}

/// The editor's filmstrip: JPEG frames (`<dir>/000000.jpg`, one per 100 ms) readable so far.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilmstripInfo {
    pub dir: PathBuf,
    /// Frames readable now; the rest are still being extracted.
    pub frames: u32,
    pub total: u32,
}

/// What the editor's commands need to know of a clip, and ffmpeg.
fn editor_clip(app: &AppHandle, id: &str) -> Result<(Clip, Tools)> {
    let state = app.state::<AppState>();
    let clip = lock(&state.library).get(id)?;
    if !clip.path.is_file() {
        return Err(AppError::FileMissing);
    }
    Ok((clip, state.tools.clone().ok_or(AppError::ToolsMissing)?))
}

/// Opens a clip in the editor. It only looks at the file here, so a long recording opens as fast as
/// a short clip; its sound comes with `load_editor_audio`. A clip whose file is missing doesn't open.
#[tauri::command]
pub async fn open_editor(app: AppHandle, id: String) -> Result<EditorData> {
    let (clip, tools) = editor_clip(&app, &id)?;
    let (thumb, thumb_image) = {
        let state = app.state::<AppState>();
        let library = lock(&state.library);
        (library.thumb_path(&id), library.thumb_image_path(&id).is_file())
    };
    let cache_dir = cache_dir(&app)?;
    let strip = filmstrip::strip_dir(&cache_dir, &clip.id);
    let (of, strip_dir, cache) = (clip.clone(), strip.clone(), app.state::<Cache>().inner().clone());
    // How many audio tracks the file has: an imported clip may have more than Klipt records.
    let (info, frames, waves) = tauri::async_runtime::spawn_blocking(move || -> Result<_> {
        cache.editing(&of.id);
        editor::remove_pieces(&cache_dir);
        filmstrip::mark_opened(&strip_dir);
        let info = crate::ffmpeg::probe(&tools, &of.path)?;
        let waves = editor::saved_waves(&of.path, 0..info.audio_tracks, &cache_dir, &of.id);
        Ok((info, filmstrip::ready_frames(&strip_dir), waves))
    })
    .await
    .map_err(|e| AppError::Internal(format!("editor setup failed: {e}")))??;
    let duration_ms = if clip.duration_ms > 0 { clip.duration_ms } else { info.duration_ms };
    let tracks = export::Tracks::of(&clip).present_in(info.audio_tracks);

    // Only this file, not its folder: the clip may be outside the current clips folder (it was
    // saved before the folder changed).
    let scope = app.asset_protocol_scope();
    if let Err(e) = scope.allow_file(&clip.path) {
        crate::elog!("klipt: can't allow {} in the asset scope: {e}", clip.path.display());
    }
    if let Err(e) = scope.allow_directory(&strip, false) {
        crate::elog!("klipt: can't allow {} in the asset scope: {e}", strip.display());
    }
    let total = filmstrip::expected_frames(duration_ms);
    let media = app.state::<crate::media_server::MediaServer>();
    // Picture only: the editor plays the sound itself, and a video with audio would open its own
    // (muted) system stream, which made PipeWire start Klipt muted.
    let video_url = media.url_for_video_only(&clip.path);
    Ok(EditorData {
        video_url,
        mic_track: tracks.mic,
        voice_track: tracks.voice,
        extra_tracks: tracks.extra,
        waves: track_urls(&app, waves),
        video_path: clip.path.clone(),
        clip: ClipView { clip, file_missing: false, thumb_path: thumb.is_file().then_some(thumb) },
        duration_ms,
        fps: info.fps,
        filmstrip: FilmstripInfo { dir: strip, frames, total },
        thumb_image,
    })
}

/// An audio track's file, for the editor to load.
#[derive(Debug, Clone, Serialize)]
pub struct TrackUrl {
    /// The track's index in the clip's file.
    pub track: u32,
    pub url: String,
}

fn track_urls(app: &AppHandle, files: Vec<(u32, PathBuf)>) -> Vec<TrackUrl> {
    let media = app.state::<crate::media_server::MediaServer>();
    files.into_iter().map(|(track, file)| TrackUrl { track, url: media.url_for(&file) }).collect()
}

/// Copies the audio tracks of the clip open in the editor out of its file (reusing earlier copies)
/// and returns them, without the ones that can't be read. A long recording takes a while: closing
/// the editor stops it.
#[tauri::command]
pub async fn load_editor_audio(app: AppHandle, id: String) -> Result<Vec<TrackUrl>> {
    let (clip, tools) = editor_clip(&app, &id)?;
    let cache_dir = cache_dir(&app)?;
    let stop = app.state::<editor::AudioJob>().start(&id);
    let progress_app = app.clone();
    let files = tauri::async_runtime::spawn_blocking(move || {
        let info = crate::ffmpeg::probe(&tools, &clip.path)?;
        let files = editor::audio_files(export::Tracks::of(&clip), info.audio_tracks, &cache_dir, &id);
        let duration_ms = if clip.duration_ms > 0 { clip.duration_ms } else { info.duration_ms };
        editor::prepare_audio(&tools, &clip.path, files, duration_ms, &stop, &mut |fraction| {
            emit(&progress_app, events::EDITOR_PROGRESS, serde_json::json!({ "id": id, "fraction": fraction }));
        })
    })
    .await
    .map_err(|e| AppError::Internal(format!("editor audio failed: {e}")))??;
    Ok(track_urls(&app, files))
}

/// Piece `index` of the sound of the clip open in the editor (audio tracks `tracks`), as raw
/// samples: what plays around the playhead until `load_editor_audio` is done.
#[tauri::command]
pub async fn editor_sound_piece(app: AppHandle, id: String, tracks: Vec<u32>, index: u32) -> Result<Vec<TrackUrl>> {
    let (clip, tools) = editor_clip(&app, &id)?;
    let cache_dir = cache_dir(&app)?;
    let files = tauri::async_runtime::spawn_blocking(move || editor::sound_piece(&tools, &clip.path, &tracks, &cache_dir, &id, index))
        .await
        .map_err(|e| AppError::Internal(format!("editor sound failed: {e}")))??;
    Ok(track_urls(&app, files))
}

/// Keeps the waveform of audio track `track` of a clip for its next opening: `wave` is base64, a
/// byte per value.
#[tauri::command]
pub async fn save_editor_wave(app: AppHandle, id: String, track: u32, wave: String) -> Result<()> {
    use base64::Engine;
    let wave = base64::engine::general_purpose::STANDARD
        .decode(wave)
        .map_err(|e| AppError::Internal(format!("waveform: {e}")))?;
    // Deleted meanwhile: nothing would clean up after it.
    lock(&app.state::<AppState>().library).get(&id)?;
    let cache_dir = cache_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || editor::save_wave(&cache_dir, &id, track, &wave))
        .await
        .map_err(|e| AppError::Internal(format!("saving a waveform failed: {e}")))?
}

/// Makes the rest of the filmstrip of the clip open in the editor, in the background. Asked for
/// once its sound is copied: both read the whole file, and the sound is the one waited for.
#[tauri::command]
pub async fn start_filmstrip(app: AppHandle, id: String) -> Result<()> {
    let (clip, tools) = editor_clip(&app, &id)?;
    let cache_dir = cache_dir(&app)?;
    let strip = filmstrip::strip_dir(&cache_dir, &id);
    let worker_app = app.clone();
    app.state::<filmstrip::Jobs>().start(id.clone(), move |stop| {
        let cache = worker_app.state::<Cache>();
        let send = |frames: u32| {
            emit(&worker_app, events::FILMSTRIP_PROGRESS, serde_json::json!({ "id": id, "frames": frames }));
        };
        // Room for this strip first. The clip's sound was just copied, too.
        cache.trim();
        if filmstrip::is_complete(&strip) {
            return;
        }
        let duration_ms = match clip.duration_ms {
            0 => crate::ffmpeg::probe(&tools, &clip.path).map(|info| info.duration_ms).unwrap_or_default(),
            known => known,
        };
        let mut last = Instant::now();
        let mut latest = None;
        let result = filmstrip::extract(&tools, &clip.path, &strip, duration_ms, stop, |frames| {
            latest = Some(frames);
            if last.elapsed() >= Duration::from_millis(250) {
                last = Instant::now();
                latest = None;
                send(frames);
            }
        });
        match result {
            Ok(()) => {
                send(filmstrip::ready_frames(&strip));
                cache.trim();
            }
            Err(e) => {
                crate::elog!("klipt: filmstrip of clip {id} failed: {e}");
                // A stopped or failed run still tells the UI how far it got.
                if let Some(frames) = latest {
                    send(frames);
                }
            }
        }
    });
    Ok(())
}

/// The editor closed: stops copying that clip's sound and making its filmstrip (the frames made so
/// far stay cached), and deletes its pieces of sound.
#[tauri::command]
pub async fn close_editor(app: AppHandle, id: String) {
    app.state::<editor::AudioJob>().stop(Some(&id));
    // `stop` waits for ffmpeg to exit, so it runs off the command thread.
    let result = tauri::async_runtime::spawn_blocking(move || {
        app.state::<filmstrip::Jobs>().stop(&id);
        if let Ok(cache_dir) = cache_dir(&app) {
            editor::remove_pieces(&cache_dir);
        }
        app.state::<Cache>().edited(&id);
    })
    .await;
    if let Err(e) = result {
        crate::elog!("klipt: can't stop the filmstrip job: {e}");
    }
}

#[allow(clippy::too_many_arguments)]
fn edit_from(
    trim_start_ms: Option<u64>,
    trim_end_ms: Option<u64>,
    game_volume: f32,
    mic_volume: f32,
    voice_volume: Option<f32>,
    master_volume: Option<f32>,
    extra_volumes: Option<BTreeMap<u32, f32>>,
    blur_video: Option<bool>,
    removed_ranges: Option<Vec<crate::library::CutRange>>,
    zoom_ranges: Option<Vec<crate::library::ZoomRange>>,
    blur_ranges: Option<Vec<crate::library::BlurRange>>,
    subtitles: Option<Vec<crate::library::SubtitleRange>>,
    audio_ranges: Option<Vec<crate::library::AudioRange>>,
    input_display: Option<crate::library::InputDisplay>,
    effects: Option<Vec<crate::library::EffectAt>>,
    effects_volume: Option<f32>,
) -> Edit {
    Edit {
        trim_start_ms,
        trim_end_ms,
        game_volume,
        mic_volume,
        voice_volume: voice_volume.unwrap_or(1.0),
        master_volume: master_volume.unwrap_or(1.0),
        extra_volumes: extra_volumes.unwrap_or_default(),
        blur_video: blur_video.unwrap_or(false),
        removed: removed_ranges.unwrap_or_default(),
        zooms: zoom_ranges.unwrap_or_default(),
        blurs: blur_ranges.unwrap_or_default(),
        subtitles: subtitles.unwrap_or_default(),
        audio: audio_ranges.unwrap_or_default(),
        input_display,
        inputs: Vec::new(),
        effects: effects.unwrap_or_default(),
        effects_volume: effects_volume.unwrap_or(1.0),
        resolved_effects: Vec::new(),
    }
}

/// Saves the trim and volumes (the clip file is untouched). No trim is `null` start/end. Refused
/// while the clip uploads; a changed edit makes an interrupted upload start over with the new cut.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_edit(
    app: AppHandle,
    id: String,
    trim_start_ms: Option<u64>,
    trim_end_ms: Option<u64>,
    game_volume: f32,
    mic_volume: f32,
    voice_volume: Option<f32>,
    master_volume: Option<f32>,
    extra_volumes: Option<BTreeMap<u32, f32>>,
    blur_video: Option<bool>,
    removed_ranges: Option<Vec<crate::library::CutRange>>,
    zoom_ranges: Option<Vec<crate::library::ZoomRange>>,
    blur_ranges: Option<Vec<crate::library::BlurRange>>,
    subtitles: Option<Vec<crate::library::SubtitleRange>>,
    audio_ranges: Option<Vec<crate::library::AudioRange>>,
    input_display: Option<crate::library::InputDisplay>,
    effects: Option<Vec<crate::library::EffectAt>>,
    effects_volume: Option<f32>,
    thumbnail_ms: Option<u64>,
) -> Result<()> {
    let edit = edit_from(trim_start_ms, trim_end_ms, game_volume, mic_volume, voice_volume, master_volume, extra_volumes, blur_video, removed_ranges, zoom_ranges, blur_ranges, subtitles, audio_ranges, input_display, effects, effects_volume);
    // The editor saves by itself after each change: waiting for the library or the disk on the
    // main thread would freeze the window mid-edit. The window keeps saves in order (`editSaves`).
    off_main(move || store_edit(app, &id, edit, thumbnail_ms)).await?
}

fn store_edit(app: AppHandle, id: &str, edit: export::Edit, thumbnail_ms: Option<u64>) -> Result<()> {
    let state = app.state::<AppState>();
    let cache_dir = cache_dir(&app)?;
    let clip = {
        let library = lock(&state.library);
        editor::save_edit(&library, &app.state::<Uploads>(), &cache_dir, id, edit)?;
        // Editor tools used count for achievements.
        crate::activity::changed(&app);
        let clip = library.get(id)?;
        if clip.thumbnail_ms == thumbnail_ms {
            return Ok(());
        }
        library.set_thumbnail(id, thumbnail_ms)?;
        library.get(id)?
    };
    // The library's thumbnail follows (unless a picture is the thumbnail); ffmpeg runs off the UI thread.
    let (thumb, image, tools) = {
        let library = lock(&state.library);
        (library.thumb_path(id), library.thumb_image_path(id), state.tools.clone())
    };
    if let Some(tools) = tools {
        // Saves can follow each other faster than ffmpeg: only the newest redraw is kept.
        let (app, redraw) = (app.clone(), THUMBNAIL_REDRAWS.begin(id));
        std::thread::spawn(move || {
            let at = clip.thumbnail_ms.unwrap_or_else(|| crate::recorder::thumbnail_at_ms(clip.duration_ms));
            let wanted = || if image.is_file() { None } else { THUMBNAIL_REDRAWS.latest(&clip.id, redraw) };
            match crate::ffmpeg::thumbnail_if(&tools, &clip.path, &thumb, at, wanted) {
                // A newer redraw replaces it.
                Ok(false) => return,
                Ok(true) => {}
                Err(e) => crate::elog!("klipt: can't redo the thumbnail of {}: {e}", clip.path.display()),
            }
            emit(&app, events::THUMBNAIL_CHANGED, serde_json::json!({ "id": clip.id }));
        });
    }
    Ok(())
}

/// Tells the window clip `id`'s thumbnail file was made again.
pub(crate) fn thumbnail_changed(app: &AppHandle, id: &str) {
    emit(app, events::THUMBNAIL_CHANGED, serde_json::json!({ "id": id }));
}

/// The latest thumbnail redraw asked for, per clip: a redraw that finishes after a newer one was
/// asked for doesn't replace the thumbnail. Redraws are numbered across all clips, so a number
/// is never reused.
struct ThumbnailRedraws(Mutex<Redraws>);

#[derive(Default)]
struct Redraws {
    next: u64,
    /// The newest redraw asked for, by clip id (removed once it has replaced the thumbnail).
    latest: BTreeMap<String, u64>,
}

impl ThumbnailRedraws {
    const fn new() -> Self {
        Self(Mutex::new(Redraws { next: 0, latest: BTreeMap::new() }))
    }

    /// A redraw of `id`'s thumbnail starts: from now on, the newest one.
    fn begin(&self, id: &str) -> u64 {
        let mut redraws = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        redraws.next += 1;
        let redraw = redraws.next;
        redraws.latest.insert(id.to_string(), redraw);
        redraw
    }

    /// While `redraw` is still the newest asked for `id`: a guard to hold while it replaces the
    /// thumbnail (no newer redraw can start meanwhile). Dropping it ends the redraw.
    fn latest<'a>(&'a self, id: &'a str, redraw: u64) -> Option<LatestRedraw<'a>> {
        let redraws = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        // Not `then_some`: a guard made and dropped would end the newest redraw.
        if redraws.latest.get(id) == Some(&redraw) {
            Some(LatestRedraw { redraws, id })
        } else {
            None
        }
    }
}

/// The newest redraw of a clip's thumbnail, replacing it; older redraws are dropped from now on.
struct LatestRedraw<'a> {
    redraws: MutexGuard<'a, Redraws>,
    id: &'a str,
}

impl Drop for LatestRedraw<'_> {
    fn drop(&mut self) {
        self.redraws.latest.remove(self.id);
    }
}

static THUMBNAIL_REDRAWS: ThumbnailRedraws = ThumbnailRedraws::new();

#[derive(Clone, Serialize)]
struct ExportProgressEvent<'a> {
    id: &'a str,
    progress: f32,
}

/// The picture quality the user picked for an exported copy (the sound is the same in all).
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportQuality {
    Original,
    High,
    Normal,
    Low,
}

/// Exports the clip with the editor's current (possibly unsaved) edit and writes it to
/// `dest_path`. Reports `export-progress`; returns when the file is written. Refused while the
/// clip uploads.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_copy(
    app: AppHandle,
    id: String,
    dest_path: PathBuf,
    trim_start_ms: Option<u64>,
    trim_end_ms: Option<u64>,
    game_volume: f32,
    mic_volume: f32,
    voice_volume: Option<f32>,
    master_volume: Option<f32>,
    extra_volumes: Option<BTreeMap<u32, f32>>,
    blur_video: Option<bool>,
    removed_ranges: Option<Vec<crate::library::CutRange>>,
    zoom_ranges: Option<Vec<crate::library::ZoomRange>>,
    blur_ranges: Option<Vec<crate::library::BlurRange>>,
    subtitles: Option<Vec<crate::library::SubtitleRange>>,
    audio_ranges: Option<Vec<crate::library::AudioRange>>,
    input_display: Option<crate::library::InputDisplay>,
    effects: Option<Vec<crate::library::EffectAt>>,
    effects_volume: Option<f32>,
    quality: Option<ExportQuality>,
) -> Result<()> {
    let quality = match quality.unwrap_or(ExportQuality::Original) {
        // The picture as it is: copied when the edit allows, else encoded keeping all the detail.
        ExportQuality::Original => export::Quality::High,
        ExportQuality::High => export::Quality::Smaller(export::Preset::High),
        ExportQuality::Normal => export::Quality::Smaller(export::Preset::Normal),
        ExportQuality::Low => export::Quality::Smaller(export::Preset::Low),
    };
    let (clip, tools) = {
        let state = app.state::<AppState>();
        let clip = lock(&state.library).get(&id)?;
        (clip, state.tools.clone())
    };
    if !clip.path.is_file() {
        return Err(AppError::FileMissing);
    }
    if editor::same_file(&dest_path, &clip.path) {
        return Err(AppError::OverwriteOriginal);
    }
    crate::move_clips::check_not_moving()?;
    let tools = tools.ok_or(AppError::ToolsMissing)?;
    let cache_dir = cache_dir(&app)?;
    let dest_name = dest_path.file_name().map_or_else(|| dest_path.to_string_lossy().into_owned(), |n| n.to_string_lossy().into_owned());
    let guard = app.state::<Uploads>().try_begin(&id).map_err(|_| AppError::ClipBusy)?;
    let edit = edit_from(trim_start_ms, trim_end_ms, game_volume, mic_volume, voice_volume, master_volume, extra_volumes, blur_video, removed_ranges, zoom_ranges, blur_ranges, subtitles, audio_ranges, input_display, effects, effects_volume);
    let trim = crate::library::Trim { start_ms: edit.trim_start_ms, end_ms: edit.trim_end_ms };
    crate::library::validate_cuts(trim, &edit.removed, clip.duration_ms)?;
    crate::library::validate_zooms(&edit.zooms, clip.duration_ms)?;
    crate::library::validate_blurs(&edit.blurs, clip.duration_ms)?;
    crate::library::validate_subtitles(&edit.subtitles, clip.duration_ms)?;
    crate::library::validate_audio_ranges(&edit.audio, clip.duration_ms)?;
    crate::effects::validate(&edit.effects, clip.duration_ms)?;
    let edit = edit.with_inputs(&lock(&app.state::<AppState>().library).inputs_path(&id)).with_effects(&app.state::<AppState>().data_dir);
    let worker_app = app.clone();
    let job = crate::jobs::Job::start(&app, crate::jobs::JobKind::Export, &clip.title, Some(&id));
    job.step(&crate::i18n::t("job.exporting"), 0.0, 1.0, true);
    let reporter = job.reporter();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let staged = export::export(&tools, &clip.path, &cache_dir, &editor::copy_export_id(&id), &edit, export::Tracks::of(&clip), quality, None, |p| {
            reporter.progress(f64::from(p));
            emit(&worker_app, events::EXPORT_PROGRESS, ExportProgressEvent { id: &id, progress: p });
        })?;
        editor::move_file(&staged, &dest_path)
    })
    .await
    .map_err(|e| AppError::Internal(format!("export task failed: {e}")))
    .and_then(|r| r);
    drop(guard);
    match &result {
        Ok(()) => job.done(Some(crate::i18n::tf("job.savedAs", &[("name", &dest_name)]))),
        Err(e) => {
            crate::elog!("klipt: export copy failed: {e}");
            job.failed(e.user_message());
        }
    }
    result
}

/// Makes a GIF of the editor's current (possibly unsaved) edit of clip `id`, without sound, and
/// uploads it as one of your GIFs titled `title`. Reports `export-progress`; returns the server's
/// answer (its `url` is the link to paste). Refused when the kept part is over 10 s.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn make_gif(
    app: AppHandle,
    id: String,
    title: String,
    trim_start_ms: Option<u64>,
    trim_end_ms: Option<u64>,
    game_volume: f32,
    mic_volume: f32,
    voice_volume: Option<f32>,
    master_volume: Option<f32>,
    extra_volumes: Option<BTreeMap<u32, f32>>,
    blur_video: Option<bool>,
    removed_ranges: Option<Vec<crate::library::CutRange>>,
    zoom_ranges: Option<Vec<crate::library::ZoomRange>>,
    blur_ranges: Option<Vec<crate::library::BlurRange>>,
    subtitles: Option<Vec<crate::library::SubtitleRange>>,
    audio_ranges: Option<Vec<crate::library::AudioRange>>,
    input_display: Option<crate::library::InputDisplay>,
    effects: Option<Vec<crate::library::EffectAt>>,
    effects_volume: Option<f32>,
) -> Result<serde_json::Value> {
    let title: String = title.trim().chars().take(200).collect();
    let (clip, tools) = {
        let state = app.state::<AppState>();
        let clip = lock(&state.library).get(&id)?;
        (clip, state.tools.clone())
    };
    if !clip.path.is_file() {
        return Err(AppError::FileMissing);
    }
    // Logged in before the encode, so it isn't wasted.
    crate::server_clips::login(&app, Duration::from_secs(1))?;
    crate::move_clips::check_not_moving()?;
    let tools = tools.ok_or(AppError::ToolsMissing)?;
    let cache_dir = cache_dir(&app)?;
    let edit = edit_from(trim_start_ms, trim_end_ms, game_volume, mic_volume, voice_volume, master_volume, extra_volumes, blur_video, removed_ranges, zoom_ranges, blur_ranges, subtitles, audio_ranges, input_display, effects, effects_volume);
    let trim = crate::library::Trim { start_ms: edit.trim_start_ms, end_ms: edit.trim_end_ms };
    crate::library::validate_cuts(trim, &edit.removed, clip.duration_ms)?;
    crate::library::validate_zooms(&edit.zooms, clip.duration_ms)?;
    crate::library::validate_blurs(&edit.blurs, clip.duration_ms)?;
    crate::library::validate_subtitles(&edit.subtitles, clip.duration_ms)?;
    crate::effects::validate(&edit.effects, clip.duration_ms)?;
    let edit = edit.with_inputs(&lock(&app.state::<AppState>().library).inputs_path(&id)).with_effects(&app.state::<AppState>().data_dir);
    // Time effects insert counts too.
    let kept_ms: u64 = export::kept_ranges(&edit, clip.duration_ms).iter().map(|(s, e)| e - s).sum::<u64>() + export::inserted_ms(&edit);
    if kept_ms > crate::gif::MAX_GIF_MS {
        return Err(AppError::Refused(crate::i18n::t("gif.tooLong")));
    }
    let guard = app.state::<Uploads>().try_begin(&id).map_err(|_| AppError::ClipBusy)?;
    let job_title = if title.is_empty() { clip.title.clone() } else { title.clone() };
    let job = crate::jobs::Job::start(&app, crate::jobs::JobKind::Export, &job_title, Some(&id));
    job.step(&crate::i18n::t("job.makingGif"), 0.0, 0.9, true);
    let reporter = job.reporter();
    let worker_app = app.clone();
    let gif_path = cache_dir.join("exports").join(format!("{id}-gif.gif"));
    let worker_gif = gif_path.clone();
    let made = tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let report = |p: f32| {
            reporter.progress(f64::from(p));
            emit(&worker_app, events::EXPORT_PROGRESS, ExportProgressEvent { id: &id, progress: p * 0.9 });
        };
        // The edit as a small video first (sound left out later), then that video as a GIF.
        let video = export::export(&tools, &clip.path, &cache_dir, &format!("{id}-gif"), &edit, export::Tracks::of(&clip), export::Quality::Smaller(export::Preset::Low), None, |p| report(p * 0.4))?;
        let result = crate::gif::encode(&tools, &video, &worker_gif, kept_ms, |p| report(0.4 + p * 0.6));
        let _ = std::fs::remove_file(&video);
        result.map(|_| ())
    })
    .await
    .map_err(|e| AppError::Internal(format!("GIF task failed: {e}")))
    .and_then(|r| r);
    drop(guard);
    let result = match made {
        Ok(()) => {
            job.step(&crate::i18n::t("job.uploading"), 0.9, 1.0, false);
            crate::gif::upload(&app, &gif_path, &job_title).await
        }
        Err(e) => Err(e),
    };
    let _ = std::fs::remove_file(&gif_path);
    match &result {
        Ok(_) => job.done(None),
        Err(e) => {
            crate::elog!("klipt: making a GIF failed: {e}");
            job.failed(e.user_message());
        }
    }
    result
}

/// "New clip from this part": the editor's current trim of clip `id` (with its cuts, zooms,
/// subtitles and volumes, saved or not) becomes a new clip titled `title` in the clips folder.
/// The source clip and its file stay as they are. The new clip arrives as `clip-imported` too,
/// so My clips shows it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn make_part_clip(
    app: AppHandle,
    id: String,
    title: String,
    trim_start_ms: Option<u64>,
    trim_end_ms: Option<u64>,
    game_volume: f32,
    mic_volume: f32,
    voice_volume: Option<f32>,
    master_volume: Option<f32>,
    extra_volumes: Option<BTreeMap<u32, f32>>,
    blur_video: Option<bool>,
    removed_ranges: Option<Vec<crate::library::CutRange>>,
    zoom_ranges: Option<Vec<crate::library::ZoomRange>>,
    blur_ranges: Option<Vec<crate::library::BlurRange>>,
    subtitles: Option<Vec<crate::library::SubtitleRange>>,
    audio_ranges: Option<Vec<crate::library::AudioRange>>,
    input_display: Option<crate::library::InputDisplay>,
    effects: Option<Vec<crate::library::EffectAt>>,
    effects_volume: Option<f32>,
    thumbnail_ms: Option<u64>,
) -> Result<ClipView> {
    let title = clean_title(&title)?;
    crate::move_clips::check_not_moving()?;
    let (clip, tools, dir) = {
        let state = app.state::<AppState>();
        let clip = lock(&state.library).get(&id)?;
        let dir = lock(&state.settings).output_dir.clone();
        (clip, state.tools.clone(), dir)
    };
    if !clip.path.is_file() {
        return Err(AppError::FileMissing);
    }
    let tools = tools.ok_or(AppError::ToolsMissing)?;
    let edit = edit_from(trim_start_ms, trim_end_ms, game_volume, mic_volume, voice_volume, master_volume, extra_volumes, blur_video, removed_ranges, zoom_ranges, blur_ranges, subtitles, audio_ranges, input_display, effects, effects_volume);
    let trim = crate::library::Trim { start_ms: edit.trim_start_ms, end_ms: edit.trim_end_ms };
    crate::library::validate_cuts(trim, &edit.removed, clip.duration_ms)?;
    let worker_app = app.clone();
    let view = off_main(move || {
        let state = worker_app.state::<AppState>();
        crate::parts::make_part(&tools, &state.library, &clip, &edit, thumbnail_ms, &title, &dir)
    })
    .await?
    .inspect_err(|e| crate::elog!("klipt: new clip from a part failed: {e}"))?;
    emit(&app, crate::import::events::CLIP_IMPORTED, &view);
    crate::activity::changed(&app);
    Ok(view)
}

/// "Combine": clips `ids` (in this order, each with its saved edit) are joined into one new clip
/// titled `title` in the clips folder; the clips themselves stay as they are. Reports
/// `combine-progress` (0..=1); the new clip also arrives as `clip-imported`, so My clips shows it.
#[tauri::command]
pub async fn combine_clips(app: AppHandle, ids: Vec<String>, title: String) -> Result<ClipView> {
    let title = clean_title(&title)?;
    crate::move_clips::check_not_moving()?;
    let (clips, tools, dir) = {
        let state = app.state::<AppState>();
        let library = lock(&state.library);
        let clips = ids.iter().map(|id| library.get(id)).collect::<Result<Vec<_>>>()?;
        let dir = lock(&state.settings).output_dir.clone();
        (clips, state.tools.clone(), dir)
    };
    let tools = tools.ok_or(AppError::ToolsMissing)?;
    let cache_dir = cache_dir(&app)?;
    let worker_app = app.clone();
    let job = crate::jobs::Job::start(&app, crate::jobs::JobKind::Combine, &title, None);
    job.step(&crate::i18n::t("job.combining"), 0.0, 1.0, true);
    let reporter = job.reporter();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let state = worker_app.state::<AppState>();
        crate::combine::combine(&tools, &state.library, &clips, &title, &dir, &cache_dir, |p| {
            reporter.progress(f64::from(p));
            emit(&worker_app, events::COMBINE_PROGRESS, p);
        })
    })
    .await
    .map_err(|e| AppError::Internal(format!("combine task failed: {e}")))
    .and_then(|r| r);
    let view = match result {
        Ok(view) => {
            job.done(None);
            view
        }
        Err(e) => {
            crate::elog!("klipt: combining clips failed: {e}");
            job.failed(e.user_message());
            return Err(e);
        }
    };
    emit(&app, crate::import::events::CLIP_IMPORTED, &view);
    crate::activity::changed(&app);
    Ok(view)
}

#[cfg(test)]
mod tests {
    #[test]
    fn is_server_media_only_accepts_media_on_the_saved_server() {
        let server = "https://klipt.example";
        assert!(super::is_server_media(server, "https://klipt.example/media/abc.v1.mp4"));
        assert!(super::is_server_media("https://klipt.example/", "https://klipt.example/media/abc.mp4?v=2"));
        assert!(!super::is_server_media(server, "https://other.example/media/abc.mp4"));
        assert!(!super::is_server_media(server, "http://klipt.example/media/abc.mp4"));
        assert!(!super::is_server_media(server, "https://klipt.example:8443/media/abc.mp4"));
        assert!(!super::is_server_media(server, "https://klipt.example/api/me"));
        assert!(!super::is_server_media(server, "not a url"));
    }

    use super::*;

    #[test]
    fn a_copied_export_is_estimated_from_the_kept_share_of_the_file() {
        assert_eq!(copy_estimate(6_000, 30_000, 60_000), 3_000);
        assert_eq!(copy_estimate(6_000, 90_000, 60_000), 6_000);
        assert_eq!(copy_estimate(6_000, 0, 0), 0);
    }

    #[test]
    fn an_export_over_the_limit_is_too_big() {
        assert!(too_big(100, Some(100), 1.0).is_none());
        assert!(too_big(100, None, 1.0).is_none());
        let size = |e: Option<AppError>| match e {
            Some(AppError::TooBig { size, limit }) => (size, limit),
            other => panic!("{other:?}"),
        };
        assert_eq!(size(too_big(101, Some(100), 1.0)), (Some(101), Some(100)));
        // Stopped a quarter of the way: on course for four times that.
        assert_eq!(size(too_big(101, Some(100), 0.25)), (Some(404), Some(100)));
    }
    use std::path::PathBuf;

    #[test]
    fn server_urls_are_normalized() {
        assert_eq!(normalize_server_url("  clips.example.com/ ").unwrap(), "https://clips.example.com");
        assert_eq!(normalize_server_url("http://localhost:3000").unwrap(), "http://localhost:3000");
        assert_eq!(normalize_server_url("https://example.com/klipt//").unwrap(), "https://example.com/klipt");
        assert_eq!(normalize_server_url("HTTPS://Clips.Example.com").unwrap(), "https://clips.example.com");
        assert_eq!(normalize_server_url("192.168.1.5:8080").unwrap(), "https://192.168.1.5:8080");
    }

    #[test]
    fn bad_server_urls_are_rejected() {
        for bad in ["", "   ", "ftp://example.com", "https://", "https://x.com/?a=1", "https://u:p@x.com", "http:// spaced"] {
            assert!(matches!(normalize_server_url(bad), Err(AppError::InvalidServerAddress)), "{bad:?}");
        }
    }

    #[test]
    fn origins_compare_scheme_host_and_port() {
        assert!(same_origin("https://a.com/api/uploads/x", "https://a.com"));
        assert!(same_origin("https://a.com:443/api/uploads/x", "https://a.com"));
        assert!(!same_origin("http://a.com/api/uploads/x", "https://a.com"));
        assert!(!same_origin("https://evil.com/api/uploads/x", "https://a.com"));
        assert!(!same_origin("https://a.com:8443/x", "https://a.com"));
        assert!(!same_origin("not a url", "https://a.com"));
    }

    #[test]
    fn resume_only_on_the_same_server() {
        let url = "https://a.com/api/uploads/abc";
        assert_eq!(resume_point(Some(url), Some(16), "https://a.com"), Some((url.to_string(), 16)));
        assert_eq!(resume_point(Some(url), None, "https://a.com"), Some((url.to_string(), 0)));
        assert_eq!(resume_point(Some(url), Some(16), "https://b.com"), None);
        assert_eq!(resume_point(None, Some(16), "https://a.com"), None);
    }

    #[test]
    fn login_errors_say_wrong_password_not_session_expired() {
        let e = login_error(ApiError::Unauthorized);
        assert!(matches!(e, AppError::WrongCredentials));
        assert_eq!(e.user_message(), "Wrong username or password.");
        assert!(matches!(
            login_error(ApiError::Server { status: 400, code: "invalid_request".into() }),
            AppError::WrongCredentials
        ));
        assert!(matches!(login_error(ApiError::Network("down".into())), AppError::Network(_)));
        assert!(matches!(login_error(ApiError::Server { status: 500, code: "x".into() }), AppError::ServerError(_)));
    }

    #[test]
    fn titles_are_trimmed_and_limited() {
        assert_eq!(clean_title("  Nice shot ").unwrap(), "Nice shot");
        assert!(matches!(clean_title("   "), Err(AppError::InvalidTitle)));
        assert!(clean_title(&"é".repeat(100)).is_ok());
        assert!(matches!(clean_title(&"é".repeat(101)), Err(AppError::InvalidTitle)));
    }

    #[test]
    fn a_clip_uploads_once_at_a_time() {
        let uploads = Uploads::default();
        let guard = uploads.try_begin("a").unwrap();
        assert!(uploads.is_active("a"));
        let again = uploads.try_begin("a");
        assert!(matches!(again, Err(AppError::AlreadyUploading)));
        assert_eq!(again.err().unwrap().user_message(), "This clip is already uploading.");
        let other = uploads.try_begin("b").unwrap();
        drop(guard);
        assert!(!uploads.is_active("a"));
        assert!(uploads.try_begin("a").is_ok(), "free again after the first upload ends");
        drop(other);
    }

    fn clip(game: Option<&str>, steam: Option<u32>, exe: Option<&str>) -> Clip {
        Clip {
            id: "c".into(),
            path: PathBuf::from("/x.mp4"),
            created_at: 0,
            duration_ms: 1000,
            width: 1920,
            height: 1080,
            has_mic: false,
            game_name: game.map(String::from),
            steam_app_id: steam,
            exe: exe.map(String::from),
            title: "t".into(),
            trim_start_ms: None,
            trim_end_ms: None,
            game_volume: 1.0,
            mic_volume: 1.0,
            server_clip_id: None,
            share_url: None,
            visibility: None,
            upload_id: None,
            upload_offset: None,
            favorite: false,
            thumbnail_ms: None,
            has_voice: false,
            voice_volume: 1.0,
            master_volume: 1.0,
            kind: crate::library::ClipKind::Clip,
            is_recording: false,
            extra_volumes: Default::default(),
            blur_video: false,
            removed_ranges: Vec::new(),
            zoom_ranges: Vec::new(),
            blur_ranges: Vec::new(),
            input_display: None,
            subtitles: Vec::new(),
            audio_ranges: Vec::new(),
            labels: Vec::new(),
            effects: Vec::new(),
            effects_volume: 1.0,
        }
    }

    #[test]
    fn only_the_newest_thumbnail_redraw_replaces_the_thumbnail() {
        let redraws = ThumbnailRedraws::new();
        let older = redraws.begin("a");
        let newer = redraws.begin("a");
        let other = redraws.begin("b");
        assert!(redraws.latest("a", older).is_none(), "an older redraw finishing last is dropped");
        assert!(redraws.latest("a", newer).is_some());
        assert!(redraws.latest("b", other).is_some(), "each clip on its own");
        // Once the newest has replaced the thumbnail, the older still can't, and a redraw asked
        // for later is the newest again.
        assert!(redraws.latest("a", older).is_none());
        let later = redraws.begin("a");
        assert!(redraws.latest("a", older).is_none());
        assert!(redraws.latest("a", later).is_some());
    }

    #[test]
    fn upload_thumbnail_is_relative_to_the_cut_and_inside_it() {
        let mut c = clip(None, None, None);
        c.duration_ms = 30_000;
        assert_eq!(upload_thumbnail_ms(&c), None);
        c.thumbnail_ms = Some(5_000);
        assert_eq!(upload_thumbnail_ms(&c), Some(5_000));
        c.trim_start_ms = Some(4_000);
        c.trim_end_ms = Some(10_000);
        assert_eq!(upload_thumbnail_ms(&c), Some(1_000));
        c.thumbnail_ms = Some(2_000);
        assert_eq!(upload_thumbnail_ms(&c), Some(0), "before the cut: its first frame");
        c.thumbnail_ms = Some(20_000);
        assert_eq!(upload_thumbnail_ms(&c), Some(5_999), "after the cut: its last frame");
    }

    #[test]
    fn thumbnail_time_skips_removed_parts() {
        let mut c = clip(None, None, None);
        c.duration_ms = 10_000;
        (c.trim_start_ms, c.trim_end_ms) = (Some(1_000), Some(9_000));
        c.removed_ranges = vec![crate::library::CutRange { start_ms: 2_000, end_ms: 4_000 }];
        c.thumbnail_ms = Some(5_000);
        assert_eq!(upload_thumbnail_ms(&c), Some(2_000));
        c.thumbnail_ms = Some(3_000);
        assert_eq!(upload_thumbnail_ms(&c), Some(1_000), "inside a removed part: the next kept frame");
        c.thumbnail_ms = Some(20_000);
        assert_eq!(upload_thumbnail_ms(&c), Some(5_999), "after the cut: its last frame");
    }

    #[test]
    fn tagging_picks_a_known_steam_id_or_keeps_the_detected_one() {
        let games = [GameCount { name: "Active Matter".into(), steam_app_id: Some(2887580), count: 3 }];
        assert_eq!(steam_app_id_for(&games, &clip(None, None, None), Some("Active Matter")), Some(2887580));
        assert_eq!(steam_app_id_for(&games, &clip(None, Some(42), None), Some("Other")), Some(42));
        assert_eq!(steam_app_id_for(&games, &clip(Some("Old"), Some(42), None), Some("Other")), None);
        assert_eq!(steam_app_id_for(&games, &clip(None, Some(42), None), None), None);
    }

    #[test]
    fn mappings_are_saved_only_for_unknown_non_steam_clips_with_an_exe() {
        assert!(should_save_mapping(&clip(None, None, Some("game.exe")), Some("Game")));
        assert!(!should_save_mapping(&clip(None, None, Some("game.exe")), None));
        assert!(!should_save_mapping(&clip(Some("Known"), None, Some("game.exe")), Some("Game")));
        assert!(!should_save_mapping(&clip(None, None, None), Some("Game")));
        assert!(!should_save_mapping(&clip(None, Some(1), Some("wine64-preloader")), Some("Game")));
    }

    #[test]
    fn saved_settings_are_validated_and_the_hotkey_normalized() {
        let ok = checked_settings(Settings { hotkey: "shift+ctrl+s".into(), ..Settings::default() }).unwrap();
        assert_eq!(ok.hotkey, "Ctrl+Shift+S");
        let fields = |e: AppError| match e {
            AppError::InvalidSettings(fields) => fields.into_iter().map(|f| f.field).collect::<Vec<_>>(),
            e => panic!("{e:?}"),
        };
        let bad_key = checked_settings(Settings { hotkey: "Alt+Nope".into(), ..Settings::default() }).unwrap_err();
        assert_eq!(fields(bad_key), ["hotkey"]);
        let both = checked_settings(Settings { fps: 45, hotkey: "".into(), ..Settings::default() }).unwrap_err();
        assert_eq!(fields(both), ["fps", "hotkey"], "an empty hotkey is reported once");
    }

    #[test]
    fn default_server_uses_env_override() {
        // One test, so nothing else changes KLIPT_SERVER meanwhile.
        std::env::remove_var("KLIPT_SERVER");
        assert_eq!(default_server(), "https://klipt.adamko.tech");
        std::env::set_var("KLIPT_SERVER", "http://localhost:3000/");
        assert_eq!(default_server(), "http://localhost:3000");
        std::env::set_var("KLIPT_SERVER", "  ");
        assert_eq!(default_server(), "https://klipt.adamko.tech");
        std::env::remove_var("KLIPT_SERVER");
    }

    #[test]
    fn signup_url_only_for_web_servers() {
        assert_eq!(signup_url("https://klipt.adamko.tech").unwrap(), "https://klipt.adamko.tech/signup");
        assert_eq!(signup_url("http://localhost:3000").unwrap(), "http://localhost:3000/signup");
        assert!(signup_url("file:///etc/passwd").is_err());
        assert!(signup_url("http://example.com").is_err());
    }

    #[test]
    fn account_profile_visibility_defaults_to_friends() {
        let saved: Auth = serde_json::from_str(r#"{"serverUrl":"https://a.com","token":"t","username":"adam"}"#).unwrap();
        assert_eq!(Account::from_auth(&saved).profile_visibility, "friends");
        let public = Auth { profile_visibility: Some("public".into()), ..saved };
        assert_eq!(Account::from_auth(&public).profile_visibility, "public");
    }

    #[test]
    fn device_name_is_never_empty() {
        assert!(!device_name().trim().is_empty());
    }

    #[test]
    fn a_dead_token_clears_only_its_own_login() {
        let dir = tempfile::tempdir().unwrap();
        let login = |token: &str| Auth { server_url: "https://a.com".into(), token: token.into(), username: "adam".into(), display_name: None, is_admin: false, avatar_url: None, looks: None, profile_visibility: None, show_favorites: None };
        assert!(!clear_auth_if_current(dir.path(), "old").unwrap(), "nothing saved: nothing to clear");

        // The user already logged in again: an old upload's 401 leaves the new login alone.
        auth::save(dir.path(), &login("new")).unwrap();
        assert!(!clear_auth_if_current(dir.path(), "old").unwrap());
        assert_eq!(auth::load(dir.path()).unwrap().token, "new");

        // The current login's 401 forgets it.
        assert!(clear_auth_if_current(dir.path(), "new").unwrap());
        assert!(auth::load(dir.path()).is_none());
    }

    #[tokio::test]
    async fn check_server_accepts_a_klipt_health_endpoint() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/health"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "ok": true })))
            .mount(&server)
            .await;
        check_server_at(&server.uri()).await.unwrap();
    }

    #[tokio::test]
    async fn check_server_rejects_other_sites() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/health"))
            .respond_with(ResponseTemplate::new(200).set_body_string("<html>hi</html>"))
            .mount(&server)
            .await;
        assert!(matches!(check_server_at(&server.uri()).await, Err(AppError::ServerNotFound(_))));
        let empty = MockServer::start().await;
        assert!(matches!(check_server_at(&empty.uri()).await, Err(AppError::ServerNotFound(_))));
    }
}

// ---------------------------------------------------------------------------------------------
// Feed (everyone's uploaded clips, from the server)

const FEED_TIMEOUT: Duration = Duration::from_secs(20);

async fn server_get(app: &AppHandle, path: &str, query: Vec<(&str, String)>) -> Result<(serde_json::Value, ApiClient)> {
    let data_dir = app.state::<AppState>().data_dir.clone();
    let saved = auth::load(&data_dir).ok_or(AppError::Unauthorized)?;
    let client = ApiClient::with_timeout(&saved.server_url, FEED_TIMEOUT)?;
    match client.get_json(&saved.token, path, &query).await {
        Ok(value) => Ok((value, client)),
        Err(e) => {
            let e = AppError::from(e);
            if matches!(e, AppError::Unauthorized) {
                // The token is dead: forget it, or the next launch would look logged in again.
                if let Err(e) = clear_auth_if_current(&data_dir, &saved.token) {
                    crate::elog!("klipt: can't forget the expired login: {e}");
                }
            }
            Err(e)
        }
    }
}

/// Drops feed clips whose links or media aren't on the server itself. The page may load images
/// and video from any http(s) address (CSP), so a server can't point them elsewhere this way.
/// A hover preview (`previewUrl`, newer servers) elsewhere is dropped alone: the card keeps its picture.
pub(crate) fn keep_own_media(page: &mut serde_json::Value, client: &ApiClient) {
    if let Some(items) = page.get_mut("items").and_then(|v| v.as_array_mut()) {
        items.retain(|clip| {
            ["shareUrl", "videoUrl", "thumbnailUrl"]
                .iter()
                .all(|key| clip.get(key).and_then(|v| v.as_str()).is_some_and(|url| client.same_origin(url)))
        });
        for clip in items.iter_mut() {
            let foreign = clip.get("previewUrl").is_some_and(|v| !v.as_str().is_some_and(|url| client.same_origin(url)));
            if foreign {
                if let Some(obj) = clip.as_object_mut() {
                    obj.remove("previewUrl");
                }
            }
        }
    }
}

/// One page of the shared feed: the server's `ClipList`.
#[tauri::command]
pub async fn feed_clips(
    app: AppHandle,
    game: Option<String>,
    cursor: Option<String>,
    search: Option<String>,
    with_me: Option<bool>,
    kind: Option<String>,
    favorites: Option<bool>,
    username: Option<String>,
    sort: Option<String>,
) -> Result<serde_json::Value> {
    let mut query = scope_query(username)?;
    query.extend(sort.filter(|s| s == "old" || s == "views").map(|s| ("sort", s)));
    if favorites == Some(true) {
        query.push(("favorites", "1".to_string()));
    }
    query.extend(kind.filter(|k| k == "clip" || k == "screenshot").map(|k| ("kind", k)));
    if with_me == Some(true) {
        query.push(("with", "me".to_string()));
    }
    query.extend(game.filter(|g| !g.is_empty()).map(|g| ("game", g)));
    query.extend(search.map(|s| s.trim().chars().take(100).collect::<String>()).filter(|s| !s.is_empty()).map(|s| ("q", s)));
    query.extend(cursor.filter(|c| !c.is_empty()).map(|c| ("cursor", c)));
    let (mut page, client) = server_get(&app, "/api/clips", query).await?;
    keep_own_media(&mut page, &client);
    Ok(page)
}

/// The feed, or (with `username`) one person's profile.
fn scope_query(username: Option<String>) -> Result<Vec<(&'static str, String)>> {
    match username.filter(|u| !u.is_empty()) {
        None => Ok(vec![("scope", "feed".to_string())]),
        Some(name) => {
            let name = crate::friends::checked_username(&name)?.to_string();
            Ok(vec![("scope", "user".to_string()), ("username", name)])
        }
    }
}

/// The feed's (or, with `username`, that person's) games with clip counts: the server's `GameCount[]`.
#[tauri::command]
pub async fn feed_games(app: AppHandle, username: Option<String>) -> Result<serde_json::Value> {
    Ok(server_get(&app, "/api/games", scope_query(username)?).await?.0)
}

/// How much server storage your own clips use: the server's `MyStorage` (`{ clips, bytes }`).
#[tauri::command]
pub async fn my_storage(app: AppHandle) -> Result<serde_json::Value> {
    Ok(server_get(&app, "/api/me/storage", Vec::new()).await?.0)
}

/// The server's active users (`[{ username }]`), for tagging friends in a clip.
#[tauri::command]
pub async fn list_users(app: AppHandle) -> Result<serde_json::Value> {
    Ok(server_get(&app, "/api/users", Vec::new()).await?.0)
}

/// Opens the Klipt website in the browser: its home page, or `url` (e.g. a clip's share link),
/// which must be on the server. A full URL rather than a path, so a server at a subpath
/// (`https://example.com/klipt`) doesn't get its path twice.
#[tauri::command]
pub async fn open_website(app: AppHandle, url: Option<String>) -> Result<()> {
    off_main(move || {
        let saved = auth::load(&app.state::<AppState>().data_dir).ok_or(AppError::Unauthorized)?;
        let url = website_url(&saved.server_url, url)?;
        app.opener().open_url(url, None::<&str>).map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
    })
    .await?
}

fn website_url(server_url: &str, url: Option<String>) -> Result<String> {
    match url.filter(|u| !u.is_empty()) {
        None => Ok(server_url.to_string()),
        Some(url) => {
            let client = ApiClient::new(server_url).map_err(|_| AppError::InvalidServerAddress)?;
            if !client.same_origin(&url) {
                return Err(AppError::InvalidInput("that link isn't on your Klipt server".into()));
            }
            Ok(url)
        }
    }
}

#[cfg(test)]
mod feed_tests {
    use super::*;

    #[test]
    fn website_links_keep_a_subpath_once_and_stay_on_the_server() {
        let base = "https://example.com/klipt";
        assert_eq!(website_url(base, None).unwrap(), base);
        assert_eq!(
            website_url(base, Some("https://example.com/klipt/c/abc".into())).unwrap(),
            "https://example.com/klipt/c/abc"
        );
        assert!(website_url(base, Some("https://evil.example/c/abc".into())).is_err());
        assert!(website_url(base, Some("not a url".into())).is_err());
    }

    #[test]
    fn feed_clips_with_media_elsewhere_are_dropped() {
        let client = ApiClient::new("https://k.example").unwrap();
        let clip = |thumb: &str| {
            serde_json::json!({
                "shareUrl": "https://k.example/c/a",
                "videoUrl": "https://k.example/media/a.mp4",
                "thumbnailUrl": thumb,
            })
        };
        let mut page = serde_json::json!({
            "items": [clip("https://k.example/media/a.jpg"), clip("https://tracker.example/pixel.gif")],
            "nextCursor": null,
        });
        keep_own_media(&mut page, &client);
        let items = page["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["thumbnailUrl"], "https://k.example/media/a.jpg");
    }

    #[test]
    fn a_hover_preview_elsewhere_is_dropped_but_the_clip_stays() {
        let client = ApiClient::new("https://k.example").unwrap();
        let clip = |preview: serde_json::Value| {
            serde_json::json!({
                "shareUrl": "https://k.example/c/a",
                "videoUrl": "https://k.example/media/a.mp4",
                "thumbnailUrl": "https://k.example/media/a.jpg",
                "previewUrl": preview,
            })
        };
        let mut page = serde_json::json!({
            "items": [
                clip("https://k.example/media/a.embed.mp4".into()),
                clip("https://tracker.example/a.mp4".into()),
                clip(serde_json::Value::Null),
            ],
            "nextCursor": null,
        });
        keep_own_media(&mut page, &client);
        let items = page["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["previewUrl"], "https://k.example/media/a.embed.mp4");
        assert!(items[1].get("previewUrl").is_none());
        assert!(items[2].get("previewUrl").is_none());
    }
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    #[test]
    fn a_clips_folder_must_be_writable() {
        let dir = tempfile::tempdir().unwrap();
        let fresh = dir.path().join("new").join("Klipt");
        check_writable_dir(&fresh).unwrap();
        assert!(fresh.is_dir(), "created");
        assert_eq!(std::fs::read_dir(&fresh).unwrap().count(), 0, "the probe file is gone");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let locked = dir.path().join("locked");
            std::fs::create_dir(&locked).unwrap();
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();
            let result = check_writable_dir(&locked);
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(result.is_err(), "read-only folder accepted");
        }
    }
}
