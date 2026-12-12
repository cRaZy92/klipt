//! The Klipt server's JSON API (see `packages/shared/src/api.ts`): login, me, logout, finalize.

use std::time::Duration;

use reqwest::{Response, StatusCode};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum ApiError {
    #[error("unauthorized")]
    Unauthorized,
    #[error("network: {0}")]
    Network(String),
    #[error("server answered {status} ({code})")]
    Server { status: u16, code: String },
    #[error("the server couldn't read the video: {0}")]
    InvalidVideo(String),
    /// The right password on an account an admin disabled; the server's words say why.
    #[error("account disabled: {0}")]
    Disabled(String),
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Me {
    pub id: String,
    pub username: String,
    /// The display name as set; missing from older servers.
    #[serde(default)]
    pub custom_name: Option<String>,
    pub is_admin: bool,
    /// Their picture; None draws the initial (and on servers without pictures).
    #[serde(default)]
    pub avatar_url: Option<String>,
    /// Equipped accent, theme, frame and banner, as the server sent them.
    #[serde(default)]
    pub looks: Option<serde_json::Value>,
    /// "friends" or "public"; missing from older servers.
    #[serde(default)]
    pub profile_visibility: Option<String>,
    /// The Favorites album shows on the profile; missing from older servers.
    #[serde(default)]
    pub show_favorites: Option<bool>,
}

#[derive(Clone, PartialEq, Deserialize)]
pub struct Session {
    pub token: String,
    pub me: Me,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session").field("token", &"<redacted>").field("me", &self.me).finish()
    }
}

/// Where a clip is listed (its link works for anyone in all three). Older servers, and uploads
/// queued by older versions of this app, say "feed" for what is now Friends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    Link,
    #[serde(alias = "feed")]
    Friends,
    Public,
}

impl Visibility {
    pub fn as_str(self) -> &'static str {
        match self {
            Visibility::Link => "link",
            Visibility::Friends => "friends",
            Visibility::Public => "public",
        }
    }

    /// A value as stored in the library ("feed" from older versions is Friends); unknown is Link.
    pub fn parse(s: &str) -> Visibility {
        match s {
            "feed" | "friends" => Visibility::Friends,
            "public" => Visibility::Public,
            _ => Visibility::Link,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizeRequest {
    pub upload_id: String,
    pub title: String,
    /// `None` for an unknown game; serialized as `null`, never `""`.
    pub game_name: Option<String>,
    pub steam_app_id: Option<u32>,
    pub visibility: Visibility,
    /// The thumbnail's frame in the uploaded (trimmed) video; `None` lets the server pick.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_ms: Option<u64>,
    /// Friends in the clip, by username.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tagged: Vec<String>,
    /// People in the clip who aren't on Klipt, by name.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub guests: Vec<String>,
    /// The server clip whose video this upload replaces (same link); `None` makes a new clip.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    /// High: the server keeps the video as uploaded instead of compressing it (admins only).
    #[serde(skip_serializing_if = "UploadQuality::is_standard")]
    pub quality: UploadQuality,
    /// Your albums to put the clip in, by id (the server skips any that's gone or full).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub albums: Vec<String>,
    /// When the clip was recorded (ISO 8601, see `recorded_iso`); `None` for one made from others.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recorded_at: Option<String>,
}

/// A recording date (Unix ms) as the server takes it: ISO 8601 in UTC, to the millisecond. None
/// for a time that isn't one (the server refuses dates before 2000 anyway).
pub fn recorded_iso(unix_ms: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(unix_ms)
        .filter(|_| unix_ms > 0)
        .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UploadQuality {
    #[default]
    Standard,
    High,
}

impl UploadQuality {
    fn is_standard(&self) -> bool {
        *self == UploadQuality::Standard
    }
}

/// The server's `Clip`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerClip {
    pub id: String,
    pub title: String,
    pub game_name: Option<String>,
    pub steam_app_id: Option<u32>,
    pub visibility: Visibility,
    pub duration_ms: u64,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
    pub created_at: String,
    pub share_url: String,
    pub video_url: String,
    pub thumbnail_url: String,
    /// The share link works as a Discord embed. A long clip's embed copy is made in the background
    /// first; servers from before this answer without it, and their links are always ready.
    #[serde(default = "ready")]
    pub share_ready: bool,
    /// The server is still compressing it: `queued` or `running` (null when done or never).
    #[serde(default)]
    pub processing: Option<String>,
    /// When it was recorded; servers from before this don't say.
    #[serde(default)]
    pub recorded_at: Option<String>,
}

fn ready() -> bool {
    true
}

/// How long finalize keeps retrying while the server is still processing the upload.
#[derive(Debug, Clone, Copy)]
pub struct FinalizeOptions {
    pub poll_interval: Duration,
    pub max_wait: Duration,
}

impl Default for FinalizeOptions {
    fn default() -> Self {
        FinalizeOptions { poll_interval: Duration::from_secs(3), max_wait: Duration::from_secs(10 * 60) }
    }
}

#[derive(Deserialize)]
struct ErrorBody {
    error: Option<String>,
    message: Option<String>,
}

/// Turns a non-success response into the matching `ApiError`.
pub(crate) async fn error_from(resp: Response) -> ApiError {
    let status = resp.status();
    let body: Option<ErrorBody> = resp.json().await.ok();
    error_from_parts(status, body.as_ref().and_then(|b| b.error.clone()), body.and_then(|b| b.message))
}

fn error_from_parts(status: StatusCode, code: Option<String>, message: Option<String>) -> ApiError {
    match status {
        StatusCode::UNAUTHORIZED if code.as_deref() == Some("account_disabled") => {
            ApiError::Disabled(message.unwrap_or_default())
        }
        StatusCode::UNAUTHORIZED => ApiError::Unauthorized,
        StatusCode::UNPROCESSABLE_ENTITY => {
            ApiError::InvalidVideo(message.or(code).unwrap_or_else(|| "invalid video".into()))
        }
        _ => ApiError::Server { status: status.as_u16(), code: code.unwrap_or_else(|| "unknown".into()) },
    }
}

pub(crate) fn network(e: reqwest::Error) -> ApiError {
    ApiError::Network(e.without_url().to_string())
}

#[derive(Clone)]
pub struct ApiClient {
    base: String,
    pub(crate) http: reqwest::Client,
}

impl ApiClient {
    pub fn new(base_url: &str) -> Result<ApiClient, ApiError> {
        // Generous: one tus chunk is sent as a single request.
        ApiClient::with_timeout(base_url, Duration::from_secs(120))
    }

    pub fn with_timeout(base_url: &str, timeout: Duration) -> Result<ApiClient, ApiError> {
        ApiClient::build(base_url, |b| b.connect_timeout(Duration::from_secs(15).min(timeout)).timeout(timeout))
    }

    /// For a download of any length (all your clips as one zip): no limit on the whole transfer,
    /// only on the server going quiet for `quiet`.
    pub fn for_long_download(base_url: &str, quiet: Duration) -> Result<ApiClient, ApiError> {
        ApiClient::build(base_url, |b| b.connect_timeout(Duration::from_secs(15).min(quiet)).read_timeout(quiet))
    }

    fn build(
        base_url: &str,
        timeouts: impl FnOnce(reqwest::ClientBuilder) -> reqwest::ClientBuilder,
    ) -> Result<ApiClient, ApiError> {
        // rustls needs a crypto provider; `ring` avoids a C toolchain on Windows. Already
        // installed is fine.
        let _ = rustls::crypto::ring::default_provider().install_default();
        let base = base_url.trim().trim_end_matches('/').to_string();
        match reqwest::Url::parse(&base) {
            Ok(u) if matches!(u.scheme(), "http" | "https") => {}
            _ => return Err(ApiError::Network("invalid server address".into())),
        }
        // Tells the server this app knows the visibilities link/friends/public (older apps get
        // 'feed' instead, see the server's compat/legacyVisibility.ts).
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("x-klipt-api", reqwest::header::HeaderValue::from_static("2"));
        let http = timeouts(reqwest::Client::builder().default_headers(headers)).build().map_err(network)?;
        Ok(ApiClient { base, http })
    }

    pub(crate) fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    /// Whether `url` is on this server (same scheme, host and port), so it may get our token.
    pub(crate) fn same_origin(&self, url: &str) -> bool {
        match (reqwest::Url::parse(&self.base), reqwest::Url::parse(url)) {
            (Ok(a), Ok(b)) => a.origin() == b.origin(),
            _ => false,
        }
    }

    /// Resolves a `Location` header (absolute or relative) against the server address.
    pub(crate) fn resolve(&self, location: &str) -> Result<String, ApiError> {
        reqwest::Url::parse(&format!("{}/", self.base))
            .and_then(|base| base.join(location))
            .map(String::from)
            .map_err(|_| ApiError::Server { status: 0, code: "bad_location".into() })
    }

    pub async fn login(&self, username: &str, password: &str, device_name: &str) -> Result<Session, ApiError> {
        let resp = self
            .http
            .post(self.url("/api/auth/login"))
            .json(&serde_json::json!({
                "username": username,
                "password": password,
                "client": "desktop",
                "deviceName": device_name,
            }))
            .send()
            .await
            .map_err(network)?;
        parse_json(resp).await
    }

    pub async fn me(&self, token: &str) -> Result<Me, ApiError> {
        let resp = self.http.get(self.url("/api/me")).bearer_auth(token).send().await.map_err(network)?;
        parse_json(resp).await
    }

    /// An authenticated GET of a JSON API path, returned as-is (the feed and game lists).
    pub async fn get_json(&self, token: &str, path: &str, query: &[(&str, String)]) -> Result<serde_json::Value, ApiError> {
        let mut url = reqwest::Url::parse(&self.url(path)).map_err(|_| ApiError::Network("invalid server address".into()))?;
        url.query_pairs_mut().extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        let resp = self.http.get(url).bearer_auth(token).send().await.map_err(network)?;
        parse_json(resp).await
    }

    /// An authenticated PATCH of a JSON API path; returns the answer as-is.
    pub async fn patch_json(&self, token: &str, path: &str, body: &serde_json::Value) -> Result<serde_json::Value, ApiError> {
        let resp = self.http.patch(self.url(path)).bearer_auth(token).json(body).send().await.map_err(network)?;
        parse_json(resp).await
    }

    /// An authenticated POST of JSON; returns the answer, or `Null` for a 204.
    pub async fn post_json(
        &self,
        token: &str,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value, ApiError> {
        let resp = self.http.post(self.url(path)).bearer_auth(token).json(body).send().await.map_err(network)?;
        if resp.status() == StatusCode::NO_CONTENT
            || resp.status() == StatusCode::CREATED && resp.content_length() == Some(0)
        {
            return Ok(serde_json::Value::Null);
        }
        parse_json(resp).await
    }

    /// An authenticated POST with no body, for actions that answer 204 (counting a view).
    pub async fn post_empty(&self, token: &str, path: &str) -> Result<(), ApiError> {
        let resp = self.http.post(self.url(path)).bearer_auth(token).send().await.map_err(network)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(error_from(resp).await)
        }
    }

    /// An authenticated PUT of raw bytes (a picture); returns the JSON answer.
    pub async fn put_bytes(&self, token: &str, path: &str, content_type: &str, body: Vec<u8>) -> Result<serde_json::Value, ApiError> {
        let resp = self
            .http
            .put(self.url(path))
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body)
            .send()
            .await
            .map_err(network)?;
        parse_json(resp).await
    }

    /// An authenticated POST of raw bytes (a GIF) with `query`; returns the JSON answer.
    pub async fn post_bytes(
        &self,
        token: &str,
        path: &str,
        query: &[(&str, String)],
        content_type: &str,
        body: Vec<u8>,
    ) -> Result<serde_json::Value, ApiError> {
        let mut url = reqwest::Url::parse(&self.url(path)).map_err(|_| ApiError::Network("invalid server address".into()))?;
        url.query_pairs_mut().extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        let resp = self
            .http
            .post(url)
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body)
            .send()
            .await
            .map_err(network)?;
        parse_json(resp).await
    }

    /// An authenticated PUT of JSON; returns the answer as-is.
    pub async fn put_json(&self, token: &str, path: &str, body: &serde_json::Value) -> Result<serde_json::Value, ApiError> {
        let resp = self.http.put(self.url(path)).bearer_auth(token).json(body).send().await.map_err(network)?;
        parse_json(resp).await
    }

    /// An authenticated PUT of JSON for actions that answer 204 (a clip's labels).
    pub async fn put_json_empty(&self, token: &str, path: &str, body: &serde_json::Value) -> Result<(), ApiError> {
        let resp = self.http.put(self.url(path)).bearer_auth(token).json(body).send().await.map_err(network)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(error_from(resp).await)
        }
    }

    /// An authenticated DELETE that answers with JSON.
    pub async fn delete_json(&self, token: &str, path: &str) -> Result<serde_json::Value, ApiError> {
        let resp = self.http.delete(self.url(path)).bearer_auth(token).send().await.map_err(network)?;
        parse_json(resp).await
    }

    /// An authenticated PUT with no body, for actions that answer 204 (starring a clip).
    pub async fn put_empty(&self, token: &str, path: &str) -> Result<(), ApiError> {
        let resp = self.http.put(self.url(path)).bearer_auth(token).send().await.map_err(network)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(error_from(resp).await)
        }
    }

    /// An authenticated GET of a plain-text API path (a problem report's log).
    pub async fn get_text(&self, token: &str, path: &str) -> Result<String, ApiError> {
        let resp = self.http.get(self.url(path)).bearer_auth(token).send().await.map_err(network)?;
        if !resp.status().is_success() {
            return Err(error_from(resp).await);
        }
        resp.text().await.map_err(network)
    }

    /// An unauthenticated POST of JSON (signing up, a recovery code); returns the answer.
    pub async fn post_public(&self, path: &str, body: &serde_json::Value) -> Result<serde_json::Value, ApiError> {
        let resp = self.http.post(self.url(path)).json(body).send().await.map_err(network)?;
        parse_json(resp).await
    }

    /// An authenticated DELETE of an API path.
    /// A DELETE with a JSON body (deleting the account takes the password).
    pub async fn delete_with_body(&self, token: &str, path: &str, body: &serde_json::Value) -> Result<(), ApiError> {
        let resp = self.http.delete(self.url(path)).bearer_auth(token).json(body).send().await.map_err(network)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(error_from(resp).await)
        }
    }

    pub async fn delete(&self, token: &str, path: &str) -> Result<(), ApiError> {
        let resp = self.http.delete(self.url(path)).bearer_auth(token).send().await.map_err(network)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(error_from(resp).await)
        }
    }

    /// Starts downloading `url`, which must be on this server; the caller reads the body.
    /// An authenticated GET of a file from an API path (all your clips as a zip), to read in chunks.
    pub async fn get_file(&self, token: &str, path: &str) -> Result<Response, ApiError> {
        let resp = self.http.get(self.url(path)).bearer_auth(token).send().await.map_err(network)?;
        if resp.status().is_success() {
            Ok(resp)
        } else {
            Err(error_from(resp).await)
        }
    }

    pub async fn get_media(&self, url: &str) -> Result<Response, ApiError> {
        if !self.same_origin(url) {
            return Err(ApiError::Network("the video isn't on this server".into()));
        }
        let resp = self.http.get(url).send().await.map_err(network)?;
        if resp.status().is_success() {
            Ok(resp)
        } else {
            Err(error_from(resp).await)
        }
    }

    pub async fn logout(&self, token: &str) -> Result<(), ApiError> {
        let resp = self.http.post(self.url("/api/auth/logout")).bearer_auth(token).send().await.map_err(network)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(error_from(resp).await)
        }
    }

    pub async fn finalize(&self, token: &str, req: &FinalizeRequest) -> Result<ServerClip, ApiError> {
        self.finalize_with(token, req, FinalizeOptions::default()).await
    }

    /// 201 (new clip) and 200 (a repeat finalize of the same upload, or a replaced clip) both give
    /// the clip; 409 `upload_finalizing` means the server is still working on it, so wait and ask
    /// again. When the clip to replace is gone (`replace_missing`), the upload becomes a new clip.
    pub async fn finalize_with(
        &self,
        token: &str,
        req: &FinalizeRequest,
        opts: FinalizeOptions,
    ) -> Result<ServerClip, ApiError> {
        let mut req = req.clone();
        // The server rejects "" for a game; an unknown game is null.
        req.game_name = req.game_name.take().map(|g| g.trim().to_string()).filter(|g| !g.is_empty());
        let started = tokio::time::Instant::now();
        loop {
            let resp = self.http.post(self.url("/api/clips")).bearer_auth(token).json(&req).send().await.map_err(network)?;
            if resp.status() == StatusCode::NOT_FOUND && req.replaces.is_some() {
                let err = error_from(resp).await;
                if !matches!(&err, ApiError::Server { code, .. } if code == "replace_missing") {
                    return Err(err);
                }
                req.replaces = None;
                continue;
            }
            if resp.status() == StatusCode::CONFLICT {
                let err = error_from(resp).await;
                let finalizing = matches!(&err, ApiError::Server { code, .. } if code == "upload_finalizing");
                if !finalizing || started.elapsed() + opts.poll_interval > opts.max_wait {
                    return Err(err);
                }
                tokio::time::sleep(opts.poll_interval).await;
                continue;
            }
            return parse_json(resp).await;
        }
    }
}

async fn parse_json<T: serde::de::DeserializeOwned>(resp: Response) -> Result<T, ApiError> {
    if !resp.status().is_success() {
        return Err(error_from(resp).await);
    }
    let status = resp.status().as_u16();
    resp.json().await.map_err(|_| ApiError::Server { status, code: "bad_response".into() })
}
