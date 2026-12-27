//! The one limit on what Klipt keeps on disk only to save work later (in `<app cache>`): the
//! editor's timeline pictures, sound copies and waveforms (`edit/`), online clips that were watched
//! (`player/`) and problem reports' logs that were opened (`report-logs/`). Over the limit, what
//! was used longest ago goes first, whatever it is.
//!
//! `exports/` doesn't count: a job or an interrupted upload still needs those files. What a crash
//! or a failed upload left behind there is deleted.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

use crate::filmstrip;

/// No job takes this long: an older file in `exports/` is left over, unless an upload needs it.
const LEFTOVER_AFTER: Duration = Duration::from_secs(24 * 3600);

#[derive(Clone)]
pub struct Cache(Arc<Inner>);

struct Inner {
    dir: PathBuf,
    limit: AtomicU64,
    in_use: Mutex<InUse>,
    /// How big the finished filmstrips are: tens of thousands of pictures each, too many to look at
    /// every time. Held for all of `trim`, so only one runs at a time.
    strips: Mutex<HashMap<PathBuf, u64>>,
    /// Whether the upload of this clip can still go on from its file in `exports/`.
    upload_needs: Box<dyn Fn(&str) -> bool + Send + Sync>,
}

/// What `trim` leaves alone, however old it is.
#[derive(Default)]
struct InUse {
    /// The clip open in the editor.
    editing: Option<String>,
    /// The file of the online clip opened last.
    watching: Option<PathBuf>,
}

#[derive(PartialEq, Eq)]
enum Item {
    /// Everything the editor keeps of a clip.
    Clip(String),
    File(PathBuf),
}

/// What is deleted together.
struct Entry {
    item: Item,
    paths: Vec<PathBuf>,
    bytes: u64,
    used: SystemTime,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn list(dir: &Path) -> impl Iterator<Item = (PathBuf, fs::Metadata)> {
    fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|e| Some((e.path(), e.metadata().ok()?)))
}

fn modified(meta: &fs::Metadata) -> SystemTime {
    meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)
}

impl Cache {
    pub fn new(dir: PathBuf, limit: u64, upload_needs: impl Fn(&str) -> bool + Send + Sync + 'static) -> Cache {
        Cache(Arc::new(Inner {
            dir,
            limit: AtomicU64::new(limit),
            in_use: Mutex::default(),
            strips: Mutex::default(),
            upload_needs: Box::new(upload_needs),
        }))
    }

    pub fn dir(&self) -> &Path {
        &self.0.dir
    }

    /// The next `trim` goes by this limit.
    pub fn set_limit(&self, bytes: u64) {
        self.0.limit.store(bytes, Ordering::Relaxed);
    }

    /// Clip `id` is open in the editor: what's kept of it stays. Call it before using any of it.
    pub fn editing(&self, id: &str) {
        lock(&self.0.in_use).editing = Some(id.to_string());
    }

    /// The editor of clip `id` closed.
    pub fn edited(&self, id: &str) {
        let mut in_use = lock(&self.0.in_use);
        if in_use.editing.as_deref() == Some(id) {
            in_use.editing = None;
        }
    }

    /// The online clip cached in `file` was opened: it stays until another one is. Returns whether
    /// it wasn't the one already. Call it before using the file.
    pub fn watching(&self, file: &Path) -> bool {
        let watching = &mut lock(&self.0.in_use).watching;
        let other = watching.as_deref() != Some(file);
        if other {
            *watching = Some(file.to_path_buf());
        }
        other
    }

    /// Deletes what was used longest ago until the rest fits in the limit (or only what's in use is
    /// left), and leftover exports. Best effort. Blocks: call it off the async threads, and without
    /// the library locked.
    pub fn trim(&self) {
        let mut strips = lock(&self.0.strips);
        // Things to delete are moved here first: that takes no time, so opening a clip meanwhile
        // doesn't wait, and finds all of what's kept of it or nothing.
        let gone = self.0.dir.join("gone");
        let _ = fs::remove_dir_all(&gone);
        let mut entries = self.entries(&mut strips);
        entries.sort_by_key(|e| e.used);
        let mut total: u64 = entries.iter().map(|e| e.bytes).sum();
        for entry in entries {
            if total <= self.0.limit.load(Ordering::Relaxed) {
                break;
            }
            if self.move_away(&entry, &gone) {
                total = total.saturating_sub(entry.bytes);
                strips.retain(|strip, _| !entry.paths.contains(strip));
            }
        }
        if let Err(e) = fs::remove_dir_all(&gone) {
            if e.kind() != io::ErrorKind::NotFound {
                crate::elog!("klipt: can't delete {}: {e}", gone.display());
            }
        }
        self.remove_leftover_exports();
    }

    fn entries(&self, strips: &mut HashMap<PathBuf, u64>) -> Vec<Entry> {
        let mut clips: HashMap<String, Entry> = HashMap::new();
        for (path, meta) in list(&self.0.dir.join("edit")) {
            // `<clip id>-strip`, `<clip id>-game.m4a`…
            let Some((id, _)) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.rsplit_once('-')) else { continue };
            let id = id.to_string();
            let (bytes, used) = if meta.is_dir() {
                let bytes = strips.get(&path).copied().filter(|_| filmstrip::is_complete(&path)).unwrap_or_else(|| {
                    let bytes = list(&path).map(|(_, m)| m.len()).sum();
                    if filmstrip::is_complete(&path) {
                        strips.insert(path.clone(), bytes);
                    }
                    bytes
                });
                (bytes, filmstrip::last_opened(&path).unwrap_or(modified(&meta)))
            } else {
                (meta.len(), modified(&meta))
            };
            let entry = clips.entry(id.clone()).or_insert_with(|| Entry {
                item: Item::Clip(id),
                paths: Vec::new(),
                bytes: 0,
                used: SystemTime::UNIX_EPOCH,
            });
            entry.paths.push(path);
            entry.bytes += bytes;
            entry.used = entry.used.max(used);
        }
        let files = ["player", "report-logs"].into_iter().flat_map(|dir| list(&self.0.dir.join(dir)));
        // Not a download that's still running.
        let files = files.filter(|(path, meta)| meta.is_file() && path.extension().is_none_or(|e| e != "part"));
        let files = files.map(|(path, meta)| Entry {
            item: Item::File(path.clone()),
            paths: vec![path],
            bytes: meta.len(),
            used: modified(&meta),
        });
        clips.into_values().chain(files).collect()
    }

    /// Moves an entry into `gone`, unless it's in use. Returns whether it's gone.
    fn move_away(&self, entry: &Entry, gone: &Path) -> bool {
        // Held while moving, so the entry can't come into use halfway.
        let in_use = lock(&self.0.in_use);
        let kept = match &entry.item {
            Item::Clip(id) => in_use.editing.as_ref() == Some(id),
            Item::File(path) => in_use.watching.as_ref() == Some(path),
        };
        if kept {
            return false;
        }
        let mut all = fs::create_dir_all(gone).is_ok();
        for path in &entry.paths {
            let Some(name) = path.file_name() else { continue };
            match fs::rename(path, gone.join(name)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => {
                    crate::elog!("klipt: can't clear {} from the cache: {e}", path.display());
                    all = false;
                }
                _ => {}
            }
        }
        all
    }

    fn remove_leftover_exports(&self) {
        for (path, meta) in list(&self.0.dir.join("exports")) {
            let old = modified(&meta).elapsed().is_ok_and(|age| age > LEFTOVER_AFTER);
            // An upload goes on from `<clip id>.mp4`.
            let id = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".mp4"));
            if !old || !meta.is_file() || id.is_some_and(|id| (self.0.upload_needs)(id)) {
                continue;
            }
            if let Err(e) = fs::remove_file(&path) {
                crate::elog!("klipt: can't delete the leftover {}: {e}", path.display());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes `bytes` bytes, last changed `hours_ago`.
    fn write(path: PathBuf, bytes: usize, hours_ago: u64) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, vec![0u8; bytes]).unwrap();
        touch(&path, hours_ago);
    }

    fn touch(path: &Path, hours_ago: u64) {
        let when = SystemTime::now() - Duration::from_secs(hours_ago * 3600);
        fs::File::options().write(true).open(path).unwrap().set_modified(when).unwrap();
    }

    /// A finished strip of clip `id` with one picture of `bytes` bytes.
    fn strip(dir: &Path, id: &str, bytes: usize, opened_hours_ago: u64) {
        let strip = filmstrip::strip_dir(dir, id);
        filmstrip::mark_opened(&strip);
        fs::write(filmstrip::frame_path(&strip, 0), vec![0u8; bytes]).unwrap();
        fs::write(strip.join("complete"), b"").unwrap();
        touch(&strip.join("opened"), opened_hours_ago);
    }

    fn cache(dir: &Path, limit: u64) -> Cache {
        Cache::new(dir.to_path_buf(), limit, |id| id == "resumes")
    }

    /// Everything directly in the cache's folders, sorted.
    fn left(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = ["edit", "player", "report-logs", "exports", "gone"]
            .into_iter()
            .flat_map(|d| list(&dir.join(d)).map(move |(p, _)| format!("{d}/{}", p.file_name().unwrap().to_string_lossy())))
            .collect();
        names.sort();
        names
    }

    #[test]
    fn everything_shares_the_limit_and_the_longest_unused_goes_first() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        strip(dir, "a-1", 300, 5);
        write(dir.join("edit/a-1-game.m4a"), 200, 6);
        write(dir.join("edit/a-1-wave0.bin"), 100, 6);
        write(dir.join("player/old.mp4"), 400, 7);
        write(dir.join("player/new.mp4"), 400, 1);
        // Only its sound is left: it counts just the same.
        write(dir.join("edit/b-2-track3.m4a"), 500, 3);
        write(dir.join("report-logs/log.txt"), 50, 2);
        let cache = cache(dir, 2000);
        cache.trim();
        assert_eq!(left(dir).len(), 7, "it all fits");

        cache.set_limit(1000);
        cache.trim();
        assert_eq!(left(dir), ["edit/b-2-track3.m4a", "player/new.mp4", "report-logs/log.txt"]);
        cache.set_limit(460);
        cache.trim();
        assert_eq!(left(dir), ["player/new.mp4", "report-logs/log.txt"]);
    }

    #[test]
    fn what_is_in_use_stays_even_over_the_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        strip(dir, "open", 300, 9);
        strip(dir, "closed", 300, 1);
        write(dir.join("player/plays.mp4"), 400, 9);
        write(dir.join("player/other.mp4"), 400, 1);
        // Its download is running; `player_cache` looks after those.
        write(dir.join("player/loads.part"), 400, 0);
        let cache = cache(dir, 100);
        cache.editing("open");
        assert!(cache.watching(&dir.join("player/plays.mp4")));
        assert!(!cache.watching(&dir.join("player/plays.mp4")), "still the same one");
        cache.trim();
        assert_eq!(left(dir), ["edit/open-strip", "player/loads.part", "player/plays.mp4"]);

        cache.edited("another");
        cache.trim();
        assert!(left(dir).contains(&"edit/open-strip".to_string()));
        cache.edited("open");
        cache.watching(&dir.join("player/next.mp4"));
        cache.trim();
        assert_eq!(left(dir), ["player/loads.part"]);
    }

    #[test]
    fn a_strip_that_is_still_being_made_is_measured_again() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        strip(dir, "a", 100, 2);
        let growing = filmstrip::strip_dir(dir, "a");
        fs::remove_file(growing.join("complete")).unwrap();
        write(dir.join("player/new.mp4"), 100, 1);
        let cache = cache(dir, 250);
        cache.trim();
        fs::write(filmstrip::frame_path(&growing, 1), vec![0u8; 100]).unwrap();
        cache.trim();
        assert_eq!(left(dir), ["player/new.mp4"]);
    }

    #[test]
    fn only_leftover_exports_are_deleted() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write(dir.join("exports/resumes.mp4"), 5000, 100);
        write(dir.join("exports/failed.mp4"), 5000, 100);
        write(dir.join("exports/x-copy.tmp.mp4"), 5000, 100);
        write(dir.join("exports/running.tmp.mp4"), 5000, 1);
        write(dir.join("player/new.mp4"), 100, 1);
        cache(dir, 200).trim();
        // The export of an upload that goes on doesn't push out the cache, either.
        assert_eq!(left(dir), ["exports/resumes.mp4", "exports/running.tmp.mp4", "player/new.mp4"]);
    }
}
