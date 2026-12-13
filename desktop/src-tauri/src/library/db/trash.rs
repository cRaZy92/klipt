//! Recently deleted on this PC. A deleted clip's row moves from `clips` to `trashed_clips` (the
//! same columns, plus when it was deleted and where its file went), and its video moves to
//! `<clips folder>/.trash/`. Nothing that reads `clips` sees it, and Restore brings it back with
//! its edits, labels, thumbnail and upload link. After [`TRASH_DAYS`] it's removed for good.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use super::{row_to_clip, Library, COLUMNS, COLUMN_COUNT};
use crate::errors::{AppError, Result};
use crate::library::{Clip, ClipView};

/// The hidden folder inside the clips folder that deleted clips' videos move to.
pub const TRASH_DIR: &str = ".trash";
/// How long a deleted clip stays in Recently deleted.
pub const TRASH_DAYS: i64 = 30;

/// A clip in Recently deleted on this PC.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashedClip {
    /// The clip as it was; `fileMissing` says whether its video is still in the trash folder.
    #[serde(flatten)]
    pub view: ClipView,
    pub deleted_at_ms: i64,
    /// Where its video is now; None when the file was already gone when it was deleted.
    pub trash_path: Option<PathBuf>,
    /// The video's size (0 when it's gone): what deleting it forever frees.
    pub size_bytes: u64,
}

/// Moves a file, also to another drive (rename can't, so it copies and then removes the original).
/// Any other rename failure (the file is open in a player, no permission) is returned as it is:
/// copying a big video only to find it can't be removed would stall everything meanwhile.
pub fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if copy_instead(&e) => copy_then_remove(from, to),
        Err(e) => Err(e),
    }
}

/// Whether a failed rename means "another drive", where copying is the only way.
fn copy_instead(e: &std::io::Error) -> bool {
    e.kind() == ErrorKind::CrossesDevices
}

/// Copies `from` to `to`, then removes `from`. A half-made copy never stays.
fn copy_then_remove(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Err(e) = fs::copy(from, to) {
        let _ = fs::remove_file(to);
        return Err(e);
    }
    if let Err(e) = fs::remove_file(from) {
        let _ = fs::remove_file(to);
        return Err(e);
    }
    Ok(())
}

/// `dir/stem.ext`, or `stem (2).ext`, `stem (3).ext`… if that's taken.
fn free_name(dir: &Path, file_name: &std::ffi::OsStr) -> PathBuf {
    let first = dir.join(file_name);
    if !first.exists() {
        return first;
    }
    let name = Path::new(file_name);
    let stem = name.file_stem().unwrap_or(file_name).to_string_lossy().into_owned();
    let ext = name.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .expect("some name is free")
}

fn remove_if_present(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

impl Library {
    /// The columns of `clips`, as the database has them now: rows move between `clips` and
    /// `trashed_clips` by name, never by position.
    fn clip_columns(&self) -> Result<String> {
        let mut stmt = self.conn.prepare("PRAGMA table_info(clips)")?;
        let names = stmt.query_map([], |r| r.get::<_, String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(names.join(", "))
    }

    /// Moves clip `id` to Recently deleted: its video goes to `<clips_dir>/.trash/<id>.<ext>`, its
    /// row to `trashed_clips`; a waiting upload of it is dropped. Thumbnails, inputs and edits
    /// stay. If the video can't be moved (open in a player), nothing changes.
    pub fn trash(&self, id: &str, clips_dir: &Path, now_ms: i64) -> Result<()> {
        let clip = self.get(id)?;
        let moved = if clip.path.is_file() {
            let dir = clips_dir.join(TRASH_DIR);
            fs::create_dir_all(&dir)?;
            let ext = clip.path.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
            let to = dir.join(format!("{id}{ext}"));
            move_file(&clip.path, &to)?;
            Some(to)
        } else {
            None
        };
        let cols = self.clip_columns()?;
        let saved = (|| -> Result<()> {
            let tx = self.conn.unchecked_transaction()?;
            tx.execute("DELETE FROM trashed_clips WHERE id = ?1", [id])?;
            tx.execute(
                &format!("INSERT INTO trashed_clips ({cols}, deleted_at, trash_path) SELECT {cols}, ?2, ?3 FROM clips WHERE id = ?1"),
                params![id, now_ms, moved.as_ref().map(|p| p.to_string_lossy().into_owned())],
            )?;
            tx.execute("DELETE FROM clips WHERE id = ?1", [id])?;
            tx.execute("DELETE FROM pending_uploads WHERE clip_id = ?1", [id])?;
            tx.commit()?;
            Ok(())
        })();
        if let (Err(_), Some(to)) = (&saved, &moved) {
            // The row stayed: put the video back where it was.
            if let Err(e) = move_file(to, &clip.path) {
                crate::elog!("klipt: can't move {} back after a failed delete: {e}", to.display());
            }
        }
        saved
    }

    /// Recently deleted on this PC, the most recently deleted first.
    pub fn trashed(&self) -> Result<Vec<TrashedClip>> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {COLUMNS}, deleted_at, trash_path FROM trashed_clips ORDER BY deleted_at DESC, id"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((row_to_clip(r)?, r.get::<_, i64>(COLUMN_COUNT)?, r.get::<_, Option<String>>(COLUMN_COUNT + 1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .map(|(clip, deleted_at_ms, trash_path)| {
                let trash_path = trash_path.map(PathBuf::from);
                let size_bytes = trash_path.as_deref().and_then(|p| fs::metadata(p).ok()).filter(|m| m.is_file()).map_or(0, |m| m.len());
                let thumb = self.thumb_path(&clip.id);
                TrashedClip {
                    view: ClipView {
                        file_missing: !trash_path.as_deref().is_some_and(Path::is_file),
                        thumb_path: thumb.is_file().then_some(thumb),
                        clip,
                    },
                    deleted_at_ms,
                    trash_path,
                    size_bytes,
                }
            })
            .collect())
    }

    fn trashed_one(&self, id: &str) -> Result<(PathBuf, Option<PathBuf>)> {
        self.conn
            .query_row("SELECT path, trash_path FROM trashed_clips WHERE id = ?1", [id], |r| {
                Ok((PathBuf::from(r.get::<_, String>(0)?), r.get::<_, Option<String>>(1)?.map(PathBuf::from)))
            })
            .optional()?
            .ok_or_else(|| AppError::ClipNotFound(id.to_string()))
    }

    /// Brings clip `id` back from Recently deleted. Its video goes back where it was: under a free
    /// name ("a (2).mp4") if that's taken, or into `clips_dir` if its folder is gone.
    pub fn restore(&self, id: &str, clips_dir: &Path) -> Result<Clip> {
        let (path, trash_path) = self.trashed_one(id)?;
        let file_name = path.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| format!("{id}.mp4").into());
        let dir = path.parent().filter(|d| d.is_dir()).unwrap_or(clips_dir);
        let taken = |p: &Path| -> Result<bool> {
            Ok(p.exists() || self.conn.query_row("SELECT EXISTS (SELECT 1 FROM clips WHERE path = ?1)", [p.to_string_lossy()], |r| r.get::<_, bool>(0))?)
        };
        let mut to = dir.join(&file_name);
        if taken(&to)? {
            to = free_name(dir, &file_name);
            while taken(&to)? {
                // A free file name another clip's row still claims (its file is missing).
                let stem = to.file_stem().unwrap_or_default().to_string_lossy().into_owned();
                let ext = to.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
                to = free_name(dir, std::ffi::OsStr::new(&format!("{stem}-{id}{ext}")));
            }
        }
        let moved = match &trash_path {
            Some(from) if from.is_file() => {
                fs::create_dir_all(dir)?;
                move_file(from, &to)?;
                true
            }
            _ => false,
        };
        let cols = self.clip_columns()?;
        let saved = (|| -> Result<()> {
            let tx = self.conn.unchecked_transaction()?;
            // The new path goes in with the row: `clips.path` is unique, and the old one may be taken.
            let values = cols.split(", ").map(|c| if c == "path" { "?2" } else { c }).collect::<Vec<_>>().join(", ");
            tx.execute(
                &format!("INSERT INTO clips ({cols}) SELECT {values} FROM trashed_clips WHERE id = ?1"),
                params![id, to.to_string_lossy()],
            )?;
            tx.execute("DELETE FROM trashed_clips WHERE id = ?1", [id])?;
            tx.commit()?;
            Ok(())
        })();
        if let (Err(_), true, Some(from)) = (&saved, moved, &trash_path) {
            if let Err(e) = move_file(&to, from) {
                crate::elog!("klipt: can't move {} back into the trash after a failed restore: {e}", to.display());
            }
        }
        saved?;
        self.get(id)
    }

    /// Removes clip `id` from Recently deleted for good: its video, row, thumbnails and inputs.
    pub fn forget(&self, id: &str) -> Result<()> {
        let (_, trash_path) = self.trashed_one(id)?;
        if let Some(p) = &trash_path {
            remove_if_present(p)?;
        }
        self.conn.execute("DELETE FROM trashed_clips WHERE id = ?1", [id])?;
        for file in [self.thumb_path(id), self.thumb_image_path(id), self.inputs_path(id)] {
            if let Err(e) = remove_if_present(&file) {
                crate::elog!("klipt: can't delete {}: {e}", file.display());
            }
        }
        Ok(())
    }

    /// Clips deleted before `before_ms`: due to be removed for good.
    pub fn trash_due(&self, before_ms: i64) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare("SELECT id FROM trashed_clips WHERE deleted_at < ?1 ORDER BY deleted_at")?;
        let ids = stmt.query_map([before_ms], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(ids)
    }

    /// Where each deleted clip's video is, for moving the clips folder.
    pub fn trash_paths(&self) -> Result<Vec<(String, PathBuf)>> {
        let mut stmt = self.conn.prepare("SELECT id, trash_path FROM trashed_clips WHERE trash_path IS NOT NULL ORDER BY deleted_at")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, PathBuf::from(r.get::<_, String>(1)?))))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn set_trash_path(&self, id: &str, to: &Path) -> Result<()> {
        self.conn.execute("UPDATE trashed_clips SET trash_path = ?2 WHERE id = ?1", params![id, to.to_string_lossy()])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::{ClipKind, NewClip, Trim, Volumes};

    struct F {
        dir: tempfile::TempDir,
        lib: Library,
        clips: PathBuf,
    }

    fn setup() -> F {
        let dir = tempfile::tempdir().unwrap();
        let lib = Library::open(&dir.path().join("data").join("library.db")).unwrap();
        let clips = dir.path().join("clips");
        fs::create_dir_all(&clips).unwrap();
        F { dir, lib, clips }
    }

    fn add_at(f: &F, path: PathBuf) -> String {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"video").unwrap();
        let clip = NewClip {
            path,
            created_at: 1,
            duration_ms: 10_000,
            width: 1,
            height: 1,
            has_mic: false,
            has_voice: false,
            kind: ClipKind::Clip,
            is_recording: false,
            game_name: Some("CS2".into()),
            steam_app_id: None,
            exe: None,
            title: "Ace".into(),
        };
        f.lib.insert(clip).unwrap().id
    }

    fn add(f: &F, name: &str) -> String {
        add_at(f, f.clips.join(name))
    }

    fn columns(lib: &Library, table: &str) -> Vec<String> {
        let mut stmt = lib.conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
        stmt.query_map([], |r| r.get::<_, String>(1)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }

    #[test]
    fn trashed_clips_has_every_clips_column() {
        let f = setup();
        let trashed = columns(&f.lib, "trashed_clips");
        for c in columns(&f.lib, "clips") {
            assert!(trashed.contains(&c), "trashed_clips lacks {c}: add it in the same migration as clips");
        }
    }

    #[test]
    fn trash_moves_file_and_row_and_hides_it() {
        let f = setup();
        let id = add(&f, "a.mp4");
        fs::create_dir_all(f.lib.thumb_path(&id).parent().unwrap()).unwrap();
        fs::write(f.lib.thumb_path(&id), b"jpg").unwrap();
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        assert!(f.lib.list(&Default::default()).unwrap().is_empty());
        assert!(f.lib.get(&id).is_err());
        assert!(!f.clips.join("a.mp4").exists());
        assert!(f.clips.join(TRASH_DIR).join(format!("{id}.mp4")).is_file());
        let trashed = f.lib.trashed().unwrap();
        assert_eq!(trashed.len(), 1);
        assert_eq!(trashed[0].deleted_at_ms, 5_000);
        assert_eq!(trashed[0].size_bytes, 5);
        assert_eq!(trashed[0].view.clip.id, id);
        assert!(f.lib.thumb_path(&id).is_file());
    }

    #[test]
    fn trashed_lists_newest_first() {
        let f = setup();
        let a = add(&f, "a.mp4");
        let b = add(&f, "b.mp4");
        f.lib.trash(&a, &f.clips, 1_000).unwrap();
        f.lib.trash(&b, &f.clips, 2_000).unwrap();
        let ids: Vec<_> = f.lib.trashed().unwrap().into_iter().map(|t| t.view.clip.id).collect();
        assert_eq!(ids, [b, a]);
    }

    #[test]
    fn restore_brings_back_edits_labels_and_link() {
        let f = setup();
        let id = add(&f, "a.mp4");
        let trim = Trim { start_ms: Some(1_000), end_ms: Some(5_000) };
        f.lib.update_edit(&id, trim, &Volumes::default()).unwrap();
        f.lib.mark_uploaded(&id, "srv-1", "https://k/c/srv-1", "link").unwrap();
        let before = f.lib.get(&id).unwrap();
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        let back = f.lib.restore(&id, &f.clips).unwrap();
        assert_eq!(back, before);
        assert_eq!(back.server_clip_id.as_deref(), Some("srv-1"));
        assert!(f.clips.join("a.mp4").is_file());
        assert!(f.lib.trashed().unwrap().is_empty());
        assert!(!f.clips.join(TRASH_DIR).join(format!("{id}.mp4")).exists());
    }

    #[test]
    fn restore_picks_a_free_name_when_taken() {
        let f = setup();
        let id = add(&f, "a.mp4");
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        fs::write(f.clips.join("a.mp4"), b"someone else").unwrap();
        let back = f.lib.restore(&id, &f.clips).unwrap();
        assert_eq!(back.path, f.clips.join("a (2).mp4"));
        assert_eq!(fs::read(f.clips.join("a.mp4")).unwrap(), b"someone else");
        assert_eq!(f.lib.get(&id).unwrap().path, back.path);
    }

    #[test]
    fn restore_picks_a_free_name_when_another_clip_holds_the_path() {
        let f = setup();
        let id = add(&f, "a.mp4");
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        // The same file imported again: a new library entry now owns a.mp4.
        let again = add(&f, "a.mp4");
        let back = f.lib.restore(&id, &f.clips).unwrap();
        assert_eq!(back.path, f.clips.join("a (2).mp4"));
        assert_eq!(f.lib.get(&again).unwrap().path, f.clips.join("a.mp4"));
    }

    #[test]
    fn only_a_move_to_another_drive_falls_back_to_copying() {
        assert!(copy_instead(&std::io::Error::from(std::io::ErrorKind::CrossesDevices)));
        assert!(!copy_instead(&std::io::Error::from(std::io::ErrorKind::PermissionDenied)));
        assert!(!copy_instead(&std::io::Error::from(std::io::ErrorKind::ResourceBusy)));
    }

    #[test]
    fn a_failed_copy_leaves_no_partial_file() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("a.mp4");
        fs::write(&from, b"v").unwrap();
        let to = dir.path().join("missing").join("b.mp4");
        assert!(copy_then_remove(&from, &to).is_err());
        assert!(from.is_file());
        assert!(!to.exists());
    }

    #[test]
    fn restore_uses_clips_dir_when_folder_gone() {
        let f = setup();
        let id = add_at(&f, f.clips.join("Imported").join("a.mp4"));
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        fs::remove_dir_all(f.clips.join("Imported")).unwrap();
        let back = f.lib.restore(&id, &f.clips).unwrap();
        assert_eq!(back.path, f.clips.join("a.mp4"));
        assert!(back.path.is_file());
    }

    #[test]
    fn trash_moves_across_folders() {
        let f = setup();
        let elsewhere = f.dir.path().join("Medal").join("a.mp4");
        let id = add_at(&f, elsewhere.clone());
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        assert!(!elsewhere.exists());
        let back = f.lib.restore(&id, &f.clips).unwrap();
        assert_eq!(back.path, elsewhere);
        assert!(elsewhere.is_file());
    }

    #[test]
    fn trash_without_file_keeps_the_row_only() {
        let f = setup();
        let id = add(&f, "a.mp4");
        fs::remove_file(f.clips.join("a.mp4")).unwrap();
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        let trashed = f.lib.trashed().unwrap();
        assert_eq!(trashed[0].trash_path, None);
        assert!(trashed[0].view.file_missing);
        let back = f.lib.restore(&id, &f.clips).unwrap();
        assert_eq!(back.path, f.clips.join("a.mp4"));
    }

    #[test]
    fn forget_removes_file_row_and_thumbs() {
        let f = setup();
        let id = add(&f, "a.mp4");
        fs::create_dir_all(f.lib.thumb_path(&id).parent().unwrap()).unwrap();
        fs::write(f.lib.thumb_path(&id), b"jpg").unwrap();
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        f.lib.forget(&id).unwrap();
        assert!(f.lib.trashed().unwrap().is_empty());
        assert!(!f.clips.join(TRASH_DIR).join(format!("{id}.mp4")).exists());
        assert!(!f.lib.thumb_path(&id).exists());
    }

    #[test]
    fn trash_due_lists_only_old_entries() {
        let f = setup();
        let old = add(&f, "a.mp4");
        let new = add(&f, "b.mp4");
        f.lib.trash(&old, &f.clips, 1_000).unwrap();
        f.lib.trash(&new, &f.clips, 9_000).unwrap();
        assert_eq!(f.lib.trash_due(5_000).unwrap(), [old]);
    }

    #[test]
    fn unlink_server_clip_leaves_trashed_rows_alone() {
        let f = setup();
        let id = add(&f, "a.mp4");
        f.lib.mark_uploaded(&id, "srv-1", "https://k/c/srv-1", "link").unwrap();
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        f.lib.unlink_server_clip("srv-1").unwrap();
        assert_eq!(f.lib.trashed().unwrap()[0].view.clip.server_clip_id.as_deref(), Some("srv-1"));
    }

    #[test]
    fn a_server_restore_links_the_clip_again() {
        let f = setup();
        let id = add(&f, "a.mp4");
        f.lib.mark_uploaded(&id, "srv-1", "https://k/c/srv-1", "friends").unwrap();
        // Deleted from the server only: the clip on this PC stays, unlinked.
        f.lib.unlink_server_clip("srv-1").unwrap();
        assert_eq!(f.lib.get(&id).unwrap().server_clip_id, None);
        f.lib.relink_server_clip("srv-1", "https://k/c/srv-1", "friends").unwrap();
        let clip = f.lib.get(&id).unwrap();
        assert_eq!(clip.server_clip_id.as_deref(), Some("srv-1"));
        assert_eq!(clip.share_url.as_deref(), Some("https://k/c/srv-1"));
    }

    #[test]
    fn trash_paths_and_set_trash_path() {
        let f = setup();
        let id = add(&f, "a.mp4");
        f.lib.trash(&id, &f.clips, 5_000).unwrap();
        let paths = f.lib.trash_paths().unwrap();
        assert_eq!(paths, [(id.clone(), f.clips.join(TRASH_DIR).join(format!("{id}.mp4")))]);
        let moved = f.dir.path().join("new").join(TRASH_DIR).join(format!("{id}.mp4"));
        f.lib.set_trash_path(&id, &moved).unwrap();
        assert_eq!(f.lib.trashed().unwrap()[0].trash_path.as_deref(), Some(moved.as_path()));
    }

    #[test]
    fn move_file_moves_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("a.mp4");
        fs::write(&from, b"v").unwrap();
        let to = dir.path().join("sub").join("b.mp4");
        fs::create_dir_all(to.parent().unwrap()).unwrap();
        move_file(&from, &to).unwrap();
        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"v");
    }
}
