//! What the website lets you do that the rest of the app didn't: reporting and blocking,
//! recovery codes, signed-in devices, signing up and a forgotten password, tagging friends in an
//! uploaded clip, accepting an invite link, and the admin page. All through the server's API.

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::commands::{device_name, normalize_server_url, save_login, Account};
use crate::errors::{AppError, Result};
use crate::friends::{checked_code, checked_username};
use crate::server_clips::{checked_id, failed, login};
use crate::upload::auth::Auth;
use crate::upload::{ApiClient, ApiError, Me};

const TIMEOUT: Duration = Duration::from_secs(20);

/// Friendly words for the server's refusals on these calls; None leaves the usual message.
fn refusal(code: &str) -> Option<String> {
    use crate::i18n::t;
    Some(match code {
        "self" => t("refusal.self"),
        "unknown_user" => t("refusal.unknownUser"),
        "you_blocked" => t("refusal.youBlocked"),
        "wrong_password" => t("refusal.wrongPassword"),
        "weak_password" => t("refusal.weakPassword"),
        "invalid_recovery" => t("refusal.invalidRecovery"),
        "username_taken" => t("refusal.usernameTaken"),
        "invalid_username" => t("refusal.invalidUsername"),
        "invalid_referral" => t("refusal.invalidReferral"),
        "cannot_disable_self" => t("refusal.cannotDisableSelf"),
        "not_found" => t("refusal.notFound"),
        "forbidden" => t("refusal.forbidden"),
        "last_admin" => t("refusal.lastAdmin"),
        "terms_required" => t("refusal.termsRequired"),
        "invalid_guest_name" => t("refusal.invalidGuestName"),
        _ => return None,
    })
}

fn refused(e: ApiError) -> std::result::Result<AppError, ApiError> {
    match &e {
        ApiError::Server { status: 429, .. } => Ok(AppError::Refused(crate::i18n::t("refusal.rateLimited"))),
        ApiError::Server { code, .. } => refusal(code).map(AppError::Refused).ok_or(e),
        _ => Err(e),
    }
}

/// A server error as the window shows it; a dead login is forgotten (see `failed`).
fn site_error(data_dir: &std::path::Path, saved: &Auth, e: ApiError) -> AppError {
    refused(e).unwrap_or_else(|e| failed(data_dir, saved, e))
}

/// A server error from a call made without a login (signing up, a recovery code).
fn public_error(e: ApiError) -> AppError {
    refused(e).unwrap_or_else(AppError::from)
}

/// Ids of users, reports and queue items are UUIDs; anything else never reaches a URL path.
fn checked_uuid(id: &str) -> Result<&str> {
    let ok = id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    ok.then_some(id).ok_or_else(|| AppError::InvalidInput("not an id".into()))
}

async fn get(app: &AppHandle, path: &str) -> Result<Value> {
    let (saved, client, data_dir) = login(app, TIMEOUT)?;
    client.get_json(&saved.token, path, &[]).await.map_err(|e| site_error(&data_dir, &saved, e))
}

async fn post(app: &AppHandle, path: &str, body: Value) -> Result<Value> {
    let (saved, client, data_dir) = login(app, TIMEOUT)?;
    client.post_json(&saved.token, path, &body).await.map_err(|e| site_error(&data_dir, &saved, e))
}

async fn patch(app: &AppHandle, path: &str, body: Value) -> Result<Value> {
    let (saved, client, data_dir) = login(app, TIMEOUT)?;
    client.patch_json(&saved.token, path, &body).await.map_err(|e| site_error(&data_dir, &saved, e))
}

async fn delete(app: &AppHandle, path: &str) -> Result<()> {
    let (saved, client, data_dir) = login(app, TIMEOUT)?;
    client.delete(&saved.token, path).await.map_err(|e| site_error(&data_dir, &saved, e))
}

const REASONS: [&str; 5] = ["spam", "sexual", "violent", "hateful", "other"];

/// Reports a server clip (`clip_id`) or a profile (`username`) to the admin.
#[tauri::command]
pub async fn report(app: AppHandle, clip_id: Option<String>, username: Option<String>, reason: String, message: Option<String>) -> Result<()> {
    if !REASONS.contains(&reason.as_str()) {
        return Err(AppError::InvalidInput("Pick why you're reporting it.".into()));
    }
    let message = message.map(|m| m.trim().chars().take(1000).collect::<String>()).filter(|m| !m.is_empty());
    let mut body = json!({ "reason": reason, "message": message });
    match (clip_id.as_deref(), username.as_deref()) {
        (Some(id), None) => body["clipId"] = checked_id(id)?.into(),
        (None, Some(name)) => body["username"] = checked_username(name)?.into(),
        _ => return Err(AppError::InvalidInput("report a clip or a profile".into())),
    }
    post(&app, "/api/reports", body).await.map(|_| ())
}

/// The people you blocked (`UserRef`s).
#[tauri::command]
pub async fn list_blocks(app: AppHandle) -> Result<Value> {
    get(&app, "/api/blocks").await
}

/// Blocks (or with `block` false, unblocks) `username`.
#[tauri::command]
pub async fn set_blocked(app: AppHandle, username: String, block: bool) -> Result<()> {
    let name = checked_username(&username)?.to_string();
    let path = format!("/api/blocks/{name}");
    if block {
        post(&app, &path, json!({})).await.map(|_| ())
    } else {
        delete(&app, &path).await
    }
}

/// How many unused recovery codes you have (`{ left }`).
#[tauri::command]
pub async fn recovery_codes_left(app: AppHandle) -> Result<Value> {
    get(&app, "/api/me/recovery-codes").await
}

/// A new set of recovery codes (`{ codes }`); the old ones stop working.
#[tauri::command]
pub async fn make_recovery_codes(app: AppHandle, password: String) -> Result<Value> {
    post(&app, "/api/me/recovery-codes", json!({ "password": password })).await
}

/// Opens the privacy policy or the terms (`page`) of `server` in the browser.
#[tauri::command]
pub async fn open_legal(app: AppHandle, server: String, page: String) -> Result<()> {
    if page != "privacy" && page != "terms" {
        return Err(AppError::InvalidInput("unknown page".into()));
    }
    let base = normalize_server_url(&server)?;
    app.opener()
        .open_url(format!("{base}/{page}"), None::<&str>)
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

/// What admins did about your clips or account, and why (`UserNotice`s, newest first). Marks them seen.
#[tauri::command]
pub async fn list_notices(app: AppHandle) -> Result<Value> {
    get(&app, "/api/me/notices").await
}

/// Saves a copy of everything the server stores about you to `path`, a .json file the user picked.
#[tauri::command]
pub async fn export_account(app: AppHandle, path: String) -> Result<()> {
    let path = std::path::PathBuf::from(path);
    if path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() != Some("json") {
        return Err(AppError::InvalidInput("Save it as a .json file.".into()));
    }
    let data = get(&app, "/api/me/export").await?;
    std::fs::write(path, serde_json::to_vec_pretty(&data)?)?;
    Ok(())
}

/// Saves everything you uploaded (clips, screenshots, GIFs) as one zip at `path`, a .zip file the
/// user picked. Shown in Jobs with its progress; written to `<path>.part` first, so a cut-off
/// download never looks like a finished one.
#[tauri::command]
pub async fn download_all_clips(app: AppHandle, path: String) -> Result<()> {
    use std::io::Write;
    let dest = std::path::PathBuf::from(path);
    if dest.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() != Some("zip") {
        return Err(AppError::InvalidInput("Save it as a .zip file.".into()));
    }
    let data_dir = app.state::<crate::state::AppState>().data_dir.clone();
    let saved = crate::upload::auth::load(&data_dir).ok_or(AppError::Unauthorized)?;
    let client = ApiClient::for_long_download(&saved.server_url, Duration::from_secs(120))?;
    let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let job = crate::jobs::Job::start(&app, crate::jobs::JobKind::Download, &name, None);
    job.step(&crate::i18n::t("job.downloading"), 0.0, 1.0, true);
    let mut resp = match client.get_file(&saved.token, "/api/me/clips.zip").await {
        Ok(resp) => resp,
        Err(e) => {
            let e = site_error(&data_dir, &saved, e);
            job.failed(e.user_message());
            return Err(e);
        }
    };
    let total = resp.content_length().unwrap_or(0);
    let mut part = dest.clone().into_os_string();
    part.push(".part");
    let part = std::path::PathBuf::from(part);
    let written = async {
        let mut file = std::fs::File::create(&part)?;
        let mut done = 0u64;
        while let Some(chunk) = resp.chunk().await.map_err(|e| AppError::Network(e.without_url().to_string()))? {
            file.write_all(&chunk)?;
            done += chunk.len() as u64;
            job.bytes(done, total.max(done));
        }
        if total > 0 && done != total {
            return Err(AppError::Network("the download was cut off".into()));
        }
        file.sync_all()?;
        std::fs::rename(&part, &dest)?;
        Ok::<(), AppError>(())
    }
    .await;
    match written {
        Ok(()) => {
            job.done(Some(crate::i18n::tf("job.savedAs", &[("name", &name)])));
            Ok(())
        }
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            job.failed(e.user_message());
            Err(e)
        }
    }
}

/// Deletes your account on the server for good, then forgets the login here (the clips on this
/// PC stay). The window goes back to the login screen.
#[tauri::command]
pub async fn delete_account(app: AppHandle, password: String) -> Result<()> {
    let (saved, client, data_dir) = login(&app, TIMEOUT)?;
    client
        .delete_with_body(&saved.token, "/api/me", &json!({ "password": password }))
        .await
        .map_err(|e| site_error(&data_dir, &saved, e))?;
    crate::commands::forget_login(&app)
}

/// Where you're signed in (`SessionInfo`s; `current` is this app).
#[tauri::command]
pub async fn list_sessions(app: AppHandle) -> Result<Value> {
    get(&app, "/api/auth/sessions").await
}

#[tauri::command]
pub async fn revoke_session(app: AppHandle, id: String) -> Result<()> {
    let id = checked_uuid(&id)?.to_string();
    delete(&app, &format!("/api/auth/sessions/{id}")).await
}

/// The code of an invite link (`https://…/r/<code>`), or the code itself.
fn invite_code(link: &str) -> Result<String> {
    let link = link.trim();
    let code = match link.rfind("/r/") {
        Some(at) => &link[at + 3..],
        None => link,
    };
    let code = code.split(['?', '#', '/']).next().unwrap_or_default();
    Ok(checked_code(code)?.to_string())
}

/// Becomes friends with whoever sent the invite link (`{ username }`).
#[tauri::command]
pub async fn accept_invite(app: AppHandle, link: String) -> Result<Value> {
    let code = invite_code(&link)?;
    post(&app, &format!("/api/referrals/{code}/accept"), json!({})).await
}

/// Writes `text` to `path`, a .txt file the user picked in a save dialog (recovery codes).
#[tauri::command]
pub async fn save_text_file(path: String, text: String) -> Result<()> {
    let path = std::path::PathBuf::from(path);
    if path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() != Some("txt") {
        return Err(AppError::InvalidInput("Save it as a .txt file.".into()));
    }
    std::fs::write(path, text)?;
    Ok(())
}

/// Who is in your uploaded clip: replaces its tags (usernames of friends) and, when `guests` is
/// sent, the names of people in it who aren't on Klipt. Returns the clip.
#[tauri::command]
pub async fn set_upload_tags(app: AppHandle, id: String, tagged: Vec<String>, guests: Option<Vec<String>>) -> Result<Value> {
    let id = checked_id(&id)?.to_string();
    let names = tagged.iter().map(|n| checked_username(n).map(String::from)).collect::<Result<Vec<_>>>()?;
    let mut body = json!({ "tagged": names });
    if let Some(guests) = guests {
        body["guests"] = guest_names(&guests)?.into();
    }
    patch(&app, &format!("/api/clips/{id}"), body).await
}

/// The longest name of someone not on Klipt (the server's limit).
pub(crate) const GUEST_NAME_MAX: usize = 40;

/// Names of people not on Klipt as the server takes them: trimmed, inner spaces collapsed, 1-40 characters.
fn guest_names(names: &[String]) -> Result<Vec<String>> {
    names
        .iter()
        .take(20)
        .map(|n| {
            let name = n.split_whitespace().collect::<Vec<_>>().join(" ");
            let len = name.chars().count();
            if len == 0 || len > GUEST_NAME_MAX {
                return Err(AppError::Refused(crate::i18n::t("refusal.invalidGuestName")));
            }
            Ok(name)
        })
        .collect()
}

/// People you tagged by name who aren't on Klipt: `[{ id, name, clips, invite }]`.
#[tauri::command]
pub async fn list_guests(app: AppHandle) -> Result<Value> {
    get(&app, "/api/guests").await
}

/// They joined and you're friends: every clip they're tagged in by name tags `username` instead.
#[tauri::command]
pub async fn link_guest(app: AppHandle, id: String, username: String) -> Result<Value> {
    let id = checked_uuid(&id)?.to_string();
    let username = checked_username(&username)?.to_string();
    post(&app, &format!("/api/guests/{id}/link"), json!({ "username": username })).await
}

/// Takes a name off every clip it's in.
#[tauri::command]
pub async fn remove_guest(app: AppHandle, id: String) -> Result<()> {
    let id = checked_uuid(&id)?.to_string();
    delete(&app, &format!("/api/guests/{id}")).await
}

/// An invite link made for someone tagged by name: whoever signs up with it takes over the tags.
#[tauri::command]
pub async fn invite_guest(app: AppHandle, id: String) -> Result<Value> {
    let id = checked_uuid(&id)?.to_string();
    post(&app, "/api/referrals", json!({ "guestId": id })).await
}

/// A note on a drop link is for its maker only, and short.
const DROP_NOTE_MAX: usize = 60;

/// Makes a drop link: `single` (one clip, 7 days) or `multi` (2–10 clips within 24 h).
#[tauri::command]
pub async fn create_drop_link(app: AppHandle, kind: String, max_clips: Option<u32>, note: Option<String>) -> Result<Value> {
    let note = note.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    if note.as_ref().is_some_and(|n| n.chars().count() > DROP_NOTE_MAX) {
        return Err(AppError::InvalidInput("note too long".into()));
    }
    let body = match kind.as_str() {
        "single" => json!({ "kind": "single", "note": note }),
        "multi" => {
            let n = max_clips.filter(|n| (2..=10).contains(n)).ok_or_else(|| AppError::InvalidInput("2 to 10 clips".into()))?;
            json!({ "kind": "multi", "maxClips": n, "note": note })
        }
        _ => return Err(AppError::InvalidInput("unknown drop link kind".into())),
    };
    post(&app, "/api/drops", body).await
}

/// Your drop links, newest first, each with the clips that came through it.
#[tauri::command]
pub async fn list_drop_links(app: AppHandle) -> Result<Value> {
    get(&app, "/api/drops").await
}

/// Stops a drop link taking clips (the ones sent stay).
#[tauri::command]
pub async fn turn_off_drop_link(app: AppHandle, id: String) -> Result<()> {
    let id = checked_uuid(&id)?.to_string();
    post(&app, &format!("/api/drops/{id}/off"), json!({})).await.map(|_| ())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewAccount {
    account: Account,
    /// Shown once: each sets a new password without the admin.
    recovery_codes: Vec<String>,
    /// The invite link no longer worked (the account was made anyway).
    invite_failed: bool,
}

/// Makes an account on `server_url` and logs this app in. `invite`: an invite link or code.
#[tauri::command]
pub async fn sign_up(
    app: AppHandle,
    server_url: String,
    username: String,
    password: String,
    invite: Option<String>,
    accept_terms: Option<bool>,
) -> Result<NewAccount> {
    let base = normalize_server_url(&server_url)?;
    let client = ApiClient::with_timeout(&base, TIMEOUT).map_err(|_| AppError::InvalidServerAddress)?;
    let invite = invite.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(invite_code).transpose()?;
    let body = json!({
        "username": username.trim(),
        "password": password,
        "inviteCode": invite,
        "client": "desktop",
        "deviceName": device_name(),
        "acceptTerms": accept_terms.unwrap_or(false),
    });
    let answer = client.post_public("/api/register", &body).await.map_err(public_error)?;
    let (token, me) = login_of(&answer)?;
    let codes = answer.get("recoveryCodes").cloned().map(serde_json::from_value).transpose()?.unwrap_or_default();
    let invite_failed = answer.get("referral").and_then(Value::as_str) == Some("invalid");
    let account = save_login(&app, &base, token, me).await?;
    Ok(NewAccount { account, recovery_codes: codes, invite_failed })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovered {
    account: Account,
    codes_left: u32,
}

/// Sets a new password with a recovery code and logs this app in (everything else is signed out).
#[tauri::command]
pub async fn recover_password(app: AppHandle, server_url: String, username: String, code: String, new_password: String) -> Result<Recovered> {
    let base = normalize_server_url(&server_url)?;
    let client = ApiClient::with_timeout(&base, TIMEOUT).map_err(|_| AppError::InvalidServerAddress)?;
    let body = json!({
        "username": username.trim(),
        "code": code.trim(),
        "newPassword": new_password,
        "client": "desktop",
        "deviceName": device_name(),
    });
    let answer = client.post_public("/api/password-recovery", &body).await.map_err(public_error)?;
    let (token, me) = login_of(&answer)?;
    let codes_left = answer.get("codesLeft").and_then(Value::as_u64).unwrap_or(0) as u32;
    let account = save_login(&app, &base, token, me).await?;
    Ok(Recovered { account, codes_left })
}

/// `{ token, me }` from the server's answer.
fn login_of(answer: &Value) -> Result<(String, Me)> {
    let token = answer.get("token").and_then(Value::as_str).filter(|t| !t.is_empty());
    let Some(token) = token else {
        // An older server makes a website login instead.
        return Err(AppError::Refused(crate::i18n::t("refusal.serverTooOldSignUp")));
    };
    let me = serde_json::from_value(answer.get("me").cloned().unwrap_or(Value::Null))?;
    Ok((token.to_string(), me))
}

// --- The admin page -------------------------------------------------------------------------

/// One part of the admin page: `stats`, `users`, `queue`, `feedback`, `transcodes` or `gifs`.
#[tauri::command]
pub async fn admin_get(app: AppHandle, part: String) -> Result<Value> {
    let path = match part.as_str() {
        "stats" | "users" | "queue" | "feedback" | "transcodes" | "gifs" | "visitor-clips" => format!("/api/admin/{part}"),
        _ => return Err(AppError::InvalidInput("unknown admin list".into())),
    };
    get(&app, &path).await
}

/// Acts on a queue item: `dismiss`, `reopen`, `hide`, `delete` or `disable`.
#[tauri::command]
pub async fn admin_queue_action(app: AppHandle, id: String, action: String) -> Result<()> {
    let id = checked_uuid(&id)?.to_string();
    if !["dismiss", "reopen", "hide", "delete", "disable"].contains(&action.as_str()) {
        return Err(AppError::InvalidInput("unknown action".into()));
    }
    post(&app, &format!("/api/admin/queue/{id}"), json!({ "action": action })).await.map(|_| ())
}

/// Hides any clip from everyone but its owner and admins, or shows it again.
#[tauri::command]
pub async fn admin_set_clip_hidden(app: AppHandle, id: String, hidden: bool) -> Result<()> {
    let id = checked_id(&id)?.to_string();
    patch_empty(&app, &format!("/api/admin/clips/{id}"), json!({ "hidden": hidden })).await
}

/// Deletes anyone's GIF from the server (admins only; its owner gets a notice).
#[tauri::command]
pub async fn admin_delete_gif(app: AppHandle, id: String) -> Result<()> {
    let id = checked_id(&id)?.to_string();
    delete(&app, &format!("/api/gifs/{id}")).await
}

/// Deletes anyone's clip from the server (admins only).
#[tauri::command]
pub async fn admin_delete_clip(app: AppHandle, id: String) -> Result<()> {
    let id = checked_id(&id)?.to_string();
    delete(&app, &format!("/api/clips/{id}")).await
}

#[tauri::command]
pub async fn admin_set_user_disabled(app: AppHandle, id: String, disabled: bool) -> Result<()> {
    let id = checked_uuid(&id)?.to_string();
    patch_empty(&app, &format!("/api/admin/users/{id}"), json!({ "disabled": disabled })).await
}

/// A one-time link (`{ url, expiresAt }`) for a user to set a new password.
#[tauri::command]
pub async fn admin_password_link(app: AppHandle, id: String) -> Result<Value> {
    let id = checked_uuid(&id)?.to_string();
    post(&app, &format!("/api/admin/users/{id}/password-reset"), json!({})).await
}

#[tauri::command]
pub async fn admin_resolve_feedback(app: AppHandle, id: String, resolved: bool) -> Result<()> {
    let id = checked_uuid(&id)?.to_string();
    patch_empty(&app, &format!("/api/admin/feedback/{id}"), json!({ "resolved": resolved })).await
}

#[tauri::command]
pub async fn admin_delete_feedback(app: AppHandle, id: String) -> Result<()> {
    let id = checked_uuid(&id)?.to_string();
    delete(&app, &format!("/api/admin/feedback/{id}")).await
}

/// Saves the log a problem report came with and opens it in the text editor.
#[tauri::command]
pub async fn admin_open_feedback_log(app: AppHandle, id: String) -> Result<()> {
    let id = checked_uuid(&id)?.to_string();
    let (saved, client, data_dir) = login(&app, TIMEOUT)?;
    let text = client
        .get_text(&saved.token, &format!("/api/admin/feedback/{id}/logs"))
        .await
        .map_err(|e| site_error(&data_dir, &saved, e))?;
    let dir = app.path().app_cache_dir().map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?.join("report-logs");
    std::fs::create_dir_all(&dir)?;
    let file = dir.join(format!("klipt-log-{}.txt", &id[..8]));
    std::fs::write(&file, text)?;
    app.opener().open_path(file.to_string_lossy(), None::<&str>).map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

/// Puts a failed compression back in the queue.
#[tauri::command]
pub async fn admin_retry_transcode(app: AppHandle, id: String) -> Result<()> {
    let id = checked_id(&id)?.to_string();
    post(&app, &format!("/api/admin/transcodes/{id}/retry"), json!({})).await.map(|_| ())
}

/// A PATCH the server answers with 204.
async fn patch_empty(app: &AppHandle, path: &str, body: Value) -> Result<()> {
    let (saved, client, data_dir) = login(app, TIMEOUT)?;
    match client.patch_json(&saved.token, path, &body).await {
        Ok(_) => Ok(()),
        // 204 has no JSON to read.
        Err(ApiError::Server { status: 204, .. }) => Ok(()),
        Err(e) => Err(site_error(&data_dir, &saved, e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guest_names_are_trimmed_and_bounded() {
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(guest_names(&names(&["  Erik ", "Zoe \t Smith"])).unwrap(), names(&["Erik", "Zoe Smith"]));
        assert!(guest_names(&names(&["   "])).is_err());
        assert!(guest_names(&names(&[&"é".repeat(41)])).is_err());
        assert_eq!(guest_names(&names(&[&"é".repeat(40)])).unwrap().len(), 1);
    }

    #[test]
    fn invite_code_from_links_and_codes() {
        assert_eq!(invite_code("https://klipt.example/r/AbC_-12?x=1").unwrap(), "AbC_-12");
        assert_eq!(invite_code("  AbC123 ").unwrap(), "AbC123");
        assert!(invite_code("https://klipt.example/r/../admin").is_err());
    }

    #[test]
    fn checked_uuid_refuses_paths() {
        assert!(checked_uuid("0b7c8f9e-1d2a-4b3c-8d4e-5f6a7b8c9d0e").is_ok());
        assert!(checked_uuid("../../api/admin/users/xxxxxxxxxxxxxxxxx").is_err());
    }

    #[test]
    fn refusals_get_friendly_words() {
        let e = refused(ApiError::Server { status: 409, code: "you_blocked".into() }).unwrap();
        assert_eq!(e.user_message(), "You blocked them. Unblock them first.");
        assert!(refused(ApiError::Server { status: 500, code: "internal_error".into() }).is_err());
    }
}
