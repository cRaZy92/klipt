use std::sync::Mutex;
use std::time::Duration;

use wiremock::matchers::{body_json, header, method, path};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};

use super::api::*;
use super::auth::{self, Auth};
use super::tus::{self, TusOptions, UploadError};
use crate::errors::AppError;

const BODY: &[u8] = b"0123456789abcdefghij"; // 20 bytes: chunks of 8 -> 8, 8, 4

fn clip_json() -> serde_json::Value {
    serde_json::json!({
        "id": "abcdefghijkl", "title": "Nice", "gameName": null, "steamAppId": null, "visibility": "feed",
        "durationMs": 1000, "width": 1920, "height": 1080, "sizeBytes": 20,
        "createdAt": "2026-01-01T00:00:00.000Z", "owner": {"username": "adam"},
        "shareUrl": "https://x/c/abcdefghijkl", "videoUrl": "https://x/media/abcdefghijkl.mp4",
        "thumbnailUrl": "https://x/media/abcdefghijkl.jpg"
    })
}

fn fast(chunk: u64) -> TusOptions {
    TusOptions { chunk_size: chunk, backoff: vec![Duration::from_millis(5); 5] }
}

fn file() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("clip.mp4");
    std::fs::write(&p, BODY).unwrap();
    (dir, p)
}

fn offset_of(r: &Request) -> u64 {
    r.headers.get("upload-offset").unwrap().to_str().unwrap().parse().unwrap()
}

fn created(server: &MockServer) -> Mock {
    Mock::given(method("POST")).and(path("/api/uploads")).and(header("upload-length", "20")).and(header("tus-resumable", "1.0.0")).and(header("authorization", "Bearer tok")).respond_with(
        ResponseTemplate::new(201).insert_header("Location", format!("{}/api/uploads/up1", server.uri()).as_str()),
    )
}

fn patch_ok(from: u64, to: u64) -> Mock {
    Mock::given(method("PATCH"))
        .and(path("/api/uploads/up1"))
        .and(header("upload-offset", from.to_string().as_str()))
        .and(header("tus-resumable", "1.0.0"))
        .and(header("content-type", "application/offset+octet-stream"))
        // Sent with its length, not chunked: the server needs it.
        .and(header("content-length", (to - from).to_string().as_str()))
        .respond_with(ResponseTemplate::new(204).insert_header("Upload-Offset", to.to_string().as_str()))
}

fn req() -> FinalizeRequest {
    FinalizeRequest {
        upload_id: "up1".into(),
        title: "Nice".into(),
        game_name: Some("".into()),
        steam_app_id: None,
        visibility: Visibility::Friends,
        thumbnail_ms: None,
        tagged: Vec::new(),
        guests: Vec::new(),
        replaces: None,
        quality: UploadQuality::Standard,
        albums: Vec::new(),
        recorded_at: None,
    }
}

#[tokio::test]
async fn finalize_sends_replaces_and_falls_back_to_a_new_clip_when_it_is_gone() {
    let server = MockServer::start().await;
    let mut gone = req();
    gone.replaces = Some("zzzzzzzzzzzz".into());
    let mut sent = serde_json::to_value(&gone).unwrap();
    sent["gameName"] = serde_json::Value::Null;
    Mock::given(method("POST")).and(path("/api/clips")).and(body_json(&sent))
        .respond_with(ResponseTemplate::new(404).set_body_json(serde_json::json!({"error": "replace_missing"})))
        .expect(1).mount(&server).await;
    sent.as_object_mut().unwrap().remove("replaces");
    Mock::given(method("POST")).and(path("/api/clips")).and(body_json(&sent))
        .respond_with(ResponseTemplate::new(201).set_body_json(clip_json())).expect(1).mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    assert_eq!(client.finalize("tok", &gone).await.unwrap().id, "abcdefghijkl");
}

#[tokio::test]
async fn finalize_404_for_the_upload_itself_is_not_retried() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/clips"))
        .respond_with(ResponseTemplate::new(404).set_body_json(serde_json::json!({"error": "not_found"})))
        .expect(1).mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let mut r = req();
    r.replaces = Some("zzzzzzzzzzzz".into());
    let err = client.finalize("tok", &r).await.unwrap_err();
    assert_eq!(err, ApiError::Server { status: 404, code: "not_found".into() });
}

#[tokio::test]
async fn happy_path_uploads_in_chunks_then_finalizes() {
    let server = MockServer::start().await;
    created(&server).expect(1).mount(&server).await;
    patch_ok(0, 8).expect(1).mount(&server).await;
    patch_ok(8, 16).expect(1).mount(&server).await;
    patch_ok(16, 20).expect(1).mount(&server).await;
    Mock::given(method("POST"))
        .and(path("/api/clips"))
        .and(header("authorization", "Bearer tok"))
        .and(body_json(serde_json::json!({
            "uploadId": "up1", "title": "Nice", "gameName": null, "steamAppId": null, "visibility": "friends"
        })))
        .respond_with(ResponseTemplate::new(201).set_body_json(clip_json()))
        .expect(1)
        .mount(&server)
        .await;

    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    let progress = Mutex::new(vec![]);
    let persisted = Mutex::new(vec![]);
    let out = tus::upload_with(
        &client, "tok", &f, None,
        |a, b| progress.lock().unwrap().push((a, b)),
        |u, o| persisted.lock().unwrap().push((u.to_string(), o)),
        &fast(8),
    )
    .await
    .unwrap();
    assert_eq!(out.upload_id, "up1");
    // Progress inside a chunk is timing-dependent; every chunk end is reported, in order.
    let progress = progress.lock().unwrap();
    assert!(progress.windows(2).all(|w| w[0].0 <= w[1].0), "{progress:?}");
    assert!(progress.iter().all(|&(_, total)| total == 20));
    for end in [8, 16, 20] {
        assert!(progress.contains(&(end, 20)), "{progress:?}");
    }
    let persisted = persisted.lock().unwrap();
    assert_eq!(persisted.last().unwrap().1, 20);
    assert!(persisted.iter().all(|(u, _)| u.ends_with("/api/uploads/up1")));

    let clip = client.finalize("tok", &req()).await.unwrap();
    assert_eq!(clip.id, "abcdefghijkl");
}

#[tokio::test]
async fn progress_is_reported_while_a_chunk_is_still_being_sent() {
    let server = MockServer::start().await;
    let len: u64 = 1024 * 1024;
    Mock::given(method("POST")).and(path("/api/uploads"))
        .respond_with(ResponseTemplate::new(201).insert_header("Location", format!("{}/api/uploads/up1", server.uri()).as_str()))
        .mount(&server).await;
    // The server answers slowly, so the chunk is in flight across several progress ticks.
    Mock::given(method("PATCH")).and(path("/api/uploads/up1"))
        .respond_with(ResponseTemplate::new(204).insert_header("Upload-Offset", len.to_string().as_str()).set_delay(Duration::from_millis(400)))
        .expect(1)
        .mount(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let f = dir.path().join("big.mp4");
    std::fs::write(&f, vec![7u8; len as usize]).unwrap();
    let client = ApiClient::new(&server.uri()).unwrap();
    let progress = Mutex::new(vec![]);
    tus::upload_with(&client, "tok", &f, None, |a, _| progress.lock().unwrap().push(a), |_, _| {}, &fast(len)).await.unwrap();
    let progress = progress.lock().unwrap();
    assert!(progress.iter().any(|&a| a > 0 && a < len), "nothing between the chunk ends: {progress:?}");
    assert_eq!(progress.last(), Some(&len));
}

#[tokio::test]
async fn relative_location_is_resolved_against_the_base_url() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/uploads"))
        .respond_with(ResponseTemplate::new(201).insert_header("Location", "/api/uploads/up1"))
        .mount(&server).await;
    patch_ok(0, 20).expect(1).mount(&server).await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    let out = tus::upload_with(&client, "tok", &f, None, |_, _| {}, |_, _| {}, &fast(64)).await.unwrap();
    assert_eq!(out.upload_id, "up1");
    assert_eq!(out.upload_url, format!("{}/api/uploads/up1", server.uri()));
}

#[tokio::test]
async fn dropped_connection_resumes_from_the_offset_the_head_reports() {
    let server = MockServer::start().await;
    created(&server).expect(1).mount(&server).await;
    patch_ok(0, 8).expect(1).mount(&server).await;
    // Chunk 2 hangs past the client timeout once (the connection "drops"), though the server
    // did receive it: HEAD says 16, so the next PATCH must start at 16, not at 8.
    Mock::given(method("PATCH")).and(path("/api/uploads/up1")).and(header("upload-offset", "8"))
        .respond_with(ResponseTemplate::new(204).insert_header("Upload-Offset", "16").set_delay(Duration::from_millis(600)))
        .up_to_n_times(1).expect(1).with_priority(1).mount(&server).await;
    Mock::given(method("HEAD")).and(path("/api/uploads/up1"))
        .respond_with(ResponseTemplate::new(200).insert_header("Upload-Offset", "16").insert_header("Upload-Length", "20"))
        .expect(1).mount(&server).await;
    patch_ok(16, 20).expect(1).mount(&server).await;

    let (_d, f) = file();
    let client = ApiClient::with_timeout(&server.uri(), Duration::from_millis(150)).unwrap();
    let out = tus::upload_with(&client, "tok", &f, None, |_, _| {}, |_, _| {}, &fast(8)).await.unwrap();
    assert_eq!(out.upload_id, "up1");

    let reqs = server.received_requests().await.unwrap();
    let patches: Vec<u64> = reqs.iter().filter(|r| r.method.as_str() == "PATCH").map(offset_of).collect();
    assert_eq!(patches, vec![0, 8, 16]);
    let last = reqs.iter().rfind(|r| r.method.as_str() == "PATCH").unwrap();
    assert_eq!(last.body, &BODY[16..]);
}

#[tokio::test]
async fn a_5xx_on_patch_is_retried_via_head() {
    let server = MockServer::start().await;
    created(&server).mount(&server).await;
    Mock::given(method("PATCH")).and(header("upload-offset", "0")).respond_with(ResponseTemplate::new(503))
        .up_to_n_times(1).with_priority(1).mount(&server).await;
    Mock::given(method("HEAD")).respond_with(ResponseTemplate::new(200).insert_header("Upload-Offset", "0")).expect(1).mount(&server).await;
    patch_ok(0, 20).expect(1).mount(&server).await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    tus::upload_with(&client, "tok", &f, None, |_, _| {}, |_, _| {}, &fast(64)).await.unwrap();
}

#[tokio::test]
async fn gives_up_with_network_after_five_retries() {
    let server = MockServer::start().await;
    created(&server).mount(&server).await;
    Mock::given(method("PATCH")).respond_with(ResponseTemplate::new(503)).expect(6).mount(&server).await;
    Mock::given(method("HEAD")).respond_with(ResponseTemplate::new(200).insert_header("Upload-Offset", "0")).mount(&server).await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    let err = tus::upload_with(&client, "tok", &f, None, |_, _| {}, |_, _| {}, &fast(64)).await.unwrap_err();
    assert!(matches!(err, UploadError::Api(ApiError::Network(_))), "{err:?}");
}

#[tokio::test]
async fn a_server_low_on_disk_is_retried_and_says_so() {
    let server = MockServer::start().await;
    created(&server).mount(&server).await;
    Mock::given(method("PATCH")).respond_with(ResponseTemplate::new(507)).expect(6).mount(&server).await;
    Mock::given(method("HEAD")).respond_with(ResponseTemplate::new(200).insert_header("Upload-Offset", "0")).mount(&server).await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    let err = tus::upload_with(&client, "tok", &f, None, |_, _| {}, |_, _| {}, &fast(64)).await.unwrap_err();
    // A Network error keeps the upload queued for the next try.
    assert!(matches!(&err, UploadError::Api(ApiError::Network(d)) if d.contains("disk space")), "{err:?}");
}

#[tokio::test]
async fn unauthorized_patch_fails_immediately_without_retries() {
    let server = MockServer::start().await;
    created(&server).mount(&server).await;
    Mock::given(method("PATCH")).respond_with(ResponseTemplate::new(401)).expect(1).mount(&server).await;
    Mock::given(method("HEAD")).respond_with(ResponseTemplate::new(200)).expect(0).mount(&server).await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    let err = tus::upload_with(&client, "tok", &f, None, |_, _| {}, |_, _| {}, &fast(8)).await.unwrap_err();
    assert!(matches!(err, UploadError::Api(ApiError::Unauthorized)), "{err:?}");
}

#[tokio::test]
async fn resume_continues_from_the_head_offset_not_the_saved_one() {
    let server = MockServer::start().await;
    Mock::given(method("HEAD")).and(path("/api/uploads/up1"))
        .respond_with(ResponseTemplate::new(200).insert_header("Upload-Offset", "16").insert_header("Upload-Length", "20"))
        .expect(1).mount(&server).await;
    patch_ok(16, 20).expect(1).mount(&server).await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    let url = format!("{}/api/uploads/up1", server.uri());
    let out = tus::upload_with(&client, "tok", &f, Some((url, 8)), |_, _| {}, |_, _| {}, &fast(8)).await.unwrap();
    assert_eq!(out.upload_id, "up1");
}

#[tokio::test]
async fn expired_upload_on_resume_starts_a_fresh_one() {
    let server = MockServer::start().await;
    Mock::given(method("HEAD")).and(path("/api/uploads/old")).respond_with(ResponseTemplate::new(404)).expect(1).mount(&server).await;
    created(&server).expect(1).mount(&server).await;
    patch_ok(0, 20).expect(1).mount(&server).await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    let url = format!("{}/api/uploads/old", server.uri());
    let out = tus::upload_with(&client, "tok", &f, Some((url, 8)), |_, _| {}, |_, _| {}, &fast(64)).await.unwrap();
    assert_eq!(out.upload_id, "up1");
}

#[tokio::test]
async fn finalize_409_finalizing_then_200_succeeds() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/clips"))
        .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({"error": "upload_finalizing"})))
        .up_to_n_times(2).with_priority(1).expect(2).mount(&server).await;
    Mock::given(method("POST")).and(path("/api/clips")).respond_with(ResponseTemplate::new(200).set_body_json(clip_json())).expect(1).mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let opts = FinalizeOptions { poll_interval: Duration::from_millis(5), max_wait: Duration::from_secs(5) };
    assert_eq!(client.finalize_with("tok", &req(), opts).await.unwrap().id, "abcdefghijkl");
}

#[tokio::test]
async fn finalize_gives_up_when_still_finalizing_after_max_wait_and_other_409s_are_server_errors() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/clips"))
        .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({"error": "upload_finalizing"})))
        .mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let opts = FinalizeOptions { poll_interval: Duration::from_millis(5), max_wait: Duration::from_millis(40) };
    let err = client.finalize_with("tok", &req(), opts).await.unwrap_err();
    assert_eq!(err, ApiError::Server { status: 409, code: "upload_finalizing".into() });

    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/clips"))
        .respond_with(ResponseTemplate::new(409).set_body_json(serde_json::json!({"error": "upload_incomplete"})))
        .expect(1).mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let err = client.finalize("tok", &req()).await.unwrap_err();
    assert_eq!(err, ApiError::Server { status: 409, code: "upload_incomplete".into() });
}

#[tokio::test]
async fn finalize_422_is_invalid_video_with_the_server_message() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/clips"))
        .respond_with(ResponseTemplate::new(422).set_body_json(serde_json::json!({"error": "corrupt_video", "message": "That video file is damaged."})))
        .mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let err = client.finalize("tok", &req()).await.unwrap_err();
    assert_eq!(err, ApiError::InvalidVideo("That video file is damaged.".into()));
}

#[tokio::test]
async fn login_sends_desktop_client_and_returns_the_session() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/auth/login"))
        .and(body_json(serde_json::json!({"username": "adam", "password": "pw", "client": "desktop", "deviceName": "box"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"token": "tok", "me": {"id": "1", "username": "adam", "isAdmin": true}})))
        .expect(1).mount(&server).await;
    Mock::given(method("GET")).and(path("/api/me")).and(header("authorization", "Bearer tok"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"id": "1", "username": "adam", "isAdmin": true})))
        .mount(&server).await;
    let client = ApiClient::new(&format!("{}/", server.uri())).unwrap();
    let s = client.login("adam", "pw", "box").await.unwrap();
    assert_eq!((s.token.as_str(), s.me.username.as_str()), ("tok", "adam"));
    assert!(client.me("tok").await.unwrap().is_admin);
}

#[tokio::test]
async fn login_401_is_unauthorized() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/auth/login"))
        .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({"error": "invalid_credentials"})))
        .mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    assert_eq!(client.login("a", "b", "c").await.unwrap_err(), ApiError::Unauthorized);
}

#[tokio::test]
async fn login_to_a_disabled_account_says_why() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/auth/login"))
        .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({"error": "account_disabled", "message": "An admin disabled your account for spam or scams."})))
        .mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let err = client.login("a", "b", "c").await.unwrap_err();
    assert_eq!(err, ApiError::Disabled("An admin disabled your account for spam or scams.".into()));
    let shown = crate::commands::login_error(err);
    assert!(matches!(&shown, crate::errors::AppError::Refused(m) if m.starts_with("An admin disabled your account for spam or scams.")), "{shown:?}");
}

#[tokio::test]
async fn unreachable_server_is_a_network_error() {
    let client = ApiClient::new("http://127.0.0.1:1").unwrap();
    assert!(matches!(client.login("a", "b", "c").await, Err(ApiError::Network(_))));
}

#[test]
fn api_errors_map_to_friendly_app_errors() {
    let cases = [
        (ApiError::Unauthorized, "unauthorized", "Your session has expired. Please log in again."),
        (ApiError::Network("x".into()), "network", "Can't reach the Klipt server. Check your connection and try again."),
        (ApiError::Server { status: 500, code: "boom".into() }, "server_error", "The server had a problem. Try again in a moment."),
        (ApiError::InvalidVideo("m".into()), "invalid_video", "The server couldn't read this video. It may be damaged."),
    ];
    for (api, code, message) in cases {
        let app = AppError::from(api);
        assert_eq!((app.code(), app.user_message().as_str()), (code, message));
    }
}

#[test]
fn auth_round_trips_and_clears() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(auth::load(dir.path()), None);
    let a = Auth {
        server_url: "https://clips.example.com".into(),
        token: "t".into(),
        username: "adam".into(),
        display_name: None,
        is_admin: false,
        avatar_url: None,
        looks: None,
        profile_visibility: None,
        show_favorites: None,
    };
    auth::save(dir.path(), &a).unwrap();
    auth::save(dir.path(), &a).unwrap(); // overwrite works
    assert_eq!(auth::load(dir.path()), Some(a));
    let raw: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.path().join("auth.json")).unwrap()).unwrap();
    assert_eq!(raw["serverUrl"], "https://clips.example.com");
    auth::clear(dir.path()).unwrap();
    auth::clear(dir.path()).unwrap();
    assert_eq!(auth::load(dir.path()), None);
}

#[cfg(unix)]
#[test]
fn auth_file_is_private() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let a = Auth { server_url: "u".into(), token: "t".into(), username: "n".into(), display_name: None, is_admin: false, avatar_url: None, looks: None, profile_visibility: None, show_favorites: None };
    auth::save(dir.path(), &a).unwrap();
    let mode = std::fs::metadata(dir.path().join("auth.json")).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[tokio::test]
async fn get_json_sends_the_token_and_encoded_query() {
    use wiremock::matchers::query_param;
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/clips"))
        .and(header("authorization", "Bearer tok"))
        .and(query_param("scope", "feed"))
        .and(query_param("game", "A & B"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"items": [], "nextCursor": null})))
        .expect(1)
        .mount(&server)
        .await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let body = client
        .get_json("tok", "/api/clips", &[("scope", "feed".into()), ("game", "A & B".into())])
        .await
        .unwrap();
    assert_eq!(body["nextCursor"], serde_json::Value::Null);
    Mock::given(method("GET")).and(path("/api/games")).respond_with(ResponseTemplate::new(401)).mount(&server).await;
    assert_eq!(client.get_json("tok", "/api/games", &[]).await.unwrap_err(), ApiError::Unauthorized);
}

#[tokio::test]
async fn a_saved_upload_url_on_another_server_is_not_resumed() {
    let server = MockServer::start().await;
    let other = MockServer::start().await;
    Mock::given(method("HEAD")).respond_with(ResponseTemplate::new(200)).expect(0).mount(&other).await;
    created(&server).expect(1).mount(&server).await;
    patch_ok(0, 20).expect(1).mount(&server).await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    let resume = Some((format!("{}/api/uploads/old", other.uri()), 8));
    let out = tus::upload_with(&client, "tok", &f, resume, |_, _| {}, |_, _| {}, &fast(32)).await.unwrap();
    assert_eq!(out.upload_id, "up1");
}

#[tokio::test]
async fn failures_that_still_advance_the_upload_do_not_use_up_the_retries() {
    let server = MockServer::start().await;
    created(&server).expect(1).mount(&server).await;
    // Every PATCH "fails" (500) yet the server keeps 2 more bytes each time, as a slow link
    // whose requests time out after delivering part of the chunk would.
    let offset = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let o = offset.clone();
    Mock::given(method("PATCH"))
        .respond_with(move |_: &Request| {
            o.fetch_add(2, std::sync::atomic::Ordering::SeqCst);
            ResponseTemplate::new(500)
        })
        .mount(&server)
        .await;
    let o = offset.clone();
    Mock::given(method("HEAD"))
        .respond_with(move |_: &Request| {
            let now = o.load(std::sync::atomic::Ordering::SeqCst).min(20);
            ResponseTemplate::new(200).insert_header("Upload-Offset", now.to_string().as_str()).insert_header("Upload-Length", "20")
        })
        .mount(&server)
        .await;
    let (_d, f) = file();
    let client = ApiClient::new(&server.uri()).unwrap();
    // 10 failing PATCHes (20 bytes / 2) is more than the 5 backoff steps; it must still finish.
    let out = tus::upload_with(&client, "tok", &f, None, |_, _| {}, |_, _| {}, &fast(32)).await.unwrap();
    assert_eq!(out.upload_id, "up1");
}

#[test]
fn finalize_sends_quality_only_when_high() {
    let standard = serde_json::to_value(req()).unwrap();
    assert!(standard.get("quality").is_none(), "older servers never see it");
    let high = serde_json::to_value(FinalizeRequest { quality: UploadQuality::High, ..req() }).unwrap();
    assert_eq!(high["quality"], "high");
}

#[test]
fn finalize_sends_guests_only_when_some_are_tagged() {
    assert!(serde_json::to_value(req()).unwrap().get("guests").is_none());
    let tagged = serde_json::to_value(FinalizeRequest { guests: vec!["Erik".into()], ..req() }).unwrap();
    assert_eq!(tagged["guests"], serde_json::json!(["Erik"]));
}

#[test]
fn finalize_sends_albums_only_when_some_are_picked() {
    assert!(serde_json::to_value(req()).unwrap().get("albums").is_none());
    let picked = serde_json::to_value(FinalizeRequest { albums: vec!["album0000001".into()], ..req() }).unwrap();
    assert_eq!(picked["albums"], serde_json::json!(["album0000001"]));
}

#[test]
fn finalize_sends_the_recording_date_in_utc_to_the_millisecond() {
    assert!(serde_json::to_value(req()).unwrap().get("recordedAt").is_none());
    let at = crate::upload::api::recorded_iso(1_678_645_800_123);
    assert_eq!(at.as_deref(), Some("2023-03-12T18:30:00.123Z"));
    let dated = serde_json::to_value(FinalizeRequest { recorded_at: at, ..req() }).unwrap();
    assert_eq!(dated["recordedAt"], "2023-03-12T18:30:00.123Z");
    assert_eq!(crate::upload::api::recorded_iso(0), None);
}

#[test]
fn a_clip_from_an_older_server_is_ready_to_share() {
    let mut clip = serde_json::json!({
        "id": "abcdefghijkl", "title": "Ace", "gameName": null, "steamAppId": null, "visibility": "feed",
        "durationMs": 1000, "width": 1280, "height": 720, "sizeBytes": 10, "createdAt": "2026-11-26T00:00:00Z",
        "shareUrl": "https://k/c/abcdefghijkl", "videoUrl": "https://k/media/a.mp4", "thumbnailUrl": "https://k/media/a.jpg"
    });
    let old: crate::upload::api::ServerClip = serde_json::from_value(clip.clone()).unwrap();
    assert!(old.share_ready);
    clip["shareReady"] = serde_json::json!(false);
    let waiting: crate::upload::api::ServerClip = serde_json::from_value(clip).unwrap();
    assert!(!waiting.share_ready);
}

#[test]
fn visibility_reads_old_feed_as_friends() {
    let old: Visibility = serde_json::from_str("\"feed\"").unwrap();
    assert_eq!(old, Visibility::Friends);
    assert_eq!(serde_json::to_string(&Visibility::Friends).unwrap(), "\"friends\"");
    assert_eq!(serde_json::from_str::<Visibility>("\"public\"").unwrap(), Visibility::Public);
    assert_eq!(Visibility::Friends.as_str(), "friends");
}

#[tokio::test]
async fn every_request_says_it_knows_three_visibilities() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/me"))
        .and(header("x-klipt-api", "2"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "ok": true })))
        .mount(&server)
        .await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let got = client.get_json("tok", "/api/me", &[]).await.unwrap();
    assert_eq!(got["ok"], true);
}

#[tokio::test]
async fn reads_the_servers_upload_limit() {
    let server = MockServer::start().await;
    Mock::given(method("OPTIONS"))
        .and(path("/api/uploads"))
        .respond_with(ResponseTemplate::new(204).insert_header("Tus-Max-Size", "2147483648"))
        .mount(&server)
        .await;
    let client = ApiClient::new(&server.uri()).unwrap();
    assert_eq!(tus::max_size(&client).await, Some(2_147_483_648));
    // No header (or no server): unknown, and the upload learns from a 413 instead.
    let bare = MockServer::start().await;
    assert_eq!(tus::max_size(&ApiClient::new(&bare.uri()).unwrap()).await, None);
    assert_eq!(tus::max_size(&ApiClient::new("http://127.0.0.1:1").unwrap()).await, None);
}

#[tokio::test]
async fn a_413_on_create_is_too_big() {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/api/uploads")).respond_with(ResponseTemplate::new(413).set_body_string("Maximum size exceeded\n")).mount(&server).await;
    let client = ApiClient::new(&server.uri()).unwrap();
    let (_dir, p) = file();
    let err = tus::upload_with(&client, "tok", &p, None, |_, _| {}, |_, _| {}, &fast(8)).await.unwrap_err();
    let err = AppError::from(err);
    assert_eq!(err.code(), "too_big");
    assert!(!err.keeps_upload_queued());
}
