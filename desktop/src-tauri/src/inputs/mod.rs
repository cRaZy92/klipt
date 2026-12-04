//! Keyboard and mouse presses recorded while a game is focused (opt-in), kept with saved clips
//! and drawn onto them by the editor's input display.

pub mod ass;
pub mod file;
pub mod keys;
pub mod layout;
pub mod rawinput;
pub mod ring;
pub mod shortcut;

pub use file::{presses_in, Press};
pub use keys::Key;
pub use ring::{InputRing, Inputs, Status};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::{start, CaptureHandle};
#[cfg(windows)]
mod win;
#[cfg(windows)]
pub use win::{start, CaptureHandle};

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::recorder::supervisor::InputWindow;

/// How far the recorder's saved video is behind its save request, in ms (positive = the clip ends
/// later than the request). Measured by the owner's calibration; 0 until then.
#[cfg(target_os = "linux")]
pub const OFFSET_MS: i64 = 0;
#[cfg(not(target_os = "linux"))]
pub const OFFSET_MS: i64 = 0;

/// Seconds kept on top of the replay buffer's length.
const KEEP_EXTRA: Duration = Duration::from_secs(5);

/// The app's one input state.
pub fn shared() -> &'static Arc<Inputs> {
    static SHARED: OnceLock<Arc<Inputs>> = OnceLock::new();
    SHARED.get_or_init(|| Arc::new(Inputs::new(Duration::from_secs(60))))
}

#[cfg(any(target_os = "linux", windows))]
static CAPTURE: Mutex<Option<CaptureHandle>> = Mutex::new(None);

/// Klipt's shortcuts, left out of saved clips (`shortcut`).
static SHORTCUTS: Mutex<Vec<shortcut::Combo>> = Mutex::new(Vec::new());

/// Sets the shortcuts left out of saved clips: the save, screenshot and record shortcuts.
pub fn set_shortcuts(accels: &[&str]) {
    let combos = accels
        .iter()
        .filter_map(|a| crate::hotkey::normalize(a).ok())
        .filter_map(|a| shortcut::Combo::parse(&a))
        .collect();
    *SHORTCUTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = combos;
}

/// Starts or stops capture to match the setting; the ring keeps `buffer_seconds` + 5 s.
pub fn apply(on: bool, buffer_seconds: u32, data_dir: &Path) {
    let inputs = shared();
    inputs.ring().set_keep(Duration::from_secs(buffer_seconds.into()) + KEEP_EXTRA);
    #[cfg(any(target_os = "linux", windows))]
    {
        let mut capture = CAPTURE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if on && capture.is_none() {
            inputs.set_running(true);
            *capture = Some(start(inputs.clone(), data_dir.to_path_buf()));
        } else if !on && capture.is_some() {
            capture.take();
            inputs.set_running(false);
        }
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    let _ = (on, data_dir);
}

/// Keeps every press while a full recording runs (the supervisor's `hold_inputs`).
pub fn hold(on: bool) {
    let mut ring = shared().ring();
    if on {
        ring.start_hold();
    } else {
        ring.end_hold();
    }
}

/// The presses of a clip `duration_ms` long at `window`, from `ring`.
pub fn presses_for(ring: &InputRing, window: InputWindow, duration_ms: u64) -> Vec<Press> {
    let length = Duration::from_millis(duration_ms);
    let shift = |t: Instant| {
        let by = Duration::from_millis(OFFSET_MS.unsigned_abs());
        if OFFSET_MS >= 0 { t + by } else { t.checked_sub(by).unwrap_or(t) }
    };
    let (from, to) = match window {
        InputWindow::None => return Vec::new(),
        InputWindow::EndsAt(end) => {
            let end = shift(end);
            (end.checked_sub(length).unwrap_or(end), end)
        }
        InputWindow::StartsAt(start) => {
            let start = shift(start);
            (start, start + length)
        }
    };
    ring.window(from, to)
}

/// A clip's presses and the display's layout, for the editor.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipInputs {
    pub layout: layout::Layout,
    pub presses: Vec<Press>,
}

/// The presses saved at `path` (a clip's inputs file), or None when it has none the display shows.
pub fn clip_inputs(path: &Path) -> Option<ClipInputs> {
    let presses = file::read(path).ok()?;
    let layout = layout::layout(&presses);
    (!layout.keys.is_empty()).then_some(ClipInputs { layout, presses })
}

/// Writes a saved clip's presses to `path`, if it has any. Returns whether a file was written.
pub fn save_for_clip(path: &PathBuf, window: InputWindow, duration_ms: u64) -> bool {
    if duration_ms == 0 {
        return false;
    }
    let presses = presses_for(&shared().ring(), window, duration_ms);
    let combos = SHORTCUTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
    let presses = shortcut::without_shortcuts(presses, &combos, duration_ms);
    if presses.is_empty() {
        return false;
    }
    match file::write(path, &presses) {
        Ok(()) => true,
        Err(e) => {
            crate::elog!("klipt: can't save the clip's inputs: {e}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_inputs_reads_presses_and_lays_them_out() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.json.gz");
        assert_eq!(clip_inputs(&path), None);
        file::write(&path, &[Press { key: Key::W, start_ms: 0, end_ms: 100 }]).unwrap();
        let got = clip_inputs(&path).unwrap();
        assert_eq!(got.presses.len(), 1);
        assert_eq!(got.layout.keys.len(), 6, "the whole cluster");
        file::write(&path, &[Press { key: Key::Space, start_ms: 0, end_ms: 100 }]).unwrap();
        assert_eq!(clip_inputs(&path), None, "no key the display shows: no Inputs button");
    }

    #[test]
    fn replay_window_ends_at_the_request() {
        let b = Instant::now();
        let mut ring = InputRing::with_base(Duration::from_secs(60), b);
        ring.focus(b, true);
        ring.key(b + Duration::from_millis(1_000), Key::A, true);
        ring.key(b + Duration::from_millis(1_200), Key::A, false);
        ring.key(b + Duration::from_millis(9_000), Key::D, true);
        ring.key(b + Duration::from_millis(9_100), Key::D, false);
        let end = b + Duration::from_millis(10_000);
        let got = presses_for(&ring, InputWindow::EndsAt(end), 2_000);
        assert_eq!(got, vec![Press { key: Key::D, start_ms: 1_000, end_ms: 1_100 }]);
        let got = presses_for(&ring, InputWindow::StartsAt(b), 2_000);
        assert_eq!(got, vec![Press { key: Key::A, start_ms: 1_000, end_ms: 1_200 }]);
        assert!(presses_for(&ring, InputWindow::None, 2_000).is_empty());
    }
}

#[cfg(test)]
mod shortcut_tests {
    use super::shortcut::*;
    use super::{Key, Press};

    fn p(key: Key, start_ms: u64, end_ms: u64) -> Press {
        Press { key, start_ms, end_ms }
    }

    #[test]
    fn reads_klipt_shortcuts_as_keys() {
        let alt = Combo::parse("Alt+Backquote").unwrap();
        assert_eq!(alt.key, Key::Backquote);
        assert!(alt.is_modifier(Key::LAlt) && alt.is_modifier(Key::RAlt) && !alt.is_modifier(Key::LCtrl));
        assert_eq!(Combo::parse("Ctrl+Shift+S").unwrap().key, Key::S);
        assert_eq!(Combo::parse("Alt+1").unwrap().key, Key::Digit1);
        assert_eq!(Combo::parse("F9").unwrap().key, Key::F9);
        assert_eq!(Combo::parse("Alt+PageUp"), None, "a key the display doesn't know");
        assert_eq!(Combo::parse(""), None);
    }

    #[test]
    fn the_save_shortcut_at_the_end_is_left_out() {
        let combos = [Combo::parse("Alt+Backquote").unwrap()];
        let presses = vec![
            p(Key::W, 0, 9000),
            p(Key::LAlt, 200, 300),          // Alt used in the game, early: kept
            p(Key::Backquote, 2000, 2100),   // ` alone mid-clip: kept
            p(Key::LAlt, 9500, 10_000),      // the shortcut, held to the end
            p(Key::Backquote, 9600, 9700),
        ];
        assert_eq!(
            without_shortcuts(presses, &combos, 10_000),
            vec![p(Key::W, 0, 9000), p(Key::LAlt, 200, 300), p(Key::Backquote, 2000, 2100)]
        );
    }

    #[test]
    fn the_record_shortcut_at_the_start_is_left_out() {
        let combos = [Combo::parse("Ctrl+Alt+Backquote").unwrap()];
        let presses = vec![p(Key::LCtrl, 0, 150), p(Key::LAlt, 0, 150), p(Key::Backquote, 0, 80), p(Key::D, 50, 400)];
        assert_eq!(without_shortcuts(presses, &combos, 60_000), vec![p(Key::D, 50, 400)]);
    }
}
