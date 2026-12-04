//! Klipt's own shortcuts are left out of a clip's presses: the save shortcut is pressed in the game
//! just before a clip is saved (and the record shortcut as a recording starts), so without this
//! every clip's display would show it, lit at the very end.

use super::{Key, Press};

/// How close to the clip's start or end a shortcut press must be to be left out.
pub const EDGE_MS: u64 = 1500;

/// One shortcut, as the keys the display knows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Combo {
    pub key: Key,
    modifiers: Vec<Key>,
}

impl Combo {
    /// A shortcut in Klipt's form (`crate::hotkey::normalize`, e.g. "Ctrl+Alt+Backquote"). None when
    /// it's empty or its key isn't one the display shows (it can't appear on a clip then).
    pub fn parse(accel: &str) -> Option<Combo> {
        let mut parts: Vec<&str> = accel.split('+').map(str::trim).filter(|p| !p.is_empty()).collect();
        let key = key_named(parts.pop()?)?;
        let mut modifiers = Vec::new();
        for m in parts {
            match m.to_ascii_lowercase().as_str() {
                "ctrl" => modifiers.extend([Key::LCtrl, Key::RCtrl]),
                "alt" => modifiers.extend([Key::LAlt, Key::RAlt]),
                "shift" => modifiers.extend([Key::LShift, Key::RShift]),
                "super" => modifiers.push(Key::LMeta),
                _ => return None,
            }
        }
        Some(Combo { key, modifiers })
    }

    pub fn is_modifier(&self, key: Key) -> bool {
        self.modifiers.contains(&key)
    }
}

fn key_named(name: &str) -> Option<Key> {
    let name = if name.len() == 1 && name.as_bytes()[0].is_ascii_digit() { format!("Digit{name}") } else { name.to_string() };
    Key::ALL.into_iter().find(|k| format!("{k:?}").eq_ignore_ascii_case(&name))
}

/// `presses` (of a clip `duration_ms` long) without the shortcuts pressed at its start or end: each
/// shortcut key press there, and its modifiers' presses that overlap it.
pub fn without_shortcuts(presses: Vec<Press>, combos: &[Combo], duration_ms: u64) -> Vec<Press> {
    let at_edge = |p: &Press| p.start_ms <= EDGE_MS || p.end_ms + EDGE_MS >= duration_ms;
    let mut drop = vec![false; presses.len()];
    for combo in combos {
        for (i, hit) in presses.iter().enumerate() {
            if hit.key != combo.key || !at_edge(hit) {
                continue;
            }
            drop[i] = true;
            for (j, m) in presses.iter().enumerate() {
                if combo.is_modifier(m.key) && m.start_ms <= hit.end_ms && m.end_ms >= hit.start_ms {
                    drop[j] = true;
                }
            }
        }
    }
    presses.into_iter().zip(drop).filter(|(_, d)| !d).map(|(p, _)| p).collect()
}
