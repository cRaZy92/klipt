//! When an imported file was recorded. The file's modified time is the last resort: copies (a NAS
//! over SMB, `cp`, `rsync` without `-t`) often reset it to the copy's time, so a 2020 clip would
//! show as made today. Recorders put the date in the name (ShadowPlay `2020.03.13 - 23.24.33`,
//! OBS `2020-03-13 23-24-33`, ReLive `2020.03.13-23.24.33`…) and in the MP4's `creation_time`, and
//! both survive a copy.

use std::path::Path;
use std::time::UNIX_EPOCH;

use chrono::{Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use tauri::{AppHandle, Emitter, Manager};

use crate::ffmpeg::MediaInfo;
use crate::state::AppState;

/// Imported clips got new recording dates (the one-time repair): the library list reloads.
pub const CLIPS_REDATED: &str = "clips-redated";
/// In the data dir once the repair has run.
const REPAIRED_MARKER: &str = "import-dates-repaired";

/// Dates before this are a broken clock (the server refuses them too).
const EARLIEST_MS: i64 = 946_684_800_000; // 2000-01-01 UTC
/// A day of slack for a clock running fast.
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// When `path` was recorded, in Unix ms: the date in its name (with a time), else its
/// `creation_time`, else the date alone in its name, else its modified time (0 if unreadable).
pub fn recorded_ms(path: &Path, info: Option<&MediaInfo>) -> i64 {
    known_recorded_ms(path, info).unwrap_or_else(|| modified_ms(path))
}

/// `recorded_ms` without the modified-time fallback: None when neither the name nor the file
/// says when it was recorded.
pub fn known_recorded_ms(path: &Path, info: Option<&MediaInfo>) -> Option<i64> {
    let now = chrono::Utc::now().timestamp_millis();
    let plausible = |ms: &i64| (EARLIEST_MS..=now + DAY_MS).contains(ms);
    let name = path.file_stem().and_then(|s| s.to_str()).map(name_date);
    let (with_time, date_only) = match name.flatten() {
        Some((date, Some(time))) => (local_ms(date.and_time(time)), None),
        Some((date, None)) => (None, local_ms(date.and_hms_opt(12, 0, 0)?)),
        None => (None, None),
    };
    with_time
        .filter(plausible)
        .or_else(|| info.and_then(|i| i.created_ms).filter(plausible))
        .or(date_only.filter(plausible))
}

/// Once: clips imported before imports read the name and `creation_time` were dated by their
/// file's modified time, so copied files showed as made on the day of the copy. Re-dates them
/// (and their uploads) where the name or the file says better.
pub fn start_repair(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        let marker = state.data_dir.join(REPAIRED_MARKER);
        if marker.exists() {
            return;
        }
        let clips = match crate::commands::lock(&state.library).imported_dates() {
            Ok(clips) => clips,
            Err(e) => return crate::elog!("klipt: can't read imported clips to re-date: {e}"),
        };
        let mut changed = 0;
        for (id, at, source) in clips {
            let info = state.tools.as_ref().filter(|_| source.is_file()).and_then(|t| crate::ffmpeg::inspect(t, &source).ok());
            let Some(recorded) = known_recorded_ms(&source, info.as_ref()) else { continue };
            if (recorded - at).abs() < 1000 {
                continue;
            }
            match crate::commands::lock(&state.library).set_recorded_at(&id, recorded) {
                Ok(()) => changed += 1,
                Err(e) => crate::elog!("klipt: can't re-date clip {id}: {e}"),
            }
        }
        if let Err(e) = std::fs::write(&marker, b"") {
            crate::elog!("klipt: can't note that imported clips were re-dated: {e}");
        }
        if changed > 0 {
            crate::elog!("klipt: re-dated {changed} imported clips");
            let _ = app.emit(CLIPS_REDATED, ());
            crate::server_clips::spawn_push(app.clone());
        }
    });
}

fn modified_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64)
}

/// A name's date is local time, as the recorder's clock showed it.
fn local_ms(at: NaiveDateTime) -> Option<i64> {
    Local.from_local_datetime(&at).earliest().map(|t| t.timestamp_millis())
}

/// The first `YYYY?MM?DD` in `name` (`?` one of `-._` or nothing, the same both times), with
/// the `HH?MM?SS` right after it when there is one. Years 2000–2099 only, and never digits
/// cut out of a longer number.
fn name_date(name: &str) -> Option<(NaiveDate, Option<NaiveTime>)> {
    let b = name.as_bytes();
    (0..b.len()).filter(|&i| i == 0 || !b[i - 1].is_ascii_digit()).find_map(|i| date_at(b, i))
}

fn date_at(b: &[u8], i: usize) -> Option<(NaiveDate, Option<NaiveTime>)> {
    let year = num(b, i, 4)?;
    if !(2000..=2099).contains(&year) {
        return None;
    }
    let (month, day, sep, end) = three(b, i + 4, b"-._")?;
    let date = NaiveDate::from_ymd_opt(year as i32, month, day)?;
    // `2020.03.130`: not a date. Without separators the time may follow straight away.
    if sep.is_some() && b.get(end).is_some_and(u8::is_ascii_digit) {
        return None;
    }
    // Between date and time: up to three of ` -_T` (ShadowPlay's ` - `).
    let gap = b[end..].iter().take(3).take_while(|c| b" -_T".contains(c)).count();
    let time = if sep.is_none() && gap == 0 && b.get(end).is_some_and(u8::is_ascii_digit) {
        // `20210102` then more digits: a time, or a longer number that isn't a date at all.
        Some(time_at(b, end)?)
    } else if gap > 0 {
        time_at(b, end + gap)
    } else {
        None
    };
    Some((date, time))
}

fn time_at(b: &[u8], i: usize) -> Option<NaiveTime> {
    let hour = num(b, i, 2)?;
    let (minute, second, _, _) = three(b, i + 2, b"-._:")?;
    NaiveTime::from_hms_opt(hour, minute, second)
}

/// `?AA?BB` at `i` (`?` one of `seps` or nothing, the same both times): (AA, BB, the separator,
/// where it ends).
fn three(b: &[u8], i: usize, seps: &[u8]) -> Option<(u32, u32, Option<u8>, usize)> {
    let sep = b.get(i).copied().filter(|c| seps.contains(c));
    let w = usize::from(sep.is_some());
    let first = num(b, i + w, 2)?;
    let j = i + w + 2;
    if b.get(j).copied().filter(|c| seps.contains(c)) != sep && sep.is_some() {
        return None;
    }
    let second = num(b, j + w, 2)?;
    Some((first, second, sep, j + w + 2))
}

/// The `len` ASCII digits at `i` as a number.
fn num(b: &[u8], i: usize, len: usize) -> Option<u32> {
    let digits = b.get(i..i + len)?;
    digits.iter().all(u8::is_ascii_digit).then(|| digits.iter().fold(0, |n, d| n * 10 + u32::from(d - b'0')))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(name: &str) -> Option<String> {
        name_date(name).map(|(d, t)| match t {
            Some(t) => format!("{d} {t}"),
            None => d.to_string(),
        })
    }

    #[test]
    fn reads_recorder_names() {
        assert_eq!(at("Erik nedycha 2020.03.13 - 23.24.33.03.DVR").as_deref(), Some("2020-03-13 23:24:33"));
        assert_eq!(at("2026-03-04_11-51-52").as_deref(), Some("2026-03-04 11:51:52"));
        assert_eq!(at("2026-02-27 00-26-12").as_deref(), Some("2026-02-27 00:26:12"));
        assert_eq!(at("Replay_2020.04.18-18.08.46").as_deref(), Some("2020-04-18 18:08:46"));
        assert_eq!(at("VID_20210102_030405").as_deref(), Some("2021-01-02 03:04:05"));
        assert_eq!(at("20210102030405").as_deref(), Some("2021-01-02 03:04:05"));
        assert_eq!(at("clip 2021-01-02T03:04:05").as_deref(), Some("2021-01-02 03:04:05"));
        assert_eq!(at("Ace 2024-05-06").as_deref(), Some("2024-05-06"));
        assert_eq!(at("Ace 2024-05-06 final").as_deref(), Some("2024-05-06"));
    }

    #[test]
    fn ignores_what_isnt_a_date() {
        for name in ["clip", "1234567890", "2020-13-01", "2020-02-30", "2020-03.13", "120200313", "2020.03.130", "1999-01-01", "v2020", "202101029"] {
            assert_eq!(at(name), None, "{name}");
        }
        // A bad time keeps the date.
        assert_eq!(at("2020-03-13 25-00-00").as_deref(), Some("2020-03-13"));
    }

    #[test]
    fn prefers_the_name_then_creation_time_then_the_date_alone() {
        let local = |s: &str| local_ms(NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S").unwrap()).unwrap();
        let tagged = MediaInfo { created_ms: Some(1_600_000_000_000), ..Default::default() };
        let named = Path::new("/x/Game 2020.03.13 - 23.24.33.03.DVR.mp4");
        assert_eq!(known_recorded_ms(named, Some(&tagged)), Some(local("2020-03-13 23:24:33")));
        assert_eq!(known_recorded_ms(Path::new("/x/clip.mp4"), Some(&tagged)), Some(1_600_000_000_000));
        let day = Path::new("/x/Ace 2024-05-06.mp4");
        assert_eq!(known_recorded_ms(day, Some(&tagged)), Some(1_600_000_000_000));
        assert_eq!(known_recorded_ms(day, None), Some(local("2024-05-06 12:00:00")));
        assert_eq!(known_recorded_ms(Path::new("/x/clip.mp4"), None), None);
        // A creation_time of 1970 or 1904 (unset) isn't a date.
        let unset = MediaInfo { created_ms: Some(0), ..Default::default() };
        assert_eq!(known_recorded_ms(Path::new("/x/clip.mp4"), Some(&unset)), None);
    }
}
