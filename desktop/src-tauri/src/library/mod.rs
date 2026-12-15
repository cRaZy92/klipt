//! The local clip library: one SQLite row per saved clip, plus generated thumbnails.

mod db;
pub use db::{validate_audio_ranges, validate_blurs, validate_cuts, validate_edit, validate_input_display, validate_subtitles, validate_zooms};

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub use db::{move_file, Library, ServerFields, TrashedClip, UncheckedClip, TRASH_DAYS, TRASH_DIR};

/// A video clip or a screenshot (a PNG): both live in the library.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipKind {
    #[default]
    Clip,
    Screenshot,
}

impl ClipKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ClipKind::Clip => "clip",
            ClipKind::Screenshot => "screenshot",
        }
    }
}

/// What the library tells about the user's activity, for achievements (see `Library::activity`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LocalActivity {
    pub clips_saved: u64,
    pub screenshots: u64,
    /// Length of everything recorded here (clips and full recordings).
    pub recorded_ms: u64,
    pub recordings: u64,
    pub imports: u64,
    /// Different games with clips.
    pub games: u64,
    /// The editor tools used and the odd moments, as the server names them (`cut`, `nightOwl`…).
    pub firsts: Vec<&'static str>,
}

/// What the save flow knows about a fresh clip.
#[derive(Debug, Clone, PartialEq)]
pub struct NewClip {
    pub path: PathBuf,
    /// Unix time in milliseconds.
    pub created_at: i64,
    pub duration_ms: u64,
    pub width: u32,
    pub height: u32,
    pub has_mic: bool,
    pub game_name: Option<String>,
    pub steam_app_id: Option<u32>,
    pub exe: Option<String>,
    pub title: String,
    /// Voice chat apps (Discord…) were recorded on their own track (Linux).
    pub has_voice: bool,
    pub kind: ClipKind,
    /// A full recording (started and stopped by the user), not a replay-buffer clip.
    pub is_recording: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: String,
    pub path: PathBuf,
    /// Unix time in milliseconds.
    pub created_at: i64,
    pub duration_ms: u64,
    pub width: u32,
    pub height: u32,
    pub has_mic: bool,
    pub game_name: Option<String>,
    pub steam_app_id: Option<u32>,
    pub exe: Option<String>,
    pub title: String,
    pub trim_start_ms: Option<u64>,
    pub trim_end_ms: Option<u64>,
    pub game_volume: f32,
    pub mic_volume: f32,
    pub server_clip_id: Option<String>,
    pub share_url: Option<String>,
    pub visibility: Option<String>,
    pub upload_id: Option<String>,
    pub upload_offset: Option<u64>,
    /// Starred: shown under Favorites and never deleted by the automatic cleanup.
    pub favorite: bool,
    /// The thumbnail's frame (ms into the video file); `None` = automatic.
    pub thumbnail_ms: Option<u64>,
    /// Voice chat has its own audio track, after the game and mic tracks.
    pub has_voice: bool,
    pub voice_volume: f32,
    /// The whole clip's volume, applied after the tracks are mixed.
    pub master_volume: f32,
    pub kind: ClipKind,
    /// A full recording (started and stopped by the user), not a replay-buffer clip.
    pub is_recording: bool,
    /// Volumes of the other audio tracks (imported clips with more tracks), by track index.
    pub extra_volumes: BTreeMap<u32, f32>,
    /// Uploads and exports blur the picture: a clip where only the sound matters.
    pub blur_video: bool,
    /// Parts removed in the editor (ms into the video file), sorted, inside the trim.
    pub removed_ranges: Vec<CutRange>,
    /// Zooms set in the editor (ms into the video file), sorted, never overlapping.
    pub zoom_ranges: Vec<ZoomRange>,
    /// Parts of the picture blurred in the editor (ms into the video file), sorted, never overlapping.
    pub blur_ranges: Vec<BlurRange>,
    /// Subtitles typed in the editor (ms into the video file), sorted, never overlapping.
    pub subtitles: Vec<SubtitleRange>,
    /// Parts of audio tracks muted or turned down in the editor (ms into the video file), sorted
    /// by track, then time; never overlapping on one track.
    pub audio_ranges: Vec<AudioRange>,
    /// The editor's input display; None until it's first turned on.
    pub input_display: Option<InputDisplay>,
    /// Your labels on it (ids of `Label`s), in the labels' order.
    pub labels: Vec<String>,
    /// Meme effects placed in the editor (ms into the video file), sorted by time.
    pub effects: Vec<EffectAt>,
    /// The volume of every effect's sound.
    pub effects_volume: f32,
}

/// A meme effect from the server's pack, placed in a clip at `at_ms` (into the video file).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectAt {
    pub effect_id: String,
    pub at_ms: u64,
}

/// One of your labels for sorting clips ("used", "needs edit"). Synced through your account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Label {
    /// A lower-case UUID made by the app.
    pub id: String,
    pub name: String,
    /// One of `LABEL_COLORS`.
    pub color: String,
}

/// The colours a label can have (the server's list too).
pub const LABEL_COLORS: [&str; 8] = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];
/// Longest label name, in characters.
pub const MAX_LABEL_NAME: usize = 32;

/// The editor's input display (keys pressed in the clip, drawn onto the video).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputDisplay {
    pub on: bool,
    /// The display's centre, as fractions of the frame's width and height.
    pub x: f64,
    pub y: f64,
    pub size: DisplaySize,
    /// Moves the presses later (positive) or earlier, when a clip's timing is off.
    pub offset_ms: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DisplaySize {
    S,
    M,
    L,
}

/// A part of a clip removed in the editor, `start_ms..end_ms` into the video file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CutRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

/// The least a zoom magnifies.
pub const MIN_ZOOM: f32 = 1.25;
/// The most a zoom magnifies: past this, 1080p footage turns to mush.
pub const MAX_ZOOM: f32 = 4.0;
/// The shortest a zoom can be.
pub const MIN_ZOOM_MS: u64 = 500;

/// A zoom set in the editor: during `start_ms..end_ms` (into the video file) the picture eases
/// into `zoom`× and back out. `x` and `y` (0–1) place the zoomed area within the slack: its left
/// edge is at `x · (1 − 1/zoom)` of the frame's width, and the same for `y` and the height.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoomRange {
    pub start_ms: u64,
    pub end_ms: u64,
    pub zoom: f32,
    pub x: f32,
    pub y: f32,
}

/// The shortest a blurred part can be.
pub const MIN_BLUR_MS: u64 = 300;

/// A part of the clip whose picture is blurred: during `start_ms..end_ms` (into the video file)
/// uploads and exports blur the whole picture, as "Blur video" does for the whole clip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlurRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

/// The shortest a subtitle can be.
pub const MIN_SUBTITLE_MS: u64 = 300;
/// The longest a subtitle's text can be, in characters.
pub const MAX_SUBTITLE_CHARS: usize = 200;

/// A subtitle typed in the editor: `text` (one line) shows during `start_ms..end_ms` (into the
/// video file), drawn onto the picture in exports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleRange {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

/// The shortest part of a lane that can be muted or turned down.
pub const MIN_AUDIO_RANGE_MS: u64 = 200;

/// The loudest an audio part can be turned up to: twice its track's volume (+6 dB).
pub const MAX_AUDIO_LEVEL: f32 = 2.0;

/// A part of one audio track muted or turned down in the editor: during `start_ms..end_ms` (into
/// the video file) track `track` (0 = the game, then mic, voice chat and any others, as the file
/// has them) plays at `level` (0 = silent, 1 = as it is, up to `MAX_AUDIO_LEVEL` = turned up) of
/// its volume. The video isn't cut.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioRange {
    pub track: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    pub level: f32,
}

impl Clip {
    /// The audio track index of the mic, if the clip has one (the game is always track 0).
    pub fn mic_track(&self) -> Option<u32> {
        self.has_mic.then_some(1)
    }

    /// The audio track index of voice chat, if the clip has one: right after the game and mic.
    pub fn voice_track(&self) -> Option<u32> {
        self.has_voice.then_some(if self.has_mic { 2 } else { 1 })
    }
}

/// A clip as the library screen shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipView {
    #[serde(flatten)]
    pub clip: Clip,
    /// The video file is gone (deleted in Explorer or Dolphin, or its drive is unplugged).
    pub file_missing: bool,
    /// Set only when the thumbnail has been generated.
    pub thumb_path: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Sort {
    #[default]
    NewestFirst,
    OldestFirst,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListFilter {
    /// Only clips tagged with this game.
    pub game: Option<String>,
    pub sort: Sort,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameCount {
    pub name: String,
    pub steam_app_id: Option<u32>,
    pub count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trim {
    pub start_ms: Option<u64>,
    pub end_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Volumes {
    pub game: f32,
    pub mic: f32,
    pub voice: f32,
    /// The whole mix.
    pub master: f32,
    /// The other audio tracks, by track index (missing = 1).
    pub extra: BTreeMap<u32, f32>,
}

impl Default for Volumes {
    fn default() -> Self {
        Volumes { game: 1.0, mic: 1.0, voice: 1.0, master: 1.0, extra: BTreeMap::new() }
    }
}

/// An upload started but not finished, remembered so it carries on after a restart.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpload {
    pub clip_id: String,
    pub title: String,
    pub visibility: crate::upload::Visibility,
    /// Friends in the clip, by username.
    pub tagged: Vec<String>,
    /// Replace the video at the clip's existing link.
    pub replace: bool,
    /// Unix ms when it was first queued.
    pub queued_at_ms: i64,
    /// An admin's high-quality upload (see `commands::upload_clip`).
    pub high_quality: bool,
    /// Server albums to put the clip in, by id.
    pub albums: Vec<String>,
    /// People in the clip who aren't on Klipt, by name.
    pub guests: Vec<String>,
}
