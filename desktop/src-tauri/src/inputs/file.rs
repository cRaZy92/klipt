//! A saved clip's presses: `<app data>/inputs/<clip id>.json.gz`.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::errors::Result;
use crate::inputs::Key;

/// How long a wheel notch shows as pressed.
pub const TAP_MS: u64 = 150;

/// One key held from `start_ms` to `end_ms`, in the clip's time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Press {
    pub key: Key,
    pub start_ms: u64,
    pub end_ms: u64,
}

/// The presses between `from_ms` and `to_ms` of `events` (`(time, key, down)` in time order, on
/// any millisecond scale), moved so `from_ms` is 0. A key already held at `from_ms` starts at 0;
/// one still held at `to_ms` ends there. Key repeats (downs while held) are part of one press.
pub fn presses_in(events: &[(u64, Key, bool)], from_ms: u64, to_ms: u64) -> Vec<Press> {
    let length = to_ms.saturating_sub(from_ms);
    let at = |t: u64| t.clamp(from_ms, to_ms) - from_ms;
    let mut held: BTreeMap<Key, u64> = BTreeMap::new();
    let mut out = Vec::new();
    for &(t, key, down) in events {
        if t > to_ms {
            break;
        }
        if key.is_tap() {
            if down && t >= from_ms {
                out.push(Press { key, start_ms: at(t), end_ms: (at(t) + TAP_MS).min(length) });
            }
        } else if down {
            held.entry(key).or_insert(t);
        } else if let Some(start) = held.remove(&key) {
            if t >= from_ms {
                out.push(Press { key, start_ms: at(start), end_ms: at(t) });
            }
        }
    }
    out.extend(held.into_iter().map(|(key, start)| Press { key, start_ms: at(start), end_ms: length }));
    out.retain(|p| p.end_ms > p.start_ms);
    out.sort_by_key(|p| (p.start_ms, p.key));
    out
}

/// The parts of `presses` between `from_ms` and `to_ms`, moved so `from_ms` is 0.
pub fn presses_between(presses: &[Press], from_ms: u64, to_ms: u64) -> Vec<Press> {
    presses
        .iter()
        .filter(|p| p.end_ms > from_ms && p.start_ms < to_ms)
        .map(|p| Press { key: p.key, start_ms: p.start_ms.max(from_ms) - from_ms, end_ms: p.end_ms.min(to_ms) - from_ms })
        .collect()
}

#[derive(Serialize, Deserialize)]
struct Stored {
    v: u32,
    presses: Vec<Press>,
}

/// Writes `presses` to `path` (gzip JSON), through a temporary file.
pub fn write(path: &Path, presses: &[Press]) -> Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_vec(&Stored { v: 1, presses: presses.to_vec() })?;
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gz.write_all(&json)?;
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temp, gz.finish()?)?;
    fs::rename(&temp, path)?;
    Ok(())
}

pub fn read(path: &Path) -> Result<Vec<Press>> {
    let mut json = Vec::new();
    flate2::read::GzDecoder::new(fs::File::open(path)?).read_to_end(&mut json)?;
    Ok(serde_json::from_slice::<Stored>(&json)?.presses)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inputs::Key;

    fn p(key: Key, start_ms: u64, end_ms: u64) -> Press {
        Press { key, start_ms, end_ms }
    }

    #[test]
    fn presses_clip_to_window() {
        let ev = [(900, Key::W, true), (1300, Key::W, false), (1900, Key::A, true)];
        assert_eq!(presses_in(&ev, 1000, 2000), vec![p(Key::W, 0, 300), p(Key::A, 900, 1000)]);
    }

    #[test]
    fn presses_outside_the_window_are_left_out() {
        let ev = [(100, Key::W, true), (200, Key::W, false), (2500, Key::A, true), (2600, Key::A, false)];
        assert!(presses_in(&ev, 1000, 2000).is_empty());
    }

    #[test]
    fn repeated_downs_are_one_press() {
        let ev = [(1000, Key::D, true), (1030, Key::D, true), (1060, Key::D, true), (1100, Key::D, false)];
        assert_eq!(presses_in(&ev, 0, 5000), vec![p(Key::D, 1000, 1100)]);
    }

    #[test]
    fn wheel_is_a_150ms_tap() {
        let ev = [(1000, Key::WheelDown, true), (1950, Key::WheelUp, true)];
        assert_eq!(presses_in(&ev, 0, 2000), vec![p(Key::WheelDown, 1000, 1150), p(Key::WheelUp, 1950, 2000)]);
    }

    #[test]
    fn presses_between_clips_and_rebases() {
        let presses = [p(Key::W, 500, 1500), p(Key::A, 2000, 2100), p(Key::D, 3900, 4500)];
        assert_eq!(presses_between(&presses, 1000, 4000), vec![p(Key::W, 0, 500), p(Key::A, 1000, 1100), p(Key::D, 2900, 3000)]);
        assert!(presses_between(&presses, 5000, 6000).is_empty());
    }

    #[test]
    fn round_trip_gz() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("inputs").join("a.json.gz");
        let presses = vec![p(Key::Space, 10, 90), p(Key::Mouse1, 50, 400)];
        write(&path, &presses).unwrap();
        assert_eq!(read(&path).unwrap(), presses);
    }
}
