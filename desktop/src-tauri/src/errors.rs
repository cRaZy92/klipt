//! One error type for the app core. Commands return it to the UI serialized as
//! `{ code, message }`: `code` is stable for the UI to branch on, `message` is friendly
//! English for the user. Raw details (paths, ffmpeg stderr, SQL errors) only go to the log.

use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

use crate::settings::FieldError;
use crate::upload::{ApiError, UploadError};

pub type Result<T, E = AppError> = std::result::Result<T, E>;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("clip {0} not found in the library")]
    ClipNotFound(String),
    #[error("ffmpeg/ffprobe not found")]
    ToolsMissing,
    #[error("{tool} failed: {detail}")]
    ToolFailed { tool: &'static str, detail: String },
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("invalid settings: {0:?}")]
    InvalidSettings(Vec<FieldError>),
    #[error("recorder helper not found: {0}")]
    RecorderMissing(String),
    #[error("recorder failed: {0}")]
    RecorderFailed(String),
    #[error("not recording")]
    NotRecording,
    /// Between attempts to start the recorder (e.g. waiting for a busy GPU encoder).
    #[error("the recorder is still starting")]
    RecorderStarting,
    #[error("the shortcut is taken by another app")]
    HotkeyTaken,
    #[error("can't set up the global shortcut: {0}")]
    HotkeyUnavailable(String),
    #[error("the global shortcut stopped working")]
    HotkeyLost,
    #[error("not logged in to the server")]
    Unauthorized,
    #[error("wrong username or password")]
    WrongCredentials,
    #[error("invalid server address")]
    InvalidServerAddress,
    #[error("no Klipt server at that address: {0}")]
    ServerNotFound(String),
    #[error("invalid clip title")]
    InvalidTitle,
    #[error("the clip is already uploading")]
    AlreadyUploading,
    #[error("the clip's video file is missing")]
    FileMissing,
    /// Bigger than the server takes. `size` is the clip's size (or an estimate) and `limit` the
    /// server's, each when known.
    #[error("too big to upload ({size:?} bytes, the server takes {limit:?})")]
    TooBig { size: Option<u64>, limit: Option<u64> },
    #[error("the clip is busy uploading or exporting")]
    ClipBusy,
    #[error("the export would overwrite the original clip")]
    OverwriteOriginal,
    #[error("internal error: {0}")]
    Internal(String),
    /// The server said no, with a message for the user (wrong password, name too long…).
    #[error("refused: {0}")]
    Refused(String),
    #[error("can't reach the server: {0}")]
    Network(String),
    #[error("server error: {0}")]
    ServerError(String),
    #[error("the server rejected the video: {0}")]
    InvalidVideo(String),
    #[error("i/o: {0}")]
    Io(#[from] std::io::Error),
    #[error("database: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
}

impl From<ApiError> for AppError {
    fn from(e: ApiError) -> Self {
        match e {
            ApiError::Unauthorized => AppError::Unauthorized,
            ApiError::Network(d) => AppError::Network(d),
            ApiError::Server { status: 413, .. } => AppError::TooBig { size: None, limit: None },
            ApiError::Server { status, code } => AppError::ServerError(format!("{status} {code}")),
            ApiError::InvalidVideo(d) => AppError::InvalidVideo(d),
            ApiError::Disabled(why) => AppError::Refused(crate::i18n::tf("refusal.accountDisabled", &[("why", &why)])),
        }
    }
}

impl From<UploadError> for AppError {
    fn from(e: UploadError) -> Self {
        match e {
            UploadError::Api(e) => e.into(),
            UploadError::Io(e) => AppError::Io(e),
        }
    }
}

impl AppError {
    /// Whether an upload that ended with this error should carry on at the next launch: the
    /// connection or the login went away, not a refusal of this clip.
    pub fn keeps_upload_queued(&self) -> bool {
        match self {
            AppError::Network(_) | AppError::Unauthorized | AppError::Io(_) => true,
            AppError::ServerError(detail) => {
                let status: u16 = detail.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(0);
                matches!(status, 0 | 408 | 429) || status >= 500
            }
            _ => false,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            AppError::ClipNotFound(_) => "clip_not_found",
            AppError::ToolsMissing => "tools_missing",
            AppError::ToolFailed { .. } => "tool_failed",
            AppError::InvalidInput(_) => "invalid_input",
            AppError::InvalidSettings(_) => "invalid_settings",
            AppError::RecorderMissing(_) => "recorder_missing",
            AppError::RecorderFailed(_) => "recorder_failed",
            AppError::NotRecording => "not_recording",
            AppError::RecorderStarting => "recorder_starting",
            AppError::HotkeyTaken => "hotkey_taken",
            AppError::HotkeyUnavailable(_) | AppError::HotkeyLost => "hotkey_unavailable",
            AppError::Unauthorized => "unauthorized",
            AppError::WrongCredentials => "wrong_credentials",
            AppError::InvalidServerAddress => "invalid_server_address",
            AppError::ServerNotFound(_) => "server_not_found",
            AppError::InvalidTitle => "invalid_title",
            AppError::AlreadyUploading => "already_uploading",
            AppError::FileMissing => "file_missing",
            AppError::TooBig { .. } => "too_big",
            AppError::ClipBusy => "clip_busy",
            AppError::OverwriteOriginal => "overwrite_original",
            AppError::Internal(_) => "internal",
            AppError::Refused(_) => "refused",
            AppError::Network(_) => "network",
            AppError::ServerError(_) => "server_error",
            AppError::InvalidVideo(_) => "invalid_video",
            AppError::Io(_) => "io",
            AppError::Db(_) => "database",
            AppError::Json(_) => "json",
        }
    }

    /// What the user sees, in the app's language. Never contains raw codes or internal details.
    pub fn user_message(&self) -> String {
        use crate::i18n::{t, tf};
        match self {
            AppError::ClipNotFound(_) => t("error.clipNotFound"),
            AppError::ToolsMissing => t("error.toolsMissing"),
            AppError::ToolFailed { .. } => t("error.toolFailed"),
            AppError::InvalidInput(_) => t("error.invalidInput"),
            AppError::InvalidSettings(_) => t("error.invalidSettings"),
            AppError::RecorderMissing(_) if cfg!(target_os = "linux") => t("error.recorderMissingLinux"),
            AppError::RecorderMissing(_) => t("error.recorderMissing"),
            AppError::RecorderFailed(_) => t("error.recorderFailed"),
            AppError::NotRecording => t("error.notRecording"),
            AppError::RecorderStarting => t("error.recorderStarting"),
            AppError::HotkeyTaken => t("error.hotkeyTaken"),
            AppError::HotkeyUnavailable(_) => t("error.hotkeyUnavailable"),
            AppError::HotkeyLost => t("error.hotkeyLost"),
            AppError::Unauthorized => t("error.unauthorized"),
            AppError::WrongCredentials => t("error.wrongCredentials"),
            AppError::InvalidServerAddress => t("error.invalidServerAddress"),
            AppError::ServerNotFound(_) => t("error.serverNotFound"),
            AppError::InvalidTitle => t("error.invalidTitle"),
            AppError::AlreadyUploading => t("error.alreadyUploading"),
            AppError::FileMissing => t("error.fileMissing"),
            AppError::TooBig { size, limit } => match (size, limit) {
                (Some(size), Some(limit)) => {
                    tf("error.tooBigBoth", &[("size", &gigabytes(*size)), ("limit", &gigabytes(*limit))])
                }
                (None, Some(limit)) => tf("error.tooBigLimit", &[("limit", &gigabytes(*limit))]),
                (Some(size), None) => tf("error.tooBigSize", &[("size", &gigabytes(*size))]),
                (None, None) => t("error.tooBig"),
            },
            AppError::ClipBusy => t("error.clipBusy"),
            AppError::OverwriteOriginal => t("error.overwriteOriginal"),
            AppError::Internal(_) => t("error.internal"),
            AppError::Refused(message) => message.clone(),
            AppError::Network(_) => t("error.network"),
            AppError::ServerError(_) => t("error.serverError"),
            AppError::InvalidVideo(_) => t("error.invalidVideo"),
            AppError::Io(e) if e.kind() == std::io::ErrorKind::PermissionDenied => t("error.permissionDenied"),
            AppError::Io(_) => t("error.io"),
            AppError::Db(_) | AppError::Json(_) => t("error.data"),
        }
    }
}

/// A size for the user, in GB as file managers count them (1 GB = 1024³ bytes): "2 GB", "4.4 GB".
fn gigabytes(bytes: u64) -> String {
    let gb = bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    let shown = if gb >= 10.0 { format!("{gb:.0}") } else { format!("{gb:.1}") };
    format!("{} GB", shown.strip_suffix(".0").unwrap_or(&shown))
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let fields = match self {
            AppError::InvalidSettings(fields) => Some(fields),
            _ => None,
        };
        let mut s = serializer.serialize_struct("AppError", if fields.is_some() { 3 } else { 2 })?;
        s.serialize_field("code", self.code())?;
        s.serialize_field("message", &self.user_message())?;
        if let Some(fields) = fields {
            s.serialize_field("fields", fields)?;
        }
        s.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_code_and_friendly_message_without_internal_details() {
        let e = AppError::ToolFailed { tool: "ffprobe", detail: "C:\\secret\\path: moov atom not found".into() };
        let json = serde_json::to_value(&e).unwrap();
        assert_eq!(json["code"], "tool_failed");
        let text = json.to_string();
        assert!(!text.contains("moov") && !text.contains("secret"), "{text}");
    }

    #[test]
    fn invalid_settings_carry_the_field_errors() {
        let e = AppError::InvalidSettings(vec![FieldError {
            field: "fps",
            message: "Frame rate must be 30 or 60.".into(),
        }]);
        let json = serde_json::to_value(&e).unwrap();
        assert_eq!(json["fields"][0]["field"], "fps");
    }

    #[test]
    fn too_big_says_the_sizes_it_knows() {
        const GB: u64 = 1024 * 1024 * 1024;
        let message = |size, limit| AppError::TooBig { size, limit }.user_message();
        assert_eq!(
            message(Some(4_757_298_198), Some(2 * GB)),
            "Too big to upload: this clip is about 4.4 GB and the server takes up to 2 GB. Make it shorter and try again."
        );
        assert_eq!(message(None, Some(24 * GB)), "Too big to upload: the server takes clips up to 24 GB. Make it shorter and try again.");
        assert_eq!(message(Some(GB / 2), None), "Too big to upload: the server refused this 0.5 GB clip. Make it shorter and try again.");
        assert_eq!(
            AppError::from(ApiError::Server { status: 413, code: "unknown".into() }).code(),
            "too_big"
        );
    }

    #[test]
    fn upload_failures_that_wait_for_next_launch() {
        for e in [
            AppError::Network("x".into()),
            AppError::Unauthorized,
            AppError::ServerError("503 busy".into()),
            AppError::ServerError("0 bad_location".into()),
            AppError::ServerError("429 slow".into()),
            AppError::ServerError("408 timeout".into()),
            AppError::Io(std::io::Error::other("connection reset")),
        ] {
            assert!(e.keeps_upload_queued(), "{e:?}");
        }
        for e in [
            AppError::ServerError("413 too_big".into()),
            AppError::TooBig { size: None, limit: None },
            AppError::InvalidVideo("x".into()),
            AppError::FileMissing,
            AppError::ToolFailed { tool: "ffmpeg", detail: "x".into() },
            AppError::ClipNotFound("c".into()),
            AppError::Refused("no".into()),
        ] {
            assert!(!e.keeps_upload_queued(), "{e:?}");
        }
    }
}
