//! The clip editor's file work: the per-track audio it plays, saving an edit (which makes any
//! cached upload export stale), and exporting a copy. The Tauri commands are in `commands`.
//!
//! The editor never touches the clip's video file: an edit is only the trim and volumes stored in
//! the library, applied when a clip is exported or uploaded.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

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

/// The audio tracks the editor plays, by index in the file, each with the cached file for it: the
/// game, then (when the clip has them) mic, voice chat and any others. `audio_tracks` is how many
/// the file has.
pub fn audio_files(tracks: Tracks, audio_tracks: u32, cache_dir: &Path, id: &str) -> Vec<(u32, PathBuf)> {
    let tracks = tracks.present_in(audio_tracks);
    let (game, mic) = edit_audio_paths(cache_dir, id);
    let mut files = vec![(0, game)];
    files.extend(tracks.mic.map(|t| (t, mic)));
    files.extend(tracks.voice.map(|t| (t, voice_audio_path(cache_dir, id))));
    files.extend(tracks.extra.iter().map(|t| (*t, extra_audio_path(cache_dir, id, *t))));
    files
}

/// Copies the audio tracks of a clip into `files` (see `audio_files`), except those a fresh copy
/// is there of, and returns the ones there are now: a track besides the game that can't be read is
/// left out rather than failing. Reports 0..=1 (of `duration_ms`) through `progress`; `stop` ends
/// it with an error.
pub fn prepare_audio(
    tools: &Tools,
    input: &Path,
    files: Vec<(u32, PathBuf)>,
    duration_ms: u64,
    stop: &AtomicBool,
    progress: &mut dyn FnMut(f64),
) -> Result<Vec<(u32, PathBuf)>> {
    let missing: Vec<(u32, PathBuf)> = files.iter().filter(|(_, out)| !is_fresh(out, input)).cloned().collect();
    if missing.is_empty() {
        return Ok(files);
    }
    let all = ffmpeg::demux_audio(tools, input, &missing, duration_ms, stop, progress);
    let Err(e) = all else { return Ok(files) };
    if stop.load(Ordering::SeqCst) || missing.len() == 1 && missing[0].0 == 0 {
        return Err(e);
    }
    // One of them can't be read: each on its own, to keep the others.
    let mut ready = files;
    for (i, file) in missing.iter().enumerate() {
        let mut part = |f: f64| progress((i as f64 + f) / missing.len() as f64);
        match ffmpeg::demux_audio(tools, input, std::slice::from_ref(file), duration_ms, stop, &mut part) {
            Ok(()) => {}
            Err(e) if file.0 == 0 || stop.load(Ordering::SeqCst) => return Err(e),
            Err(e) => {
                crate::elog!("klipt: {} has no readable audio track {}, editing without it: {e}", input.display(), file.0);
                ready.retain(|f| f != file);
            }
        }
    }
    Ok(ready)
}

/// How long the pieces of sound are that the editor plays while a long recording's tracks are
/// still being prepared.
pub const PIECE_MS: u64 = 30_000;

/// Where the pieces of clip `id` are kept while it's open: `<cache>/edit/<id>-pieces/`.
fn pieces_dir(cache_dir: &Path, id: &str) -> PathBuf {
    cache_dir.join("edit").join(format!("{id}-pieces"))
}

/// Decodes piece `index` (of `PIECE_MS` each) of the audio tracks `tracks` of a clip: a file of raw
/// samples per track (see `ffmpeg::decode_audio`).
pub fn sound_piece(tools: &Tools, input: &Path, tracks: &[u32], cache_dir: &Path, id: &str, index: u32) -> Result<Vec<(u32, PathBuf)>> {
    let dir = pieces_dir(cache_dir, id);
    let files: Vec<(u32, PathBuf)> = tracks.iter().map(|t| (*t, dir.join(format!("{t}-{index}.pcm")))).collect();
    if files.iter().any(|(_, f)| !is_fresh(f, input)) {
        ffmpeg::decode_audio(tools, input, &files, index as u64 * PIECE_MS, PIECE_MS)?;
    }
    Ok(files)
}

/// Deletes the pieces of every clip: one editor is open at a time, so another's are left over.
pub fn remove_pieces(cache_dir: &Path) {
    let Ok(entries) = fs::read_dir(cache_dir.join("edit")) else { return };
    for dir in entries.flatten().map(|e| e.path()) {
        if dir.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with("-pieces")) {
            if let Err(e) = fs::remove_dir_all(&dir) {
                crate::elog!("klipt: can't delete {}: {e}", dir.display());
            }
        }
    }
}

/// How many values a saved waveform has, a byte each (`FINE_PEAK_BUCKETS` in the UI).
const WAVE_BUCKETS: usize = 1 << 18;

/// The saved waveform of audio track `track` of clip `id`: `<cache>/edit/<id>-wave<track>.bin`.
fn wave_path(cache_dir: &Path, id: &str, track: u32) -> PathBuf {
    cache_dir.join("edit").join(format!("{id}-wave{track}.bin"))
}

/// Keeps the waveform the editor drew for a track, so the clip's next opening shows it at once:
/// making it takes decoding all of the track.
pub fn save_wave(cache_dir: &Path, id: &str, track: u32, wave: &[u8]) -> Result<()> {
    if wave.len() != WAVE_BUCKETS {
        return Err(AppError::Internal(format!("a waveform of {} values", wave.len())));
    }
    let out = wave_path(cache_dir, id, track);
    fs::create_dir_all(cache_dir.join("edit"))?;
    // Never half-written under its own name.
    let temp = out.with_extension("tmp");
    fs::write(&temp, wave).and_then(|_| fs::rename(&temp, &out)).inspect_err(|_| {
        let _ = fs::remove_file(&temp);
    })?;
    Ok(())
}

/// The saved waveforms there are of `tracks` of a clip, if they still match its file.
pub fn saved_waves(input: &Path, tracks: impl IntoIterator<Item = u32>, cache_dir: &Path, id: &str) -> Vec<(u32, PathBuf)> {
    tracks.into_iter().map(|t| (t, wave_path(cache_dir, id, t))).filter(|(_, wave)| is_fresh(wave, input)).collect()
}

/// The one copying of a clip's audio tracks (`prepare_audio`) that may run: starting another stops
/// it, and so does closing its editor. It reads most of the recording, which nobody waits for then.
#[derive(Default)]
pub struct AudioJob(Mutex<Option<(String, Arc<AtomicBool>)>>);

impl AudioJob {
    /// Stops the running one and gives the flag that stops this one, of clip `id`.
    pub fn start(&self, id: &str) -> Arc<AtomicBool> {
        let stop = Arc::new(AtomicBool::new(false));
        let previous = self.slot().replace((id.to_string(), stop.clone()));
        if let Some((_, previous)) = previous {
            previous.store(true, Ordering::SeqCst);
        }
        stop
    }

    /// Stops the one of clip `id`, or whichever runs when that is None.
    pub fn stop(&self, id: Option<&str>) {
        let mut slot = self.slot();
        if let Some((_, stop)) = slot.take_if(|(running, _)| id.is_none_or(|id| id == running)) {
            stop.store(true, Ordering::SeqCst);
        }
    }

    fn slot(&self) -> MutexGuard<'_, Option<(String, Arc<AtomicBool>)>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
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

/// Best-effort cleanup of the editor's cached audio and waveforms of a clip that was removed.
pub fn remove_edit_cache(cache_dir: &Path, id: &str) {
    let (game, mic) = edit_audio_paths(cache_dir, id);
    let mut files = vec![game, mic, voice_audio_path(cache_dir, id)];
    // An imported clip's other tracks, and the waveforms: <id>-track<n>.m4a, <id>-wave<n>.bin.
    let (track, wave) = (format!("{id}-track"), format!("{id}-wave"));
    if let Ok(entries) = fs::read_dir(cache_dir.join("edit")) {
        files.extend(
            entries.flatten().map(|e| e.path()).filter(|p| {
                p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(&track) || n.starts_with(&wave))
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
        let files = || audio_files(Tracks { mic: Some(1), voice: None, extra: vec![] }, 2, dir.path(), "c");
        let copied = || {
            let mut runs = 0;
            assert_eq!(prepare_audio(&tools(), &input, files(), 6000, &GO, &mut |_| runs += 1).unwrap(), files());
            runs > 0
        };
        assert!(copied(), "first open copies them");
        assert!(!copied(), "second open reuses the files");
        fs::remove_file(edit_audio_paths(dir.path(), "c").1).unwrap();
        assert!(copied(), "only one is there");
        set_mtime(&input, SystemTime::now() + Duration::from_secs(60));
        assert!(copied(), "a changed clip is copied again");
    }

    static GO: AtomicBool = AtomicBool::new(false);

    #[test]
    fn audio_for_clips_with_and_without_a_mic() {
        let dir = tempfile::tempdir().unwrap();
        let mic = || Tracks { mic: Some(1), voice: None, extra: vec![] };
        let prepare = |input: &Path, files| prepare_audio(&tools(), input, files, 0, &GO, &mut |_| {});
        let (game_file, mic_file) = edit_audio_paths(dir.path(), "two");
        let two = prepare(fixture(), audio_files(mic(), 2, dir.path(), "two")).unwrap();
        assert_eq!(two, [(0, game_file), (1, mic_file)]);
        for (_, file) in &two {
            assert_eq!(ffmpeg::probe(&tools(), file).unwrap().audio_tracks, 1);
        }

        // Review Focus 5: mic off means no mic file, so the editor hides the Mic slider. A second
        // track it doesn't know (an imported clip's) gets its own file and slider instead.
        let off = audio_files(Tracks::default(), 2, dir.path(), "off");
        assert_eq!(off, [(0, edit_audio_paths(dir.path(), "off").0), (1, extra_audio_path(dir.path(), "off", 1))]);

        // A clip that claims a mic it doesn't have still opens, without one.
        assert_eq!(audio_files(mic(), 1, dir.path(), "one").len(), 1);
        let gone = vec![(0, dir.path().join("g.m4a")), (4, dir.path().join("x.m4a"))];
        assert_eq!(prepare(fixture(), gone.clone()).unwrap(), gone[..1], "the track that can be read stays");
        assert!(prepare(fixture(), vec![(4, dir.path().join("x.m4a"))]).unwrap().is_empty());
    }

    // Review Focus 4: a missing clip file is an error, not a panic.
    #[test]
    fn a_missing_clip_has_no_audio() {
        let dir = tempfile::tempdir().unwrap();
        let files = audio_files(Tracks { mic: Some(1), voice: None, extra: vec![] }, 2, dir.path(), "x");
        let r = prepare_audio(&tools(), &dir.path().join("gone.mp4"), files, 0, &GO, &mut |_| {});
        assert!(matches!(r, Err(AppError::ToolFailed { .. })));
    }

    #[test]
    fn copying_audio_stops_with_its_editor_or_for_another_clip() {
        let job = AudioJob::default();
        let stopped = |stop: &AtomicBool| stop.load(Ordering::SeqCst);
        let a = job.start("a");
        job.stop(Some("b"));
        assert!(!stopped(&a), "another clip's editor closed");
        let b = job.start("b");
        assert!(stopped(&a) && !stopped(&b));
        job.stop(Some("b"));
        assert!(stopped(&b));
        let c = job.start("c");
        job.stop(None);
        assert!(stopped(&c), "Klipt quits");

        let dir = tempfile::tempdir().unwrap();
        let files = audio_files(Tracks { mic: Some(1), voice: None, extra: vec![] }, 2, dir.path(), "s");
        assert!(prepare_audio(&tools(), fixture(), files, 0, &c, &mut |_| {}).is_err(), "no track is tried on its own then");
    }

    #[test]
    fn saved_waveforms_are_there_until_the_clip_changes_or_goes() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("clip.mp4");
        fs::write(&input, b"video").unwrap();
        set_mtime(&input, SystemTime::now() - Duration::from_secs(60));
        let saved = |id: &str| saved_waves(&input, [0, 1, 2], dir.path(), id).into_iter().map(|(t, _)| t).collect::<Vec<_>>();
        assert!(saved("c").is_empty());
        let wave = vec![7u8; WAVE_BUCKETS];
        save_wave(dir.path(), "c", 0, &wave).unwrap();
        save_wave(dir.path(), "c", 2, &wave).unwrap();
        save_wave(dir.path(), "other", 1, &wave).unwrap();
        assert!(save_wave(dir.path(), "c", 1, &wave[1..]).is_err(), "not a whole waveform");
        assert_eq!(saved("c"), [0, 2]);
        assert_eq!(fs::read(&saved_waves(&input, [2], dir.path(), "c")[0].1).unwrap(), wave);
        assert_eq!(fs::read_dir(dir.path().join("edit")).unwrap().count(), 3, "nothing half-written stays");

        set_mtime(&input, SystemTime::now() + Duration::from_secs(60));
        assert!(saved("c").is_empty(), "the clip's file changed");
        set_mtime(&input, SystemTime::now() - Duration::from_secs(60));
        remove_edit_cache(dir.path(), "c");
        assert!(saved("c").is_empty());
        assert_eq!(saved("other"), [1]);
    }

    #[test]
    fn pieces_of_sound_are_made_once_and_go_with_the_editor() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("clip.mp4");
        fs::copy(fixture(), &input).unwrap();
        set_mtime(&input, SystemTime::now() - Duration::from_secs(60));
        let piece = |index| sound_piece(&tools(), &input, &[0, 1], dir.path(), "c", index).unwrap();
        let first = piece(0);
        assert_eq!(first.iter().map(|(t, _)| *t).collect::<Vec<_>>(), [0, 1]);
        // About 6 s of 16-bit stereo each.
        assert!(first.iter().all(|(_, f)| (1_100_000..1_200_000).contains(&fs::metadata(f).unwrap().len())));
        let made = |f: &Path| fs::metadata(f).unwrap().modified().unwrap();
        let before = made(&first[0].1);
        assert_eq!(made(&piece(0)[0].1), before);
        assert!(piece(1).iter().all(|(_, f)| fs::metadata(f).unwrap().len() == 0), "past the end there is none");

        let (game, _) = edit_audio_paths(dir.path(), "c");
        fs::write(&game, b"x").unwrap();
        remove_pieces(dir.path());
        assert!(!first[0].1.exists() && game.exists());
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
