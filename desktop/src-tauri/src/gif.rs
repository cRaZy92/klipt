//! GIFs for reactions: the editor's trim (with cuts, zooms, blurs, subtitles and the input
//! display, as an export has them) becomes a small looping GIF, uploaded to the server's
//! `/api/gifs`. Its link is the picture itself, so pasting it into Discord shows only the GIF and
//! Discord's ☆ favourites keep it.

use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use tauri::AppHandle;

use crate::errors::{AppError, Result};
use crate::ffmpeg::Tools;
use crate::server_clips::{checked_id, failed, login};

/// The longest GIF: past that it's a clip, and the file gets too big for Discord to load quickly.
pub const MAX_GIF_MS: u64 = 10_000;
/// The size a GIF aims under: Discord shows bigger ones, but slowly.
const TARGET_BYTES: u64 = 8 * 1024 * 1024;
/// What the server takes at most (its MAX_GIF_BYTES).
const MAX_BYTES: u64 = 15 * 1024 * 1024;
/// Tried in order until the GIF fits TARGET_BYTES: (longest side in px, frames per second).
const STEPS: [(u32, u32); 3] = [(480, 15), (360, 15), (270, 12)];
const TIMEOUT: Duration = Duration::from_secs(60);

/// The ffmpeg arguments turning the video `input` into a looping GIF `output`, its longer side at
/// most `side` px, at `fps`: one palette made for the whole GIF (only what changes between
/// frames counts), a light ordered dither, and only the changed part of each frame stored.
pub fn gif_args(input: &Path, output: &Path, side: u32, fps: u32) -> Vec<String> {
    let filter = format!(
        "fps={fps},scale='min({side},iw)':'min({side},ih)':force_original_aspect_ratio=decrease:flags=lanczos,\
         split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle"
    );
    let mut args: Vec<String> = ["-hide_banner", "-nostdin", "-y", "-i"].map(String::from).into();
    args.push(input.to_string_lossy().into_owned());
    args.extend(["-filter_complex".into(), filter, "-an".into(), "-loop".into(), "0".into()]);
    args.extend(["-f", "gif", "-progress", "pipe:1", "-nostats"].map(String::from));
    args.push(output.to_string_lossy().into_owned());
    args
}

/// Encodes `video` (`duration_ms` long) as a GIF at `output`, smaller each step until it fits
/// TARGET_BYTES (the last step is kept if it fits what the server takes). `progress` gets 0..=1.
pub fn encode(tools: &Tools, video: &Path, output: &Path, duration_ms: u64, mut progress: impl FnMut(f32)) -> Result<u64> {
    let cwd = output.parent().unwrap_or(Path::new("."));
    let expected_us = (duration_ms.max(1) as f64) * 1000.0;
    let steps = STEPS.len() as f32;
    for (i, (side, fps)) in STEPS.into_iter().enumerate() {
        let mut step = |p: f32| progress((i as f32 + p) / steps);
        crate::export::run(tools, &gif_args(video, output, side, fps), cwd, expected_us, &mut step)?;
        let size = std::fs::metadata(output).map(|m| m.len()).unwrap_or(0);
        if size == 0 {
            return Err(AppError::ToolFailed { tool: "ffmpeg", detail: "the GIF came out empty".into() });
        }
        if size <= TARGET_BYTES || (i + 1 == STEPS.len() && size <= MAX_BYTES) {
            progress(1.0);
            return Ok(size);
        }
    }
    let _ = std::fs::remove_file(output);
    Err(AppError::Refused(crate::i18n::t("gif.tooBig")))
}

/// Uploads the GIF at `path` titled `title`; returns the server's answer (id, url, size…).
pub async fn upload(app: &AppHandle, path: &Path, title: &str) -> Result<Value> {
    let bytes = tokio::fs::read(path).await?;
    let (saved, client, data_dir) = login(app, TIMEOUT)?;
    let query = [("title", title.to_string())];
    client.post_bytes(&saved.token, "/api/gifs", &query, "image/gif", bytes).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Your GIFs on the server, newest first.
#[tauri::command]
pub async fn list_gifs(app: AppHandle) -> Result<Value> {
    let (saved, client, data_dir) = login(&app, TIMEOUT)?;
    client.get_json(&saved.token, "/api/gifs", &[]).await.map_err(|e| failed(&data_dir, &saved, e))
}

/// Deletes one of your GIFs: its link stops working (also in Discord favourites).
#[tauri::command]
pub async fn delete_gif(app: AppHandle, id: String) -> Result<()> {
    let id = checked_id(&id)?;
    let (saved, client, data_dir) = login(&app, TIMEOUT)?;
    client.delete(&saved.token, &format!("/api/gifs/{id}")).await.map_err(|e| failed(&data_dir, &saved, e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ffmpeg::tests::{fixture, tools};

    #[test]
    fn args_cap_the_longer_side_and_loop() {
        let joined = gif_args(Path::new("in.mp4"), Path::new("out.gif"), 480, 15).join(" ");
        assert!(joined.contains("fps=15,scale='min(480,iw)':'min(480,ih)':force_original_aspect_ratio=decrease"), "{joined}");
        assert!(joined.contains("-an -loop 0 -f gif"), "{joined}");
        assert!(joined.ends_with("out.gif"), "{joined}");
    }

    #[test]
    fn encodes_a_small_looping_gif() {
        let tools = tools();
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("g.gif");
        let mut last = 0.0;
        let size = encode(&tools, fixture(), &out, 2000, |p| last = p).unwrap();
        assert!(size > 0 && size <= TARGET_BYTES, "{size}");
        assert_eq!(last, 1.0);
        let info = crate::ffmpeg::probe(&tools, &out).unwrap();
        assert!(info.width <= 480 && info.height <= 480, "{}x{}", info.width, info.height);
    }
}
