//! Your uploads on the server, for My clips: list them, rename, change visibility, delete, and
//! download one back into the local library. Clips are the server's `Clip` JSON, passed through.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::{clean_title, clear_auth_if_current, keep_own_media};
use crate::errors::{AppError, Result};
use crate::library::{ClipView, NewClip, ServerFields};
use crate::state::AppState;
use crate::turns::Turns;
use crate::upload::api::ApiClient;
use crate::upload::auth::{self, Auth};
use crate::upload::Visibility;

/// Listing your uploads changed clips on this PC (an edit or delete made elsewhere): My clips
/// reloads them. Only then: reloading a thousand clips after every listing made it lag.
pub const LOCAL_CLIPS_SYNCED: &str = "local-clips-synced";

const LIST_TIMEOUT: Duration = Duration::from_secs(20);
/// A video can be large and the connection slow.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const PAGE_SIZE: &str = "60";
/// 60 × 50 = 3000 uploads: far more than a friend group makes, and a bound if a cursor loops.
const MAX_PAGES: usize = 50;

/// The saved login and a client for its server, or `Unauthorized`.
pub(crate) fn login(app: &AppHandle, timeout: Duration) -> Result<(Auth, ApiClient, PathBuf)> {
    let data_dir = app.state::<AppState>().data_dir.clone();
    let saved = auth::load(&data_dir).ok_or(AppError::Unauthorized)?;
    let client = ApiClient::with_timeout(&saved.server_url, timeout)?;
    Ok((saved, client, data_dir))
}

/// Converts a server error; a dead token is forgotten so the app asks to log in again.
pub(crate) fn failed(data_dir: &Path, saved: &Auth, e: crate::upload::ApiError) -> AppError {
    let e = AppError::from(e);
    if matches!(e, AppError::Unauthorized) {
        if let Err(e) = clear_auth_if_current(data_dir, &saved.token) {
            crate::elog!("klipt: can't forget the expired login: {e}");
        }
    }
    e
}

/// Server clip ids are 12 URL-safe characters; anything else never reaches a URL path.
pub(crate) fn checked_id(id: &str) -> Result<&str> {
    let ok = id.len() == 12 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then_some(id).ok_or_else(|| AppError::InvalidInput("not a server clip id".into()))
}

/// All your uploads, newest first; None when you aren't logged in.
#[tauri::command]
pub async fn my_uploads(app: AppHandle) -> Result<Option<Vec<Value>>> {
    let (saved, client, data_dir) = match login(&app, LIST_TIMEOUT) {
        Ok(found) => found,
        Err(AppError::Unauthorized) => return Ok(None),
        Err(e) => return Err(e),
    };
    let changes_before = library_changes(&app);
    PUSHES.now(push_pending_with(&app, &client, &saved)).await;
    let mut items = Vec::new();
    let mut cursor: Option<String> = None;
    let mut complete = false;
    for _ in 0..MAX_PAGES {
        let mut query = vec![("scope", "mine".to_string()), ("limit", PAGE_SIZE.to_string())];
        query.extend(cursor.take().map(|c| ("cursor", c)));
        let mut page =
            client.get_json(&saved.token, "/api/clips", &query).await.map_err(|e| failed(&data_dir, &saved, e))?;
        keep_own_media(&mut page, &client);
        if let Some(list) = page.get_mut("items").and_then(Value::as_array_mut) {
            items.append(list);
        }
        cursor = page.get("nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(String::from);
        if cursor.is_none() {
            complete = true;
            break;
        }
    }
    apply_uploads(&app, &items);
    if complete {
        let confirmed = forget_deleted_uploads(&app, &client, &saved, &items).await;
        *crate::commands::lock(&app.state::<AppState>().confirmed_uploads) = confirmed;
    }
    // Also counts other writes meanwhile (a clip saved): a reload too many is harmless.
    if library_changes(&app) != changes_before {
        if let Err(e) = app.emit(LOCAL_CLIPS_SYNCED, ()) {
            crate::elog!("klipt: can't announce synced clips: {e}");
        }
    }
    Ok(Some(items))
}

fn library_changes(app: &AppHandle) -> u64 {
    crate::commands::lock(&app.state::<AppState>().library).total_changes()
}

/// Local clips whose server copy was deleted elsewhere (another PC, the website) count as not
/// uploaded again. `uploads` is the full list; a linked id missing from it is checked on its own,
/// so a clip whose upload finished after the list was fetched keeps its link, and only a 404
/// unlinks. Best effort: errors only mean the link is checked again next time.
///
/// Returns the ids the server confirmed exist: the listed ones plus the linked ones it found.
async fn forget_deleted_uploads(
    app: &AppHandle,
    client: &ApiClient,
    saved: &Auth,
    uploads: &[Value],
) -> std::collections::HashSet<String> {
    let listed: std::collections::HashSet<&str> =
        uploads.iter().filter_map(|u| u.get("id").and_then(Value::as_str)).collect();
    let mut confirmed: std::collections::HashSet<String> = listed.iter().map(|id| id.to_string()).collect();
    let linked = match crate::commands::lock(&app.state::<AppState>().library).server_clip_ids() {
        Ok(ids) => ids,
        Err(e) => {
            crate::elog!("klipt: can't read uploaded clips: {e}");
            return confirmed;
        }
    };
    for id in linked.iter().filter(|id| !listed.contains(id.as_str())) {
        let Ok(id) = checked_id(id) else { continue };
        match client.get_json(&saved.token, &format!("/api/clips/{id}"), &[]).await {
            Err(crate::upload::ApiError::Server { status: 404, .. }) => {
                if let Err(e) = crate::commands::lock(&app.state::<AppState>().library).unlink_server_clip(id) {
                    crate::elog!("klipt: can't unlink deleted upload {id}: {e}");
                }
            }
            Ok(_) => {
                confirmed.insert(id.to_string());
            }
            Err(e) => crate::elog!("klipt: can't check upload {id}: {e}"),
        }
    }
    confirmed
}

/// Renames the server copy and/or changes who can see it. Returns the updated clip.
#[tauri::command]
pub async fn update_upload(
    app: AppHandle,
    id: String,
    title: Option<String>,
    visibility: Option<Visibility>,
) -> Result<Value> {
    let id = checked_id(&id)?;
    let mut body = serde_json::Map::new();
    if let Some(title) = title {
        body.insert("title".into(), clean_title(&title)?.into());
    }
    if let Some(visibility) = visibility {
        body.insert("visibility".into(), serde_json::to_value(visibility)?);
    }
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    let clip = client
        .patch_json(&saved.token, &format!("/api/clips/{id}"), &Value::Object(body))
        .await
        .map_err(|e| failed(&data_dir, &saved, e))?;
    apply_uploads(&app, std::slice::from_ref(&clip));
    Ok(clip)
}

/// Deletes the server copy. A local clip it was uploaded from stays, as not uploaded.
#[tauri::command]
pub async fn delete_upload(app: AppHandle, id: String) -> Result<()> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    match client.delete(&saved.token, &format!("/api/clips/{id}")).await {
        Ok(()) => {}
        // Already gone (e.g. deleted on the website): the local link goes too.
        Err(crate::upload::ApiError::Server { status: 404, .. }) => {}
        Err(e) => return Err(failed(&data_dir, &saved, e)),
    }
    let state = app.state::<AppState>();
    crate::commands::lock(&state.library).unlink_server_clip(id)?;
    Ok(())
}

/// Your clips in Recently deleted on the server (`deletedAt`, `purgeAt` on each); None when not
/// logged in. A server from before Recently deleted has none.
#[tauri::command]
pub async fn server_trash(app: AppHandle) -> Result<Option<Vec<Value>>> {
    let (saved, client, data_dir) = match login(&app, LIST_TIMEOUT) {
        Ok(found) => found,
        Err(AppError::Unauthorized) => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut page = match client.get_json(&saved.token, "/api/me/trash", &[]).await {
        Ok(page) => page,
        Err(crate::upload::ApiError::Server { status: 404, .. }) => return Ok(Some(Vec::new())),
        Err(e) => return Err(failed(&data_dir, &saved, e)),
    };
    keep_own_media(&mut page, &client);
    Ok(Some(page.get_mut("items").and_then(Value::as_array_mut).map(std::mem::take).unwrap_or_default()))
}

/// Brings your clip back from Recently deleted on the server, with the same link.
#[tauri::command]
pub async fn restore_upload(app: AppHandle, id: String) -> Result<Value> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    let clip = client
        .post_json(&saved.token, &format!("/api/clips/{id}/restore"), &Value::Null)
        .await
        .map_err(|e| failed(&data_dir, &saved, e))?;
    // The clip on this PC it was uploaded from (unlinked when it was deleted) is its copy again.
    if let (Some(url), Some(visibility)) = (clip.get("shareUrl").and_then(Value::as_str), clip.get("visibility").and_then(Value::as_str)) {
        if let Err(e) = crate::commands::lock(&app.state::<AppState>().library).relink_server_clip(id, url, visibility) {
            crate::elog!("klipt: can't link clip {id} to its restored upload: {e}");
        }
    }
    Ok(clip)
}

/// Removes your clip in Recently deleted on the server for good.
#[tauri::command]
pub async fn delete_upload_forever(app: AppHandle, id: String) -> Result<()> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    match client.delete(&saved.token, &format!("/api/clips/{id}?forever=1")).await {
        Ok(()) | Err(crate::upload::ApiError::Server { status: 404, .. }) => Ok(()),
        Err(e) => Err(failed(&data_dir, &saved, e)),
    }
}

/// Stars or unstars server clip `id` for you (any clip: yours or a friend's). Favorites live on
/// the server, so they follow you to other PCs and the website.
#[tauri::command]
pub async fn set_server_favorite(app: AppHandle, id: String, favorite: bool) -> Result<()> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    let path = format!("/api/clips/{id}/favorite");
    let done = if favorite { client.put_empty(&saved.token, &path).await } else { client.delete(&saved.token, &path).await };
    done.map_err(|e| failed(&data_dir, &saved, e))?;
    let server = ServerFields { favorite: Some(favorite), ..Default::default() };
    if let Err(e) = crate::commands::lock(&app.state::<AppState>().library).apply_server(id, &server) {
        crate::elog!("klipt: can't save the star of upload {id} locally: {e}");
    }
    Ok(())
}

/// The synced fields of a server `Clip` JSON.
fn server_fields(clip: &Value) -> ServerFields {
    let text = |k: &str| clip.get(k).and_then(Value::as_str).map(String::from);
    ServerFields {
        title: text("title"),
        game: clip.get("gameName").map(|name| {
            let steam = clip.get("steamAppId").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok());
            (name.as_str().map(String::from), steam)
        }),
        favorite: clip.get("favorite").and_then(Value::as_bool),
        visibility: text("visibility"),
        labels: clip.get("labels").and_then(Value::as_array).map(|ids| ids.iter().filter_map(Value::as_str).map(String::from).collect()),
    }
}

/// Server edits (the website, another PC) flow into the local clips uploaded as them.
fn apply_uploads(app: &AppHandle, uploads: &[Value]) {
    let state = app.state::<AppState>();
    let library = crate::commands::lock(&state.library);
    let applied = library.together(|| {
        for upload in uploads {
            let Some(id) = upload.get("id").and_then(Value::as_str) else { continue };
            if let Err(e) = library.apply_server(id, &server_fields(upload)) {
                crate::elog!("klipt: can't copy the server's changes of {id}: {e}");
            }
        }
        Ok(())
    });
    if let Err(e) = applied {
        crate::elog!("klipt: can't save the server's changes: {e}");
    }
}

/// One push at a time. Each sends every edit there is, so a push for each of many edits sent the
/// same ones over and over (starring 400 clips could make tens of thousands of requests), and an
/// older value could reach the server after a newer one.
static PUSHES: Turns = Turns::new();

/// Sends local edits of uploaded clips (see `mark_sync_pending`) in the background.
pub fn spawn_push(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let push = async {
            if let Ok((saved, client, _)) = login(&app, LIST_TIMEOUT) {
                push_pending_with(&app, &client, &saved).await;
            }
        };
        PUSHES.soon(push).await;
    });
}

/// Sends every pending edit; what fails stays pending for the next try (the next uploads
/// refresh). A server copy that's gone unlinks its local clip.
async fn push_pending_with(app: &AppHandle, client: &ApiClient, saved: &Auth) {
    // Labels first: the server ignores a label it doesn't have yet, so a clip given a label made a
    // moment ago would lose it.
    crate::labels::sync_with(app, client, saved).await;
    let pending = match crate::commands::lock(&app.state::<AppState>().library).pending_syncs() {
        Ok(p) => p,
        Err(e) => return crate::elog!("klipt: can't read edits to sync: {e}"),
    };
    for (clip, fields) in pending {
        let Some(Ok(id)) = clip.server_clip_id.as_deref().map(checked_id) else { continue };
        let has = |f: &str| fields.iter().any(|x| x == f);
        let mut body = serde_json::Map::new();
        if has("title") {
            body.insert("title".into(), clip.title.clone().into());
        }
        if has("game") {
            body.insert("gameName".into(), clip.game_name.clone().into());
            body.insert("steamAppId".into(), clip.steam_app_id.into());
        }
        let mut result = Ok(());
        if !body.is_empty() {
            result = client.patch_json(&saved.token, &format!("/api/clips/{id}"), &Value::Object(body)).await.map(drop);
        }
        // On its own: a server older than the recording date refuses it (400), and that mustn't
        // hold up the title or game. It then stays pending until the server takes it.
        if result.is_ok() && has("recorded") {
            let recorded = crate::commands::lock(&app.state::<AppState>().library).recorded_at(&clip.id);
            if let Some(at) = recorded.ok().flatten().and_then(crate::upload::api::recorded_iso) {
                let body = serde_json::json!({ "recordedAt": at });
                result = client.patch_json(&saved.token, &format!("/api/clips/{id}"), &body).await.map(drop);
            }
        }
        if result.is_ok() && has("labels") {
            let body = crate::labels::clip_labels_body(&clip.labels);
            match client.put_json_empty(&saved.token, &format!("/api/clips/{id}/labels"), &body).await {
                // A server without labels yet answers 404 like a deleted clip: the labels wait
                // for it (resending the rest is harmless). A deleted clip is found by the
                // uploads list instead.
                Err(crate::upload::ApiError::Server { status: 404, .. }) => {
                    crate::elog!("klipt: the server can't take the labels of {id} yet");
                    continue;
                }
                other => result = other,
            }
        }
        if result.is_ok() && has("favorite") {
            let path = format!("/api/clips/{id}/favorite");
            result = if clip.favorite { client.put_empty(&saved.token, &path).await } else { client.delete(&saved.token, &path).await };
        }
        let state = app.state::<AppState>();
        let library = crate::commands::lock(&state.library);
        let done = match result {
            Ok(()) => library.clear_sync_pending(&clip, &fields),
            Err(crate::upload::ApiError::Server { status: 404, .. }) => library.unlink_server_clip(id),
            Err(e) => {
                crate::elog!("klipt: can't sync the edits of {id} yet: {e}");
                // Offline or logged out: the rest would fail too, each after its own long wait
                // (and the list of your uploads waits for this).
                if matches!(e, crate::upload::ApiError::Network(_) | crate::upload::ApiError::Unauthorized) {
                    return;
                }
                continue;
            }
        };
        if let Err(e) = done {
            crate::elog!("klipt: can't save the sync of {id}: {e}");
        }
    }
}

/// Counts a play of server clip `id` (the server counts each friend once and never the owner).
/// Best effort: a failure is only logged, the clip plays anyway.
#[tauri::command]
pub async fn record_view(app: AppHandle, id: String) -> Result<()> {
    let id = checked_id(&id)?;
    let (saved, client, _) = login(&app, LIST_TIMEOUT)?;
    if let Err(e) = client.post_empty(&saved.token, &format!("/api/clips/{id}/view")).await {
        crate::elog!("klipt: can't count the view of {id}: {e}");
    }
    Ok(())
}

/// The friends who watched your upload `id`, first viewer first: the server's `ClipViewer[]`.
#[tauri::command]
pub async fn clip_viewers(app: AppHandle, id: String) -> Result<serde_json::Value> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    client.get_json(&saved.token, &format!("/api/clips/{id}/viewers"), &[]).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Sets your "My honest reaction" on clip `id` (`emoji` null takes it back): the server's new `ClipReactions`.
#[tauri::command]
pub async fn set_reaction(app: AppHandle, id: String, emoji: Option<String>) -> Result<Value> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    let body = serde_json::json!({ "emoji": emoji });
    client.put_json(&saved.token, &format!("/api/clips/{id}/reaction"), &body).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Who reacted to your upload `id`, per emoji: the server's `ClipReactor[]`.
#[tauri::command]
pub async fn clip_reactors(app: AppHandle, id: String) -> Result<Value> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    client.get_json(&saved.token, &format!("/api/clips/{id}/reactors"), &[]).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Your albums on the server, most recently changed first (the server's `AlbumSummary[]`); with
/// `clip`, each says whether it holds that clip (`hasClip`).
#[tauri::command]
pub async fn list_albums(app: AppHandle, clip: Option<String>) -> Result<Value> {
    let query = match clip.as_deref() {
        Some(id) => vec![("clip", checked_id(id)?.to_string())],
        None => Vec::new(),
    };
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    client.get_json(&saved.token, "/api/albums", &query).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// A new album titled `title` holding server clips `clip_ids`, in that order (the server's `Album`).
#[tauri::command]
pub async fn create_album(app: AppHandle, title: String, clip_ids: Vec<String>) -> Result<Value> {
    let title = clean_title(&title)?;
    let ids = clip_ids.iter().map(|id| checked_id(id).map(String::from)).collect::<Result<Vec<_>>>()?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    let body = serde_json::json!({ "title": title, "clipIds": ids });
    client.post_json(&saved.token, "/api/albums", &body).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Puts server clip `clip_id` at the end of album `album_id`, or (`add` false) takes it out.
#[tauri::command]
pub async fn set_album_clip(app: AppHandle, album_id: String, clip_id: String, add: bool) -> Result<()> {
    let (album, clip) = (checked_id(&album_id)?, checked_id(&clip_id)?);
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    let path = format!("/api/albums/{album}/clips/{clip}");
    let done = if add { client.put_empty(&saved.token, &path).await } else { client.delete(&saved.token, &path).await };
    done.map_err(|e| failed(&data_dir, &saved, e))
}

/// One album with its clips, in order (the server's `Album`).
#[tauri::command]
pub async fn get_album(app: AppHandle, id: String) -> Result<Value> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    client.get_json(&saved.token, &format!("/api/albums/{id}"), &[]).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Renames your album and/or puts its clips in a new order (`clip_ids`: exactly the clips it
/// holds). Returns the album as it is now (the server's `Album`).
#[tauri::command]
pub async fn update_album(app: AppHandle, id: String, title: Option<String>, clip_ids: Option<Vec<String>>) -> Result<Value> {
    let id = checked_id(&id)?;
    let mut body = serde_json::Map::new();
    if let Some(title) = title {
        body.insert("title".into(), clean_title(&title)?.into());
    }
    if let Some(ids) = clip_ids {
        let ids = ids.iter().map(|c| checked_id(c).map(String::from)).collect::<Result<Vec<_>>>()?;
        body.insert("clipIds".into(), ids.into());
    }
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    client.patch_json(&saved.token, &format!("/api/albums/{id}"), &Value::Object(body)).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Deletes your album (its clips stay).
#[tauri::command]
pub async fn delete_album(app: AppHandle, id: String) -> Result<()> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, LIST_TIMEOUT)?;
    client.delete(&saved.token, &format!("/api/albums/{id}")).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Downloads your upload into the clips folder and adds it to the library, linked to the server
/// copy (so it shows as uploaded and isn't listed twice).
#[tauri::command]
pub async fn download_upload(app: AppHandle, id: String) -> Result<ClipView> {
    let id = checked_id(&id)?.to_string();
    let (saved, client, data_dir) = login(&app, DOWNLOAD_TIMEOUT)?;
    let state = app.state::<AppState>();
    // A library entry whose file is gone is replaced by the download.
    let stale = match crate::commands::lock(&state.library).find_by_server_id(&id)? {
        Some(local) if local.path.is_file() => {
            return Err(AppError::InvalidInput("that clip is already on this computer".into()));
        }
        found => found.map(|c| c.id),
    };
    let clip = client
        .get_json(&saved.token, &format!("/api/clips/{id}"), &[])
        .await
        .map_err(|e| failed(&data_dir, &saved, e))?;
    let info = ServerClipInfo::from_json(&clip).ok_or_else(|| AppError::Internal("unexpected clip from the server".into()))?;

    let output_dir = crate::commands::lock(&state.settings).output_dir.clone();
    std::fs::create_dir_all(&output_dir)?;
    let ext = if info.screenshot { "png" } else { "mp4" };
    let dest = free_path(&output_dir, &file_name(&info.title, &id, ext));
    let job = crate::jobs::Job::start(&app, crate::jobs::JobKind::Download, &info.title, None);
    job.step(&crate::i18n::t("job.downloading"), 0.0, 1.0, true);
    let mut resp = match client.get_media(&info.video_url).await {
        Ok(resp) => resp,
        Err(e) => {
            let e = failed(&data_dir, &saved, e);
            job.failed(e.user_message());
            return Err(e);
        }
    };
    let total = resp.content_length().unwrap_or(0);
    let part = dest.with_extension(format!("{ext}.part"));
    let written = async {
        let mut file = std::fs::File::create(&part)?;
        let mut done = 0u64;
        while let Some(chunk) = resp.chunk().await.map_err(|e| AppError::Network(e.without_url().to_string()))? {
            file.write_all(&chunk)?;
            done += chunk.len() as u64;
            job.bytes(done, total.max(done));
        }
        file.sync_all()?;
        std::fs::rename(&part, &dest)?;
        Ok::<(), AppError>(())
    }
    .await;
    if let Err(e) = written {
        let _ = std::fs::remove_file(&part);
        job.failed(e.user_message());
        return Err(e);
    }
    job.step(&crate::i18n::t("job.addingToLibrary"), 1.0, 1.0, false);

    let new = NewClip {
        path: dest.clone(),
        created_at: info.created_at_ms,
        duration_ms: info.duration_ms,
        width: info.width,
        height: info.height,
        // Uploads have one mixed audio track.
        has_mic: false,
        has_voice: false,
        kind: if info.screenshot { crate::library::ClipKind::Screenshot } else { crate::library::ClipKind::Clip },
        is_recording: false,
        game_name: info.game_name,
        steam_app_id: info.steam_app_id,
        exe: None,
        title: info.title,
    };
    let (clip, thumb) = {
        let library = crate::commands::lock(&state.library);
        let clip = library.insert(new)?;
        if let Err(e) = library.set_origin(&clip.id, "download") {
            crate::elog!("klipt: can't mark a clip as made by download: {e}");
        }
        library.mark_uploaded(&clip.id, &id, &info.share_url, &info.visibility)?;
        if let Some(stale) = stale {
            if let Err(e) = library.remove(&stale, false) {
                crate::elog!("klipt: can't drop the old entry of a downloaded clip: {e}");
            }
        }
        let thumb = library.thumb_path(&clip.id);
        (library.get(&clip.id)?, thumb)
    };
    if let Some(tools) = state.tools.as_ref() {
        let at = crate::recorder::thumbnail_at_ms(clip.duration_ms);
        if let Err(e) = crate::ffmpeg::thumbnail(tools, &clip.path, &thumb, at) {
            crate::elog!("klipt: can't make a thumbnail for {}: {e}", clip.path.display());
        }
    }
    job.done(None);
    Ok(ClipView { file_missing: !clip.path.is_file(), thumb_path: thumb.is_file().then_some(thumb), clip })
}

/// What a download needs from the server's clip JSON.
struct ServerClipInfo {
    title: String,
    game_name: Option<String>,
    steam_app_id: Option<u32>,
    duration_ms: u64,
    width: u32,
    height: u32,
    created_at_ms: i64,
    share_url: String,
    video_url: String,
    visibility: String,
    screenshot: bool,
}

impl ServerClipInfo {
    fn from_json(v: &Value) -> Option<ServerClipInfo> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(String::from);
        let n = |k: &str| v.get(k).and_then(Value::as_u64);
        // A download is dated when it was recorded, as uploads from the app are.
        let created_at_ms = s("recordedAt")
            .or_else(|| s("createdAt"))
            .and_then(|t| chrono_free_parse_ms(&t))
            .unwrap_or_else(|| {
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
            });
        Some(ServerClipInfo {
            title: s("title")?,
            game_name: s("gameName"),
            steam_app_id: n("steamAppId").and_then(|id| u32::try_from(id).ok()),
            duration_ms: n("durationMs").unwrap_or(0),
            width: n("width").and_then(|w| u32::try_from(w).ok()).unwrap_or(0),
            height: n("height").and_then(|h| u32::try_from(h).ok()).unwrap_or(0),
            created_at_ms,
            share_url: s("shareUrl")?,
            screenshot: s("kind").as_deref() == Some("screenshot"),
            video_url: s("videoUrl")?,
            visibility: s("visibility").unwrap_or_else(|| "friends".into()),
        })
    }
}

/// Parses the server's `createdAt` (ISO 8601 UTC, e.g. `2026-11-10T21:03:05.123Z`) to Unix ms.
fn chrono_free_parse_ms(t: &str) -> Option<i64> {
    let t = t.strip_suffix('Z')?;
    let (date, time) = t.split_once('T')?;
    let mut d = date.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let (hms, frac) = time.split_once('.').unwrap_or((time, "0"));
    let mut h = hms.split(':').map(|p| p.parse::<i64>().ok());
    let (hh, mm, ss) = (h.next()??, h.next()??, h.next()??);
    let ms: i64 = format!("{frac:0<3}")[..3].parse().ok()?;
    // Days from 1970-01-01 (civil calendar).
    let (y, m) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + hh) * 60 + mm) * 60_000 + ss * 1000 + ms)
}

/// `<title> (<id>).mp4`, with characters Windows and Linux don't allow in file names replaced.
fn file_name(title: &str, id: &str, ext: &str) -> String {
    let clean: String = title
        .chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { '_' } else { c })
        .collect::<String>()
        .trim()
        .trim_end_matches('.')
        .chars()
        .take(80)
        .collect();
    let clean = if clean.is_empty() { "Clip".to_string() } else { clean };
    format!("{clean} ({id}).{ext}")
}

/// `dir/name`, or `dir/name (2)` … when that's taken.
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let stem = name.trim_end_matches(".mp4");
    (2..).map(|n| dir.join(format!("{stem} {n}.mp4"))).find(|p| !p.exists()).unwrap_or(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_fields_read_labels_only_when_sent() {
        let with = server_fields(&serde_json::json!({ "id": "x", "labels": ["a", "b"] }));
        assert_eq!(with.labels, Some(vec!["a".to_string(), "b".to_string()]));
        // Someone else's clip or an older server: no field, nothing to copy.
        assert_eq!(server_fields(&serde_json::json!({ "id": "x" })).labels, None);
    }

    #[test]
    fn server_ids_are_checked_before_they_reach_a_path() {
        assert!(checked_id("AbC_12-xyz09").is_ok());
        for bad in ["", "short", "../../../etc", "AbC_12-xyz0/", "AbC_12-xyz09x"] {
            assert!(checked_id(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn iso_times_parse_to_unix_ms() {
        assert_eq!(chrono_free_parse_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(chrono_free_parse_ms("2026-11-10T21:03:05.123Z"), Some(1_794_344_585_123));
        assert_eq!(chrono_free_parse_ms("2000-02-29T12:00:00Z"), Some(951_825_600_000));
        assert_eq!(chrono_free_parse_ms("yesterday"), None);
    }

    #[test]
    fn download_names_are_safe_and_unique() {
        assert_eq!(file_name("Deadlock — 10 Nov 2026", "AbC_12-xyz09", "mp4"), "Deadlock — 10 Nov 2026 (AbC_12-xyz09).mp4");
        assert_eq!(file_name("a/b:c*?", "AbC_12-xyz09", "mp4"), "a_b_c__ (AbC_12-xyz09).mp4");
        assert_eq!(file_name("  ...", "AbC_12-xyz09", "png"), "Clip (AbC_12-xyz09).png");
        let dir = tempfile::tempdir().unwrap();
        let name = "x (AbC_12-xyz09).mp4";
        assert_eq!(free_path(dir.path(), name), dir.path().join(name));
        std::fs::write(dir.path().join(name), b"").unwrap();
        assert_eq!(free_path(dir.path(), name), dir.path().join("x (AbC_12-xyz09) 2.mp4"));
    }

    #[test]
    fn server_clip_json_gives_what_a_download_needs() {
        let v = serde_json::json!({
            "id": "AbC_12-xyz09", "title": "Ace", "gameName": "Deadlock", "steamAppId": 1422450,
            "durationMs": 30000, "width": 1920, "height": 1080, "createdAt": "1970-01-01T00:00:01.000Z",
            "shareUrl": "https://k.example/c/AbC_12-xyz09", "videoUrl": "https://k.example/media/AbC_12-xyz09.mp4",
            "thumbnailUrl": "https://k.example/media/AbC_12-xyz09.jpg", "visibility": "link",
        });
        let info = ServerClipInfo::from_json(&v).unwrap();
        assert_eq!((info.title.as_str(), info.steam_app_id, info.created_at_ms), ("Ace", Some(1_422_450), 1000));
        assert_eq!(info.visibility, "link");
        // Dated by its recording when the server knows it (null: not known).
        let mut dated = v.clone();
        dated["recordedAt"] = serde_json::Value::Null;
        assert_eq!(ServerClipInfo::from_json(&dated).unwrap().created_at_ms, 1000);
        dated["recordedAt"] = "1970-01-01T00:00:00.500Z".into();
        assert_eq!(ServerClipInfo::from_json(&dated).unwrap().created_at_ms, 500);
        assert!(ServerClipInfo::from_json(&serde_json::json!({ "title": "x" })).is_none());
    }
}
