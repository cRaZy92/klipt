//! The last few seconds of presses, in memory only, kept while a game is focused.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::inputs::{presses_in, Key, Press};

pub struct InputRing {
    keep: Duration,
    base: Instant,
    focused: bool,
    holding: bool,
    /// `(ms since base, key, down)`, oldest first.
    events: VecDeque<(u64, Key, bool)>,
    /// Keys down right now (while focused).
    held: BTreeSet<Key>,
    /// Keys whose down was trimmed but whose up is still kept (or hasn't come): their down time.
    carried: BTreeMap<Key, u64>,
}

impl InputRing {
    pub fn new(keep: Duration) -> InputRing {
        // Well before any window a save could ask for (the app may have just started).
        let now = Instant::now();
        InputRing::with_base(keep, now.checked_sub(Duration::from_secs(24 * 3600)).unwrap_or(now))
    }

    /// Times are kept in ms since `base`.
    pub fn with_base(keep: Duration, base: Instant) -> InputRing {
        InputRing {
            keep,
            base,
            focused: false,
            holding: false,
            events: VecDeque::new(),
            held: BTreeSet::new(),
            carried: BTreeMap::new(),
        }
    }

    fn ms(&self, at: Instant) -> u64 {
        at.saturating_duration_since(self.base).as_millis() as u64
    }

    /// A key went down or up; dropped unless a game is focused.
    pub fn key(&mut self, at: Instant, key: Key, down: bool) {
        if !self.focused {
            return;
        }
        if !key.is_tap() {
            let changed = if down { self.held.insert(key) } else { self.held.remove(&key) };
            if !changed && !down {
                return; // an up for a key pressed before focus
            }
        }
        let t = self.ms(at);
        self.events.push_back((t, key, down));
        self.trim(t);
    }

    /// Whether the focused window is a game. Losing focus releases every held key.
    pub fn focus(&mut self, at: Instant, game_focused: bool) {
        if self.focused && !game_focused {
            let t = self.ms(at);
            for key in std::mem::take(&mut self.held) {
                self.events.push_back((t, key, false));
            }
        }
        self.focused = game_focused;
    }

    /// How long presses are kept (the replay buffer's length and a margin).
    pub fn set_keep(&mut self, keep: Duration) {
        self.keep = keep;
    }

    /// Keeps everything until `end_hold` (a full recording is running).
    pub fn start_hold(&mut self) {
        self.holding = true;
    }

    pub fn end_hold(&mut self) {
        self.holding = false;
        if let Some(&(t, ..)) = self.events.back() {
            self.trim(t);
        }
    }

    fn trim(&mut self, now: u64) {
        if self.holding {
            return;
        }
        let cutoff = now.saturating_sub(self.keep.as_millis() as u64);
        while self.events.front().is_some_and(|e| e.0 < cutoff) {
            let (t, key, down) = self.events.pop_front().expect("front exists");
            if key.is_tap() {
                continue;
            }
            if down {
                self.carried.entry(key).or_insert(t);
            } else {
                self.carried.remove(&key);
            }
        }
    }

    /// The presses from `from` to `to`, in ms from `from`.
    pub fn window(&self, from: Instant, to: Instant) -> Vec<Press> {
        let carried = self.carried.iter().map(|(&key, &t)| (t, key, true));
        let mut events: Vec<_> = carried.chain(self.events.iter().copied()).collect();
        events.sort_by_key(|e| e.0);
        presses_in(&events, self.ms(from), self.ms(to))
    }

    pub fn clear(&mut self) {
        self.events.clear();
        self.held.clear();
        self.carried.clear();
    }

    pub fn len(&self) -> usize {
        self.events.len()
    }
}

/// What Settings shows under the switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Off,
    /// Linux: no input device could be opened (the user isn't in the `input` group).
    NoAccess,
    /// Reading keys, but no game is focused.
    Waiting,
    Working,
}

/// The app's input state: the ring and what Settings shows.
pub struct Inputs {
    pub ring: Mutex<InputRing>,
    state: Mutex<StatusParts>,
}

#[derive(Clone, Copy)]
struct StatusParts {
    running: bool,
    access: bool,
    focused: bool,
}

impl Inputs {
    pub fn new(keep: Duration) -> Inputs {
        Inputs {
            ring: Mutex::new(InputRing::new(keep)),
            state: Mutex::new(StatusParts { running: false, access: true, focused: false }),
        }
    }

    fn parts(&self) -> std::sync::MutexGuard<'_, StatusParts> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn ring(&self) -> std::sync::MutexGuard<'_, InputRing> {
        self.ring.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn status(&self) -> Status {
        let p = *self.parts();
        match p {
            StatusParts { running: false, .. } => Status::Off,
            StatusParts { access: false, .. } => Status::NoAccess,
            StatusParts { focused: true, .. } => Status::Working,
            _ => Status::Waiting,
        }
    }

    /// Capture started or stopped. Stopping forgets every press.
    pub fn set_running(&self, running: bool) {
        let mut p = self.parts();
        p.running = running;
        if !running {
            p.focused = false;
            p.access = true;
            let mut ring = self.ring();
            ring.focus(Instant::now(), false);
            ring.clear();
        }
    }

    /// Whether any input device could be read.
    pub fn set_access(&self, ok: bool) {
        self.parts().access = ok;
    }

    /// The focused window is (or isn't) a game.
    pub fn set_focus(&self, at: Instant, game_focused: bool) {
        self.parts().focused = game_focused;
        self.ring().focus(at, game_focused);
    }

    pub fn key(&self, at: Instant, key: crate::inputs::Key, down: bool) {
        self.ring().key(at, key, down);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inputs::{Key, Press};
    use std::time::{Duration, Instant};

    fn ms(base: Instant, ms: u64) -> Instant {
        base + Duration::from_millis(ms)
    }

    fn focused_ring(base: Instant, keep_ms: u64) -> InputRing {
        let mut r = InputRing::with_base(Duration::from_millis(keep_ms), base);
        r.focus(base, true);
        r
    }

    #[test]
    fn focus_loss_releases_held_keys() {
        let b = Instant::now();
        let mut r = focused_ring(b, 60_000);
        r.key(ms(b, 100), Key::W, true);
        r.focus(ms(b, 600), false);
        r.key(ms(b, 900), Key::W, false); // released in another window: not recorded
        assert_eq!(r.window(b, ms(b, 2000)), vec![Press { key: Key::W, start_ms: 100, end_ms: 600 }]);
    }

    #[test]
    fn unfocused_keys_are_dropped() {
        let b = Instant::now();
        let mut r = InputRing::with_base(Duration::from_secs(60), b);
        r.key(ms(b, 100), Key::A, true);
        r.key(ms(b, 200), Key::A, false);
        assert!(r.window(b, ms(b, 1000)).is_empty());
    }

    #[test]
    fn old_events_trimmed_after_keep() {
        let b = Instant::now();
        let mut r = focused_ring(b, 1000);
        r.key(ms(b, 0), Key::A, true);
        r.key(ms(b, 100), Key::A, false);
        r.key(ms(b, 5000), Key::D, true);
        r.key(ms(b, 5100), Key::D, false);
        assert_eq!(r.len(), 2);
    }

    #[test]
    fn a_press_whose_down_was_trimmed_still_shows() {
        let b = Instant::now();
        let mut r = focused_ring(b, 1000);
        r.key(ms(b, 0), Key::W, true);
        r.key(ms(b, 3000), Key::A, true); // trims W's down
        r.key(ms(b, 3500), Key::W, false);
        let got = r.window(ms(b, 2500), ms(b, 4000));
        assert!(got.contains(&Press { key: Key::W, start_ms: 0, end_ms: 1000 }), "{got:?}");
    }

    #[test]
    fn hold_keeps_everything() {
        let b = Instant::now();
        let mut r = focused_ring(b, 1000);
        r.start_hold();
        for i in 0..10 {
            r.key(ms(b, i * 1000), Key::Space, true);
            r.key(ms(b, i * 1000 + 100), Key::Space, false);
        }
        assert_eq!(r.window(b, ms(b, 10_000)).len(), 10);
        r.end_hold();
        r.key(ms(b, 20_000), Key::E, true);
        assert_eq!(r.len(), 1);
    }

    #[test]
    fn status_follows_access_and_focus() {
        let inputs = Inputs::new(Duration::from_secs(60));
        let now = Instant::now();
        inputs.set_running(true);
        assert_eq!(inputs.status(), Status::Waiting);
        inputs.set_focus(now, true);
        assert_eq!(inputs.status(), Status::Working);
        inputs.set_access(false);
        assert_eq!(inputs.status(), Status::NoAccess);
        inputs.set_access(true);
        inputs.set_focus(now, false);
        assert_eq!(inputs.status(), Status::Waiting);
        inputs.set_running(false);
        assert_eq!(inputs.status(), Status::Off);
    }

    #[test]
    fn clear_empties() {
        let b = Instant::now();
        let mut r = focused_ring(b, 60_000);
        r.key(ms(b, 10), Key::Q, true);
        r.clear();
        assert!(r.window(b, ms(b, 1000)).is_empty());
    }
}
