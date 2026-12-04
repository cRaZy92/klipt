//! Keyboard and mouse presses recorded while a game is focused (opt-in), kept with saved clips
//! and drawn onto them by the editor's input display.

pub mod file;
pub mod keys;

pub use file::{presses_in, Press};
pub use keys::Key;
