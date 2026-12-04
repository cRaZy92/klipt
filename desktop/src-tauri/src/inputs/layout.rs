//! Where the input display's boxes go, shared by the editor preview and the export.
//! Everything is in key units (one key is 0.9 wide with a 0.1 gap); `display_px` turns a unit
//! into pixels for a frame.

use serde::Serialize;

use crate::inputs::keys::Arrow;
use crate::inputs::{Key, Press};
use crate::library::{DisplaySize, InputDisplay};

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
    /// Corner radii in key units: top left, top right, bottom right, bottom left (CSS order).
    pub radii: [f32; 4],
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Layout {
    pub keys: Vec<KeyBox>,
    pub width: f32,
    pub height: f32,
}

/// The display: W above A S D, then the left and right mouse buttons, as tall as both rows and
/// shaped like a mouse's top (round outer top corner, softer outer bottom).
/// Key units: a key is 0.9 square with a 0.1 gap; the mouse sits 0.4 right of D.
const SQUARE: [f32; 4] = [0.0; 4];
const CLUSTER: [(Key, f32, f32, f32, f32, [f32; 4]); 6] = [
    (Key::W, 1.0, 0.0, 0.9, 0.9, SQUARE),
    (Key::A, 0.0, 1.0, 0.9, 0.9, SQUARE),
    (Key::S, 1.0, 1.0, 0.9, 0.9, SQUARE),
    (Key::D, 2.0, 1.0, 0.9, 0.9, SQUARE),
    (Key::Mouse1, 3.3, 0.0, 1.0, 1.9, [0.6, 0.08, 0.08, 0.25]),
    (Key::Mouse2, 4.4, 0.0, 1.0, 1.9, [0.08, 0.6, 0.25, 0.08]),
];

/// The display for a clip with `presses`: always the whole cluster, or nothing when none of its
/// keys was pressed (the clip then has nothing to show).
pub fn layout(presses: &[Press]) -> Layout {
    if !presses.iter().any(|p| CLUSTER.iter().any(|c| c.0 == p.key)) {
        return Layout { keys: Vec::new(), width: 0.0, height: 0.0 };
    }
    let keys: Vec<KeyBox> = CLUSTER.iter().map(|&(key, x, y, w, h, radii)| KeyBox { key, label: label(key), arrow: key.arrow(), x, y, w, h, radii }).collect();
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
    fn shows_only_wasd_and_the_mouse_buttons() {
        let presses = [p(Key::W, 0), p(Key::Space, 0), p(Key::LShift, 0), p(Key::Up, 0), p(Key::Mouse3, 0), p(Key::Mouse4, 0)];
        let l = layout(&presses);
        let keys: Vec<Key> = l.keys.iter().map(|b| b.key).collect();
        assert_eq!(keys, [Key::W, Key::A, Key::S, Key::D, Key::Mouse1, Key::Mouse2], "all six, always, and nothing else");
        let (w, a, s, d) = (find(&l, Key::W), find(&l, Key::A), find(&l, Key::S), find(&l, Key::D));
        assert_eq!((w.x, w.y), (1.0, 0.0), "W above S");
        assert_eq!((a.x, a.y, s.x, s.y, d.x, d.y), (0.0, 1.0, 1.0, 1.0, 2.0, 1.0));
        assert!((w.w - 0.9).abs() < 1e-4 && (w.h - 0.9).abs() < 1e-4);
        let (left, right) = (find(&l, Key::Mouse1), find(&l, Key::Mouse2));
        assert!((left.x - 3.3).abs() < 1e-4 && left.y == 0.0, "right of D (2.9) after a 0.4 gap: {}", left.x);
        assert!((left.h - 1.9).abs() < 1e-4 && right.y == 0.0 && right.x > left.x + left.w, "both rows tall, side by side");
        assert!((l.width - (right.x + right.w)).abs() < 1e-4 && (l.height - 1.9).abs() < 1e-4);
        assert_eq!((left.label, right.label), ("LMB", "RMB"));
    }

    #[test]
    fn mouse_buttons_are_shaped_like_a_mouse() {
        let l = layout(&[p(Key::W, 0)]);
        let [tl, tr, br, bl] = find(&l, Key::Mouse1).radii;
        assert!(tl > 0.3 && tl > tr && tl > br && bl > br, "left button: round outer top, softer outer bottom");
        let [tl2, tr2, br2, bl2] = find(&l, Key::Mouse2).radii;
        assert_eq!([tr2, tl2, bl2, br2], [tl, tr, br, bl], "the right button mirrors it");
        assert_eq!(find(&l, Key::W).radii, [0.0; 4], "keys stay square");
    }

    #[test]
    fn nothing_to_show_without_wasd_or_a_click() {
        assert!(layout(&[]).keys.is_empty());
        assert!(layout(&[p(Key::Space, 0), p(Key::Mouse3, 0), p(Key::WheelUp, 0)]).keys.is_empty());
        assert_eq!(layout(&[p(Key::Mouse2, 0)]).keys.len(), 6);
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
