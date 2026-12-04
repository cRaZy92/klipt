//! Linux capture: keys and mouse buttons straight from `/dev/input` (readable once the user is
//! in the `input` group), and the focused window from a small KWin script over D-Bus.
//! Devices are only read, never grabbed: the game gets every event as before.

use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use evdev::raw_stream::RawDevice;
use evdev::{EventType, KeyCode, RelativeAxisCode};

use crate::inputs::{Inputs, Key};

/// How often `/dev/input` is listed again for plugged-in devices.
const RESCAN: Duration = Duration::from_secs(5);
const POLL_MS: i32 = 250;
const SCRIPT: &str = include_str!("kwin_focus.js");

pub struct CaptureHandle {
    stop: Arc<AtomicBool>,
    devices: Option<JoinHandle<()>>,
    focus_stop: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Drop for CaptureHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(stop) = self.focus_stop.take() {
            let _ = stop.send(());
        }
        if let Some(t) = self.devices.take() {
            let _ = t.join();
        }
    }
}

/// `_data_dir` is for Windows' game check; Linux identifies the focused process itself.
pub fn start(inputs: Arc<Inputs>, _data_dir: PathBuf) -> CaptureHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let devices = {
        let (inputs, stop) = (inputs.clone(), stop.clone());
        std::thread::Builder::new().name("klipt-inputs".into()).spawn(move || read_devices(&inputs, &stop)).ok()
    };
    let (focus_stop, stopped) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = watch_focus(inputs, stopped).await {
            crate::elog!("klipt: inputs: can't follow the focused window (KWin): {e}");
        }
    });
    CaptureHandle { stop, devices, focus_stop: Some(focus_stop) }
}

/// A keyboard (has A) or a mouse (has a left button).
fn wanted(dev: &RawDevice) -> bool {
    dev.supported_keys().is_some_and(|k| k.contains(KeyCode::KEY_A) || k.contains(KeyCode::BTN_LEFT))
}

fn read_devices(inputs: &Inputs, stop: &AtomicBool) {
    let mut open: Vec<(PathBuf, RawDevice)> = Vec::new();
    let mut next_scan = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        if Instant::now() >= next_scan {
            next_scan = Instant::now() + RESCAN;
            let mut denied = 0;
            let paths = std::fs::read_dir("/dev/input").map(|d| d.flatten().map(|e| e.path()).collect::<Vec<_>>()).unwrap_or_default();
            for path in paths {
                let is_event = path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("event"));
                if !is_event || open.iter().any(|(p, _)| *p == path) {
                    continue;
                }
                match RawDevice::open(&path) {
                    Ok(dev) if wanted(&dev) => {
                        if set_nonblocking(&dev) {
                            open.push((path, dev));
                        }
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => denied += 1,
                    Err(_) => {}
                }
            }
            inputs.set_access(!(open.is_empty() && denied > 0));
        }
        let mut fds: Vec<libc::pollfd> =
            open.iter().map(|(_, d)| libc::pollfd { fd: d.as_raw_fd(), events: libc::POLLIN, revents: 0 }).collect();
        if fds.is_empty() {
            std::thread::sleep(Duration::from_millis(POLL_MS as u64));
            continue;
        }
        // SAFETY: `fds` is a valid array of `fds.len()` pollfd structs for the call's duration.
        let ready = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, POLL_MS) };
        if ready <= 0 {
            continue;
        }
        let mut gone = Vec::new();
        for (i, fd) in fds.iter().enumerate() {
            if fd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
                gone.push(i);
                continue;
            }
            if fd.revents & libc::POLLIN == 0 {
                continue;
            }
            let now = Instant::now();
            match open[i].1.fetch_events() {
                Ok(events) => {
                    for e in events {
                        if let Some((key, down)) = decode(e.event_type(), e.code(), e.value()) {
                            inputs.key(now, key, down);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(_) => gone.push(i),
            }
        }
        for i in gone.into_iter().rev() {
            open.remove(i);
        }
    }
}

fn set_nonblocking(dev: &RawDevice) -> bool {
    let fd = dev.as_raw_fd();
    // SAFETY: fcntl on an open fd owned by `dev`; only the O_NONBLOCK flag changes.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        flags >= 0 && libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) >= 0
    }
}

/// One evdev event as a key change: key value 1 (down) and 2 (repeat) are down, 0 is up; a wheel
/// notch is a down of WheelUp or WheelDown.
fn decode(kind: EventType, code: u16, value: i32) -> Option<(Key, bool)> {
    if kind == EventType::KEY {
        return Key::from_evdev(code).map(|k| (k, value != 0));
    }
    if kind == EventType::RELATIVE && code == RelativeAxisCode::REL_WHEEL.0 && value != 0 {
        return Some((if value > 0 { Key::WheelUp } else { Key::WheelDown }, true));
    }
    None
}

struct Focus {
    inputs: Arc<Inputs>,
}

#[zbus::interface(name = "app.klipt.Focus")]
impl Focus {
    fn active(&self, pid: i32) {
        let game = pid > 0 && crate::games::proc_linux::is_game_pid(pid as u32, &crate::games::discord::current());
        self.inputs.set_focus(Instant::now(), game);
    }
}

/// The D-Bus name and KWin script name of one start of focus tracking. Each start gets new ones,
/// so a stopping task's late unload can't remove a newer start's script or keep its name taken.
struct FocusNames {
    bus: String,
    plugin: String,
}

impl FocusNames {
    fn next() -> FocusNames {
        static GENERATION: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        FocusNames { bus: format!("app.klipt.Klipt.Focus.p{pid}g{generation}"), plugin: format!("klipt-focus-{pid}-{generation}") }
    }
}

async fn watch_focus(inputs: Arc<Inputs>, stopped: tokio::sync::oneshot::Receiver<()>) -> zbus::Result<()> {
    let FocusNames { bus, plugin } = FocusNames::next();
    let conn = zbus::connection::Builder::session()?
        .name(bus.as_str())?
        .serve_at("/app/klipt/Focus", Focus { inputs })?
        .build()
        .await?;
    let dir = dirs::runtime_dir().unwrap_or_else(std::env::temp_dir);
    let path = dir.join(format!("{plugin}.js"));
    std::fs::write(&path, SCRIPT.replace("@BUS@", &bus)).map_err(|e| zbus::Error::Failure(e.to_string()))?;
    let scripting = zbus::Proxy::new(&conn, "org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting").await?;
    let _: zbus::Result<bool> = scripting.call("unloadScript", &(plugin.as_str(),)).await;
    let id: i32 = scripting.call("loadScript", &(path.to_string_lossy().as_ref(), plugin.as_str())).await?;
    let script = zbus::Proxy::new(&conn, "org.kde.KWin", format!("/Scripting/Script{id}"), "org.kde.kwin.Script").await?;
    script.call::<_, _, ()>("run", &()).await?;
    let _ = stopped.await;
    let _: zbus::Result<bool> = scripting.call("unloadScript", &(plugin.as_str(),)).await;
    let _ = std::fs::remove_file(&path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_start_gets_its_own_focus_names() {
        // Off then on again quickly: the old focus task may still be unloading its script and
        // holding its bus name, so the new one must not reuse either.
        let a = FocusNames::next();
        let b = FocusNames::next();
        assert_ne!(a.bus, b.bus);
        assert_ne!(a.plugin, b.plugin);
        let pid = std::process::id();
        assert!(a.bus.starts_with(&format!("app.klipt.Klipt.Focus.p{pid}g")), "{}", a.bus);
        assert!(a.plugin.starts_with(&format!("klipt-focus-{pid}-")), "{}", a.plugin);
    }

    #[test]
    fn decode_keys_repeats_and_wheel() {
        assert_eq!(decode(EventType::KEY, 17, 1), Some((Key::W, true)));
        assert_eq!(decode(EventType::KEY, 17, 2), Some((Key::W, true)));
        assert_eq!(decode(EventType::KEY, 17, 0), Some((Key::W, false)));
        assert_eq!(decode(EventType::RELATIVE, 8, -1), Some((Key::WheelDown, true)));
        assert_eq!(decode(EventType::RELATIVE, 0, 5), None, "mouse movement isn't recorded");
    }
}

#[cfg(test)]
mod live {
    #[test]
    #[ignore]
    fn live_capture_smoke() {
        let inputs = std::sync::Arc::new(crate::inputs::Inputs::new(std::time::Duration::from_secs(60)));
        inputs.set_running(true);
        let h = super::start(inputs.clone(), std::env::temp_dir());
        std::thread::sleep(std::time::Duration::from_secs(4));
        eprintln!("LIVE status={:?}", inputs.status());
        drop(h);
    }
}
