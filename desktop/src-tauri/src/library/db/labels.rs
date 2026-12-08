//! Your labels ("used", "needs edit") and which clips carry them. A clip keeps its labels as a
//! JSON list of ids in `clips.labels`; the labels themselves are rows of `labels`, whose `sync`
//! says what still has to reach the server: `put` (made or changed) or `delete`.

use rusqlite::{params, OptionalExtension};

use super::Library;
use crate::errors::{AppError, Result};
use crate::library::{Label, LABEL_COLORS, MAX_LABEL_NAME};

/// A label id: the lower-case UUID the app made.
fn is_label_id(id: &str) -> bool {
    uuid::Uuid::try_parse(id).is_ok_and(|u| u.hyphenated().to_string() == id)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl Library {
    /// Your labels, oldest first (not the ones deleted and waiting to tell the server).
    pub fn labels(&self) -> Result<Vec<Label>> {
        let mut stmt =
            self.conn.prepare("SELECT id, name, color FROM labels WHERE sync != 'delete' ORDER BY created_at, id")?;
        let rows = stmt
            .query_map([], |r| Ok(Label { id: r.get(0)?, name: r.get(1)?, color: r.get(2)? }))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Makes `label` or renames/recolours it; it then waits to reach the server.
    pub fn save_label(&self, label: &Label) -> Result<Label> {
        let name = label.name.trim();
        if !is_label_id(&label.id) {
            return Err(AppError::InvalidInput("not a label id".into()));
        }
        if name.is_empty() || name.chars().count() > MAX_LABEL_NAME {
            return Err(AppError::InvalidInput("label name length".into()));
        }
        if !LABEL_COLORS.contains(&label.color.as_str()) {
            return Err(AppError::InvalidInput("label colour".into()));
        }
        let taken = self.labels()?.iter().any(|l| l.id != label.id && l.name.to_lowercase() == name.to_lowercase());
        if taken {
            return Err(AppError::InvalidInput("label name taken".into()));
        }
        self.conn.execute(
            "INSERT INTO labels (id, name, color, created_at, sync) VALUES (?1, ?2, ?3, ?4, 'put')
             ON CONFLICT(id) DO UPDATE SET name = ?2, color = ?3, sync = 'put'",
            params![label.id, name, label.color, now_ms()],
        )?;
        Ok(Label { id: label.id.clone(), name: name.to_string(), color: label.color.clone() })
    }

    /// Deletes label `id`: it comes off every clip here at once (and on the server by its own
    /// cascade once the delete is sent, so the clips aren't marked to sync).
    pub fn delete_label(&self, id: &str) -> Result<()> {
        self.conn.execute("UPDATE labels SET sync = 'delete' WHERE id = ?1", [id])?;
        self.strip_label(id)
    }

    fn strip_label(&self, id: &str) -> Result<()> {
        let pattern = format!("%\"{id}\"%");
        let mut stmt = self.conn.prepare("SELECT id, labels FROM clips WHERE labels LIKE ?1")?;
        let rows = stmt
            .query_map([pattern], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (clip, json) in rows {
            let kept: Vec<String> = serde_json::from_str::<Vec<String>>(&json).unwrap_or_default().into_iter().filter(|l| l != id).collect();
            self.conn.execute("UPDATE clips SET labels = ?2 WHERE id = ?1", params![clip, serde_json::to_string(&kept)?])?;
        }
        Ok(())
    }

    /// Puts exactly `labels` on clip `id`, in the labels' own order; unknown ids are dropped.
    pub fn set_labels(&self, id: &str, labels: &[String]) -> Result<()> {
        let kept: Vec<String> = self.labels()?.into_iter().map(|l| l.id).filter(|l| labels.contains(l)).collect();
        self.update(id, "UPDATE clips SET labels = ?2 WHERE id = ?1", params![id, serde_json::to_string(&kept)?])
    }

    /// Labels with a change still to send, with what to send: `put` or `delete`.
    pub fn pending_label_syncs(&self) -> Result<Vec<(Label, String)>> {
        let mut stmt = self.conn.prepare("SELECT id, name, color, sync FROM labels WHERE sync != '' ORDER BY created_at, id")?;
        let rows = stmt
            .query_map([], |r| Ok((Label { id: r.get(0)?, name: r.get(1)?, color: r.get(2)? }, r.get::<_, String>(3)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// The server took `sent` (`put` or `delete`), or refused it for good: unless it changed
    /// again meanwhile, the row is settled (a delete is gone for good).
    pub fn clear_label_sync(&self, sent: &Label, what: &str) -> Result<()> {
        let now: Option<(String, String, String)> = self
            .conn
            .query_row("SELECT name, color, sync FROM labels WHERE id = ?1", [&sent.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        let Some((name, color, sync)) = now else { return Ok(()) };
        if sync != what {
            return Ok(());
        }
        if what == "delete" {
            self.conn.execute("DELETE FROM labels WHERE id = ?1", [&sent.id])?;
        } else if name == sent.name && color == sent.color {
            self.conn.execute("UPDATE labels SET sync = '' WHERE id = ?1", [&sent.id])?;
        }
        Ok(())
    }

    /// A refused label (its id is someone else's on the server): gone here, and off its clips.
    pub fn drop_label(&self, id: &str) -> Result<()> {
        self.conn.execute("DELETE FROM labels WHERE id = ?1", [id])?;
        self.strip_label(id)
    }

    /// The server's list (oldest first) becomes the local one, except labels with changes still
    /// to send. Labels deleted elsewhere come off the clips here too.
    pub fn replace_labels_from_server(&self, server: &[Label]) -> Result<()> {
        let mut stmt = self.conn.prepare("SELECT id FROM labels WHERE sync = ''")?;
        let settled = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for id in settled.iter().filter(|id| !server.iter().any(|l| &&l.id == id)) {
            self.drop_label(id)?;
        }
        for (i, label) in server.iter().enumerate() {
            if !is_label_id(&label.id) {
                continue;
            }
            // New ones sort in the server's order, before labels made here and not sent yet.
            self.conn.execute(
                "INSERT INTO labels (id, name, color, created_at, sync) VALUES (?1, ?2, ?3, ?4, '')
                 ON CONFLICT(id) DO UPDATE SET name = ?2, color = ?3 WHERE sync = ''",
                params![label.id, label.name, label.color, i as i64],
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::{ClipKind, NewClip, ServerFields};

    const A: &str = "11111111-1111-4111-8111-111111111111";
    const B: &str = "22222222-2222-4222-8222-222222222222";

    fn setup() -> (tempfile::TempDir, Library) {
        let dir = tempfile::tempdir().unwrap();
        let lib = Library::open(&dir.path().join("library.db")).unwrap();
        (dir, lib)
    }

    fn add(dir: &tempfile::TempDir, lib: &Library, name: &str) -> String {
        let path = dir.path().join(name);
        std::fs::write(&path, b"video").unwrap();
        let clip = NewClip {
            path,
            created_at: 1,
            duration_ms: 1000,
            width: 1,
            height: 1,
            has_mic: false,
            has_voice: false,
            kind: ClipKind::Clip,
            is_recording: false,
            game_name: None,
            steam_app_id: None,
            exe: None,
            title: "Clip".into(),
        };
        lib.insert(clip).unwrap().id
    }

    fn label(id: &str, name: &str, color: &str) -> Label {
        Label { id: id.into(), name: name.into(), color: color.into() }
    }

    #[test]
    fn labels_round_trip() {
        let (_d, lib) = setup();
        assert!(lib.labels().unwrap().is_empty());
        assert_eq!(lib.save_label(&label(A, "  used ", "green")).unwrap().name, "used");
        lib.save_label(&label(B, "needs edit", "red")).unwrap();
        lib.save_label(&label(A, "used up", "blue")).unwrap();
        assert_eq!(lib.labels().unwrap(), vec![label(A, "used up", "blue"), label(B, "needs edit", "red")]);
        let pending = lib.pending_label_syncs().unwrap();
        assert_eq!(pending.len(), 2);
        assert!(pending.iter().all(|(_, what)| what == "put"));
    }

    #[test]
    fn bad_labels_are_refused() {
        let (_d, lib) = setup();
        lib.save_label(&label(A, "used", "green")).unwrap();
        assert!(lib.save_label(&label(B, "USED", "red")).is_err(), "duplicate name");
        assert!(lib.save_label(&label(B, " ", "red")).is_err());
        assert!(lib.save_label(&label(B, &"x".repeat(33), "red")).is_err());
        assert!(lib.save_label(&label(B, "x", "gold")).is_err());
        assert!(lib.save_label(&label("nope", "x", "red")).is_err());
        // Renaming a label to its own name in other case is fine.
        lib.save_label(&label(A, "Used", "green")).unwrap();
    }

    #[test]
    fn set_labels_drops_unknown_ids_and_follows_label_order() {
        let (d, lib) = setup();
        let c = add(&d, &lib, "a.mp4");
        lib.save_label(&label(A, "used", "green")).unwrap();
        lib.save_label(&label(B, "edit", "red")).unwrap();
        lib.set_labels(&c, &[B.into(), "33333333-3333-4333-8333-333333333333".into(), A.into(), A.into()]).unwrap();
        assert_eq!(lib.get(&c).unwrap().labels, vec![A.to_string(), B.to_string()]);
        assert!(matches!(lib.set_labels("nope", &[]), Err(AppError::ClipNotFound(_))));
    }

    #[test]
    fn delete_label_strips_it_from_clips() {
        let (d, lib) = setup();
        let c = add(&d, &lib, "a.mp4");
        lib.save_label(&label(A, "used", "green")).unwrap();
        lib.save_label(&label(B, "edit", "red")).unwrap();
        lib.set_labels(&c, &[A.into(), B.into()]).unwrap();
        lib.delete_label(A).unwrap();
        assert_eq!(lib.get(&c).unwrap().labels, vec![B.to_string()]);
        assert_eq!(lib.labels().unwrap().len(), 1);
        let pending = lib.pending_label_syncs().unwrap();
        let (sent, what) = pending.iter().find(|(l, _)| l.id == A).unwrap();
        assert_eq!(what, "delete");
        lib.clear_label_sync(sent, what).unwrap();
        assert!(lib.pending_label_syncs().unwrap().iter().all(|(l, _)| l.id != A));
    }

    #[test]
    fn a_label_changed_while_sending_stays_pending() {
        let (_d, lib) = setup();
        lib.save_label(&label(A, "used", "green")).unwrap();
        let (sent, what) = lib.pending_label_syncs().unwrap().remove(0);
        lib.save_label(&label(A, "used!", "green")).unwrap();
        lib.clear_label_sync(&sent, &what).unwrap();
        assert_eq!(lib.pending_label_syncs().unwrap().len(), 1);
        let (sent, what) = lib.pending_label_syncs().unwrap().remove(0);
        lib.clear_label_sync(&sent, &what).unwrap();
        assert!(lib.pending_label_syncs().unwrap().is_empty());
    }

    #[test]
    fn pull_keeps_pending_labels() {
        let (d, lib) = setup();
        let c = add(&d, &lib, "a.mp4");
        // A settled label, then deleted on another PC.
        lib.replace_labels_from_server(&[label(A, "used", "green")]).unwrap();
        lib.set_labels(&c, &[A.into()]).unwrap();
        // Made here, not sent yet.
        lib.save_label(&label(B, "mine", "red")).unwrap();
        lib.replace_labels_from_server(&[]).unwrap();
        assert_eq!(lib.labels().unwrap(), vec![label(B, "mine", "red")]);
        assert!(lib.get(&c).unwrap().labels.is_empty());
        // A pending rename isn't overwritten by the server's older name.
        lib.save_label(&label(B, "renamed", "red")).unwrap();
        lib.replace_labels_from_server(&[label(B, "mine", "red"), label(A, "used", "teal")]).unwrap();
        assert_eq!(lib.labels().unwrap(), vec![label(A, "used", "teal"), label(B, "renamed", "red")]);
    }

    #[test]
    fn apply_server_copies_labels_unless_pending() {
        let (d, lib) = setup();
        let c = add(&d, &lib, "a.mp4");
        lib.mark_uploaded(&c, "srv-1", "https://s/c/1", "link").unwrap();
        let server = ServerFields { labels: Some(vec![A.into()]), ..Default::default() };
        lib.apply_server("srv-1", &server).unwrap();
        assert_eq!(lib.get(&c).unwrap().labels, vec![A.to_string()]);
        lib.save_label(&label(B, "edit", "red")).unwrap();
        lib.set_labels(&c, &[B.into()]).unwrap();
        lib.mark_sync_pending(&c, "labels").unwrap();
        lib.apply_server("srv-1", &server).unwrap();
        assert_eq!(lib.get(&c).unwrap().labels, vec![B.to_string()]);
        let pending = lib.pending_syncs().unwrap();
        assert_eq!(pending[0].1, vec!["labels".to_string()]);
        lib.clear_sync_pending(&pending[0].0, &pending[0].1).unwrap();
        assert!(lib.pending_syncs().unwrap().is_empty());
    }
}
