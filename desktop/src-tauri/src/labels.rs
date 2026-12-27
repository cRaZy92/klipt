//! Your labels for sorting clips ("used", "needs edit"): kept in the library and synced through
//! your account (`/api/labels`), so they follow you to another PC. Changes made offline or
//! logged out go up with the next sync.

use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::commands::{lock, off_main};
use crate::errors::Result;
use crate::library::{Label, ServerFields};
use crate::server_clips::{checked_id, failed, login};
use crate::state::AppState;
use crate::upload::api::ApiClient;
use crate::upload::auth::Auth;
use crate::upload::ApiError;

const TIMEOUT: Duration = Duration::from_secs(20);

/// One sync at a time: two at once could send a label twice or read a list mid-change.
static SYNCING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Your labels, oldest first.
#[tauri::command]
pub async fn list_labels(app: AppHandle) -> Result<Vec<Label>> {
    off_main(move || lock(&app.state::<AppState>().library).labels()).await?
}

/// Makes a label (empty `id`) or renames/recolours one. Returns it as saved.
#[tauri::command]
pub async fn save_label(app: AppHandle, label: Label) -> Result<Label> {
    let label = if label.id.is_empty() { Label { id: uuid::Uuid::new_v4().to_string(), ..label } } else { label };
    let app2 = app.clone();
    let saved = off_main(move || lock(&app2.state::<AppState>().library).save_label(&label)).await??;
    spawn_sync(app);
    Ok(saved)
}

/// Deletes a label; it comes off every clip.
#[tauri::command]
pub async fn delete_label(app: AppHandle, id: String) -> Result<()> {
    let app2 = app.clone();
    off_main(move || lock(&app2.state::<AppState>().library).delete_label(&id)).await??;
    spawn_sync(app);
    Ok(())
}

/// Puts exactly `labels` on upload `id`, a clip with no copy on this PC (local clips use
/// `set_clip_labels`, which syncs by itself).
#[tauri::command]
pub async fn set_upload_labels(app: AppHandle, id: String, labels: Vec<String>) -> Result<()> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, TIMEOUT)?;
    // A label made a moment ago must be on the server before a clip can carry it.
    let waiting = lock(&app.state::<AppState>().library).pending_label_syncs().map_or(true, |p| !p.is_empty());
    if waiting {
        sync_with(&app, &client, &saved).await;
    }
    client.put_json_empty(&saved.token, &format!("/api/clips/{id}/labels"), &clip_labels_body(&labels)).await.map_err(|e| failed(&data_dir, &saved, e))?;
    let server = ServerFields { labels: Some(labels), ..Default::default() };
    if let Err(e) = lock(&app.state::<AppState>().library).apply_server(id, &server) {
        crate::elog!("klipt: can't save the labels of upload {id} locally: {e}");
    }
    Ok(())
}

/// Syncs the labels in the background (after a change); quietly does nothing when logged out.
pub fn spawn_sync(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Ok((saved, client, _)) = login(&app, TIMEOUT) {
            sync_with(&app, &client, &saved).await;
        }
    });
}

/// Sends the label changes made here, then takes the server's list. Best effort: what fails
/// stays pending for the next sync.
pub async fn sync_with(app: &AppHandle, client: &ApiClient, saved: &Auth) {
    let _one = SYNCING.lock().await;
    let pending = match lock(&app.state::<AppState>().library).pending_label_syncs() {
        Ok(p) => p,
        Err(e) => return crate::elog!("klipt: can't read label changes to sync: {e}"),
    };
    for (label, what) in pending {
        let path = format!("/api/labels/{}", label.id);
        let result = if what == "delete" {
            client.delete(&saved.token, &path).await
        } else {
            client.put_json(&saved.token, &path, &json!({ "name": label.name, "color": label.color })).await.map(drop)
        };
        let state = app.state::<AppState>();
        let library = lock(&state.library);
        let done = match result {
            Ok(()) => library.clear_label_sync(&label, &what),
            // Refused for good: an old server without labels (404 on every call) keeps them
            // pending instead, so only a known refusal of this label drops it.
            Err(ApiError::Server { status: 400, .. }) => library.drop_label(&label.id),
            Err(e) => {
                crate::elog!("klipt: can't sync label {} yet: {e}", label.id);
                // Offline or an old server: no point trying the rest, or taking the list.
                return;
            }
        };
        if let Err(e) = done {
            crate::elog!("klipt: can't save the sync of label {}: {e}", label.id);
        }
    }
    match client.get_json(&saved.token, "/api/labels", &[]).await {
        Ok(list) => {
            let labels: Vec<Label> = serde_json::from_value(list).unwrap_or_default();
            if let Err(e) = lock(&app.state::<AppState>().library).replace_labels_from_server(&labels) {
                crate::elog!("klipt: can't save the server's labels: {e}");
            }
        }
        Err(e) => crate::elog!("klipt: can't fetch labels: {e}"),
    }
}

/// The labels JSON of a server clip, as `PUT /api/clips/:id/labels` takes it.
pub fn clip_labels_body(labels: &[String]) -> Value {
    json!({ "labels": labels })
}
