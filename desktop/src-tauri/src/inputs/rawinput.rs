//! Windows Raw Input records as key changes. Kept free of Windows types so it's tested on Linux.

use crate::inputs::Key;

/// `RAWKEYBOARD.Flags`: the key went up.
pub const RI_KEY_BREAK: u16 = 1;
/// `RAWKEYBOARD.Flags`: the extended (E0) prefix.
pub const RI_KEY_E0: u16 = 2;
const RI_MOUSE_WHEEL: u16 = 0x0400;
const MOUSE_BUTTONS: [Key; 5] = [Key::Mouse1, Key::Mouse2, Key::Mouse3, Key::Mouse4, Key::Mouse5];

pub fn decode_keyboard(make: u16, flags: u16) -> Option<(Key, bool)> {
    Key::from_scancode(make, flags & RI_KEY_E0 != 0).map(|k| (k, flags & RI_KEY_BREAK == 0))
}

/// `RAWMOUSE.usButtonFlags` / `usButtonData`: button 1–5 downs and ups (bits 2n and 2n+1), and
/// the wheel (data is a signed delta, positive = away from the user).
pub fn decode_mouse(button_flags: u16, button_data: u16) -> Vec<(Key, bool)> {
    let mut out = Vec::new();
    for (i, key) in MOUSE_BUTTONS.into_iter().enumerate() {
        if button_flags & (1 << (2 * i)) != 0 {
            out.push((key, true));
        }
        if button_flags & (1 << (2 * i + 1)) != 0 {
            out.push((key, false));
        }
    }
    if button_flags & RI_MOUSE_WHEEL != 0 {
        let delta = button_data as i16;
        if delta != 0 {
            out.push((if delta > 0 { Key::WheelUp } else { Key::WheelDown }, true));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inputs::Key;

    #[test]
    fn decode_keyboard_make_codes() {
        assert_eq!(decode_keyboard(0x11, 0), Some((Key::W, true)));
        assert_eq!(decode_keyboard(0x11, RI_KEY_BREAK), Some((Key::W, false)));
        assert_eq!(decode_keyboard(0x1D, RI_KEY_E0), Some((Key::RCtrl, true)));
        assert_eq!(decode_keyboard(0x2A, RI_KEY_E0), None, "the fake Shift Windows adds around arrows");
    }

    #[test]
    fn decode_mouse_buttons_and_wheel() {
        assert_eq!(decode_mouse(0x0001, 0), vec![(Key::Mouse1, true)]);
        assert_eq!(decode_mouse(0x0002 | 0x0004, 0), vec![(Key::Mouse1, false), (Key::Mouse2, true)]);
        assert_eq!(decode_mouse(0x0200, 0), vec![(Key::Mouse5, false)]);
        assert_eq!(decode_mouse(0x0400, 120), vec![(Key::WheelUp, true)]);
        assert_eq!(decode_mouse(0x0400, (-120i16) as u16), vec![(Key::WheelDown, true)]);
        assert!(decode_mouse(0, 0).is_empty(), "movement only");
    }
}
