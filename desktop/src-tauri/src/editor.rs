//! The clip editor's file work: the per-track audio it plays, saving an edit (which makes any
//! cached upload export stale), and exporting a copy. The Tauri commands are in `commands`.
//!
//! The editor never touches the clip's video file: an edit is only the trim and volumes stored in
//! the library, applied when a clip is exported or uploaded.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::commands::Uploads;
use crate::errors::{AppError, Result};
use crate::export::{Edit, Tracks};
use crate::ffmpeg::{self, Tools};
use crate::library::{Clip, Library, Trim, Volumes};

/// Where the editor's copies of the game and mic audio of clip `id` are cached:
/// `<cache>/edit/<id>-game.m4a` and `<cache>/edit/<id>-mic.m4a`.
pub fn edit_audio_paths(cache_dir: &Path, id: &str) -> (PathBuf, PathBuf) {
    let dir = cache_dir.join("edit");
    (dir.join(format!("{id}-game.m4a")), dir.join(format!("{id}-mic.m4a")))
}

/// The editor's copy of the voice chat audio of clip `id`: `<cache>/edit/<id>-voice.m4a`.
pub fn voice_audio_path(cache_dir: &Path, id: &str) -> PathBuf {
    cache_dir.join("edit").join(format!("{id}-voice.m4a"))
}

/// The editor's copy of another audio track `track` of clip `id` (an imported clip's):
/// `<cache>/edit/<id>-track<track>.m4a`.
pub fn extra_audio_path(cache_dir: &Path, id: &str, track: u32) -> PathBuf {
    cache_dir.join("edit").join(format!("{id}-track{track}.m4a"))
}

/// The upload's export of clip `id` (what an interrupted upload resumes from).
pub fn upload_export_path(cache_dir: &Path, id: &str) -> PathBuf {
    cache_dir.join("exports").join(format!("{id}.mp4"))
}

/// The staging name for "Export copy…", kept apart from the upload's export so exporting a copy
/// never disturbs an upload that can resume.
pub fn copy_export_id(id: &str) -> String {
    format!("{id}-copy")
}

/// True when `cached` exists, isn't empty and was written no earlier than `source` was last
/// modified, so it still matches the source.
pub fn is_fresh(cached: &Path, source: &Path) -> bool {
    let (Ok(cached), Ok(source)) = (fs::metadata(cached), fs::metadata(source)) else {
        return false;
    };
    match (cached.modified(), source.modified()) {
        (Ok(c), Ok(s)) => cached.is_file() && cached.len() > 0 && c >= s,
        _ => false,
    }
}

/// Demuxes audio track `track` of `input` into `out` unless a fresh copy is already there.
/// Returns whether it demuxed.
pub fn demux_cached(tools: &Tools, input: &Path, track: u32, out: &Path) -> Result<bool> {
    demux_cached_progress(tools, input, track, out, 0, &mut |_| {})
}

/// Like `demux_cached`, reporting 0..=1 of `duration_ms` through `progress` while it demuxes.
fn demux_cached_progress(
    tools: &Tools,
    input: &Path,
    track: u32,
    out: &Path,
    duration_ms: u64,
    progress: &mut dyn FnMut(f64),
) -> Result<bool> {
    if is_fresh(out, input) {
        return Ok(false);
    }
    ffmpeg::demux_audio_progress(tools, input, track, out, duration_ms, progress)?;
    Ok(true)
}

/// The audio files the editor plays: one per track of the clip.
#[derive(Debug)]
pub struct EditorAudio {
    pub game: PathBuf,
    pub mic: Option<PathBuf>,
    pub voice: Option<PathBuf>,
    /// The other tracks (an imported clip's), by track index.
    pub extra: Vec<(u32, PathBuf)>,
}

/// The game audio and (when the clip has them) mic, voice chat and any other audio tracks of a
/// clip, as separate cached files the editor plays. `audio_tracks` is how many the file has. A
/// track besides the game that can't be read is left out rather than failing.
pub fn prepare_audio(
    tools: &Tools,
    input: &Path,
    tracks: Tracks,
    audio_tracks: u32,
    cache_dir: &Path,
    id: &str,
) -> Result<EditorAudio> {
    prepare_audio_progress(tools, input, tracks, audio_tracks, cache_dir, id, 0, &mut |_, _, _| {})
}

/// Like `prepare_audio`, reporting `(track, of, fraction)` through `progress` as it works: the
/// 0-based track it's on, how many there are, and 0..=1 of that one (of `duration_ms`).
#[allow(clippy::too_many_arguments)]
pub fn prepare_audio_progress(
    tools: &Tools,
    input: &Path,
    tracks: Tracks,
    audio_tracks: u32,
    cache_dir: &Path,
    id: &str,
    duration_ms: u64,
    progress: &mut dyn FnMut(usize, usize, f64),
) -> Result<EditorAudio> {
    let tracks = tracks.present_in(audio_tracks);
    let (game, mic) = edit_audio_paths(cache_dir, id);
    let of = 1 + usize::from(tracks.mic.is_some()) + usize::from(tracks.voice.is_some()) + tracks.extra.len();
    let mut at = 0;
    progress(at, of, 0.0);
    demux_cached_progress(tools, input, 0, &game, duration_ms, &mut |f| progress(at, of, f))?;
    let mut optional = |track: Option<u32>, out: PathBuf, what: &str| {
        let track = track?;
        at += 1;
        progress(at, of, 0.0);
        match demux_cached_progress(tools, input, track, &out, duration_ms, &mut |f| progress(at, of, f)) {
            Ok(_) => Some(out),
            Err(e) => {
                crate::elog!("klipt: clip {id} has no readable {what} track, editing without it: {e}");
                None
            }
        }
    };
    let mic = optional(tracks.mic, mic, "mic");
    let voice = optional(tracks.voice, voice_audio_path(cache_dir, id), "voice chat");
    let extra = tracks
        .extra
        .iter()
        .filter_map(|t| optional(Some(*t), extra_audio_path(cache_dir, id, *t), "audio").map(|p| (*t, p)))
        .collect();
    Ok(EditorAudio { game, mic, voice, extra })
}

/// The edit stored for a clip.
pub fn current_edit(clip: &Clip) -> Edit {
    Edit {
        trim_start_ms: clip.trim_start_ms,
        trim_end_ms: clip.trim_end_ms,
        game_volume: clip.game_volume,
        mic_volume: clip.mic_volume,
        voice_volume: clip.voice_volume,
        master_volume: clip.master_volume,
        extra_volumes: clip.extra_volumes.clone(),
        blur_video: clip.blur_video,
        removed: clip.removed_ranges.clone(),
        zooms: clip.zoom_ranges.clone(),
        blurs: clip.blur_ranges.clone(),
        subtitles: clip.subtitles.clone(),
        audio: clip.audio_ranges.clone(),
        input_display: clip.input_display,
        inputs: Vec::new(),
        effects: clip.effects.clone(),
        effects_volume: clip.effects_volume,
        resolved_effects: Vec::new(),
    }
}

/// Saves the edit of clip `id`. Refused while the clip is uploading or exporting. A changed edit
/// also drops the cached upload export and the upload's resume point, so an interrupted upload
/// can't resume with the old cut. Returns whether anything changed.
pub fn save_edit(library: &Library, uploads: &Uploads, cache_dir: &Path, id: &str, edit: Edit) -> Result<bool> {
    let _busy = uploads.try_begin(id).map_err(|_| AppError::ClipBusy)?;
    let clip = library.get(id)?;
    if current_edit(&clip) == edit {
        return Ok(false);
    }
    // Drop the old cut's upload export first: if that fails, the edit isn't saved either, so a
    // retry still sees a changed edit and cleans up (instead of resuming the old cut's upload).
    let trim = Trim { start_ms: edit.trim_start_ms, end_ms: edit.trim_end_ms };
    let volumes = Volumes {
        game: edit.game_volume,
        mic: edit.mic_volume,
        voice: edit.voice_volume,
        master: edit.master_volume,
        extra: edit.extra_volumes,
    };
    crate::library::validate_edit(trim, &volumes)?;
    crate::library::validate_cuts(trim, &edit.removed, clip.duration_ms)?;
    crate::library::validate_zooms(&edit.zooms, clip.duration_ms)?;
    crate::library::validate_blurs(&edit.blurs, clip.duration_ms)?;
    crate::library::validate_subtitles(&edit.subtitles, clip.duration_ms)?;
    crate::library::validate_audio_ranges(&edit.audio, clip.duration_ms)?;
    if let Some(d) = &edit.input_display {
        crate::library::validate_input_display(d)?;
    }
    crate::effects::validate(&edit.effects, clip.duration_ms)?;
    forget_upload_export(library, cache_dir, id)?;
    library.update_edit(id, trim, &volumes)?;
    library.set_blur_video(id, edit.blur_video)?;
    library.set_removed_ranges(id, &edit.removed)?;
    library.set_zoom_ranges(id, &edit.zooms)?;
    library.set_blur_ranges(id, &edit.blurs)?;
    library.set_subtitles(id, &edit.subtitles)?;
    library.set_audio_ranges(id, &edit.audio)?;
    library.set_input_display(id, edit.input_display.as_ref())?;
    library.set_effects(id, &edit.effects, edit.effects_volume.clamp(0.0, 2.0))?;
    Ok(true)
}

/// Deletes the cached upload export of clip `id` and forgets where its upload stopped.
pub fn forget_upload_export(library: &Library, cache_dir: &Path, id: &str) -> Result<()> {
    remove_if_present(&upload_export_path(cache_dir, id))?;
    library.set_upload_progress(id, None)
}

/// Best-effort cleanup of the editor's cached audio of a clip that was removed.
pub fn remove_edit_cache(cache_dir: &Path, id: &str) {
    let (game, mic) = edit_audio_paths(cache_dir, id);
    let mut files = vec![game, mic, voice_audio_path(cache_dir, id)];
    // An imported clip's other tracks: <id>-track<n>.m4a.
    let prefix = format!("{id}-track");
    if let Ok(entries) = fs::read_dir(cache_dir.join("edit")) {
        files.extend(
            entries.flatten().map(|e| e.path()).filter(|p| {
                p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(&prefix) && n.ends_with(".m4a"))
            }),
        );
    }
    for file in files {
        if let Err(e) = remove_if_present(&file) {
            crate::elog!("klipt: can't delete {}: {e}", file.display());
        }
    }
    let strip = crate::filmstrip::strip_dir(cache_dir, id);
    if let Err(e) = fs::remove_dir_all(&strip) {
        if e.kind() != io::ErrorKind::NotFound {
            crate::elog!("klipt: can't delete {}: {e}", strip.display());
        }
    }
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Whether `a` and `b` name the same file (`b` may not exist yet).
pub fn same_file(a: &Path, b: &Path) -> bool {
    fn canonical(p: &Path) -> PathBuf {
        p.canonicalize()
            .ok()
            .or_else(|| {
                let parent = p.parent()?.canonicalize().ok()?;
                Some(parent.join(p.file_name()?))
            })
            .unwrap_or_else(|| p.to_path_buf())
    }
    a == b || canonical(a) == canonical(b)
}

/// Moves `from` to `to`, replacing `to`. Falls back to copy + delete when a rename can't work
/// (e.g. `to` is on another drive). `from` is gone afterwards either way.
pub fn move_file(from: &Path, to: &Path) -> Result<()> {
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    let copied = fs::copy(from, to);
    let _ = fs::remove_file(from);
    if let Err(e) = copied {
        let _ = fs::remove_file(to);
        return Err(e.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use crate::ffmpeg::tests::{fixture, tools};
    use crate::library::NewClip;
    use std::time::{Duration, SystemTime};

    fn set_mtime(path: &Path, time: SystemTime) {
        fs::File::options().write(true).open(path).unwrap().set_modified(time).unwrap();
    }

    #[test]
    fn edit_files_are_named_per_clip() {
        let (game, mic) = edit_audio_paths(Path::new("/cache"), "abc");
        assert_eq!(game, Path::new("/cache/edit/abc-game.m4a"));
        assert_eq!(mic, Path::new("/cache/edit/abc-mic.m4a"));
        assert_eq!(upload_export_path(Path::new("/cache"), "abc"), Path::new("/cache/exports/abc.mp4"));
        assert_ne!(copy_export_id("abc"), "abc", "a copy never overwrites the upload's export");
    }

    #[test]
    fn a_cache_is_fresh_only_if_written_after_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let (source, cached) = (dir.path().join("clip.mp4"), dir.path().join("game.m4a"));
        fs::write(&source, b"video").unwrap();
        assert!(!is_fresh(&cached, &source), "missing");
        fs::write(&cached, b"").unwrap();
        assert!(!is_fresh(&cached, &source), "empty");
        fs::write(&cached, b"audio").unwrap();
        let now = SystemTime::now();
        set_mtime(&source, now - Duration::from_secs(60));
        set_mtime(&cached, now);
        assert!(is_fresh(&cached, &source));
        set_mtime(&source, now + Duration::from_secs(60));
        assert!(!is_fresh(&cached, &source), "the clip changed after the cache was written");
        assert!(!is_fresh(&cached, &dir.path().join("gone.mp4")), "no source");
    }

    #[test]
    fn demux_is_cached_until_the_clip_changes() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("clip.mp4");
        fs::copy(fixture(), &input).unwrap();
        set_mtime(&input, SystemTime::now() - Duration::from_secs(60));
        let (game, _) = edit_audio_paths(dir.path(), "c");
        assert!(demux_cached(&tools(), &input, 0, &game).unwrap(), "first open demuxes");
        assert!(!demux_cached(&tools(), &input, 0, &game).unwrap(), "second open reuses the file");
        set_mtime(&input, SystemTime::now() + Duration::from_secs(60));
        assert!(demux_cached(&tools(), &input, 0, &game).unwrap(), "a changed clip is demuxed again");
    }

    #[test]
    fn preparing_audio_reports_each_track_as_it_goes() {
        let dir = tempfile::tempdir().unwrap();
        let duration_ms = ffmpeg::probe(&tools(), fixture()).unwrap().duration_ms;
        let mut seen = vec![];
        prepare_audio_progress(
            &tools(),
            fixture(),
            Tracks { mic: Some(1), voice: None, extra: vec![] },
            2,
            dir.path(),
            "p",
            duration_ms,
            &mut |track, of, f| seen.push((track, of, f)),
        )
        .unwrap();
        assert!(seen.iter().all(|&(_, of, f)| of == 2 && (0.0..=1.0).contains(&f)), "{seen:?}");
        assert_eq!(seen.first().map(|s| s.0), Some(0));
        assert_eq!(seen.last().map(|s| s.0), Some(1), "the mic track is reported too: {seen:?}");
        assert!(seen.windows(2).all(|w| w[0].0 <= w[1].0), "tracks go in order: {seen:?}");
    }

    #[test]
    fn audio_for_clips_with_and_without_a_mic() {
        let dir = tempfile::tempdir().unwrap();
        let EditorAudio { game, mic, extra, .. } =
            prepare_audio(&tools(), fixture(), Tracks { mic: Some(1), voice: None, extra: vec![] }, 2, dir.path(), "two").unwrap();
        assert!(extra.is_empty());
        assert_eq!(ffmpeg::probe(&tools(), &game).unwrap().audio_tracks, 1);
        assert_eq!(ffmpeg::probe(&tools(), mic.as_ref().unwrap()).unwrap().audio_tracks, 1);

        // Review Focus 5: mic off means no mic file, so the editor hides the Mic slider. A second
        // track it doesn't know (an imported clip's) gets its own file and slider instead.
        let EditorAudio { mic, extra, .. } = prepare_audio(&tools(), fixture(), Tracks::default(), 2, dir.path(), "off").unwrap();
        assert_eq!(mic, None);
        assert!(!edit_audio_paths(dir.path(), "off").1.exists());
        assert_eq!(extra, vec![(1, extra_audio_path(dir.path(), "off", 1))]);
        assert_eq!(ffmpeg::probe(&tools(), &extra[0].1).unwrap().audio_tracks, 1);

        // A clip that claims a mic it doesn't have still opens, without one.
        let one = dir.path().join("one.mp4");
        let status = std::process::Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-y", "-i"])
            .arg(fixture())
            .args(["-map", "0:v:0", "-map", "0:a:0", "-c", "copy"])
            .arg(&one)
            .status()
            .unwrap();
        assert!(status.success());
        let EditorAudio { game, mic, .. } =
            prepare_audio(&tools(), &one, Tracks { mic: Some(1), voice: None, extra: vec![] }, 1, dir.path(), "one").unwrap();
        assert!(game.is_file());
        assert_eq!(mic, None);
    }

    // Review Focus 4: a missing clip file is an error, not a panic.
    #[test]
    fn a_missing_clip_has_no_audio() {
        let dir = tempfile::tempdir().unwrap();
        let r = prepare_audio(&tools(), &dir.path().join("gone.mp4"), Tracks { mic: Some(1), voice: None, extra: vec![] }, 2, dir.path(), "x");
        assert!(matches!(r, Err(AppError::ToolFailed { .. })));
    }

    struct Fixture {
        dir: tempfile::TempDir,
        lib: Library,
        clip: Clip,
    }

    impl Fixture {
        fn new() -> Fixture {
            let dir = tempfile::tempdir().unwrap();
            let lib = Library::open(&dir.path().join("library.db")).unwrap();
            let clip = lib
                .insert(NewClip {
                    path: dir.path().join("clip.mp4"),
                    created_at: 1,
                    duration_ms: 10_000,
                    width: 1920,
                    height: 1080,
                    has_mic: true,
                    has_voice: false,
                    kind: crate::library::ClipKind::Clip,
                    is_recording: false,
                    game_name: None,
                    steam_app_id: None,
                    exe: None,
                    title: "clip".into(),
                })
                .unwrap();
            Fixture { dir, lib, clip }
        }

        fn cache(&self) -> PathBuf {
            self.dir.path().join("cache")
        }

        /// A half-finished upload: its export on disk and its resume point in the library.
        fn interrupted_upload(&self) -> PathBuf {
            let export = upload_export_path(&self.cache(), &self.clip.id);
            fs::create_dir_all(export.parent().unwrap()).unwrap();
            fs::write(&export, b"old cut").unwrap();
            self.lib.set_upload_progress(&self.clip.id, Some(("https://a.com/api/uploads/u", 1024))).unwrap();
            export
        }
    }

    fn cut(start: u64, end: u64) -> Edit {
        Edit { trim_start_ms: Some(start), trim_end_ms: Some(end), game_volume: 0.8, mic_volume: 0.3, voice_volume: 1.0, master_volume: 1.0, extra_volumes: BTreeMap::new(), blur_video: false, removed: Vec::new(), zooms: Vec::new(), blurs: Vec::new(), subtitles: Vec::new(), audio: Vec::new(), input_display: None, inputs: Vec::new(), effects: Vec::new(), effects_volume: 1.0, resolved_effects: Vec::new() }
    }

    #[test]
    fn saving_zooms_drops_the_stale_upload_export() {
        let f = Fixture::new();
        let export = f.interrupted_upload();
        let zoom = crate::library::ZoomRange { start_ms: 1_000, end_ms: 3_000, zoom: 2.0, x: 0.5, y: 0.5 };
        let edit = Edit { zooms: vec![zoom], ..current_edit(&f.clip) };
        assert!(save_edit(&f.lib, &Uploads::default(), &f.cache(), &f.clip.id, edit).unwrap());
        assert_eq!(f.lib.get(&f.clip.id).unwrap().zoom_ranges, vec![zoom]);
        assert!(!export.exists(), "the old export has no zoom");
    }

    #[test]
    fn saving_input_display_drops_the_stale_upload_export() {
        let f = Fixture::new();
        let export = f.interrupted_upload();
        let d = crate::library::InputDisplay { on: true, x: 0.15, y: 0.8, size: crate::library::DisplaySize::M, offset_ms: 0 };
        let edit = Edit { input_display: Some(d), ..current_edit(&f.clip) };
        assert!(save_edit(&f.lib, &Uploads::default(), &f.cache(), &f.clip.id, edit).unwrap());
        assert_eq!(f.lib.get(&f.clip.id).unwrap().input_display, Some(d));
        assert!(!export.exists(), "the old export has no input display");
        let bad = Edit { input_display: Some(crate::library::InputDisplay { offset_ms: 7, ..d }), ..current_edit(&f.clip) };
        assert!(save_edit(&f.lib, &Uploads::default(), &f.cache(), &f.clip.id, bad).is_err());
    }

    #[test]
    fn saving_subtitles_drops_the_stale_upload_export() {
        let f = Fixture::new();
        let export = f.interrupted_upload();
        let sub = crate::library::SubtitleRange { start_ms: 1_000, end_ms: 3_000, text: "bro what".into() };
        let edit = Edit { subtitles: vec![sub.clone()], ..current_edit(&f.clip) };
        assert!(save_edit(&f.lib, &Uploads::default(), &f.cache(), &f.clip.id, edit).unwrap());
        assert_eq!(f.lib.get(&f.clip.id).unwrap().subtitles, vec![sub]);
        assert!(!export.exists(), "the old export has no subtitles");
    }

    #[test]
    fn saving_an_edit_drops_the_stale_upload_export() {
        let f = Fixture::new();
        let export = f.interrupted_upload();
        assert!(save_edit(&f.lib, &Uploads::default(), &f.cache(), &f.clip.id, cut(1_000, 4_000)).unwrap());

        let got = f.lib.get(&f.clip.id).unwrap();
        assert_eq!(current_edit(&got), cut(1_000, 4_000));
        assert!(!export.exists(), "the old cut's export is deleted");
        assert_eq!((got.upload_id, got.upload_offset), (None, None), "the upload starts over");
    }

    #[test]
    fn saving_the_same_edit_keeps_a_resumable_upload() {
        let f = Fixture::new();
        let export = f.interrupted_upload();
        let unchanged = current_edit(&f.clip);
        assert!(!save_edit(&f.lib, &Uploads::default(), &f.cache(), &f.clip.id, unchanged).unwrap());
        assert!(export.exists());
        assert!(f.lib.get(&f.clip.id).unwrap().upload_id.is_some());
    }

    #[test]
    fn saving_a_full_clip_edit_without_any_cache_works() {
        let f = Fixture::new();
        let edit = Edit { trim_start_ms: None, trim_end_ms: None, game_volume: 0.5, mic_volume: 1.0, voice_volume: 0.7, master_volume: 0.9, extra_volumes: BTreeMap::new(), blur_video: false, removed: Vec::new(), zooms: Vec::new(), blurs: Vec::new(), subtitles: Vec::new(), audio: Vec::new(), input_display: None, inputs: Vec::new(), effects: Vec::new(), effects_volume: 1.0, resolved_effects: Vec::new() };
        assert!(save_edit(&f.lib, &Uploads::default(), &f.cache(), &f.clip.id, edit.clone()).unwrap());
        assert_eq!(current_edit(&f.lib.get(&f.clip.id).unwrap()), edit);
    }

    #[test]
    fn an_edit_is_refused_while_the_clip_uploads() {
        let f = Fixture::new();
        let export = f.interrupted_upload();
        let uploads = Uploads::default();
        let upload = uploads.try_begin(&f.clip.id).unwrap();
        let r = save_edit(&f.lib, &uploads, &f.cache(), &f.clip.id, cut(1_000, 4_000));
        assert!(matches!(r, Err(AppError::ClipBusy)));
        assert!(!r.unwrap_err().user_message().contains("clip_busy"));
        // Nothing changed: the running upload keeps its cut and its resume point.
        assert_eq!(current_edit(&f.lib.get(&f.clip.id).unwrap()), current_edit(&f.clip));
        assert!(export.exists());
        drop(upload);
        assert!(save_edit(&f.lib, &uploads, &f.cache(), &f.clip.id, cut(1_000, 4_000)).unwrap());
        assert!(!uploads.is_active(&f.clip.id), "saving doesn't leave the clip marked busy");
    }

    #[test]
    fn invalid_edits_change_nothing() {
        let f = Fixture::new();
        let export = f.interrupted_upload();
        let r = save_edit(&f.lib, &Uploads::default(), &f.cache(), &f.clip.id, cut(4_000, 1_000));
        assert!(matches!(r, Err(AppError::InvalidInput(_))));
        assert!(export.exists());
        assert!(matches!(
            save_edit(&f.lib, &Uploads::default(), &f.cache(), "nope", cut(0, 1)),
            Err(AppError::ClipNotFound(_))
        ));
    }

    #[test]
    fn edit_cache_cleanup_ignores_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        let (game, mic) = edit_audio_paths(dir.path(), "c");
        fs::create_dir_all(game.parent().unwrap()).unwrap();
        fs::write(&game, b"a").unwrap();
        remove_edit_cache(dir.path(), "c");
        assert!(!game.exists() && !mic.exists());
    }

    #[test]
    fn remove_edit_cache_removes_the_strip() {
        let dir = tempfile::tempdir().unwrap();
        let strip = crate::filmstrip::strip_dir(dir.path(), "c");
        fs::create_dir_all(&strip).unwrap();
        fs::write(crate::filmstrip::frame_path(&strip, 0), b"x").unwrap();
        remove_edit_cache(dir.path(), "c");
        assert!(!strip.exists());
    }

    #[test]
    fn upload_cleanup_keeps_the_original() {
        let dir = tempfile::tempdir().unwrap();
        let clips = dir.path().join("clips");
        fs::create_dir_all(&clips).unwrap();
        let clip = clips.join("clip.mp4");
        fs::write(&clip, b"v").unwrap();
        let cache = dir.path().join("cache");
        let (game, _) = edit_audio_paths(&cache, "c");
        fs::create_dir_all(game.parent().unwrap()).unwrap();
        fs::write(&game, b"a").unwrap();
        let strip = crate::filmstrip::strip_dir(&cache, "c");
        fs::create_dir_all(&strip).unwrap();
        fs::write(crate::filmstrip::frame_path(&strip, 0), b"x").unwrap();
        remove_edit_cache(&cache, "c");
        assert!(clip.is_file());
        assert!(!game.exists() && !strip.exists());
    }

    #[test]
    fn same_file_sees_through_relative_parts() {
        let dir = tempfile::tempdir().unwrap();
        let clip = dir.path().join("clip.mp4");
        fs::write(&clip, b"v").unwrap();
        fs::create_dir(dir.path().join("sub")).unwrap();
        assert!(same_file(&dir.path().join("sub").join("..").join("clip.mp4"), &clip));
        assert!(!same_file(&dir.path().join("copy.mp4"), &clip));
    }

    #[test]
    fn move_file_replaces_the_destination() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("staged.mp4"), dir.path().join("out.mp4"));
        fs::write(&from, b"new").unwrap();
        fs::write(&to, b"old").unwrap();
        move_file(&from, &to).unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"new");
        assert!(!from.exists());
        // A destination folder that doesn't exist fails cleanly, leaving no staged file behind.
        fs::write(&from, b"new").unwrap();
        assert!(move_file(&from, &dir.path().join("nope").join("out.mp4")).is_err());
        assert!(!from.exists());
    }
}
