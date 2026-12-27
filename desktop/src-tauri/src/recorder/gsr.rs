//! Linux backend: gpu-screen-recorder (gsr) in replay mode. See the decision record
//! `docs/superpowers/specs/2026-11-09-klipt-capture-decision.md`, "Linux backend details".
//!
//! - SIGUSR1 to the child PID saves the replay; gsr prints the saved file's path on stdout.
//! - SIGINT stops it; after 5 s the child is killed through its handle.
//! - KMS capture (`-w <monitor>`) that exits non-zero within 3 s is retried once with the portal.

use std::path::{Path, PathBuf};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use nix::sys::prctl::set_pdeathsig;
use nix::sys::signal::{kill, Signal};
use nix::unistd::Pid;

use super::{send, AudioDevice, Display, EventSink, RecordConfig, RecorderBackend, RecorderEvent};
use crate::errors::{AppError, Result};
use crate::text_pipe;

pub const PROGRAM: &str = "gpu-screen-recorder";
/// Name of the portal session token file in the app data dir.
pub const PORTAL_TOKEN_FILE: &str = "portal-token";
/// KMS capture that dies this quickly with an error is retried with the portal.
pub const KMS_FALLBACK_WINDOW: Duration = Duration::from_secs(3);
pub const STOP_TIMEOUT: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(100);

/// What gsr captures (`-w`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// A monitor name from `--list-monitors`, captured through KMS.
    Monitor(String),
    /// The desktop portal (asks the user once; the token file remembers the choice).
    Portal,
}

/// One gsr audio source made of several apps: `app:discord|app:vesktop`. A missing app is fine;
/// gsr records silence for it.
fn app_sources(kind: &str, apps: &[String]) -> String {
    apps.iter().map(|a| format!("{kind}:{a}")).collect::<Vec<_>>().join("|")
}

/// The size limit to give gsr (`-s`) when it captures one of `displays`: none if they all fit
/// already. gsr scales up to the limit as well as down to it, so "1080p" on a 1280x800 screen would
/// encode 1728x1080: almost twice the pixels, with no more detail in them.
pub fn size_limit(size: Option<(u32, u32)>, displays: &[Display]) -> Option<(u32, u32)> {
    let (w, h) = size?;
    let fits = |d: &Display| (1..=w).contains(&d.width) && (1..=h).contains(&d.height);
    let all_fit = !displays.is_empty() && displays.iter().all(fits);
    (!all_fit).then_some((w, h))
}

/// The gsr command line (without the program name), in the decision record's order.
pub fn build_args(cfg: &RecordConfig, target: &Target, portal_token: &Path) -> Vec<String> {
    let mut args: Vec<String> = vec!["-w".into()];
    match target {
        Target::Monitor(name) => args.push(name.clone()),
        Target::Portal => args.extend([
            "portal".into(),
            "-restore-portal-session".into(),
            "yes".into(),
            "-portal-session-token-filepath".into(),
            portal_token.to_string_lossy().into_owned(),
        ]),
    }
    args.extend(["-f".into(), cfg.fps.to_string()]);
    if let Some((w, h)) = cfg.size {
        args.extend(["-s".into(), format!("{w}x{h}")]);
    }
    args.extend(["-k", "h264", "-bm", "cbr", "-q"].map(String::from));
    args.push(cfg.bitrate_kbps.to_string());
    args.extend(["-ac", "aac", "-a"].map(String::from));
    // Tracks: game (all desktop sound, minus voice apps), then the mic, then voice apps.
    args.push(if cfg.voice_track() { app_sources("app-inverse", &cfg.voice_apps) } else { "default_output".into() });
    if cfg.mic {
        args.push("-a".into());
        args.push(cfg.mic_device_id.clone().unwrap_or_else(|| "default_input".into()));
    }
    if cfg.voice_track() {
        args.push("-a".into());
        args.push(app_sources("app", &cfg.voice_apps));
    }
    args.extend(["-c", "mp4", "-r"].map(String::from));
    args.push(cfg.buffer_seconds.to_string());
    args.extend(["-replay-storage", "ram", "-v", "no", "-o"].map(String::from));
    args.push(cfg.output_dir.to_string_lossy().into_owned());
    // Full recordings (SIGRTMIN starts and stops one) go to their own folder, which is how their
    // stdout line is told apart from a replay save.
    args.push("-ro".into());
    args.push(cfg.recordings_dir().to_string_lossy().into_owned());
    args
}

/// Parses `gpu-screen-recorder --list-monitors` output (`NAME|WxH` per line).
pub fn parse_monitors(text: &str) -> Vec<Display> {
    text.lines()
        .filter_map(|line| {
            let (name, size) = line.trim().split_once('|')?;
            let (w, h) = size.trim().split_once('x')?;
            let name = name.trim();
            if name.is_empty() {
                return None;
            }
            Some(Display {
                id: name.to_string(),
                name: name.to_string(),
                width: w.parse().ok()?,
                height: h.parse().ok()?,
                // Wayland doesn't say which monitor is primary.
                primary: false,
                x: 0,
                y: 0,
            })
        })
        .collect()
}

/// Parses `gpu-screen-recorder --list-audio-devices` output (`ID|Description` per line), keeping
/// only microphones: not `default_output`/`default_input` (the UI offers "Default microphone"
/// itself) and not `.monitor` sources, which record what an output plays.
pub fn parse_audio_devices(text: &str) -> Vec<AudioDevice> {
    text.lines()
        .filter_map(|line| {
            let (id, name) = line.trim().split_once('|')?;
            let (id, name) = (id.trim(), name.trim());
            if id.is_empty() || id == "default_output" || id == "default_input" || id.ends_with(".monitor") {
                return None;
            }
            let name = if name.is_empty() { id } else { name };
            Some(AudioDevice { id: id.to_string(), name: name.to_string() })
        })
        .collect()
}

/// The monitor KDE treats as primary, from `kscreen-doctor -j`: the enabled output with
/// priority 1. Wayland itself has no primary flag.
pub fn parse_kscreen_primary(json: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    value["outputs"]
        .as_array()?
        .iter()
        .find(|o| o["enabled"].as_bool() == Some(true) && o["priority"].as_u64() == Some(1))
        .and_then(|o| o["name"].as_str())
        .map(String::from)
}

/// Marks `primary` (a monitor name) as the primary display.
pub fn mark_primary(displays: &mut [Display], primary: Option<&str>) {
    for d in displays {
        d.primary = primary == Some(d.id.as_str());
    }
}

/// The monitor to record when the user chose "Automatic": the primary one, else the first.
pub fn automatic_monitor(displays: &[Display]) -> Option<&str> {
    displays.iter().find(|d| d.primary).or(displays.first()).map(|d| d.id.as_str())
}

/// How long `kscreen-doctor` may take before it's given up on.
const KSCREEN_TIMEOUT: Duration = Duration::from_secs(3);
/// gsr's `--list-monitors` / `--list-audio-devices` answer at once; longer means it's stuck.
const LIST_TIMEOUT: Duration = Duration::from_secs(10);

/// Asks KDE which monitor is primary. None off KDE, or if it doesn't answer in time.
pub(crate) fn kscreen_primary() -> Option<String> {
    match stdout_within(Command::new("kscreen-doctor").arg("-j"), KSCREEN_TIMEOUT) {
        Ok(text) => parse_kscreen_primary(&text),
        Err(e) => {
            crate::elog!("klipt: kscreen-doctor didn't answer ({e}); using the first monitor");
            None
        }
    }
}

/// Runs `cmd` and returns its stdout, or an error if it can't start or takes longer than
/// `timeout` (then it's killed). A wedged helper must not block the recorder thread forever.
pub(crate) fn stdout_within(cmd: &mut Command, timeout: Duration) -> std::io::Result<String> {
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("no stdout"))?;
    // Read on a thread so a large answer can't fill the pipe while this waits.
    let reader = thread::spawn(move || text_pipe::read_all(stdout));
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait()? {
            Some(_) => break,
            None if Instant::now() < deadline => thread::sleep(POLL / 2),
            None => {
                // Our own child, by its handle.
                let _ = child.kill();
                let _ = child.wait();
                return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, format!("no answer within {timeout:?}")));
            }
        }
    }
    reader.join().map_err(|_| std::io::Error::other("stdout reader panicked"))
}

/// A stdout line from gsr that names an existing `.mp4` file is a finished save.
pub fn parse_saved_line(line: &str) -> Option<PathBuf> {
    let path = Path::new(line.trim());
    let is_mp4 = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("mp4"));
    (path.is_absolute() && is_mp4 && path.is_file()).then(|| path.to_path_buf())
}

/// What a gsr stdout line means: a saved file in `recordings_dir` is a finished full recording,
/// any other saved file a replay save; anything else is just logged.
pub fn classify_stdout_line(line: &str, recordings_dir: &Path) -> Option<RecorderEvent> {
    let path = parse_saved_line(line)?;
    Some(if path.parent() == Some(recordings_dir) {
        RecorderEvent::FullRecordingSaved { path, duration_ms: None }
    } else {
        RecorderEvent::Saved { path, duration_ms: None }
    })
}

/// gsr's stderr line once a full recording has started.
pub fn is_full_recording_started(line: &str) -> bool {
    line.trim_end().ends_with("Started recording")
}

/// State shared between the backend and the thread that waits for the child.
/// The slot holds the child until it has been reaped, so its PID is never stale while in there.
struct Shared {
    child: Mutex<Option<Child>>,
    stop_requested: AtomicBool,
    /// Waiting to start gsr again after its encoder failed: there's no child, but saves should
    /// hear "still starting" rather than "not recording".
    restarting: AtomicBool,
    /// Set by the stderr reader when gsr says the video encoder couldn't start.
    encoder_failed: Arc<AtomicBool>,
}

/// gsr stderr lines meaning the encoder (not the capture) failed, e.g. NVENC with no free VRAM
/// while a game holds it. The portal can't help with these; retrying KMS later can.
fn is_encoder_failure(line: &str) -> bool {
    [
        "gsr_cuda_load failed",
        "is not supported by your hardware",
        // Memory ran out a step later: for the encoder's pictures, or for its session.
        "failed to start video encoder",
        "Could not open video codec",
    ]
    .iter()
    .any(|message| line.contains(message))
}

/// How often, and how far apart, a KMS capture whose encoder failed is retried.
const ENCODER_RETRIES: u32 = 3;
const ENCODER_RETRY_DELAY: Duration = Duration::from_secs(2);

struct Run {
    shared: Arc<Shared>,
    waiter: JoinHandle<()>,
}

pub struct GsrBackend {
    program: PathBuf,
    portal_token: PathBuf,
    sink: EventSink,
    run: Option<Run>,
}

impl GsrBackend {
    /// `data_dir` is the app data dir; the portal token is kept there.
    pub fn new(data_dir: &Path) -> GsrBackend {
        let program = std::env::var_os("KLIPT_GSR_PATH").map(PathBuf::from).unwrap_or_else(|| PROGRAM.into());
        GsrBackend { program, portal_token: data_dir.join(PORTAL_TOKEN_FILE), sink: EventSink::default(), run: None }
    }

    #[cfg(test)]
    fn with_program(program: PathBuf, data_dir: &Path) -> GsrBackend {
        let mut backend = GsrBackend::new(data_dir);
        backend.program = program;
        backend
    }

    /// Sends `signal` to our own gsr child, by its PID while it's held in the slot.
    fn signal_child(&self, signal: i32) -> Result<()> {
        let run = self.run.as_ref().ok_or(AppError::NotRecording)?;
        let slot = lock(&run.shared.child);
        let Some(child) = slot.as_ref() else {
            return Err(if run.shared.restarting.load(Ordering::SeqCst) {
                AppError::RecorderStarting
            } else {
                AppError::NotRecording
            });
        };
        // SAFETY: a plain kill(2) on a PID we spawned and haven't reaped (it's still in the slot).
        if unsafe { nix::libc::kill(child.id() as i32, signal) } != 0 {
            let e = std::io::Error::last_os_error();
            return Err(AppError::RecorderFailed(format!("can't signal gpu-screen-recorder: {e}")));
        }
        Ok(())
    }

    /// The monitors gsr can capture, with the sizes it captures them at (turned ones included).
    fn monitors(&self) -> Result<Vec<Display>> {
        let output = stdout_within(Command::new(&self.program).arg("--list-monitors"), LIST_TIMEOUT)
            .map_err(|e| spawn_error(&self.program, e))?;
        Ok(parse_monitors(&output))
    }

    fn is_running(&self) -> bool {
        self.run.as_ref().is_some_and(|r| lock(&r.shared.child).is_some())
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn spawn_error(program: &Path, e: std::io::Error) -> AppError {
    if e.kind() == std::io::ErrorKind::NotFound {
        AppError::RecorderMissing(program.display().to_string())
    } else {
        AppError::RecorderFailed(format!("can't start {}: {e}", program.display()))
    }
}

/// Spawns gsr with piped output: stdout lines that name a saved file become `Saved`; stderr goes
/// to the app log (and must keep being read so gsr never blocks on a full pipe).
fn spawn_child(
    program: &Path,
    args: &[String],
    recordings_dir: &Path,
    tx: &Option<Sender<RecorderEvent>>,
    encoder_failed: &Arc<AtomicBool>,
) -> std::io::Result<Child> {
    encoder_failed.store(false, Ordering::SeqCst);
    crate::elog!("klipt: starting {} {}", program.display(), args.join(" "));
    let mut cmd = Command::new(program);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // If Klipt dies without stopping it, gsr must not keep recording on its own. (The signal
    // fires when the spawning thread ends; gsr is spawned from long-lived recorder threads.)
    // SAFETY: prctl is async-signal-safe and touches no memory of the parent.
    unsafe {
        cmd.pre_exec(|| set_pdeathsig(Signal::SIGINT).map_err(std::io::Error::from));
    }
    let mut child = cmd.spawn()?;
    if let Some(stdout) = child.stdout.take() {
        let (tx, recordings_dir) = (tx.clone(), recordings_dir.to_path_buf());
        thread::spawn(move || {
            for line in text_pipe::lines(stdout) {
                match classify_stdout_line(&line, &recordings_dir) {
                    Some(event) => send(&tx, event),
                    None => crate::elog!("gsr: {line}"),
                }
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        let (encoder_failed, tx) = (encoder_failed.clone(), tx.clone());
        thread::spawn(move || {
            for line in text_pipe::lines(stderr) {
                if is_encoder_failure(&line) {
                    encoder_failed.store(true, Ordering::SeqCst);
                }
                if is_full_recording_started(&line) {
                    send(&tx, RecorderEvent::FullRecordingStarted);
                }
                crate::elog!("gsr: {line}");
            }
        });
    }
    Ok(child)
}

/// Waits for the child to exit, retrying a quickly failing KMS capture once with the portal,
/// then reports `Exited`.
fn wait_loop(
    shared: Arc<Shared>,
    mut target: Target,
    first_args: Vec<String>,
    retry_args: Vec<String>,
    program: PathBuf,
    recordings_dir: PathBuf,
    tx: Option<Sender<RecorderEvent>>,
) {
    let mut spawned_at = Instant::now();
    let mut encoder_retries = 0;
    loop {
        thread::sleep(POLL);
        let mut slot = lock(&shared.child);
        let Some(child) = slot.as_mut() else { return };
        let code = match child.try_wait() {
            Ok(None) => continue,
            Ok(Some(status)) => status.code(),
            Err(e) => {
                crate::elog!("klipt: can't check on gpu-screen-recorder: {e}");
                None
            }
        };
        let quick_failure = spawned_at.elapsed() < KMS_FALLBACK_WINDOW && code != Some(0);
        let kms_quick_failure =
            matches!(target, Target::Monitor(_)) && quick_failure && !shared.stop_requested.load(Ordering::SeqCst);
        // Stderr may still be draining when the exit is seen; give the reader a moment.
        if kms_quick_failure {
            thread::sleep(POLL);
        }
        if kms_quick_failure && shared.encoder_failed.load(Ordering::SeqCst) && encoder_retries < ENCODER_RETRIES {
            encoder_retries += 1;
            crate::elog!(
                "klipt: gpu-screen-recorder's encoder failed to start ({code:?}); retrying in {ENCODER_RETRY_DELAY:?} ({encoder_retries}/{ENCODER_RETRIES})"
            );
            *slot = None;
            shared.restarting.store(true, Ordering::SeqCst);
            drop(slot);
            thread::sleep(ENCODER_RETRY_DELAY);
            let mut slot = lock(&shared.child);
            shared.restarting.store(false, Ordering::SeqCst);
            if shared.stop_requested.load(Ordering::SeqCst) {
                drop(slot);
                send(&tx, RecorderEvent::Exited { code });
                return;
            }
            match spawn_child(&program, &first_args, &recordings_dir, &tx, &shared.encoder_failed) {
                Ok(new_child) => {
                    *slot = Some(new_child);
                    spawned_at = Instant::now();
                    continue;
                }
                Err(e) => {
                    crate::elog!("klipt: can't restart gpu-screen-recorder: {e}");
                    drop(slot);
                    send(&tx, RecorderEvent::Exited { code });
                    return;
                }
            }
        }
        if kms_quick_failure && !shared.encoder_failed.load(Ordering::SeqCst) {
            crate::elog!("klipt: gpu-screen-recorder KMS capture exited with {code:?}; retrying with the desktop portal");
            match spawn_child(&program, &retry_args, &recordings_dir, &tx, &shared.encoder_failed) {
                Ok(new_child) => {
                    *slot = Some(new_child);
                    target = Target::Portal;
                    spawned_at = Instant::now();
                    continue;
                }
                Err(e) => crate::elog!("klipt: can't start gpu-screen-recorder with the portal: {e}"),
            }
        }
        *slot = None;
        drop(slot);
        send(&tx, RecorderEvent::Exited { code });
        return;
    }
}

impl RecorderBackend for GsrBackend {
    fn start(&mut self, cfg: &RecordConfig) -> Result<()> {
        if self.is_running() {
            return Err(AppError::RecorderFailed("gpu-screen-recorder is already running".into()));
        }
        if let Some(old) = self.run.take() {
            let _ = old.waiter.join();
        }
        std::fs::create_dir_all(&cfg.output_dir)?;
        std::fs::create_dir_all(cfg.recordings_dir())?;
        let (target, displays) = match &cfg.display_id {
            Some(id) => {
                // Only the size limit needs them, and it works (less well) without.
                let displays = if cfg.size.is_some() { self.monitors() } else { Ok(vec![]) };
                let displays = displays.unwrap_or_else(|e| {
                    crate::elog!("klipt: can't list monitors ({e})");
                    vec![]
                });
                (Target::Monitor(id.clone()), displays)
            }
            None => match self.list_displays() {
                Ok(displays) => {
                    let id = automatic_monitor(&displays).map(String::from);
                    (id.map_or(Target::Portal, Target::Monitor), displays)
                }
                Err(e) => {
                    crate::elog!("klipt: can't list monitors ({e}); using the desktop portal");
                    (Target::Portal, vec![])
                }
            },
        };
        let limited = |to: &[Display]| RecordConfig { size: size_limit(cfg.size, to), ..cfg.clone() };
        let captured: Vec<Display> = match &target {
            Target::Monitor(id) => displays.iter().filter(|d| &d.id == id).cloned().collect(),
            // The user picks one in the portal's dialog.
            Target::Portal => displays.clone(),
        };
        let tx = self.sink.current();
        let encoder_failed = Arc::new(AtomicBool::new(false));
        let first_args = build_args(&limited(&captured), &target, &self.portal_token);
        let recordings_dir = cfg.recordings_dir();
        let child = spawn_child(&self.program, &first_args, &recordings_dir, &tx, &encoder_failed)
            .map_err(|e| spawn_error(&self.program, e))?;
        let shared = Arc::new(Shared {
            child: Mutex::new(Some(child)),
            stop_requested: AtomicBool::new(false),
            restarting: AtomicBool::new(false),
            encoder_failed,
        });
        let retry_args = build_args(&limited(&displays), &Target::Portal, &self.portal_token);
        let waiter = {
            let (shared, program, tx) = (shared.clone(), self.program.clone(), tx.clone());
            thread::spawn(move || wait_loop(shared, target, first_args, retry_args, program, recordings_dir, tx))
        };
        self.run = Some(Run { shared, waiter });
        send(&tx, RecorderEvent::Started { encoder: "h264".into() });
        Ok(())
    }

    fn save(&mut self) -> Result<()> {
        self.signal_child(Signal::SIGUSR1 as i32)
    }

    fn start_full_recording(&mut self) -> Result<()> {
        self.signal_child(nix::libc::SIGRTMIN())
    }

    fn stop_full_recording(&mut self) -> Result<()> {
        // gsr only toggles; the supervisor knows one is running.
        self.signal_child(nix::libc::SIGRTMIN())
    }

    fn stop(&mut self) -> Result<()> {
        let Some(run) = self.run.take() else { return Ok(()) };
        run.shared.stop_requested.store(true, Ordering::SeqCst);
        if let Some(child) = lock(&run.shared.child).as_mut() {
            if let Ok(None) = child.try_wait() {
                if let Err(e) = kill(Pid::from_raw(child.id() as i32), Signal::SIGINT) {
                    crate::elog!("klipt: can't stop gpu-screen-recorder: {e}");
                }
            }
        }
        let deadline = Instant::now() + STOP_TIMEOUT;
        while lock(&run.shared.child).is_some() && Instant::now() < deadline {
            thread::sleep(POLL / 2);
        }
        if let Some(child) = lock(&run.shared.child).as_mut() {
            crate::elog!("klipt: gpu-screen-recorder didn't stop within {STOP_TIMEOUT:?}; killing it");
            let _ = child.kill();
        }
        let _ = run.waiter.join();
        Ok(())
    }

    fn events(&self) -> Receiver<RecorderEvent> {
        self.sink.subscribe()
    }

    fn list_displays(&mut self) -> Result<Vec<Display>> {
        let mut displays = self.monitors()?;
        if displays.len() > 1 {
            mark_primary(&mut displays, kscreen_primary().as_deref());
        }
        Ok(displays)
    }

    fn list_audio_devices(&mut self) -> Result<Vec<AudioDevice>> {
        let output = stdout_within(Command::new(&self.program).arg("--list-audio-devices"), LIST_TIMEOUT)
            .map_err(|e| spawn_error(&self.program, e))?;
        Ok(parse_audio_devices(&output))
    }
}

impl Drop for GsrBackend {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> RecordConfig {
        RecordConfig {
            display_id: Some("DP-1".into()),
            fps: 60,
            size: None,
            bitrate_kbps: 20_000,
            buffer_seconds: 30,
            mic: true,
            mic_device_id: None,
            output_dir: "/home/u/Videos/Klipt".into(),
            voice_apps: Vec::new(),
        }
    }

    fn strings(s: &str) -> Vec<String> {
        s.split(' ').map(String::from).collect()
    }

    #[test]
    fn kms_with_mic_matches_the_decision_record() {
        let args = build_args(&cfg(), &Target::Monitor("DP-1".into()), Path::new("/data/portal-token"));
        assert_eq!(
            args,
            strings(
                "-w DP-1 -f 60 -k h264 -bm cbr -q 20000 -ac aac -a default_output -a default_input \
                 -c mp4 -r 30 -replay-storage ram -v no -o /home/u/Videos/Klipt -ro /home/u/Videos/Klipt/Recordings"
            )
        );
    }

    #[test]
    fn portal_without_mic_and_a_size_box() {
        let c = RecordConfig { mic: false, size: Some((1280, 720)), fps: 30, buffer_seconds: 120, ..cfg() };
        let args = build_args(&c, &Target::Portal, Path::new("/data/portal-token"));
        assert_eq!(
            args,
            strings(
                "-w portal -restore-portal-session yes -portal-session-token-filepath /data/portal-token \
                 -f 30 -s 1280x720 -k h264 -bm cbr -q 20000 -ac aac -a default_output \
                 -c mp4 -r 120 -replay-storage ram -v no -o /home/u/Videos/Klipt -ro /home/u/Videos/Klipt/Recordings"
            )
        );
    }

    #[test]
    fn custom_bitrate_and_a_chosen_mic() {
        let c = RecordConfig { bitrate_kbps: 35_000, mic_device_id: Some("alsa_input.usb-mic".into()), ..cfg() };
        let args = build_args(&c, &Target::Monitor("HDMI-A-1".into()), Path::new("/t"));
        assert_eq!(
            args,
            strings(
                "-w HDMI-A-1 -f 60 -k h264 -bm cbr -q 35000 -ac aac -a default_output -a alsa_input.usb-mic \
                 -c mp4 -r 30 -replay-storage ram -v no -o /home/u/Videos/Klipt -ro /home/u/Videos/Klipt/Recordings"
            )
        );
    }

    #[test]
    fn voice_apps_get_their_own_track_after_the_mic() {
        let c = RecordConfig { voice_apps: vec!["discord".into(), "vesktop".into()], ..cfg() };
        let args = build_args(&c, &Target::Monitor("DP-1".into()), Path::new("/t"));
        assert_eq!(
            args,
            strings(
                "-w DP-1 -f 60 -k h264 -bm cbr -q 20000 -ac aac -a app-inverse:discord|app-inverse:vesktop \
                 -a default_input -a app:discord|app:vesktop -c mp4 -r 30 -replay-storage ram -v no -o /home/u/Videos/Klipt -ro /home/u/Videos/Klipt/Recordings"
            )
        );
    }

    #[test]
    fn a_screen_that_fits_is_never_scaled_up() {
        let deck = parse_monitors("eDP-1|1280x800");
        let both = parse_monitors("eDP-1|1280x800\nDP-1|2560x1440");
        let box_1080 = Some((1920, 1080));
        assert_eq!(size_limit(box_1080, &deck), None);
        assert_eq!(size_limit(box_1080, &both[1..]), box_1080, "larger screens are scaled down");
        assert_eq!(size_limit(box_1080, &both), box_1080, "the portal may capture either");
        assert_eq!(size_limit(Some((2560, 1440)), &both), None);
        // 16:10 is only too tall, a turned screen likewise.
        assert_eq!(size_limit(box_1080, &parse_monitors("DP-1|1920x1200")), box_1080);
        assert_eq!(size_limit(box_1080, &parse_monitors("DP-1|1080x1920")), box_1080);
        assert_eq!(size_limit(box_1080, &parse_monitors("DP-1|1920x1080")), None);
        // Not knowing keeps the limit; "native" never has one.
        assert_eq!(size_limit(box_1080, &[]), box_1080);
        assert_eq!(size_limit(box_1080, &parse_monitors("DP-1|0x0")), box_1080);
        assert_eq!(size_limit(None, &both), None);
    }

    #[test]
    fn encoder_failures_are_told_apart_from_capture_failures() {
        for line in [
            "gsr error: gsr_cuda_load failed: unable to create CUDA context, error: out of memory (result: 2)",
            "gsr error: failed to start video encoder",
            "gsr error: Could not open video codec: Cannot allocate memory",
            "gsr error: selected video codec h264 is not supported by your hardware",
        ] {
            assert!(is_encoder_failure(line), "{line}");
        }
        for line in [
            "gsr error: gsr_capture_kms_start: failed to find monitor by name \"DP-1\"",
            "gsr info: using h264 encoder",
        ] {
            assert!(!is_encoder_failure(line), "{line}");
        }
    }

    #[test]
    fn parses_list_monitors() {
        let displays = parse_monitors("HDMI-A-1|1920x1080\nDP-1|2560x1440\n\ngarbage line\nX|axb\n");
        assert_eq!(
            displays,
            vec![
                Display { id: "HDMI-A-1".into(), name: "HDMI-A-1".into(), width: 1920, height: 1080, primary: false, x: 0, y: 0 },
                Display { id: "DP-1".into(), name: "DP-1".into(), width: 2560, height: 1440, primary: false, x: 0, y: 0 },
            ]
        );
    }

    #[test]
    fn parses_list_audio_devices_keeping_only_microphones() {
        let text = "default_output|Default output\n\
default_input|Default input\n\
alsa_output.usb-HyperX-00.analog-stereo.monitor|Monitor of HyperX Analog Stereo\n\
alsa_input.usb-HyperX-00.mono-fallback|HyperX Cloud Stinger Core Wireless DTS Mono\n\
alsa_output.pci-0000_16_00.6.iec958-stereo.monitor|Monitor of Ryzen HD Audio Controller Digital Stereo (IEC958)\n\
alsa_input.pci-0000_16_00.6.analog-stereo|Ryzen HD Audio Controller Analog Stereo\n\
\n\
garbage\n\
|No id\n";
        assert_eq!(
            parse_audio_devices(text),
            vec![
                AudioDevice {
                    id: "alsa_input.usb-HyperX-00.mono-fallback".into(),
                    name: "HyperX Cloud Stinger Core Wireless DTS Mono".into()
                },
                AudioDevice {
                    id: "alsa_input.pci-0000_16_00.6.analog-stereo".into(),
                    name: "Ryzen HD Audio Controller Analog Stereo".into()
                },
            ]
        );
        assert_eq!(parse_audio_devices("weird|"), vec![AudioDevice { id: "weird".into(), name: "weird".into() }]);
    }

    #[test]
    fn a_helper_that_hangs_is_killed_at_the_deadline() {
        assert_eq!(stdout_within(Command::new("echo").arg("DP-1|1920x1080"), LIST_TIMEOUT).unwrap(), "DP-1|1920x1080\n");
        let started = Instant::now();
        let err = stdout_within(Command::new("sleep").arg("30"), Duration::from_millis(300)).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
    }

    #[test]
    fn kscreen_primary_is_the_enabled_output_with_priority_one() {
        let json = r#"{"outputs":[
            {"name":"HDMI-A-1","priority":2,"enabled":true,"connected":true},
            {"name":"DP-1","priority":1,"enabled":true,"connected":true},
            {"name":"DP-2","priority":0,"enabled":false,"connected":false}
        ]}"#;
        assert_eq!(parse_kscreen_primary(json).as_deref(), Some("DP-1"));
        let disabled = r#"{"outputs":[{"name":"DP-1","priority":1,"enabled":false,"connected":true}]}"#;
        assert_eq!(parse_kscreen_primary(disabled), None);
        assert_eq!(parse_kscreen_primary("not json"), None);
        assert_eq!(parse_kscreen_primary(r#"{"outputs":[]}"#), None);
    }

    #[test]
    fn the_primary_monitor_is_marked_and_preferred() {
        let mut displays = parse_monitors("HDMI-A-1|1920x1080\nDP-1|1920x1080\n");
        mark_primary(&mut displays, Some("DP-1"));
        assert_eq!(displays.iter().filter(|d| d.primary).map(|d| d.id.as_str()).collect::<Vec<_>>(), ["DP-1"]);
        assert_eq!(automatic_monitor(&displays), Some("DP-1"));
        // Unknown primary: the first line, as before.
        let mut displays = parse_monitors("HDMI-A-1|1920x1080\nDP-1|1920x1080\n");
        mark_primary(&mut displays, Some("DP-9"));
        assert_eq!(automatic_monitor(&displays), Some("HDMI-A-1"));
        mark_primary(&mut displays, None);
        assert_eq!(automatic_monitor(&displays), Some("HDMI-A-1"));
        assert_eq!(automatic_monitor(&[]), None);
    }

    #[test]
    fn saved_line_must_be_an_existing_mp4_path() {
        let dir = tempfile::tempdir().unwrap();
        let clip = dir.path().join("Replay_2026-11-10_12-00-00.mp4");
        std::fs::write(&clip, b"x").unwrap();
        let other = dir.path().join("notes.txt");
        std::fs::write(&other, b"x").unwrap();

        assert_eq!(parse_saved_line(&format!("{}\n", clip.display())), Some(clip.clone()));
        assert_eq!(parse_saved_line("gsr info: replay saved"), None);
        assert_eq!(parse_saved_line(""), None);
        assert_eq!(parse_saved_line(&other.display().to_string()), None);
        assert_eq!(parse_saved_line(&dir.path().join("missing.mp4").display().to_string()), None);
        assert_eq!(parse_saved_line("relative/clip.mp4"), None);
    }

    #[test]
    fn recordings_folder_lines_are_full_recordings() {
        let dir = tempfile::tempdir().unwrap();
        let recordings = dir.path().join("Recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let video = recordings.join("Video_2026-11-20_15-19-15.mp4");
        std::fs::write(&video, b"x").unwrap();
        let replay = dir.path().join("Replay_2026-11-20_15-19-20.mp4");
        std::fs::write(&replay, b"x").unwrap();

        assert_eq!(
            classify_stdout_line(&video.display().to_string(), &recordings),
            Some(RecorderEvent::FullRecordingSaved { path: video.clone(), duration_ms: None })
        );
        assert_eq!(
            classify_stdout_line(&replay.display().to_string(), &recordings),
            Some(RecorderEvent::Saved { path: replay.clone(), duration_ms: None })
        );
        assert_eq!(classify_stdout_line("gsr info: hello", &recordings), None);
    }

    #[test]
    fn stderr_started_line_is_full_recording_started() {
        assert!(is_full_recording_started("gsr info: Started recording"));
        assert!(!is_full_recording_started("gsr info: Stopped recording"));
        assert!(!is_full_recording_started("gsr info: using socketpair"));
    }

    #[test]
    fn real_child_records_on_sigrtmin() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-gsr.sh");
        // The first SIGRTMIN starts a recording, the second writes it into the -ro folder.
        std::fs::write(
            &script,
            r#"#!/bin/bash
ro=""; prev=""
for a; do [ "$prev" = "-ro" ] && ro=$a; prev=$a; done
on=0
toggle() {
  if [ $on = 0 ]; then on=1; echo "gsr info: Started recording" >&2
  else on=0; f="$ro/Video_x.mp4"; : > "$f"; echo "gsr info: Stopped recording" >&2; echo "$f"; fi
}
trap toggle RTMIN
trap 'exit 0' INT
while :; do sleep 0.05; done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut backend = GsrBackend::with_program(script, dir.path());
        let rx = backend.events();
        let c = RecordConfig { output_dir: dir.path().join("out"), ..cfg() };
        backend.start(&c).unwrap();
        assert_eq!(next(&rx), RecorderEvent::Started { encoder: "h264".into() });
        thread::sleep(Duration::from_millis(300)); // let the script install its traps
        backend.start_full_recording().unwrap();
        assert_eq!(next(&rx), RecorderEvent::FullRecordingStarted);
        backend.stop_full_recording().unwrap();
        let video = c.recordings_dir().join("Video_x.mp4");
        assert_eq!(next(&rx), RecorderEvent::FullRecordingSaved { path: video, duration_ms: None });
        backend.stop().unwrap();
        assert_eq!(next(&rx), RecorderEvent::Exited { code: Some(0) });
        assert!(matches!(backend.start_full_recording(), Err(AppError::NotRecording)));
    }

    /// A stand-in for gsr: saves on SIGUSR1 (prints the path), exits 0 on SIGINT. With
    /// `fail_kms`, anything but `-w portal` exits 1 at once (like KMS capture without permission).
    fn fake_gsr(dir: &Path, fail_kms: bool) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let script = dir.join("fake-gsr.sh");
        let kms = if fail_kms { r#"[ "$2" = portal ] || exit 1"# } else { "" };
        std::fs::write(
            &script,
            format!(
                r#"#!/bin/sh
{kms}
prev=; for a; do [ "$prev" = -o ] && out=$a; prev=$a; done
echo "$@" > "$out/args"
trap 'f="$out/clip.mp4"; : > "$f"; echo "$f"' USR1
trap 'exit 0' INT
while :; do sleep 0.05; done
"#
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        script
    }

    fn next(rx: &Receiver<RecorderEvent>) -> RecorderEvent {
        rx.recv_timeout(Duration::from_secs(10)).expect("an event from the fake gsr")
    }

    #[test]
    fn real_child_saves_on_sigusr1_and_stops_on_sigint() {
        let dir = tempfile::tempdir().unwrap();
        let mut backend = GsrBackend::with_program(fake_gsr(dir.path(), false), dir.path());
        let rx = backend.events();
        let c = RecordConfig { output_dir: dir.path().join("out"), ..cfg() };
        backend.start(&c).unwrap();
        assert_eq!(next(&rx), RecorderEvent::Started { encoder: "h264".into() });
        thread::sleep(Duration::from_millis(300)); // let the script install its traps
        backend.save().unwrap();
        let clip = c.output_dir.join("clip.mp4");
        assert_eq!(next(&rx), RecorderEvent::Saved { path: clip, duration_ms: None });
        backend.stop().unwrap();
        assert_eq!(next(&rx), RecorderEvent::Exited { code: Some(0) });
        assert!(matches!(backend.save(), Err(AppError::NotRecording)));
    }

    /// Window titles, device names and driver messages aren't always valid UTF-8. One such line
    /// used to end the reading: gsr was then killed by its next line, and saves went unnoticed.
    #[test]
    fn output_that_is_not_utf8_does_not_end_the_recording() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-gsr.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
prev=; for a; do [ "$prev" = -o ] && out=$a; prev=$a; done
printf 'bad \377\376 name\n'; printf 'bad \377\376 name\n' >&2
trap 'echo saving >&2; f="$out/clip.mp4"; : > "$f"; echo "$f"' USR1
trap 'exit 0' INT
while :; do sleep 0.05; echo working; echo working >&2; done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut backend = GsrBackend::with_program(script, dir.path());
        let rx = backend.events();
        let c = RecordConfig { output_dir: dir.path().join("out"), ..cfg() };
        backend.start(&c).unwrap();
        assert_eq!(next(&rx), RecorderEvent::Started { encoder: "h264".into() });
        thread::sleep(Duration::from_millis(500)); // the script prints a few more lines
        backend.save().unwrap();
        let clip = c.output_dir.join("clip.mp4");
        assert_eq!(next(&rx), RecorderEvent::Saved { path: clip, duration_ms: None });
        backend.stop().unwrap();
        assert_eq!(next(&rx), RecorderEvent::Exited { code: Some(0) });
    }

    #[test]
    fn encoder_failure_retries_kms_instead_of_the_portal() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-gsr.sh");
        let marker = dir.path().join("failed-once");
        std::fs::write(
            &script,
            format!(
                r#"#!/bin/sh
prev=; for a; do [ "$prev" = -o ] && out=$a; prev=$a; done
echo "$@" >> "$out/args"
if [ ! -e {m} ]; then : > {m}; echo "gsr error: gsr_cuda_load failed: unable to create CUDA context, error: out of memory (result: 2)" >&2; exit 54; fi
trap 'exit 0' INT
while :; do sleep 0.05; done
"#,
                m = marker.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut backend = GsrBackend::with_program(script, dir.path());
        let rx = backend.events();
        let c = RecordConfig { output_dir: dir.path().join("out"), display_id: Some("DP-1".into()), ..cfg() };
        backend.start(&c).unwrap();
        assert_eq!(next(&rx), RecorderEvent::Started { encoder: "h264".into() });
        let args_file = c.output_dir.join("args");
        let deadline = Instant::now() + Duration::from_secs(10);
        while std::fs::read_to_string(&args_file).unwrap_or_default().lines().count() < 2 {
            assert!(Instant::now() < deadline, "no KMS retry");
            thread::sleep(Duration::from_millis(20));
        }
        let runs = std::fs::read_to_string(&args_file).unwrap();
        assert!(runs.lines().all(|l| l.starts_with("-w DP-1")), "{runs}");
        backend.stop().unwrap();
        assert_eq!(next(&rx), RecorderEvent::Exited { code: Some(0) });
    }

    /// Runs `start` against a gsr with a 1280x800 and a 2560x1440 screen whose KMS capture always
    /// fails, and returns the arguments of the KMS try and of the portal try after it.
    fn args_of_both_tries(c: RecordConfig) -> (String, String) {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-gsr.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
if [ "$1" = --list-monitors ]; then echo "eDP-1|1280x800"; echo "DP-1|2560x1440"; exit 0; fi
prev=; for a; do [ "$prev" = -o ] && out=$a; prev=$a; done
echo "$@" >> "$out/args"
[ "$2" = portal ] || exit 1
trap 'exit 0' INT
while :; do sleep 0.05; done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut backend = GsrBackend::with_program(script, dir.path());
        let c = RecordConfig { output_dir: dir.path().join("out"), ..c };
        backend.start(&c).unwrap();
        let args_file = c.output_dir.join("args");
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let runs = std::fs::read_to_string(&args_file).unwrap_or_default();
            if let [kms, portal] = runs.lines().collect::<Vec<_>>()[..] {
                backend.stop().unwrap();
                return (kms.to_string(), portal.to_string());
            }
            assert!(Instant::now() < deadline, "no portal retry: {runs}");
            thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn the_size_limit_depends_on_the_screen_that_is_captured() {
        let on = |id: &str| RecordConfig { display_id: Some(id.into()), size: Some((1920, 1080)), ..cfg() };
        let (kms, portal) = args_of_both_tries(on("eDP-1"));
        assert!(kms.starts_with("-w eDP-1 -f 60 -k"), "{kms}");
        assert!(portal.contains("-s 1920x1080"), "the portal may capture the larger screen: {portal}");
        let (kms, _) = args_of_both_tries(on("DP-1"));
        assert!(kms.starts_with("-w DP-1 -f 60 -s 1920x1080 -k"), "{kms}");
    }

    #[test]
    fn quick_kms_failure_retries_once_with_the_portal() {
        let dir = tempfile::tempdir().unwrap();
        let mut backend = GsrBackend::with_program(fake_gsr(dir.path(), true), dir.path());
        let rx = backend.events();
        let c = RecordConfig { output_dir: dir.path().join("out"), ..cfg() };
        backend.start(&c).unwrap();
        assert_eq!(next(&rx), RecorderEvent::Started { encoder: "h264".into() });
        let args_file = c.output_dir.join("args");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !std::fs::read_to_string(&args_file).unwrap_or_default().starts_with("-w portal") {
            assert!(Instant::now() < deadline, "no portal retry");
            thread::sleep(Duration::from_millis(20));
        }
        let args = std::fs::read_to_string(&args_file).unwrap();
        assert!(args.contains(&format!("-portal-session-token-filepath {}", dir.path().join("portal-token").display())));
        backend.stop().unwrap();
        assert_eq!(next(&rx), RecorderEvent::Exited { code: Some(0) });
    }
}
