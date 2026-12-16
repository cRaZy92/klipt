//! The mic Windows calls "default": the one Settings → System → Sound → Input sets.
//!
//! libobs's `wasapi_input_capture` with `device_id = "default"` opens the default
//! *communications* device instead (eCommunications), a separate setting that only the old Sound
//! control panel shows. They often differ: Steam Remote Play's virtual mic takes the
//! communications default, and Klipt then recorded silence. So the session asks for the normal
//! default (eConsole) here, passes libobs its concrete id, and checks now and then whether the
//! user picked another one.

use std::time::{Duration, Instant};

/// How often a session following the default mic checks whether it changed.
pub const CHECK_EVERY: Duration = Duration::from_secs(2);

/// True when the app asked for the default mic rather than a specific one.
pub fn wants_default(requested: Option<&str>) -> bool {
    matches!(requested, None | Some("") | Some("default"))
}

/// Follows the default mic: remembers the id the source was opened with.
#[derive(Debug)]
pub struct Follow {
    current: String,
    checked: Instant,
}

impl Follow {
    pub fn new(current: String, now: Instant) -> Self {
        Self { current, checked: now }
    }

    /// Returns the new device id when one is due to be checked and differs from the current one.
    /// `lookup` is only called once every [`CHECK_EVERY`].
    pub fn changed(&mut self, now: Instant, lookup: impl FnOnce() -> Option<String>) -> Option<String> {
        if now.duration_since(self.checked) < CHECK_EVERY {
            return None;
        }
        self.checked = now;
        let id = lookup()?;
        if id == self.current {
            return None;
        }
        self.current = id.clone();
        Some(id)
    }
}

/// The id of Windows' default mic (eCapture, eConsole), or None if there is none or COM fails.
#[cfg(windows)]
pub fn current_id() -> Option<String> {
    use std::cell::RefCell;
    use windows::Win32::Media::Audio::{eCapture, eConsole, IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};

    thread_local! {
        static ENUMERATOR: RefCell<Option<IMMDeviceEnumerator>> = const { RefCell::new(None) };
    }
    ENUMERATOR.with(|cell| unsafe {
        let mut slot = cell.borrow_mut();
        if slot.is_none() {
            // Once per thread. RPC_E_CHANGED_MODE (already STA) is fine: COM is usable either
            // way, and the enumerator is free-threaded.
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            *slot = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok();
        }
        let device = slot.as_ref()?.GetDefaultAudioEndpoint(eCapture, eConsole).ok()?;
        let id = device.GetId().ok()?;
        let text = id.to_string().ok();
        CoTaskMemFree(Some(id.0 as *const _));
        text
    })
}

/// Elsewhere libobs's own "default" is the right device.
#[cfg(not(windows))]
pub fn current_id() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_means_no_specific_device() {
        assert!(wants_default(None));
        assert!(wants_default(Some("default")));
        assert!(wants_default(Some("")));
        assert!(!wants_default(Some("{0.0.1.00000000}.{abc}")));
    }

    #[test]
    fn checks_only_every_couple_of_seconds() {
        let t0 = Instant::now();
        let mut f = Follow::new("a".into(), t0);
        assert_eq!(f.changed(t0 + Duration::from_millis(500), || panic!("checked too soon")), None);
        assert_eq!(f.changed(t0 + CHECK_EVERY, || Some("a".into())), None);
        assert_eq!(f.changed(t0 + CHECK_EVERY * 2, || Some("b".into())), Some("b".into()));
        // Reported once, then it's the current one.
        assert_eq!(f.changed(t0 + CHECK_EVERY * 3, || Some("b".into())), None);
    }

    #[test]
    fn a_failed_lookup_keeps_the_current_device() {
        let t0 = Instant::now();
        let mut f = Follow::new("a".into(), t0);
        assert_eq!(f.changed(t0 + CHECK_EVERY, || None), None);
        assert_eq!(f.changed(t0 + CHECK_EVERY * 2, || Some("a".into())), None);
    }
}
