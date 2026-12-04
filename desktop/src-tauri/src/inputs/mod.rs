//! Keyboard and mouse presses recorded while a game is focused (opt-in), kept with saved clips
//! and drawn onto them by the editor's input display.

pub mod file;
pub mod keys;
pub mod rawinput;
pub mod ring;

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
