//! Windows capture: Raw Input with `RIDEV_INPUTSINK` on a message-only window, so keys arrive
//! while another app (the game) is in front. Passive: nothing hooks the game's input path, so it
//! adds no delay. The foreground window is followed with a WinEvent hook on the same thread.
//! Compiled only on Windows (CI builds and tests it); the decoding is in `rawinput.rs`.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Instant;

use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::Input::{
    GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER, RIDEV_INPUTSINK,
    RID_INPUT,
};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, PostThreadMessageW, EVENT_SYSTEM_FOREGROUND, HWND_MESSAGE, MSG,
    WINDOW_EX_STYLE, WINDOW_STYLE, WINEVENT_OUTOFCONTEXT, WM_INPUT, WM_QUIT,
};

use crate::inputs::rawinput::{decode_keyboard, decode_mouse};
use crate::inputs::Inputs;

const RIM_TYPEMOUSE: u32 = 0;
const RIM_TYPEKEYBOARD: u32 = 1;

pub struct CaptureHandle {
    thread_id: u32,
    thread: Option<JoinHandle<()>>,
}

impl Drop for CaptureHandle {
    fn drop(&mut self) {
        if self.thread_id != 0 {
            // SAFETY: posting WM_QUIT to our own capture thread's queue.
            let _ = unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

thread_local! {
    /// The capture thread's state, for the WinEvent callback (which can't take a closure).
    static FOCUS: RefCell<Option<(Arc<Inputs>, PathBuf)>> = const { RefCell::new(None) };
}

pub fn start(inputs: Arc<Inputs>, data_dir: PathBuf) -> CaptureHandle {
    let (tx, rx) = std::sync::mpsc::channel();
    let thread = std::thread::Builder::new()
        .name("klipt-inputs".into())
        .spawn(move || {
            // SAFETY: plain Win32 calls on this thread; the window and hook live until it ends.
            unsafe { run(inputs, data_dir, &tx) }
        })
        .ok();
    let thread_id = rx.recv().unwrap_or(0);
    CaptureHandle { thread_id, thread }
}

fn check_focus() {
    FOCUS.with(|f| {
        if let Some((inputs, data_dir)) = f.borrow().as_ref() {
            let game = crate::games::detect_now(data_dir).exe.is_some();
            inputs.set_focus(Instant::now(), game);
        }
    });
}

unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
    check_focus();
}

unsafe fn run(inputs: Arc<Inputs>, data_dir: PathBuf, ready: &std::sync::mpsc::Sender<u32>) {
    let window = match CreateWindowExW(
        WINDOW_EX_STYLE(0),
        w!("STATIC"),
        w!("klipt-inputs"),
        WINDOW_STYLE(0),
        0,
        0,
        0,
        0,
        Some(HWND_MESSAGE),
        None,
        None,
        None,
    ) {
        Ok(w) => w,
        Err(e) => {
            crate::elog!("klipt: inputs: can't create the input window: {e}");
            return;
        }
    };
    // The thread has a message queue now (creating a window makes one), so the WM_QUIT that
    // stops it can't be lost: it's only told where to post once there's somewhere to post to.
    let _ = ready.send(GetCurrentThreadId());
    let devices = [
        RAWINPUTDEVICE { usUsagePage: 1, usUsage: 2, dwFlags: RIDEV_INPUTSINK, hwndTarget: window },
        RAWINPUTDEVICE { usUsagePage: 1, usUsage: 6, dwFlags: RIDEV_INPUTSINK, hwndTarget: window },
    ];
    if let Err(e) = RegisterRawInputDevices(&devices, std::mem::size_of::<RAWINPUTDEVICE>() as u32) {
        crate::elog!("klipt: inputs: can't register for raw input: {e}");
        let _ = DestroyWindow(window);
        return;
    }
    FOCUS.with(|f| *f.borrow_mut() = Some((inputs.clone(), data_dir)));
    let hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(on_foreground), 0, 0, WINEVENT_OUTOFCONTEXT);
    check_focus();
    let mut msg = MSG::default();
    while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
        if msg.message == WM_INPUT {
            read_input(&inputs, HRAWINPUT(msg.lParam.0 as *mut core::ffi::c_void));
        }
        // WM_INPUT must reach DefWindowProc (the STATIC class's procedure ends there) so the
        // system frees the input's data.
        DispatchMessageW(&msg);
    }
    if !hook.is_invalid() {
        let _ = UnhookWinEvent(hook);
    }
    FOCUS.with(|f| *f.borrow_mut() = None);
    let _ = DestroyWindow(window);
}

unsafe fn read_input(inputs: &Inputs, handle: HRAWINPUT) {
    let mut raw = RAWINPUT::default();
    let mut size = std::mem::size_of::<RAWINPUT>() as u32;
    let header = std::mem::size_of::<RAWINPUTHEADER>() as u32;
    let read = GetRawInputData(handle, RID_INPUT, Some(&mut raw as *mut RAWINPUT as *mut _), &mut size, header);
    if read == u32::MAX || read == 0 {
        return;
    }
    let now = Instant::now();
    match raw.header.dwType {
        RIM_TYPEKEYBOARD => {
            let k = raw.data.keyboard;
            if let Some((key, down)) = decode_keyboard(k.MakeCode, k.Flags) {
                inputs.key(now, key, down);
            }
        }
        RIM_TYPEMOUSE => {
            let b = raw.data.mouse.Anonymous.Anonymous;
            for (key, down) in decode_mouse(b.usButtonFlags, b.usButtonData) {
                inputs.key(now, key, down);
            }
        }
        _ => {}
    }
}
