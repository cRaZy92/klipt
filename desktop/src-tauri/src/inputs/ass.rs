//! The input display as ASS lines (vector boxes and labels), drawn with the subtitles by libass.
//! Layer 1: every key's dark box for the whole export; layer 2: a lit box per press; layer 3:
//! the labels (or drawn arrows) on top.

use crate::inputs::layout::{clamp_centre, display_px, KeyBox, Layout};
use crate::inputs::Press;
use crate::library::InputDisplay;
use crate::subtitles::{ass_text, ass_time, FONT_NAME};

/// Key colours, ASS `&HBBGGRR&` (alpha separately, 00 = opaque): a dark see-through box with a
/// light outline; lit keys in Klipt's accent (#7c5cff).
const DARK: &str = r"\1c&H000000&\1a&H60&\3c&HFFFFFF&\3a&H50&";
const LIT: &str = r"\1c&HFF5C7C&\1a&H00&\3c&HFF5C7C&\3a&H00&";

/// Where a key box lands on the frame, in pixels.
struct Placed<'a> {
    b: &'a KeyBox,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

/// The ASS lines that draw the display for an export of `kept` (the file's kept parts, in
/// order) on a `frame` picture. Empty when the display is off or there's nothing to show.
pub fn ass_lines(layout: &Layout, presses: &[Press], d: &InputDisplay, kept: &[(u64, u64)], frame: (u32, u32)) -> Vec<String> {
    if !d.on || layout.keys.is_empty() {
        return Vec::new();
    }
    let unit = display_px(d.size, frame.1) as f64;
    let (cx, cy) = clamp_centre(d, layout, frame);
    let left = cx * frame.0 as f64 - layout.width as f64 * unit / 2.0;
    let top = cy * frame.1 as f64 - layout.height as f64 * unit / 2.0;
    let placed: Vec<Placed> = layout
        .keys
        .iter()
        .map(|b| Placed {
            b,
            x: left + b.x as f64 * unit,
            y: top + b.y as f64 * unit,
            w: b.w as f64 * unit,
            h: b.h as f64 * unit,
        })
        .collect();
    let total: u64 = kept.iter().map(|(s, e)| e.saturating_sub(*s)).sum();
    let border = (unit * 0.04).max(1.0).round() as u32;
    let (all_start, all_end) = (ass_time(0), ass_time(total));
    let mut lines = Vec::new();
    for p in &placed {
        lines.push(format!("Dialogue: 1,{all_start},{all_end},Default,,0,0,0,,{}", rect(p, DARK, border)));
    }
    for press in presses {
        let Some(p) = placed.iter().find(|p| p.b.key == press.key) else { continue };
        let start = shift(press.start_ms, d.offset_ms);
        let end = shift(press.end_ms, d.offset_ms);
        let mut before = 0;
        for &(ks, ke) in kept {
            let (s, e) = (start.max(ks), end.min(ke));
            if e > s {
                let (from, to) = (ass_time(before + s - ks), ass_time(before + e - ks));
                lines.push(format!("Dialogue: 2,{from},{to},Default,,0,0,0,,{}", rect(p, LIT, border)));
            }
            before += ke.saturating_sub(ks);
        }
    }
    for p in &placed {
        lines.push(format!("Dialogue: 3,{all_start},{all_end},Default,,0,0,0,,{}", label(p, unit)));
    }
    lines
}

fn shift(ms: u64, offset_ms: i32) -> u64 {
    (ms as i64 + offset_ms as i64).max(0) as u64
}

/// A key's box. libass grows `\bord` outwards, so the shape is inset by the border: with it the
/// box covers exactly `p`, like the preview's border-box. Rounded corners are quarter circles
/// (cubic Béziers) of the box's radius less the border, so the outline's outer edge has the radius.
fn rect(p: &Placed, colours: &str, border: u32) -> String {
    let b = border as i64;
    let (x, y) = (p.x.round() as i64, p.y.round() as i64);
    let (w, h) = (((p.x + p.w).round() as i64 - x - 2 * b).max(1), ((p.y + p.h).round() as i64 - y - 2 * b).max(1));
    let head = format!(r"{{\an7\pos({},{})\bord{border}\shad0{colours}\p1}}", x + b, y + b);
    if p.b.radii.iter().all(|r| *r <= 0.0) {
        return format!("{head}m 0 0 l {w} 0 {w} {h} 0 {h}{{\\p0}}");
    }
    let scale = if p.b.w > 0.0 { p.w / p.b.w as f64 } else { 0.0 };
    let max = w.min(h) as f64 / 2.0;
    let [tl, tr, br, bl] = p.b.radii.map(|r| (r as f64 * scale - b as f64).clamp(0.0, max));
    // How far a control point sits from its corner's end, for a circle-like quarter.
    const K: f64 = 1.0 - 0.5523;
    let (wf, hf) = (w as f64, h as f64);
    let n = |v: f64| v.round() as i64;
    let path = format!(
        "m {} 0 l {} 0 b {} 0 {} {} {} {} l {} {} b {} {} {} {} {} {} l {} {} b {} {} 0 {} 0 {} l 0 {} b 0 {} {} 0 {} 0",
        n(tl), n(wf - tr),
        n(wf - tr * K), w, n(tr * K), w, n(tr),
        w, n(hf - br),
        w, n(hf - br * K), n(wf - br * K), h, n(wf - br), h,
        n(bl), h,
        n(bl * K), h, n(hf - bl * K), n(hf - bl),
        n(tl),
        n(tl * K), n(tl * K), n(tl),
    );
    format!("{head}{path}{{\\p0}}")
}

/// The key's name centred in its box, smaller for long names so it fits; or its arrow.
fn label(p: &Placed, unit: f64) -> String {
    if let Some(arrow) = p.b.arrow {
        let side = p.w.min(p.h);
        let (ox, oy) = (p.x + (p.w - side) / 2.0, p.y + (p.h - side) / 2.0);
        let [a, b, c] = arrow.points().map(|(x, y)| ((x as f64 * side).round() as i64, (y as f64 * side).round() as i64));
        return format!(
            r"{{\an7\pos({},{})\bord0\shad0\1c&HFFFFFF&\1a&H00&\p1}}m {} {} l {} {} {} {}{{\p0}}",
            ox.round() as i64,
            oy.round() as i64,
            a.0,
            a.1,
            b.0,
            b.1,
            c.0,
            c.1
        );
    }
    let chars = p.b.label.chars().count().max(1) as f64;
    let size = (unit * 0.45).min(p.w * 0.85 / (chars * 0.62)).max(1.0).round() as u32;
    format!(
        r"{{\an5\pos({},{})\fn{FONT_NAME}\b1\fs{size}\bord0\shad0\1c&HFFFFFF&\1a&H00&}}{}",
        (p.x + p.w / 2.0).round() as i64,
        (p.y + p.h / 2.0).round() as i64,
        ass_text(p.b.label)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inputs::layout::layout;
    use crate::inputs::{Key, Press};
    use crate::library::{DisplaySize, InputDisplay};

    const D: InputDisplay = InputDisplay { on: true, x: 0.5, y: 0.5, size: DisplaySize::M, offset_ms: 0 };

    fn press(key: Key, start_ms: u64, end_ms: u64) -> Press {
        Press { key, start_ms, end_ms }
    }

    fn lit(lines: &[String]) -> Vec<&String> {
        lines.iter().filter(|l| l.starts_with("Dialogue: 2,")).collect()
    }

    #[test]
    fn ass_has_one_unlit_box_and_label_per_key() {
        // The six keys of the cluster, two of them pressed; Space isn't shown.
        let presses = [press(Key::W, 0, 100), press(Key::A, 0, 100), press(Key::Space, 0, 100)];
        let lines = ass_lines(&layout(&presses), &presses, &D, &[(0, 5_000)], (1920, 1080));
        assert_eq!(lines.iter().filter(|l| l.starts_with("Dialogue: 1,0:00:00.00,0:00:05.00,")).count(), 6);
        assert_eq!(lines.iter().filter(|l| l.starts_with("Dialogue: 3,")).count(), 6);
        assert_eq!(lit(&lines).len(), 2);
        assert!(lines.iter().any(|l| l.contains("}W")), "{lines:?}");
    }

    #[test]
    fn a_box_with_its_outline_covers_the_same_area_as_the_preview() {
        // CSS draws the border inside the box (border-box); libass grows \bord outwards, so the
        // shape is drawn inset by the border and its outer edge lands on the box's edge.
        let b = KeyBox { key: Key::W, label: "W", arrow: None, x: 0.0, y: 0.0, w: 0.9, h: 0.9, radii: [0.0; 4] };
        let p = Placed { b: &b, x: 100.0, y: 200.0, w: 34.0, h: 34.0 };
        let line = rect(&p, DARK, 2);
        let pos = line.split(r"\pos(").nth(1).unwrap().split(')').next().unwrap();
        let (x, y) = pos.split_once(',').unwrap();
        let (x, y): (i64, i64) = (x.parse().unwrap(), y.parse().unwrap());
        let shape = line.split("m 0 0 l ").nth(1).unwrap();
        let w: i64 = shape.split(' ').next().unwrap().parse().unwrap();
        assert_eq!((x - 2, y - 2), (100, 200));
        assert_eq!(x + w + 2, 134);
    }

    #[test]
    fn a_rounded_box_is_drawn_with_curves_inside_its_area() {
        let b = KeyBox { key: Key::Mouse1, label: "LMB", arrow: None, x: 0.0, y: 0.0, w: 1.0, h: 1.9, radii: [0.45, 0.06, 0.06, 0.2] };
        let p = Placed { b: &b, x: 100.0, y: 200.0, w: 40.0, h: 76.0 };
        let line = rect(&p, DARK, 2);
        assert!(line.contains(" b "), "corners are curves: {line}");
        let shape = line.split(r"\p1}").nth(1).unwrap().split('{').next().unwrap();
        let nums: Vec<i64> = shape.split(' ').filter_map(|t| t.parse().ok()).collect();
        let (xs, ys): (Vec<i64>, Vec<i64>) = (nums.iter().step_by(2).copied().collect(), nums.iter().skip(1).step_by(2).copied().collect());
        assert_eq!((*xs.iter().min().unwrap(), *xs.iter().max().unwrap()), (0, 36), "inset by the border on both sides");
        assert_eq!((*ys.iter().min().unwrap(), *ys.iter().max().unwrap()), (0, 72));
    }

    #[test]
    fn held_key_across_cut_splits() {
        let presses = [press(Key::W, 1_000, 5_000)];
        // Kept 0–2000 and 3000–6000: the press shows 1000–2000, then 2000–4000 in export time.
        let lines = ass_lines(&layout(&presses), &presses, &D, &[(0, 2_000), (3_000, 6_000)], (1920, 1080));
        let lit = lit(&lines);
        assert_eq!(lit.len(), 2, "{lit:?}");
        assert!(lit[0].starts_with("Dialogue: 2,0:00:01.00,0:00:02.00,"));
        assert!(lit[1].starts_with("Dialogue: 2,0:00:02.00,0:00:04.00,"));
    }

    #[test]
    fn offset_moves_presses() {
        let presses = [press(Key::W, 1_000, 1_500)];
        let d = InputDisplay { offset_ms: 100, ..D };
        let lines = ass_lines(&layout(&presses), &presses, &d, &[(0, 5_000)], (1920, 1080));
        assert!(lit(&lines)[0].starts_with("Dialogue: 2,0:00:01.10,0:00:01.60,"));
        let early = InputDisplay { offset_ms: -500, ..D };
        let lines = ass_lines(&layout(&presses), &presses, &early, &[(0, 5_000)], (1920, 1080));
        assert!(lit(&lines)[0].starts_with("Dialogue: 2,0:00:00.50,0:00:01.00,"));
    }

    #[test]
    fn off_display_adds_nothing() {
        let presses = [press(Key::W, 0, 100)];
        let d = InputDisplay { on: false, ..D };
        assert!(ass_lines(&layout(&presses), &presses, &d, &[(0, 5_000)], (1920, 1080)).is_empty());
        assert!(ass_lines(&layout(&[]), &[], &D, &[(0, 5_000)], (1920, 1080)).is_empty());
    }
}
