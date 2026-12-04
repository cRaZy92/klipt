//! Where the input display's boxes go, shared by the editor preview and the export.
//! Everything is in key units (one key is 0.9 wide with a 0.1 gap); `display_px` turns a unit
//! into pixels for a frame.

use std::collections::BTreeMap;

use serde::Serialize;

use crate::inputs::keys::Arrow;
use crate::inputs::{Key, Press};
use crate::library::{DisplaySize, InputDisplay};

/// The most keyboard keys shown: more (typing in game chat) would make a whole keyboard.
pub const MAX_KEYS: usize = 16;
const GAP: f32 = 0.1;
/// Between the keys and the mouse.
const MOUSE_GAP: f32 = 0.4;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyBox {
    pub key: Key,
    /// Empty for arrows, which are drawn.
    pub label: &'static str,
    pub arrow: Option<Arrow>,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Layout {
    pub keys: Vec<KeyBox>,
    pub width: f32,
    pub height: f32,
}

/// The mouse's boxes, left edge at 0: buttons, the wheel column (up, middle click, down) and the
/// side buttons below.
const MOUSE: [(Key, f32, f32, f32, f32); 7] = [
    (Key::Mouse1, 0.0, 0.0, 0.85, 1.4),
    (Key::WheelUp, 0.95, 0.0, 0.4, 0.42),
    (Key::Mouse3, 0.95, 0.49, 0.4, 0.42),
    (Key::WheelDown, 0.95, 0.98, 0.4, 0.42),
    (Key::Mouse2, 1.45, 0.0, 0.85, 1.4),
    (Key::Mouse4, 0.0, 1.5, 1.1, 0.6),
    (Key::Mouse5, 1.2, 1.5, 1.1, 0.6),
];

/// The keys used in `presses` at their keyboard spots (the 16 most pressed, cropped to the
/// smallest rectangle), and the mouse to their right if it was used. Side buttons only if used.
pub fn layout(presses: &[Press]) -> Layout {
    let mut counts: BTreeMap<Key, usize> = BTreeMap::new();
    for p in presses {
        *counts.entry(p.key).or_default() += 1;
    }
    let mut keyboard: Vec<(Key, usize)> = counts.iter().filter(|(k, _)| !k.is_mouse()).map(|(k, n)| (*k, *n)).collect();
    keyboard.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    keyboard.truncate(MAX_KEYS);
    let spots: Vec<(Key, (f32, f32, f32))> = keyboard.iter().filter_map(|(k, _)| k.grid().map(|g| (*k, g))).collect();
    // The arrow keys sit in a block of their own just right of the other keys (on a keyboard
    // they're far off, which would make the display wide); rows stay as on the keyboard.
    let (arrows, main): (Vec<_>, Vec<_>) = spots.iter().partition(|(k, _)| k.arrow().is_some());
    let min_y = spots.iter().map(|(_, g)| g.1).fold(f32::INFINITY, f32::min);
    let min_x = |list: &[&(Key, (f32, f32, f32))]| list.iter().map(|(_, g)| g.0).fold(f32::INFINITY, f32::min);
    let place = |list: &[&(Key, (f32, f32, f32))], left: f32| {
        let from = min_x(list);
        list.iter()
            .map(|&&(key, (x, y, w))| KeyBox { key, label: label(key), arrow: key.arrow(), x: left + x - from, y: y - min_y, w: w - GAP, h: 1.0 - GAP })
            .collect::<Vec<_>>()
    };
    let mut keys = place(&main, 0.0);
    let main_width = keys.iter().map(|b| b.x + b.w).fold(0.0, f32::max);
    keys.extend(place(&arrows, if keys.is_empty() { 0.0 } else { main_width + MOUSE_GAP }));
    let keys_width = keys.iter().map(|b| b.x + b.w).fold(0.0, f32::max);
    if counts.keys().any(|k| k.is_mouse()) {
        let mx = if keys.is_empty() { 0.0 } else { keys_width + MOUSE_GAP };
        for (key, x, y, w, h) in MOUSE {
            let side = matches!(key, Key::Mouse4 | Key::Mouse5);
            if !side || counts.contains_key(&key) {
                keys.push(KeyBox { key, label: label(key), arrow: key.arrow(), x: mx + x, y, w, h });
            }
        }
    }
    let width = keys.iter().map(|b| b.x + b.w).fold(0.0, f32::max);
    let height = keys.iter().map(|b| b.y + b.h).fold(0.0, f32::max);
    Layout { keys, width, height }
}

fn label(key: Key) -> &'static str {
    if key.arrow().is_some() { "" } else { key.label() }
}

/// One key unit in pixels on a frame `frame_h` tall.
pub fn display_px(size: DisplaySize, frame_h: u32) -> f32 {
    let f = match size {
        DisplaySize::S => 0.025,
        DisplaySize::M => 0.035,
        DisplaySize::L => 0.05,
    };
    f * frame_h as f32
}

/// The display's centre moved so all of it stays inside a `w` × `h` frame (centred when it's
/// bigger than the frame).
pub fn clamp_centre(d: &InputDisplay, layout: &Layout, (w, h): (u32, u32)) -> (f64, f64) {
    let unit = display_px(d.size, h) as f64;
    let clamp = |c: f64, half: f64, frame: f64| {
        if frame <= 0.0 {
            return 0.5;
        }
        let (lo, hi) = (half / frame, 1.0 - half / frame);
        if lo > hi { 0.5 } else { c.clamp(lo, hi) }
    };
    (clamp(d.x, layout.width as f64 * unit / 2.0, w as f64), clamp(d.y, layout.height as f64 * unit / 2.0, h as f64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inputs::{Key, Press};
    use crate::library::{DisplaySize, InputDisplay};

    fn p(key: Key, start_ms: u64) -> Press {
        Press { key, start_ms, end_ms: start_ms + 100 }
    }

    fn find(l: &Layout, k: Key) -> &KeyBox {
        l.keys.iter().find(|b| b.key == k).unwrap()
    }

    #[test]
    fn layout_wasd_cluster() {
        let presses = [p(Key::W, 0), p(Key::A, 0), p(Key::S, 0), p(Key::D, 0), p(Key::Space, 0), p(Key::LShift, 0)];
        let l = layout(&presses);
        assert_eq!(l.keys.len(), 6);
        let (w, a, shift, space) = (find(&l, Key::W), find(&l, Key::A), find(&l, Key::LShift), find(&l, Key::Space));
        assert_eq!((w.x, w.y), (2.5, 0.0));
        assert_eq!((a.x, a.y), (1.75, 1.0));
        assert_eq!((shift.x, shift.y), (0.0, 2.0));
        assert!((space.w - 6.15).abs() < 1e-4 && (w.w - 0.9).abs() < 1e-4 && (w.h - 0.9).abs() < 1e-4);
        assert!((l.width - 9.9).abs() < 1e-4 && (l.height - 3.9).abs() < 1e-4, "{} × {}", l.width, l.height);
    }

    #[test]
    fn mouse_sits_right_of_the_keys() {
        let l = layout(&[p(Key::W, 0), p(Key::Mouse1, 0), p(Key::Mouse4, 0)]);
        let left = find(&l, Key::Mouse1);
        assert!((left.x - 1.3).abs() < 1e-4 && left.y == 0.0, "0.9 wide key + 0.4 gap");
        for k in [Key::Mouse2, Key::Mouse3, Key::WheelUp, Key::WheelDown, Key::Mouse4] {
            find(&l, k);
        }
        assert!(l.keys.iter().all(|b| b.key != Key::Mouse5), "unused side button");
        let only_mouse = layout(&[p(Key::Mouse2, 0)]);
        assert_eq!(find(&only_mouse, Key::Mouse1).x, 0.0);
        assert!(layout(&[]).keys.is_empty());
    }

    #[test]
    fn arrows_sit_next_to_the_main_keys() {
        let l = layout(&[p(Key::W, 0), p(Key::Up, 0), p(Key::Left, 0)]);
        let (w, up, left) = (find(&l, Key::W), find(&l, Key::Up), find(&l, Key::Left));
        assert!((left.x - (w.x + w.w + 0.4)).abs() < 1e-4, "left arrow {} after W", left.x);
        assert!((up.x - (left.x + 1.0)).abs() < 1e-4 && up.y < left.y);
        assert_eq!(w.y, 0.0, "W's row (2) is the top row; the arrows' rows 4–5 below it");
        assert!((left.y - 3.0).abs() < 1e-4);
        let only = layout(&[p(Key::Down, 0)]);
        assert_eq!((find(&only, Key::Down).x, find(&only, Key::Down).y), (0.0, 0.0));
    }

    #[test]
    fn layout_caps_at_16_most_pressed() {
        let mut presses = Vec::new();
        for (i, k) in Key::ALL.iter().filter(|k| !k.is_mouse()).take(20).enumerate() {
            for n in 0..(i + 1) {
                presses.push(p(*k, n as u64 * 1000));
            }
        }
        let l = layout(&presses);
        assert_eq!(l.keys.len(), 16);
        let first4: Vec<Key> = Key::ALL.iter().filter(|k| !k.is_mouse()).take(4).copied().collect();
        assert!(first4.iter().all(|k| l.keys.iter().all(|b| b.key != *k)), "the least pressed are left out");
    }

    #[test]
    fn clamp_keeps_display_inside() {
        let l = layout(&[p(Key::W, 0), p(Key::A, 0), p(Key::D, 0)]);
        let d = InputDisplay { on: true, x: 0.99, y: 0.01, size: DisplaySize::L, offset_ms: 0 };
        let (x, y) = clamp_centre(&d, &l, (1920, 1080));
        let unit = display_px(DisplaySize::L, 1080);
        assert!(x * 1920.0 + l.width as f64 * unit as f64 / 2.0 <= 1920.0 + 1e-6);
        assert!(y * 1080.0 - l.height as f64 * unit as f64 / 2.0 >= -1e-6);
        let d = InputDisplay { x: 0.5, y: 0.5, ..d };
        assert_eq!(clamp_centre(&d, &l, (1920, 1080)), (0.5, 0.5));
        assert!((display_px(DisplaySize::M, 1000) - 35.0).abs() < 1e-4);
    }
}
