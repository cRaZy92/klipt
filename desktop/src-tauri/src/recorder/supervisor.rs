//! Keeps the recorder backend running: applies the recording mode, restarts a crashed helper
//! with backoff, debounces saves and runs the save pipeline.
//!
//! [`Supervisor`] is a synchronous state machine driven by [`Input`]s, so tests can drive it with
//! a fake backend and a fake clock. [`SupervisorHandle::spawn`] runs it on its own thread.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::{AudioDevice, Display, RecordConfig, RecorderBackend, RecorderEvent};
use crate::disk::DiskReading;
use crate::errors::{AppError, Result};
use crate::games::Detected;
use crate::library::ClipView;
use crate::settings::RecordingMode;

/// Delays before restart 1, 2 and 3 after an unexpected exit. After that it gives up.
pub const RESTART_BACKOFF: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(3), Duration::from_secs(10)];
/// A helper that ran this long before crashing gets a fresh set of restarts.
pub const STABLE_RUN: Duration = Duration::from_secs(60);
/// How often "record only while a game runs" checks for a game.
pub const GAME_POLL_INTERVAL: Duration = Duration::from_secs(3);
/// A save that hasn't produced a file by then is given up on, so saving isn't blocked forever.
pub const SAVE_TIMEOUT: Duration = Duration::from_secs(60);

/// A helper started this recently may not handle the start signal yet (gsr dies from SIGRTMIN
/// until its handlers are in, and a quick KMS failure respawns it within this window).
pub const FULL_RECORDING_READY_AFTER: Duration = Duration::from_secs(3);
/// A full recording that hasn't reported starting by then is given up on.
pub const FULL_RECORDING_START_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a stopping full recording may take to produce its file (also on quit).
pub const FULL_RECORDING_STOP_TIMEOUT: Duration = Duration::from_secs(15);

/// Backend error codes that mean the recording never started.
/// How often a running full recording's size and the free disk space are checked.
pub const DISK_CHECK_INTERVAL: Duration = Duration::from_secs(5);
/// Free space under which the user is warned (once per recording).
pub const DISK_WARN_BYTES: u64 = 5_000_000_000;
/// Free space under which the recording is stopped, so its file is finished while it still fits.
pub const DISK_STOP_BYTES: u64 = 1_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiskAction {
    Nothing,
    Warn,
    Stop,
}

/// What a disk check during a full recording leads to. Unknown free space: nothing.
pub fn disk_action(free_bytes: Option<u64>, warned: bool) -> DiskAction {
    match free_bytes {
        Some(free) if free < DISK_STOP_BYTES => DiskAction::Stop,
        Some(free) if free < DISK_WARN_BYTES && !warned => DiskAction::Warn,
        _ => DiskAction::Nothing,
    }
}

fn format_gb(bytes: u64) -> String {
    // As the app shows sizes (formatSize): GB of 1024³ bytes.
    format!("{:.1} GB", bytes as f64 / (1u64 << 30) as f64)
}

const START_FAILURE_CODES: &[&str] = &["start_failed", "no_encoder", "no_display", "obs_load_failed"];

/// Monotonic time since some fixed start.
pub trait Clock: Send {
    fn now(&self) -> Duration;
}

pub struct SystemClock(Instant);

impl SystemClock {
    pub fn new() -> SystemClock {
        SystemClock(Instant::now())
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        SystemClock::new()
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Duration {
        self.0.elapsed()
    }
}

/// A file the backend saved, with what the app knew when the save was requested.
#[derive(Debug, Clone, PartialEq)]
pub struct SavedClip {
    pub path: PathBuf,
    pub duration_ms: Option<u64>,
    /// The game detected when the save was requested.
    pub game: Detected,
    pub has_mic: bool,
    /// Voice chat was recorded on its own track.
    pub has_voice: bool,
    /// A full recording rather than a replay save.
    pub is_recording: bool,
    /// Which presses belong to the clip (the input display), once its length is known.
    pub inputs: InputWindow,
}

/// Where a saved clip sits in time, for taking its presses from the input ring.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum InputWindow {
    #[default]
    None,
    /// A replay: it ends when the save was asked for.
    EndsAt(Instant),
    /// A full recording: it starts when the recorder said it started.
    StartsAt(Instant),
}

/// What the supervisor tells the app (the Tauri sink turns these into events for the UI).
#[derive(Debug, Clone, PartialEq)]
pub enum SupervisorEvent {
    Recording { encoder: String },
    ClipSaved(ClipView),
    /// A save was requested while one was still running: the UI shows "Already saving…".
    SaveBusy,
    /// `message` is friendly English for the user; `code` is for the UI to branch on.
    Error { code: String, message: String },
    /// A full recording runs since `started_at_ms` (Unix ms, for the UI's timer).
    FullRecordingStarted { started_at_ms: i64 },
    /// The full recording ended, for any reason. Its `ClipSaved` (if any) follows.
    FullRecordingStopped,
    /// Every few seconds while a full recording runs: its size so far and the free disk space.
    FullRecordingStatus { size_bytes: Option<u64>, free_bytes: Option<u64> },
}

/// Everything the supervisor needs from the outside world.
pub struct Deps {
    pub clock: Box<dyn Clock>,
    pub game_running: Box<dyn FnMut() -> bool + Send>,
    pub detect_game: Box<dyn FnMut() -> Detected + Send>,
    pub process_clip: Box<dyn FnMut(SavedClip) -> Result<ClipView> + Send>,
    pub sink: Box<dyn FnMut(SupervisorEvent) + Send>,
    /// Unix time in ms, for when a full recording started.
    pub wall_clock_ms: Box<dyn Fn() -> i64 + Send>,
    /// The size of the recording in the clips folder (changed since the given Unix ms) and the
    /// free space on its drive.
    pub disk: Box<dyn FnMut(&Path, i64) -> DiskReading + Send>,
    /// Keep every input press (true) while a full recording runs, else only the last seconds.
    pub hold_inputs: Box<dyn FnMut(bool) + Send>,
    /// The saved file has an audio track with no sound in it at all. gpu-screen-recorder can
    /// lose its app-audio capture after hours of running (game and voice tracks stay empty while
    /// the mic still works) without saying so; only the saved file shows it.
    pub lost_audio: Box<dyn FnMut(&Path) -> bool + Send>,
}

pub enum Input {
    Save,
    /// Starts a full recording, or stops the running one.
    ToggleFullRecording,
    /// New settings: stop, then apply them.
    Configure(RecordConfig, RecordingMode),
    Shutdown,
    /// Stop recording until `Resume`. The stop isn't a crash and nothing restarts meanwhile.
    Pause,
    /// Undo `Pause`: apply the recording mode afresh.
    Resume,
    /// An event from the helper started as run `generation`. Events of older runs are ignored.
    Backend { generation: u64, event: RecorderEvent },
    /// A deadline may have passed.
    Tick,
    /// Lists displays through the backend (for Settings); the answer goes to the sender.
    ListDisplays(Sender<Result<Vec<Display>>>),
    /// Lists microphones through the backend (for Settings).
    ListAudioDevices(Sender<Result<Vec<AudioDevice>>>),
    /// When the running full recording started (Unix ms), or None.
    FullRecordingStatus(Sender<Option<i64>>),
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum State {
    Idle,
    Running { since: Duration },
    RestartPending { at: Duration },
    /// Gave up after too many crashes; waits for new settings (or, while a game runs, the game ending).
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum FullPhase {
    /// Asked for while the helper wasn't ready: starts at `start_at` (None = once it has started).
    WaitingForBackend { start_at: Option<Duration> },
    /// Asked the backend to start; `FullRecordingStarted` not seen yet by `deadline`.
    Starting { deadline: Duration },
    Running,
    /// Asked the backend to stop; waiting for the file until `deadline`.
    Stopping { deadline: Duration },
}

/// A full recording beside the replay buffer.
struct FullRecording {
    phase: FullPhase,
    /// The game when the recording was asked for.
    game: Detected,
    started_at_ms: Option<i64>,
    /// When the recorder said it started, for the recording's input presses.
    inputs_from: Option<Instant>,
    /// When the size and free space are next checked (while running).
    next_disk_check: Option<Duration>,
    /// The low-disk warning was given.
    warned_low: bool,
}

struct PendingSave {
    game: Detected,
    requested_at: Instant,
    deadline: Duration,
}

pub struct Supervisor {
    backend: Box<dyn RecorderBackend + Send>,
    deps: Deps,
    cfg: RecordConfig,
    mode: RecordingMode,
    state: State,
    restarts: usize,
    generation: u64,
    pending_save: Option<PendingSave>,
    next_poll: Option<Duration>,
    /// Paused by the user: nothing starts until resumed.
    paused: bool,
    /// The user was told the recorder program is missing. In game mode every game start tries
    /// again, and the warning shouldn't repeat each time; new settings or a resume reset it.
    missing_reported: bool,
    /// Where backend events are forwarded to (None in tests that feed events by hand).
    inputs: Option<Sender<Input>>,
    full: Option<FullRecording>,
    /// Settings that arrived while a full recording ran; applied once it ends.
    pending_config: Option<(RecordConfig, RecordingMode)>,
    /// Pause asked for while a full recording ran; done once it ends.
    pause_after_full: bool,
    /// Quit asked for while a full recording ran; the supervisor ends once it has ended.
    shutting_down: bool,
    /// The supervisor has shut down.
    done: bool,
    /// `deps.hold_inputs` was last told true.
    inputs_held: bool,
    /// A clip came out without sound while a full recording ran: restart once it has ended.
    restart_after_full: bool,
}

pub fn friendly_message(code: &str) -> String {
    use crate::i18n::t;
    match code {
        "recorder_crashed" => t("recorder.crashed"),
        "save_failed" => t("recorder.saveFailed"),
        "not_recording" => t("error.notRecording"),
        "no_encoder" => t("recorder.noEncoder"),
        "no_display" => t("recorder.noDisplay"),
        "recording_stopped" => t("recorder.restarting"),
        "recording_paused" => t("recorder.paused"),
        "full_recording_lost" => t("recorder.fullRecordingLost"),
        "full_recording_failed" => t("recorder.fullRecordingFailed"),
        "disk_full_stopped" => t("recorder.diskFullStopped"),
        "audio_lost" => t("recorder.audioLost"),
        _ => t("recorder.unknown"),
    }
}

impl Supervisor {
    pub fn new(backend: Box<dyn RecorderBackend + Send>, cfg: RecordConfig, mode: RecordingMode, deps: Deps) -> Self {
        Supervisor {
            backend,
            deps,
            cfg,
            mode,
            state: State::Idle,
            restarts: 0,
            generation: 0,
            pending_save: None,
            next_poll: None,
            paused: false,
            missing_reported: false,
            inputs: None,
            full: None,
            pending_config: None,
            pause_after_full: false,
            shutting_down: false,
            done: false,
            inputs_held: false,
            restart_after_full: false,
        }
    }

    /// When the running full recording started (Unix ms); None when none runs (or it's starting).
    pub fn full_recording_started_at_ms(&self) -> Option<i64> {
        self.full.as_ref().and_then(|f| f.started_at_ms)
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn is_paused(&self) -> bool {
        self.paused
    }

    pub fn is_recording(&self) -> bool {
        matches!(self.state, State::Running { .. })
    }

    /// Applies the recording mode: starts now (Always) or checks for a game (WhileGameRunning).
    /// Does nothing while paused.
    pub fn begin(&mut self) {
        if self.paused {
            return;
        }
        match self.mode {
            RecordingMode::Always => {
                self.next_poll = None;
                self.start_backend();
            }
            RecordingMode::WhileGameRunning => self.poll_game(),
        }
    }

    /// Handles one input. Returns false once the supervisor has shut down.
    pub fn handle(&mut self, input: Input) -> bool {
        match input {
            Input::Save => self.on_save(),
            Input::ToggleFullRecording => self.on_toggle_full(),
            Input::Configure(cfg, mode) => {
                if self.full.is_some() {
                    // Restarting the helper now would cut the recording short.
                    self.pending_config = Some((cfg, mode));
                } else {
                    self.apply_config(cfg, mode);
                }
            }
            Input::Shutdown => match self.full.as_ref().map(|f| f.phase) {
                Some(FullPhase::Starting { .. } | FullPhase::Running) => {
                    self.shutting_down = true;
                    self.stop_full();
                }
                Some(FullPhase::Stopping { .. }) => self.shutting_down = true,
                Some(FullPhase::WaitingForBackend { .. }) | None => {
                    self.full = None;
                    self.stop_backend();
                    self.done = true;
                }
            },
            Input::Backend { generation, event } => {
                // A full recording's file still counts when it arrives from a helper that was
                // stopped on purpose (stopping finishes the recording).
                if generation == self.generation || matches!(event, RecorderEvent::FullRecordingSaved { .. }) {
                    self.on_backend_event(event);
                }
            }
            Input::Tick => self.on_tick(),
            Input::ListDisplays(reply) => {
                let _ = reply.send(self.backend.list_displays());
            }
            Input::ListAudioDevices(reply) => {
                let _ = reply.send(self.backend.list_audio_devices());
            }
            Input::FullRecordingStatus(reply) => {
                let _ = reply.send(self.full_recording_started_at_ms());
            }
            Input::Pause => match self.full.as_ref().map(|f| f.phase) {
                Some(FullPhase::Starting { .. } | FullPhase::Running) => {
                    self.pause_after_full = true;
                    self.stop_full();
                }
                Some(FullPhase::Stopping { .. }) => self.pause_after_full = true,
                Some(FullPhase::WaitingForBackend { .. }) | None => {
                    self.full = None;
                    self.pause_now();
                }
            },
            Input::Resume => {
                // Resumed before a pause that waited for the recording's file took effect.
                self.pause_after_full = false;
                if self.paused {
                    self.paused = false;
                    self.state = State::Idle;
                    self.restarts = 0;
                    self.missing_reported = false;
                    self.begin();
                }
            }
        }
        // Every input press is kept while a full recording runs (its presses go with its file).
        let hold = self.full.is_some();
        if hold != self.inputs_held {
            self.inputs_held = hold;
            (self.deps.hold_inputs)(hold);
        }
        !self.done
    }

    /// The earliest time a `Tick` has something to do.
    pub fn next_deadline(&self) -> Option<Duration> {
        let restart = match self.state {
            State::RestartPending { at } => Some(at),
            _ => None,
        };
        let full_stop = match self.full.as_ref().map(|f| f.phase) {
            Some(FullPhase::Stopping { deadline } | FullPhase::Starting { deadline }) => Some(deadline),
            Some(FullPhase::WaitingForBackend { start_at }) => start_at,
            Some(FullPhase::Running) => self.full.as_ref().and_then(|f| f.next_disk_check),
            None => None,
        };
        [restart, self.next_poll, self.pending_save.as_ref().map(|p| p.deadline), full_stop]
            .into_iter()
            .flatten()
            .min()
    }

    fn apply_config(&mut self, cfg: RecordConfig, mode: RecordingMode) {
        self.stop_backend();
        self.cfg = cfg;
        self.mode = mode;
        self.state = State::Idle;
        self.restarts = 0;
        self.missing_reported = false;
        self.begin();
    }

    fn pause_now(&mut self) {
        if !self.paused {
            self.paused = true;
            self.stop_backend();
            self.state = State::Idle;
            self.next_poll = None;
        }
    }

    fn on_toggle_full(&mut self) {
        match self.full.as_ref().map(|f| f.phase) {
            Some(FullPhase::Starting { .. } | FullPhase::Running) => return self.stop_full(),
            Some(FullPhase::Stopping { .. }) => return,
            Some(FullPhase::WaitingForBackend { .. }) => {
                // Pressed again before the recorder was up: never mind.
                self.full = None;
                self.emit(SupervisorEvent::FullRecordingStopped);
                return;
            }
            None => {}
        }
        if self.paused {
            return self.emit_error("recording_paused");
        }
        let game = (self.deps.detect_game)();
        match self.state {
            State::Running { since } if self.now() >= since + FULL_RECORDING_READY_AFTER => self.start_full(game),
            State::Running { since } => {
                let start_at = Some(since + FULL_RECORDING_READY_AFTER);
                self.full = Some(FullRecording { phase: FullPhase::WaitingForBackend { start_at }, game, started_at_ms: None, inputs_from: None, next_disk_check: None, warned_low: false });
            }
            State::Idle => {
                // "While a game runs" with no game: start the recorder for this recording.
                let phase = FullPhase::WaitingForBackend { start_at: None };
                self.full = Some(FullRecording { phase, game, started_at_ms: None, inputs_from: None, next_disk_check: None, warned_low: false });
                self.restarts = 0;
                self.start_backend();
                if !self.is_recording() {
                    // It couldn't start; that was already reported.
                    self.full = None;
                }
            }
            State::RestartPending { .. } | State::Failed => self.emit_error("not_recording"),
        }
    }

    fn start_full(&mut self, game: Detected) {
        match self.backend.start_full_recording() {
            Ok(()) => {
                let phase = FullPhase::Starting { deadline: self.now() + FULL_RECORDING_START_TIMEOUT };
                self.full = Some(FullRecording { phase, game, started_at_ms: None, inputs_from: None, next_disk_check: None, warned_low: false });
            }
            Err(e) => {
                crate::elog!("klipt: can't start a full recording: {e}");
                let had = self.full.take().is_some();
                if matches!(e, AppError::RecorderStarting) {
                    self.emit(SupervisorEvent::Error { code: e.code().into(), message: e.user_message() });
                } else {
                    self.emit_error("full_recording_failed");
                }
                if had {
                    self.emit(SupervisorEvent::FullRecordingStopped);
                }
            }
        }
    }

    /// Asks the backend to stop the full recording; its file is waited for.
    fn stop_full(&mut self) {
        match self.backend.stop_full_recording() {
            Ok(()) => {
                let deadline = self.now() + FULL_RECORDING_STOP_TIMEOUT;
                if let Some(full) = self.full.as_mut() {
                    full.phase = FullPhase::Stopping { deadline };
                }
            }
            Err(e) => {
                crate::elog!("klipt: can't stop the full recording: {e}");
                self.end_full("save_failed");
            }
        }
    }

    /// The full recording ended without a file: tell the user why (`code`), then go on.
    fn end_full(&mut self, code: &str) {
        if self.full.take().is_some() {
            self.emit_error(code);
            self.emit(SupervisorEvent::FullRecordingStopped);
        }
        self.after_full();
    }

    /// The backend never answered a start or stop of the full recording. gsr only toggles, so it
    /// may be recording after all: a fresh helper puts it back in step (stopping finishes and
    /// reports any file it has).
    fn full_timed_out(&mut self, code: &str) {
        if self.full.take().is_some() {
            self.emit_error(code);
            self.emit(SupervisorEvent::FullRecordingStopped);
        }
        let restarts_anyway = self.shutting_down || self.pause_after_full || self.pending_config.is_some();
        if !restarts_anyway && self.is_recording() {
            self.stop_backend();
            self.begin();
        }
        self.after_full();
    }

    /// Does what waited for the full recording to end: quit, pause, new settings or a restart.
    fn after_full(&mut self) {
        let restart = std::mem::take(&mut self.restart_after_full);
        if self.shutting_down {
            self.stop_backend();
            self.done = true;
        } else if self.pause_after_full {
            self.pause_after_full = false;
            // Settings saved meanwhile still count; they apply on resume.
            if let Some((cfg, mode)) = self.pending_config.take() {
                self.cfg = cfg;
                self.mode = mode;
            }
            self.pause_now();
        } else if let Some((cfg, mode)) = self.pending_config.take() {
            self.apply_config(cfg, mode);
        } else if restart {
            self.restart_for_lost_audio();
        }
    }

    /// Checks a saved file's sound. When a track came out empty the recorder's capture is broken
    /// and every later clip would be the same: say so, and start a fresh recorder (after the full
    /// recording when one runs, so it isn't cut short). `defer` leaves the restart to `after_full`.
    fn check_audio(&mut self, path: &Path, defer: bool) {
        if !(self.deps.lost_audio)(path) {
            return;
        }
        crate::elog!("klipt: {} has an audio track without sound; restarting the recorder", path.display());
        self.emit_error("audio_lost");
        if defer || self.full.is_some() {
            self.restart_after_full = true;
        } else {
            self.restart_for_lost_audio();
        }
    }

    fn restart_for_lost_audio(&mut self) {
        if self.is_recording() {
            self.stop_backend();
            self.restarts = 0;
            self.begin();
        }
    }

    pub fn now(&self) -> Duration {
        self.deps.clock.now()
    }

    fn emit(&mut self, event: SupervisorEvent) {
        (self.deps.sink)(event);
    }

    fn emit_error(&mut self, code: &str) {
        self.emit(SupervisorEvent::Error { code: code.into(), message: friendly_message(code) });
    }

    /// Reports the running recording's size and the free space; warns when the disk runs low and
    /// stops the recording cleanly before it fills.
    fn check_disk(&mut self, now: Duration) {
        let Some(full) = self.full.as_mut() else { return };
        full.next_disk_check = Some(now + DISK_CHECK_INTERVAL);
        let (since, warned) = (full.started_at_ms.unwrap_or(0), full.warned_low);
        let reading = (self.deps.disk)(&self.cfg.output_dir, since);
        self.emit(SupervisorEvent::FullRecordingStatus { size_bytes: reading.recording_bytes, free_bytes: reading.free_bytes });
        match disk_action(reading.free_bytes, warned) {
            DiskAction::Nothing => {}
            DiskAction::Warn => {
                if let Some(full) = self.full.as_mut() {
                    full.warned_low = true;
                }
                let left = format_gb(reading.free_bytes.unwrap_or(0));
                crate::elog!("klipt: the disk is almost full ({left} left) during a recording");
                self.emit(SupervisorEvent::Error {
                    code: "disk_low".into(),
                    message: crate::i18n::tf("recorder.diskLow", &[("left", &left)]),
                });
            }
            DiskAction::Stop => {
                crate::elog!("klipt: stopping the recording: the disk is almost full");
                self.emit_error("disk_full_stopped");
                self.stop_full();
            }
        }
    }

    fn start_backend(&mut self) {
        // A new generation: events of earlier helpers are ignored from now on.
        self.generation += 1;
        let events = self.backend.events();
        if let Some(inputs) = &self.inputs {
            let (inputs, generation) = (inputs.clone(), self.generation);
            thread::spawn(move || {
                for event in events {
                    if inputs.send(Input::Backend { generation, event }).is_err() {
                        return;
                    }
                }
            });
        }
        match self.backend.start(&self.cfg) {
            Ok(()) => self.state = State::Running { since: self.now() },
            Err(e) => {
                crate::elog!("klipt: can't start recording: {e}");
                if matches!(e, AppError::RecorderMissing(_)) {
                    // Retrying can't bring back a missing program: that error is the final word,
                    // said once (e.g. "install GPU Screen Recorder").
                    if !self.missing_reported {
                        self.missing_reported = true;
                        self.emit(SupervisorEvent::Error { code: e.code().into(), message: e.user_message() });
                    }
                    self.fail_pending_save();
                    self.state = State::Failed;
                } else {
                    // Tell the user why, together with what happens next.
                    self.on_failure(Some((e.code().into(), e.user_message())));
                }
            }
        }
    }

    /// A requested stop: whatever the helper reports afterwards isn't a crash.
    fn stop_backend(&mut self) {
        if matches!(self.state, State::Running { .. }) {
            self.generation += 1;
            if let Err(e) = self.backend.stop() {
                crate::elog!("klipt: can't stop recording: {e}");
            }
        }
        if !matches!(self.state, State::Failed) {
            self.state = State::Idle;
        }
        self.fail_pending_save();
    }

    /// The helper died or never started: schedule a restart, or give up after the last one.
    /// The user gets exactly one message per failure; `cause` (code, friendly message) says why
    /// when it's known, and is folded into that message.
    fn on_failure(&mut self, cause: Option<(String, String)>) {
        self.fail_pending_save();
        match RESTART_BACKOFF.get(self.restarts) {
            Some(delay) => {
                self.restarts += 1;
                crate::elog!("klipt: restarting the recorder in {delay:?} (attempt {})", self.restarts);
                self.state = State::RestartPending { at: self.now() + *delay };
                match cause {
                    Some((code, message)) => {
                        self.emit(SupervisorEvent::Error { code, message: format!("{message} Retrying…") })
                    }
                    None => self.emit_error("recording_stopped"),
                }
            }
            None => {
                crate::elog!("klipt: the recorder keeps failing; giving up");
                self.state = State::Failed;
                let message = match cause {
                    Some((_, message)) => format!(
                        "{message} Klipt couldn't restart recording. Check your recording settings or restart Klipt."
                    ),
                    None => friendly_message("recorder_crashed"),
                };
                self.emit(SupervisorEvent::Error { code: "recorder_crashed".into(), message });
            }
        }
    }

    /// The helper died with a full recording running: it's gone.
    fn lose_full(&mut self) {
        if self.full.take().is_some() {
            self.emit_error("full_recording_lost");
            self.emit(SupervisorEvent::FullRecordingStopped);
        }
    }

    fn fail_pending_save(&mut self) {
        if self.pending_save.take().is_some() {
            self.emit_error("save_failed");
        }
    }

    fn poll_game(&mut self) {
        self.next_poll = Some(self.now() + GAME_POLL_INTERVAL);
        let running = (self.deps.game_running)();
        match (running, self.state) {
            (true, State::Idle) => {
                self.restarts = 0;
                self.start_backend();
            }
            // A full recording keeps the recorder running past the game.
            (false, State::Running { .. } | State::RestartPending { .. }) if self.full.is_none() => {
                self.stop_backend()
            }
            // The game ended after the recorder gave up: try afresh with the next game.
            (false, State::Failed) => self.state = State::Idle,
            _ => {}
        }
    }

    fn on_tick(&mut self) {
        let now = self.now();
        match self.full.as_ref().map(|f| f.phase) {
            Some(FullPhase::Stopping { deadline }) if deadline <= now => {
                crate::elog!("klipt: the full recording didn't produce a file within {FULL_RECORDING_STOP_TIMEOUT:?}");
                self.full_timed_out("save_failed");
                if self.done {
                    return;
                }
            }
            Some(FullPhase::Starting { deadline }) if deadline <= now => {
                crate::elog!("klipt: the full recording didn't start within {FULL_RECORDING_START_TIMEOUT:?}");
                self.full_timed_out("full_recording_failed");
            }
            Some(FullPhase::WaitingForBackend { start_at: Some(at) }) if at <= now && self.is_recording() => {
                if let Some(full) = self.full.take() {
                    self.start_full(full.game);
                }
            }
            Some(FullPhase::Running) if self.full.as_ref().and_then(|f| f.next_disk_check).is_some_and(|t| t <= now) => {
                self.check_disk(now);
            }
            _ => {}
        }
        if self.pending_save.as_ref().is_some_and(|p| p.deadline <= now) {
            crate::elog!("klipt: the save didn't produce a file within {SAVE_TIMEOUT:?}");
            self.fail_pending_save();
        }
        if let State::RestartPending { at } = self.state {
            if at <= now {
                self.start_backend();
            }
        }
        if self.mode == RecordingMode::WhileGameRunning && self.next_poll.is_some_and(|t| t <= now) {
            self.poll_game();
        }
    }

    fn on_save(&mut self) {
        if self.paused {
            self.emit_error("recording_paused");
            return;
        }
        if !matches!(self.state, State::Running { .. }) {
            self.emit_error("not_recording");
            return;
        }
        if self.pending_save.is_some() {
            self.emit(SupervisorEvent::SaveBusy);
            return;
        }
        // The save goes first: looking for the game takes a moment, and the clip would end (and
        // begin) that much later than the key press.
        match self.backend.save() {
            Ok(()) => {
                let requested_at = Instant::now();
                // The game is captured now: it may close before the file is written.
                let game = (self.deps.detect_game)();
                self.pending_save = Some(PendingSave { game, requested_at, deadline: self.now() + SAVE_TIMEOUT })
            }
            Err(AppError::RecorderStarting) => {
                let e = AppError::RecorderStarting;
                self.emit(SupervisorEvent::Error { code: e.code().into(), message: e.user_message() });
            }
            Err(e) => {
                crate::elog!("klipt: can't save: {e}");
                self.emit_error("save_failed");
            }
        }
    }

    fn on_backend_event(&mut self, event: RecorderEvent) {
        match event {
            RecorderEvent::Started { encoder } => {
                self.emit(SupervisorEvent::Recording { encoder });
                // Signalled once the helper had time to get ready (see FULL_RECORDING_READY_AFTER).
                let ready_at = self.now() + FULL_RECORDING_READY_AFTER;
                if let Some(full) = self.full.as_mut() {
                    if let FullPhase::WaitingForBackend { start_at } = &mut full.phase {
                        *start_at = Some(ready_at);
                    }
                }
            }
            RecorderEvent::Saved { path, duration_ms } => {
                let (game, inputs) = match self.pending_save.take() {
                    Some(pending) => (pending.game, InputWindow::EndsAt(pending.requested_at)),
                    None => ((self.deps.detect_game)(), InputWindow::None),
                };
                let saved = SavedClip {
                    path,
                    duration_ms,
                    game,
                    has_mic: self.cfg.mic,
                    has_voice: self.cfg.voice_track(),
                    is_recording: false,
                    inputs,
                };
                let checked = saved.path.clone();
                match (self.deps.process_clip)(saved) {
                    Ok(view) => self.emit(SupervisorEvent::ClipSaved(view)),
                    Err(e) => {
                        crate::elog!("klipt: can't add the saved clip to the library: {e}");
                        self.emit_error("save_failed");
                    }
                }
                self.check_audio(&checked, false);
            }
            RecorderEvent::Busy => self.emit(SupervisorEvent::SaveBusy),
            RecorderEvent::FullRecordingStarted => match self.full.as_mut() {
                Some(full) if matches!(full.phase, FullPhase::Starting { .. }) => {
                    let started_at_ms = (self.deps.wall_clock_ms)();
                    full.phase = FullPhase::Running;
                    full.started_at_ms = Some(started_at_ms);
                    full.inputs_from = Some(Instant::now());
                    full.next_disk_check = Some(self.deps.clock.now() + DISK_CHECK_INTERVAL);
                    self.emit(SupervisorEvent::FullRecordingStarted { started_at_ms });
                }
                _ => crate::elog!("klipt: a full recording started that wasn't asked for"),
            },
            RecorderEvent::FullRecordingSaved { path, duration_ms } => {
                let (game, inputs) = match self.full.take() {
                    Some(full) => (full.game, full.inputs_from.map_or(InputWindow::None, InputWindow::StartsAt)),
                    None => ((self.deps.detect_game)(), InputWindow::None),
                };
                self.emit(SupervisorEvent::FullRecordingStopped);
                let saved = SavedClip {
                    path,
                    duration_ms,
                    game,
                    has_mic: self.cfg.mic,
                    has_voice: self.cfg.voice_track(),
                    is_recording: true,
                    inputs,
                };
                let checked = saved.path.clone();
                match (self.deps.process_clip)(saved) {
                    Ok(view) => self.emit(SupervisorEvent::ClipSaved(view)),
                    Err(e) => {
                        crate::elog!("klipt: can't add the recording to the library: {e}");
                        self.emit_error("save_failed");
                    }
                }
                // A restart it needs goes through after_full, which may restart for other reasons.
                self.check_audio(&checked, true);
                self.after_full();
            }
            RecorderEvent::Error { code, message } => {
                crate::elog!("klipt: recorder error {code}: {message}");
                if code == "recording_failed" {
                    // klipt-recorder: the full recording couldn't start or be finished.
                    let starting = self.full.as_ref().is_some_and(|f| matches!(f.phase, FullPhase::Starting { .. }));
                    self.end_full(if starting { "full_recording_failed" } else { "save_failed" });
                } else if code == "save_failed" {
                    self.fail_pending_save();
                } else if code == "recording_stopped" {
                    // klipt-recorder exits right after this; the `Exited` that follows brings the
                    // one "restarting" notice, so this one isn't shown twice.
                } else if START_FAILURE_CODES.contains(&code.as_str()) && self.is_recording() {
                    self.lose_full();
                    self.generation += 1;
                    if let Err(e) = self.backend.stop() {
                        crate::elog!("klipt: can't stop recording: {e}");
                    }
                    let message = friendly_message(&code);
                    self.on_failure(Some((code, message)));
                } else if !["not_recording", "already_recording", "already_full_recording", "not_full_recording"]
                    .contains(&code.as_str())
                {
                    self.emit_error(&code);
                }
            }
            RecorderEvent::Exited { code } => {
                let State::Running { since } = self.state else { return };
                crate::elog!("klipt: the recorder exited unexpectedly ({code:?})");
                self.lose_full();
                if self.now().saturating_sub(since) >= STABLE_RUN {
                    self.restarts = 0;
                }
                self.on_failure(None);
                if !self.shutting_down {
                    // Waiting settings or a pause apply now; a quit is handled below.
                    self.after_full();
                } else {
                    self.stop_backend();
                    self.done = true;
                }
            }
        }
    }
}

/// Runs a [`Supervisor`] on its own thread.
pub struct SupervisorHandle {
    tx: Sender<Input>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl SupervisorHandle {
    pub fn spawn(
        backend: Box<dyn RecorderBackend + Send>,
        cfg: RecordConfig,
        mode: RecordingMode,
        deps: Deps,
    ) -> SupervisorHandle {
        let (tx, rx) = mpsc::channel();
        let mut supervisor = Supervisor::new(backend, cfg, mode, deps);
        supervisor.inputs = Some(tx.clone());
        let thread = thread::Builder::new()
            .name("klipt-recorder-supervisor".into())
            .spawn(move || run(supervisor, rx))
            .expect("can't start the recorder supervisor thread");
        SupervisorHandle { tx, thread: Mutex::new(Some(thread)) }
    }

    pub fn save(&self) {
        let _ = self.tx.send(Input::Save);
    }

    /// Starts a full recording, or stops the running one.
    pub fn toggle_full_recording(&self) {
        let _ = self.tx.send(Input::ToggleFullRecording);
    }

    /// When the running full recording started (Unix ms); None when none runs or the
    /// supervisor doesn't answer within `timeout`.
    pub fn full_recording(&self, timeout: Duration) -> Option<i64> {
        let (tx, rx) = mpsc::channel();
        self.tx.send(Input::FullRecordingStatus(tx)).ok()?;
        rx.recv_timeout(timeout).ok().flatten()
    }

    /// New settings: stops the recorder and starts it again with them (clearing the buffer).
    pub fn configure(&self, cfg: RecordConfig, mode: RecordingMode) {
        let _ = self.tx.send(Input::Configure(cfg, mode));
    }

    /// The displays the backend can record. Blocks up to `timeout` (the supervisor may be busy
    /// starting the helper).
    pub fn list_displays(&self, timeout: Duration) -> Result<Vec<Display>> {
        self.ask(Input::ListDisplays, timeout)
    }

    /// The microphones the backend can record. Blocks up to `timeout`.
    pub fn list_audio_devices(&self, timeout: Duration) -> Result<Vec<AudioDevice>> {
        self.ask(Input::ListAudioDevices, timeout)
    }

    fn ask<T>(&self, input: impl FnOnce(Sender<Result<T>>) -> Input, timeout: Duration) -> Result<T> {
        let (tx, rx) = mpsc::channel();
        self.tx.send(input(tx)).map_err(|_| AppError::RecorderFailed("the recorder supervisor stopped".into()))?;
        rx.recv_timeout(timeout).unwrap_or_else(|_| Err(AppError::RecorderFailed("the recorder didn't answer in time".into())))
    }

    pub fn pause(&self) {
        let _ = self.tx.send(Input::Pause);
    }

    pub fn resume(&self) {
        let _ = self.tx.send(Input::Resume);
    }

    /// Stops the helper and waits for the supervisor thread to finish. Safe to call twice.
    pub fn shutdown(&self) {
        let _ = self.tx.send(Input::Shutdown);
        if let Some(thread) = self.thread.lock().unwrap_or_else(PoisonError::into_inner).take() {
            let _ = thread.join();
        }
    }
}

fn run(mut supervisor: Supervisor, rx: Receiver<Input>) {
    supervisor.begin();
    loop {
        let input = match supervisor.next_deadline() {
            Some(deadline) => match rx.recv_timeout(deadline.saturating_sub(supervisor.now())) {
                Ok(input) => input,
                Err(RecvTimeoutError::Timeout) => Input::Tick,
                Err(RecvTimeoutError::Disconnected) => Input::Shutdown,
            },
            None => rx.recv().unwrap_or(Input::Shutdown),
        };
        if !supervisor.handle(input) {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::Clip;
    use crate::recorder::Display;
    use std::sync::Arc;

    #[derive(Default)]
    struct Calls {
        starts: usize,
        saves: usize,
        stops: usize,
        full_starts: usize,
        full_stops: usize,
        last_cfg: Option<RecordConfig>,
        /// Sender of the newest `events()` receiver, so a test can play the helper.
        events: Option<Sender<RecorderEvent>>,
        /// When set, `start` fails with this error.
        start_error: Option<fn() -> AppError>,
    }

    struct FakeBackend(Arc<Mutex<Calls>>);

    impl RecorderBackend for FakeBackend {
        fn start(&mut self, cfg: &RecordConfig) -> Result<()> {
            let mut calls = self.0.lock().unwrap();
            calls.starts += 1;
            calls.last_cfg = Some(cfg.clone());
            calls.start_error.map_or(Ok(()), |e| Err(e()))
        }
        fn save(&mut self) -> Result<()> {
            self.0.lock().unwrap().saves += 1;
            Ok(())
        }
        fn stop(&mut self) -> Result<()> {
            self.0.lock().unwrap().stops += 1;
            Ok(())
        }
        fn start_full_recording(&mut self) -> Result<()> {
            self.0.lock().unwrap().full_starts += 1;
            Ok(())
        }
        fn stop_full_recording(&mut self) -> Result<()> {
            self.0.lock().unwrap().full_stops += 1;
            Ok(())
        }
        fn events(&self) -> Receiver<RecorderEvent> {
            let (tx, rx) = mpsc::channel();
            self.0.lock().unwrap().events = Some(tx);
            rx
        }
        fn list_displays(&mut self) -> Result<Vec<Display>> {
            Ok(vec![Display { id: "d1".into(), name: "D1".into(), width: 1920, height: 1080, primary: true, x: 0, y: 0 }])
        }
        fn list_audio_devices(&mut self) -> Result<Vec<AudioDevice>> {
            Ok(vec![AudioDevice { id: "m1".into(), name: "Mic".into() }])
        }
    }

    #[derive(Clone, Default)]
    struct FakeClock(Arc<Mutex<Duration>>);

    impl FakeClock {
        fn advance(&self, by: Duration) {
            *self.0.lock().unwrap() += by;
        }
    }

    impl Clock for FakeClock {
        fn now(&self) -> Duration {
            *self.0.lock().unwrap()
        }
    }

    struct World {
        calls: Arc<Mutex<Calls>>,
        clock: FakeClock,
        game_running: Arc<Mutex<bool>>,
        game: Arc<Mutex<Detected>>,
        processed: Arc<Mutex<Vec<SavedClip>>>,
        events: Arc<Mutex<Vec<SupervisorEvent>>>,
        disk: Arc<Mutex<DiskReading>>,
        holds: Arc<Mutex<Vec<bool>>>,
        /// Saved files whose sound the fake check reports as lost.
        lost_audio: Arc<Mutex<Vec<PathBuf>>>,
    }

    impl World {
        fn new() -> World {
            World {
                calls: Default::default(),
                clock: FakeClock::default(),
                game_running: Default::default(),
                game: Default::default(),
                processed: Default::default(),
                events: Default::default(),
                disk: Arc::new(Mutex::new(DiskReading { recording_bytes: None, free_bytes: Some(100 * GB) })),
                holds: Default::default(),
                lost_audio: Default::default(),
            }
        }

        fn deps(&self) -> Deps {
            let (running, game, processed, events) =
                (self.game_running.clone(), self.game.clone(), self.processed.clone(), self.events.clone());
            Deps {
                clock: Box::new(self.clock.clone()),
                game_running: Box::new(move || *running.lock().unwrap()),
                detect_game: Box::new(move || game.lock().unwrap().clone()),
                process_clip: Box::new(move |saved: SavedClip| {
                    processed.lock().unwrap().push(saved.clone());
                    Ok(fake_view(&saved))
                }),
                sink: Box::new(move |e| events.lock().unwrap().push(e)),
                wall_clock_ms: Box::new(|| WALL_MS),
                disk: {
                    let disk = self.disk.clone();
                    Box::new(move |_dir: &Path, _since_ms: i64| *disk.lock().unwrap())
                },
                hold_inputs: {
                    let holds = self.holds.clone();
                    Box::new(move |on| holds.lock().unwrap().push(on))
                },
                lost_audio: {
                    let lost = self.lost_audio.clone();
                    Box::new(move |path: &Path| lost.lock().unwrap().iter().any(|p| p == path))
                },
            }
        }

        fn supervisor(&self, mode: RecordingMode) -> Supervisor {
            Supervisor::new(Box::new(FakeBackend(self.calls.clone())), cfg(), mode, self.deps())
        }

        fn starts(&self) -> usize {
            self.calls.lock().unwrap().starts
        }
        fn saves(&self) -> usize {
            self.calls.lock().unwrap().saves
        }
        fn stops(&self) -> usize {
            self.calls.lock().unwrap().stops
        }
        fn full_starts(&self) -> usize {
            self.calls.lock().unwrap().full_starts
        }
        fn full_stops(&self) -> usize {
            self.calls.lock().unwrap().full_stops
        }
        fn events(&self) -> Vec<SupervisorEvent> {
            self.events.lock().unwrap().clone()
        }
        fn error_codes(&self) -> Vec<String> {
            self.events()
                .into_iter()
                .filter_map(|e| match e {
                    SupervisorEvent::Error { code, .. } => Some(code),
                    _ => None,
                })
                .collect()
        }
    }

    fn cfg() -> RecordConfig {
        RecordConfig {
            display_id: None,
            fps: 60,
            size: Some((1920, 1080)),
            bitrate_kbps: 20_000,
            buffer_seconds: 30,
            mic: true,
            mic_device_id: None,
            output_dir: "/clips".into(),
            voice_apps: Vec::new(),
        }
    }

    fn fake_view(saved: &SavedClip) -> ClipView {
        ClipView {
            clip: Clip {
                id: "c1".into(),
                path: saved.path.clone(),
                created_at: 0,
                duration_ms: saved.duration_ms.unwrap_or(0),
                width: 1920,
                height: 1080,
                has_mic: saved.has_mic,
                game_name: saved.game.game_name.clone(),
                steam_app_id: saved.game.steam_app_id,
                exe: saved.game.exe.clone(),
                title: "t".into(),
                trim_start_ms: None,
                trim_end_ms: None,
                game_volume: 1.0,
                mic_volume: 1.0,
                server_clip_id: None,
                share_url: None,
                visibility: None,
                upload_id: None,
                upload_offset: None,
                favorite: false,
                thumbnail_ms: None,
                has_voice: false,
                voice_volume: 1.0,
                master_volume: 1.0,
                kind: crate::library::ClipKind::Clip,
                is_recording: false,
                extra_volumes: Default::default(),
                blur_video: false,
                removed_ranges: Vec::new(),
                zoom_ranges: Vec::new(),
                blur_ranges: Vec::new(),
                input_display: None,
                subtitles: Vec::new(),
                audio_ranges: Vec::new(),
                labels: Vec::new(),
                effects: Vec::new(),
                effects_volume: 1.0,
            },
            file_missing: false,
            thumb_path: None,
        }
    }

    fn backend(s: &mut Supervisor, event: RecorderEvent) {
        let generation = s.generation();
        assert!(s.handle(Input::Backend { generation, event }));
    }

    fn saved(path: &str) -> RecorderEvent {
        RecorderEvent::Saved { path: path.into(), duration_ms: Some(30_000) }
    }

    fn game(name: &str) -> Detected {
        Detected { game_name: Some(name.into()), steam_app_id: Some(1), exe: Some("g.exe".into()) }
    }

    const WALL_MS: i64 = 1_763_650_000_000;

    fn recording_saved(path: &str) -> RecorderEvent {
        RecorderEvent::FullRecordingSaved { path: path.into(), duration_ms: Some(600_000) }
    }

    const GB: u64 = 1_000_000_000;

    fn set_disk(w: &World, recording_bytes: Option<u64>, free_bytes: Option<u64>) {
        *w.disk.lock().unwrap() = DiskReading { recording_bytes, free_bytes };
    }

    fn tick_after(w: &World, s: &mut Supervisor, by: Duration) {
        w.clock.advance(by);
        assert!(s.handle(Input::Tick));
    }

    fn statuses(w: &World) -> Vec<(Option<u64>, Option<u64>)> {
        w.events()
            .into_iter()
            .filter_map(|e| match e {
                SupervisorEvent::FullRecordingStatus { size_bytes, free_bytes } => Some((size_bytes, free_bytes)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn disk_action_by_free_space() {
        assert_eq!(disk_action(None, false), DiskAction::Nothing);
        assert_eq!(disk_action(Some(6 * GB), false), DiskAction::Nothing);
        assert_eq!(disk_action(Some(4 * GB), false), DiskAction::Warn);
        assert_eq!(disk_action(Some(4 * GB), true), DiskAction::Nothing);
        assert_eq!(disk_action(Some(GB - 1), false), DiskAction::Stop);
        assert_eq!(disk_action(Some(GB - 1), true), DiskAction::Stop);
    }

    #[test]
    fn full_recording_reports_size_every_5s() {
        let w = World::new();
        let mut s = recording(&w);
        assert!(s.next_deadline().is_some_and(|d| d <= w.clock.now() + DISK_CHECK_INTERVAL));
        set_disk(&w, Some(3 * GB), Some(50 * GB));
        tick_after(&w, &mut s, DISK_CHECK_INTERVAL);
        set_disk(&w, Some(4 * GB), Some(49 * GB));
        tick_after(&w, &mut s, DISK_CHECK_INTERVAL);
        assert_eq!(statuses(&w), vec![(Some(3 * GB), Some(50 * GB)), (Some(4 * GB), Some(49 * GB))]);
        assert!(w.error_codes().is_empty());
    }

    #[test]
    fn low_disk_warns_once() {
        let w = World::new();
        let mut s = recording(&w);
        set_disk(&w, Some(GB), Some(4 * GB));
        tick_after(&w, &mut s, DISK_CHECK_INTERVAL);
        tick_after(&w, &mut s, DISK_CHECK_INTERVAL);
        assert_eq!(w.error_codes(), vec!["disk_low".to_string()]);
        assert_eq!(w.full_stops(), 0);
    }

    #[test]
    fn full_disk_stops_the_recording_cleanly() {
        let w = World::new();
        let mut s = recording(&w);
        set_disk(&w, Some(GB), Some(GB / 2));
        tick_after(&w, &mut s, DISK_CHECK_INTERVAL);
        assert_eq!(w.full_stops(), 1);
        assert!(w.error_codes().contains(&"disk_full_stopped".to_string()));
        // Stopping: no second stop while the file is finished.
        tick_after(&w, &mut s, DISK_CHECK_INTERVAL);
        assert_eq!(w.full_stops(), 1);
    }

    #[test]
    fn unknown_free_space_never_stops() {
        let w = World::new();
        let mut s = recording(&w);
        set_disk(&w, Some(2 * GB), None);
        tick_after(&w, &mut s, DISK_CHECK_INTERVAL);
        assert_eq!(statuses(&w), vec![(Some(2 * GB), None)]);
        assert!(w.error_codes().is_empty());
        assert_eq!(w.full_stops(), 0);
    }

    /// Always mode, the backend started, a full recording running.
    fn recording(w: &World) -> Supervisor {
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        backend(&mut s, RecorderEvent::Started { encoder: "h264".into() });
        w.clock.advance(FULL_RECORDING_READY_AFTER);
        assert!(s.handle(Input::ToggleFullRecording));
        backend(&mut s, RecorderEvent::FullRecordingStarted);
        s
    }

    #[test]
    fn a_recorder_that_just_started_gets_time_before_the_signal() {
        // gsr dies from SIGRTMIN until it has installed its handlers.
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        backend(&mut s, RecorderEvent::Started { encoder: "h264".into() });
        assert!(s.handle(Input::ToggleFullRecording));
        assert_eq!(w.full_starts(), 0);
        assert_eq!(s.next_deadline(), Some(FULL_RECORDING_READY_AFTER));
        w.clock.advance(FULL_RECORDING_READY_AFTER);
        s.handle(Input::Tick);
        assert_eq!(w.full_starts(), 1);
    }

    #[test]
    fn a_start_that_never_starts_restarts_the_recorder() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        w.clock.advance(FULL_RECORDING_READY_AFTER);
        s.handle(Input::ToggleFullRecording);
        assert_eq!(w.full_starts(), 1);
        w.clock.advance(FULL_RECORDING_START_TIMEOUT);
        s.handle(Input::Tick);
        assert_eq!(w.error_codes(), ["full_recording_failed"]);
        assert!(w.events().contains(&SupervisorEvent::FullRecordingStopped));
        // gsr may have started after all: a fresh helper puts the toggle back in step.
        assert_eq!((w.stops(), w.starts()), (1, 2));
    }

    #[test]
    fn a_stop_timeout_restarts_the_recorder() {
        let w = World::new();
        let mut s = recording(&w);
        s.handle(Input::ToggleFullRecording);
        w.clock.advance(FULL_RECORDING_STOP_TIMEOUT);
        s.handle(Input::Tick);
        assert_eq!(w.error_codes(), ["save_failed"]);
        assert_eq!((w.stops(), w.starts()), (1, 2));
    }

    #[test]
    fn settings_then_pause_keep_the_new_settings() {
        let w = World::new();
        let mut s = recording(&w);
        s.handle(Input::Configure(RecordConfig { fps: 30, ..cfg() }, RecordingMode::Always));
        s.handle(Input::Pause);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        assert!(s.is_paused());
        s.handle(Input::Resume);
        assert_eq!(w.calls.lock().unwrap().last_cfg.as_ref().map(|c| c.fps), Some(30));
    }

    #[test]
    fn resume_while_stopping_cancels_the_pause() {
        let w = World::new();
        let mut s = recording(&w);
        s.handle(Input::Pause);
        s.handle(Input::Resume);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        assert!(!s.is_paused());
        assert_eq!(w.stops(), 0);
    }

    #[test]
    fn toggle_starts_then_stops() {
        let w = World::new();
        *w.game.lock().unwrap() = game("Deadlock");
        let mut s = recording(&w);
        assert_eq!(w.full_starts(), 1);
        assert!(w.events().contains(&SupervisorEvent::FullRecordingStarted { started_at_ms: WALL_MS }));
        assert_eq!(s.full_recording_started_at_ms(), Some(WALL_MS));
        // The game closes before the stop: the recording keeps the game it started with.
        *w.game.lock().unwrap() = Detected::default();
        assert!(s.handle(Input::ToggleFullRecording));
        assert_eq!(w.full_stops(), 1);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        let processed = w.processed.lock().unwrap().clone();
        assert_eq!(processed.len(), 1);
        assert!(processed[0].is_recording);
        assert_eq!(processed[0].game, game("Deadlock"));
        let events = w.events();
        let n = events.len();
        assert_eq!(events[n - 2], SupervisorEvent::FullRecordingStopped);
        assert!(matches!(&events[n - 1], SupervisorEvent::ClipSaved(_)));
        assert_eq!(s.full_recording_started_at_ms(), None);
        // A third press starts a new one.
        assert!(s.handle(Input::ToggleFullRecording));
        assert_eq!(w.full_starts(), 2);
    }

    #[test]
    fn the_status_query_answers_when_the_recording_started() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        let (tx, rx) = mpsc::channel();
        assert!(s.handle(Input::FullRecordingStatus(tx)));
        assert_eq!(rx.recv().unwrap(), None);
        let mut s = recording(&w);
        let (tx, rx) = mpsc::channel();
        s.handle(Input::FullRecordingStatus(tx));
        assert_eq!(rx.recv().unwrap(), Some(WALL_MS));
    }

    #[test]
    fn a_replay_save_during_a_full_recording_is_a_clip() {
        let w = World::new();
        let mut s = recording(&w);
        assert!(s.handle(Input::Save));
        backend(&mut s, saved("/clips/a.mp4"));
        assert!(!w.processed.lock().unwrap()[0].is_recording);
        assert_eq!(s.full_recording_started_at_ms(), Some(WALL_MS));
    }

    #[test]
    fn toggle_in_game_mode_without_a_game_starts_the_backend_first() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::WhileGameRunning);
        s.begin();
        assert_eq!(w.starts(), 0);
        assert!(s.handle(Input::ToggleFullRecording));
        assert_eq!(w.starts(), 1);
        assert_eq!(w.full_starts(), 0);
        backend(&mut s, RecorderEvent::Started { encoder: "h264".into() });
        assert_eq!(w.full_starts(), 0, "not before the recorder is ready");
        w.clock.advance(FULL_RECORDING_READY_AFTER);
        s.handle(Input::Tick);
        assert_eq!(w.full_starts(), 1);
        backend(&mut s, RecorderEvent::FullRecordingStarted);
        // Still no game: polls don't stop it while it records.
        w.clock.advance(GAME_POLL_INTERVAL * 2);
        s.handle(Input::Tick);
        assert_eq!(w.stops(), 0);
        s.handle(Input::ToggleFullRecording);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        w.clock.advance(GAME_POLL_INTERVAL);
        s.handle(Input::Tick);
        assert_eq!(w.stops(), 1, "no game and no recording: the mode applies again");
    }

    #[test]
    fn configure_waits_for_the_full_recording() {
        let w = World::new();
        let mut s = recording(&w);
        let new = RecordConfig { fps: 30, ..cfg() };
        assert!(s.handle(Input::Configure(new, RecordingMode::Always)));
        assert_eq!(w.stops(), 0);
        assert_eq!(w.starts(), 1);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        assert_eq!(w.processed.lock().unwrap().len(), 1);
        assert_eq!(w.stops(), 1);
        assert_eq!(w.starts(), 2);
    }

    #[test]
    fn game_exit_keeps_a_full_recording_running() {
        let w = World::new();
        *w.game_running.lock().unwrap() = true;
        let mut s = w.supervisor(RecordingMode::WhileGameRunning);
        s.begin();
        assert_eq!(w.starts(), 1);
        backend(&mut s, RecorderEvent::Started { encoder: "h264".into() });
        w.clock.advance(FULL_RECORDING_READY_AFTER);
        s.handle(Input::Tick);
        s.handle(Input::ToggleFullRecording);
        backend(&mut s, RecorderEvent::FullRecordingStarted);
        *w.game_running.lock().unwrap() = false;
        w.clock.advance(GAME_POLL_INTERVAL);
        s.handle(Input::Tick);
        assert_eq!(w.stops(), 0);
        assert!(s.is_recording());
    }

    #[test]
    fn pause_stops_the_full_recording_first() {
        let w = World::new();
        let mut s = recording(&w);
        assert!(s.handle(Input::Pause));
        assert_eq!(w.full_stops(), 1);
        assert_eq!(w.stops(), 0);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        assert_eq!(w.processed.lock().unwrap().len(), 1);
        assert_eq!(w.stops(), 1);
        assert!(s.is_paused());
    }

    #[test]
    fn shutdown_finishes_the_full_recording_first() {
        let w = World::new();
        let mut s = recording(&w);
        assert!(s.handle(Input::Shutdown), "keeps running until the file arrives");
        assert_eq!(w.full_stops(), 1);
        assert_eq!(w.stops(), 0);
        let generation = s.generation();
        assert!(!s.handle(Input::Backend { generation, event: recording_saved("/clips/Recordings/Video_1.mp4") }));
        assert_eq!(w.processed.lock().unwrap().len(), 1);
        assert_eq!(w.stops(), 1);

        // Without a file it gives up after the timeout.
        let w = World::new();
        let mut s = recording(&w);
        assert!(s.handle(Input::Shutdown));
        assert_eq!(s.next_deadline(), Some(s.now() + FULL_RECORDING_STOP_TIMEOUT));
        w.clock.advance(FULL_RECORDING_STOP_TIMEOUT);
        assert!(!s.handle(Input::Tick));
        assert_eq!(w.stops(), 1);
    }

    #[test]
    fn helper_exit_loses_the_full_recording() {
        let w = World::new();
        let mut s = recording(&w);
        backend(&mut s, RecorderEvent::Exited { code: Some(1) });
        assert!(w.error_codes().contains(&"full_recording_lost".to_string()));
        assert!(w.events().contains(&SupervisorEvent::FullRecordingStopped));
        assert_eq!(s.full_recording_started_at_ms(), None);
        assert!(matches!(s.next_deadline(), Some(_)), "the normal restart is scheduled");
    }

    #[test]
    fn a_file_from_a_stopped_helper_still_counts() {
        // A stop (SIGINT) finishes the recording; its file arrives from the old generation.
        let w = World::new();
        let mut s = recording(&w);
        let old = s.generation();
        assert!(s.handle(Input::Shutdown));
        s.generation += 1;
        assert!(!s.handle(Input::Backend { generation: old, event: recording_saved("/clips/Recordings/Video_1.mp4") }));
        assert_eq!(w.processed.lock().unwrap().len(), 1);
    }

    #[test]
    fn toggle_while_paused_or_failed_errors() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        s.handle(Input::Pause);
        s.handle(Input::ToggleFullRecording);
        assert_eq!(w.error_codes(), ["recording_paused"]);
        assert_eq!(w.full_starts(), 0);

        let w = World::new();
        w.calls.lock().unwrap().start_error = Some(|| AppError::RecorderMissing("gsr".into()));
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        s.handle(Input::ToggleFullRecording);
        assert_eq!(w.error_codes().last().map(String::as_str), Some("not_recording"));
        assert_eq!(w.full_starts(), 0);
    }

    #[test]
    fn a_stop_that_never_produces_a_file_times_out() {
        let w = World::new();
        let mut s = recording(&w);
        s.handle(Input::Configure(RecordConfig { fps: 30, ..cfg() }, RecordingMode::Always));
        s.handle(Input::ToggleFullRecording);
        w.clock.advance(FULL_RECORDING_STOP_TIMEOUT);
        s.handle(Input::Tick);
        assert_eq!(w.error_codes(), ["save_failed"]);
        assert!(w.events().contains(&SupervisorEvent::FullRecordingStopped));
        assert_eq!(w.starts(), 2, "the waiting settings were applied");
    }

    #[test]
    fn always_mode_starts_right_away() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert_eq!(w.starts(), 1);
        assert!(s.is_recording());
        backend(&mut s, RecorderEvent::Started { encoder: "h264".into() });
        assert_eq!(w.events(), vec![SupervisorEvent::Recording { encoder: "h264".into() }]);
    }

    #[test]
    fn a_clip_with_lost_sound_restarts_the_recorder() {
        let w = World::new();
        w.lost_audio.lock().unwrap().push("/clips/a.mp4".into());
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert!(s.handle(Input::Save));
        backend(&mut s, saved("/clips/a.mp4"));
        assert_eq!(w.processed.lock().unwrap().len(), 1, "the clip is still kept");
        assert_eq!(w.error_codes(), vec!["audio_lost".to_string()]);
        assert_eq!((w.stops(), w.starts()), (1, 2), "a fresh recorder");
        assert!(s.is_recording());
    }

    #[test]
    fn a_clip_with_sound_changes_nothing() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert!(s.handle(Input::Save));
        backend(&mut s, saved("/clips/a.mp4"));
        assert!(w.error_codes().is_empty());
        assert_eq!((w.stops(), w.starts()), (0, 1));
    }

    #[test]
    fn lost_sound_during_a_full_recording_restarts_once_it_ends() {
        let w = World::new();
        w.lost_audio.lock().unwrap().push("/clips/a.mp4".into());
        let mut s = recording(&w);
        let starts = w.starts();
        assert!(s.handle(Input::Save));
        backend(&mut s, saved("/clips/a.mp4"));
        assert_eq!(w.error_codes(), vec!["audio_lost".to_string()]);
        assert_eq!(w.stops(), 0, "the full recording keeps running");
        s.handle(Input::ToggleFullRecording);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        assert_eq!(w.processed.lock().unwrap().len(), 2);
        assert_eq!((w.stops(), w.starts()), (1, starts + 1), "restarted after the recording was saved");
        assert_eq!(w.error_codes().len(), 1, "told once");
    }

    #[test]
    fn a_full_recording_with_lost_sound_restarts_the_recorder() {
        let w = World::new();
        w.lost_audio.lock().unwrap().push("/clips/Recordings/Video_1.mp4".into());
        let mut s = recording(&w);
        let starts = w.starts();
        s.handle(Input::ToggleFullRecording);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        assert_eq!(w.error_codes(), vec!["audio_lost".to_string()]);
        assert_eq!((w.stops(), w.starts()), (1, starts + 1));
    }

    #[test]
    fn double_save_gives_busy_until_the_first_one_lands() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert!(s.handle(Input::Save));
        assert!(s.handle(Input::Save));
        assert_eq!(w.saves(), 1, "the second save must not reach the backend");
        assert_eq!(w.events(), vec![SupervisorEvent::SaveBusy]);

        backend(&mut s, saved("/clips/a.mp4"));
        assert_eq!(w.processed.lock().unwrap().len(), 1);
        assert!(matches!(w.events().last(), Some(SupervisorEvent::ClipSaved(v)) if v.clip.path == PathBuf::from("/clips/a.mp4")));

        assert!(s.handle(Input::Save));
        assert_eq!(w.saves(), 2, "saving works again after the first save landed");
    }

    #[test]
    fn a_failed_save_unblocks_saving() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        s.handle(Input::Save);
        backend(&mut s, RecorderEvent::Error { code: "save_failed".into(), message: "mux failed".into() });
        assert_eq!(w.error_codes(), ["save_failed"]);
        s.handle(Input::Save);
        assert_eq!(w.saves(), 2);
    }

    #[test]
    fn a_save_that_never_lands_times_out() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        s.handle(Input::Save);
        w.clock.advance(SAVE_TIMEOUT);
        s.handle(Input::Tick);
        s.handle(Input::Save);
        assert_eq!(w.saves(), 2);
        assert_eq!(w.error_codes(), ["save_failed"]);
    }

    #[test]
    fn backend_busy_is_reported_as_busy() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        backend(&mut s, RecorderEvent::Busy);
        assert_eq!(w.events(), vec![SupervisorEvent::SaveBusy]);
    }

    #[test]
    fn save_while_not_recording_is_an_error_not_a_backend_call() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::WhileGameRunning);
        s.begin();
        s.handle(Input::Save);
        assert_eq!(w.saves(), 0);
        assert_eq!(w.error_codes(), ["not_recording"]);
        match &w.events()[0] {
            SupervisorEvent::Error { message, .. } => assert!(!message.contains("not_recording"), "{message}"),
            e => panic!("{e:?}"),
        }
    }

    #[test]
    fn game_is_captured_when_the_save_is_requested() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        *w.game.lock().unwrap() = game("Active Matter");
        s.handle(Input::Save);
        // The game closes before the file is muxed.
        *w.game.lock().unwrap() = Detected::default();
        backend(&mut s, saved("/clips/a.mp4"));
        let processed = w.processed.lock().unwrap();
        assert_eq!(processed[0].game.game_name.as_deref(), Some("Active Matter"));
        assert!(processed[0].has_mic);
        assert_eq!(processed[0].duration_ms, Some(30_000));
    }

    #[test]
    fn save_passes_the_request_time() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        let before = Instant::now();
        s.handle(Input::Save);
        let after = Instant::now();
        backend(&mut s, saved("/clips/a.mp4"));
        let inputs = w.processed.lock().unwrap()[0].inputs;
        assert!(matches!(inputs, InputWindow::EndsAt(t) if t >= before && t <= after), "{inputs:?}");
    }

    #[test]
    fn full_recording_holds_inputs() {
        let w = World::new();
        let before = Instant::now();
        let mut s = recording(&w);
        assert_eq!(*w.holds.lock().unwrap(), vec![true]);
        s.handle(Input::ToggleFullRecording);
        backend(&mut s, recording_saved("/clips/Recordings/Video_1.mp4"));
        let inputs = w.processed.lock().unwrap()[0].inputs;
        assert!(matches!(inputs, InputWindow::StartsAt(t) if t >= before), "{inputs:?}");
        assert_eq!(*w.holds.lock().unwrap(), vec![true, false]);
    }

    #[test]
    fn a_failing_pipeline_reports_save_failed() {
        let w = World::new();
        let mut deps = w.deps();
        deps.process_clip = Box::new(|_| Err(AppError::ToolsMissing));
        let mut s = Supervisor::new(Box::new(FakeBackend(w.calls.clone())), cfg(), RecordingMode::Always, deps);
        s.begin();
        s.handle(Input::Save);
        backend(&mut s, saved("/clips/a.mp4"));
        assert_eq!(w.error_codes(), ["save_failed"]);
        s.handle(Input::Save);
        assert_eq!(w.saves(), 2);
    }

    #[test]
    fn unexpected_exits_restart_three_times_with_backoff_then_report_a_crash() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert_eq!(w.starts(), 1);
        for (i, delay) in RESTART_BACKOFF.iter().enumerate() {
            backend(&mut s, RecorderEvent::Exited { code: Some(1) });
            assert!(!s.is_recording());
            assert_eq!(s.next_deadline(), Some(w.clock.now() + *delay), "restart {}", i + 1);
            w.clock.advance(*delay - Duration::from_millis(1));
            s.handle(Input::Tick);
            assert_eq!(w.starts(), i + 1, "no restart before the backoff is over");
            w.clock.advance(Duration::from_millis(1));
            s.handle(Input::Tick);
            assert_eq!(w.starts(), i + 2, "restart {} after {delay:?}", i + 1);
            assert_eq!(w.error_codes(), vec!["recording_stopped"; i + 1], "one notice per restart");
        }
        backend(&mut s, RecorderEvent::Exited { code: Some(1) });
        let mut expected = vec!["recording_stopped"; 3];
        expected.push("recorder_crashed");
        assert_eq!(w.error_codes(), expected);
        match &w.events()[0] {
            SupervisorEvent::Error { message, .. } => assert_eq!(message, "Recording stopped — restarting…"),
            e => panic!("{e:?}"),
        }
        assert_eq!(s.next_deadline(), None);
        w.clock.advance(Duration::from_secs(60));
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 4, "gave up after 3 restarts");
    }

    #[test]
    fn a_long_run_earns_a_fresh_set_of_restarts() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        for delay in RESTART_BACKOFF {
            w.clock.advance(STABLE_RUN);
            backend(&mut s, RecorderEvent::Exited { code: Some(1) });
            w.clock.advance(delay);
            s.handle(Input::Tick);
        }
        w.clock.advance(STABLE_RUN);
        backend(&mut s, RecorderEvent::Exited { code: Some(1) });
        assert_eq!(s.next_deadline(), Some(w.clock.now() + RESTART_BACKOFF[0]));
        assert_eq!(w.error_codes(), vec!["recording_stopped"; 4], "never gave up");
    }

    #[test]
    fn a_start_failure_event_counts_as_a_crash() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        backend(&mut s, RecorderEvent::Error { code: "start_failed".into(), message: "x".into() });
        assert_eq!(w.stops(), 1, "the half-started helper is stopped");
        assert_eq!(w.error_codes(), ["start_failed"], "one message");
        w.clock.advance(RESTART_BACKOFF[0]);
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 2);
    }

    #[test]
    fn helper_recording_stopped_then_exit_gives_exactly_one_notice() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        // klipt-recorder reports the stop itself, then exits with code 2.
        backend(&mut s, RecorderEvent::Error { code: "recording_stopped".into(), message: "encoder error".into() });
        backend(&mut s, RecorderEvent::Exited { code: Some(2) });
        assert_eq!(w.error_codes(), ["recording_stopped"]);
        assert_eq!(s.next_deadline(), Some(w.clock.now() + RESTART_BACKOFF[0]));
    }

    #[test]
    fn a_start_error_is_shown_and_retried() {
        let w = World::new();
        w.calls.lock().unwrap().start_error = Some(|| AppError::RecorderFailed("spawn failed".into()));
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert_eq!(w.error_codes(), ["recorder_failed"], "one message, not cause + \"restarting\"");
        match &w.events()[0] {
            SupervisorEvent::Error { message, .. } => {
                let cause = AppError::RecorderFailed(String::new()).user_message();
                assert_eq!(message, &format!("{cause} Retrying…"));
            }
            e => panic!("{e:?}"),
        }
        w.clock.advance(RESTART_BACKOFF[0]);
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 2);
    }

    #[test]
    fn a_missing_recorder_is_reported_once_without_retries() {
        let w = World::new();
        w.calls.lock().unwrap().start_error = Some(|| AppError::RecorderMissing("gpu-screen-recorder".into()));
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert_eq!(w.error_codes(), ["recorder_missing"]);
        match &w.events()[0] {
            SupervisorEvent::Error { message, .. } => {
                assert_eq!(message, &AppError::RecorderMissing(String::new()).user_message());
                assert!(!message.contains("gpu-screen-recorder"), "no raw detail: {message}");
            }
            e => panic!("{e:?}"),
        }
        assert_eq!(s.next_deadline(), None);
        w.clock.advance(Duration::from_secs(60));
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 1, "no retries");
        assert_eq!(w.error_codes(), ["recorder_missing"]);
    }

    #[test]
    fn start_errors_that_exhaust_the_retries_end_in_one_crash_message() {
        let w = World::new();
        w.calls.lock().unwrap().start_error = Some(|| AppError::RecorderFailed("spawn failed".into()));
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        for delay in RESTART_BACKOFF {
            w.clock.advance(delay);
            s.handle(Input::Tick);
        }
        let codes = w.error_codes();
        assert_eq!(codes.len(), RESTART_BACKOFF.len() + 1, "{codes:?}");
        assert_eq!(codes.last().map(String::as_str), Some("recorder_crashed"));
        assert_eq!(s.next_deadline(), None);
    }

    #[test]
    fn a_missing_recorder_is_not_reported_again_at_every_game_start() {
        let w = World::new();
        w.calls.lock().unwrap().start_error = Some(|| AppError::RecorderMissing("gpu-screen-recorder".into()));
        let mut s = w.supervisor(RecordingMode::WhileGameRunning);
        s.begin();
        for running in [true, false, true, false, true] {
            *w.game_running.lock().unwrap() = running;
            w.clock.advance(GAME_POLL_INTERVAL);
            s.handle(Input::Tick);
        }
        assert_eq!(w.starts(), 3, "each game start still tries (the program may be installed by now)");
        assert_eq!(w.error_codes(), ["recorder_missing"]);

        // New settings are a fresh attempt the user asked for: say it again if it still fails.
        s.handle(Input::Configure(cfg(), RecordingMode::WhileGameRunning));
        assert_eq!(w.error_codes(), ["recorder_missing", "recorder_missing"]);
    }

    #[test]
    fn events_from_an_older_run_are_ignored() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        let old = s.generation();
        s.handle(Input::Configure(cfg(), RecordingMode::Always));
        assert_eq!((w.stops(), w.starts()), (1, 2));
        assert!(s.handle(Input::Backend { generation: old, event: RecorderEvent::Exited { code: Some(0) } }));
        assert!(s.is_recording());
        assert_eq!(s.next_deadline(), None);
    }

    #[test]
    fn exit_after_a_requested_stop_is_not_a_crash() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::WhileGameRunning);
        *w.game_running.lock().unwrap() = true;
        s.begin();
        *w.game_running.lock().unwrap() = false;
        w.clock.advance(GAME_POLL_INTERVAL);
        s.handle(Input::Tick);
        backend(&mut s, RecorderEvent::Exited { code: Some(0) });
        w.clock.advance(Duration::from_secs(30));
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 1);
        assert!(w.error_codes().is_empty());
    }

    #[test]
    fn while_game_running_follows_the_detector() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::WhileGameRunning);
        s.begin();
        assert_eq!(w.starts(), 0, "no game, no recording");
        assert_eq!(s.next_deadline(), Some(GAME_POLL_INTERVAL));

        *w.game_running.lock().unwrap() = true;
        w.clock.advance(GAME_POLL_INTERVAL);
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 1, "starts when the game appears");
        assert!(s.is_recording());

        w.clock.advance(GAME_POLL_INTERVAL);
        s.handle(Input::Tick);
        assert_eq!((w.starts(), w.stops()), (1, 0), "keeps recording while the game runs");

        *w.game_running.lock().unwrap() = false;
        w.clock.advance(GAME_POLL_INTERVAL);
        s.handle(Input::Tick);
        assert_eq!(w.stops(), 1, "stops when the game is gone");
        assert!(!s.is_recording());

        *w.game_running.lock().unwrap() = true;
        w.clock.advance(GAME_POLL_INTERVAL);
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 2, "starts again for the next game");
    }

    #[test]
    fn always_mode_does_not_poll_for_games() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert_eq!(s.next_deadline(), None);
    }

    #[test]
    fn pause_stops_without_a_crash_and_resume_starts_again() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert!(s.handle(Input::Pause));
        assert_eq!(w.stops(), 1);
        assert!(!s.is_recording());
        assert!(s.is_paused());
        // The stopped helper's exit isn't a crash, and nothing restarts while paused.
        backend(&mut s, RecorderEvent::Exited { code: Some(0) });
        assert_eq!(s.next_deadline(), None);
        w.clock.advance(Duration::from_secs(60));
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 1);
        assert!(w.error_codes().is_empty());
        // Saving while paused tells the user instead of calling the backend.
        s.handle(Input::Save);
        assert_eq!(w.saves(), 0);
        assert_eq!(w.error_codes(), ["recording_paused"]);
        // New settings while paused are kept for later, without starting.
        s.handle(Input::Configure(cfg(), RecordingMode::Always));
        assert_eq!(w.starts(), 1);
        assert!(s.handle(Input::Resume));
        assert_eq!(w.starts(), 2);
        assert!(s.is_recording() && !s.is_paused());
    }

    #[test]
    fn pause_during_a_pending_restart_cancels_it_and_resume_resets_the_backoff() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        backend(&mut s, RecorderEvent::Exited { code: Some(1) });
        s.handle(Input::Pause);
        assert_eq!(s.next_deadline(), None);
        w.clock.advance(RESTART_BACKOFF[0]);
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 1);
        s.handle(Input::Resume);
        assert_eq!(w.starts(), 2);
        backend(&mut s, RecorderEvent::Exited { code: Some(1) });
        assert_eq!(s.next_deadline(), Some(w.clock.now() + RESTART_BACKOFF[0]), "fresh restarts after resume");
    }

    #[test]
    fn pause_in_game_mode_stops_polling_until_resumed() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::WhileGameRunning);
        *w.game_running.lock().unwrap() = true;
        s.begin();
        assert_eq!(w.starts(), 1);
        s.handle(Input::Pause);
        assert_eq!(s.next_deadline(), None);
        w.clock.advance(GAME_POLL_INTERVAL);
        s.handle(Input::Tick);
        assert_eq!(w.starts(), 1);
        s.handle(Input::Resume);
        assert_eq!(w.starts(), 2, "the game still runs, so it records again");
        assert_eq!(s.next_deadline(), Some(w.clock.now() + GAME_POLL_INTERVAL));
    }

    #[test]
    fn shutdown_stops_the_backend() {
        let w = World::new();
        let mut s = w.supervisor(RecordingMode::Always);
        s.begin();
        assert!(!s.handle(Input::Shutdown));
        assert_eq!(w.stops(), 1);
    }

    #[test]
    fn handle_thread_forwards_backend_events_and_saves() {
        let w = World::new();
        let (tx, rx) = mpsc::channel();
        let mut deps = w.deps();
        deps.clock = Box::new(SystemClock::new());
        deps.sink = Box::new(move |e| {
            let _ = tx.send(e);
        });
        let handle = SupervisorHandle::spawn(
            Box::new(FakeBackend(w.calls.clone())),
            cfg(),
            RecordingMode::Always,
            deps,
        );
        handle.save();
        // The save reached the backend once the backend has a subscriber and a save call.
        let deadline = Instant::now() + Duration::from_secs(5);
        while w.saves() == 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let helper = w.calls.lock().unwrap().events.clone().expect("subscribed before start");
        helper.send(saved("/clips/a.mp4")).unwrap();
        let event = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(event, SupervisorEvent::ClipSaved(_)), "{event:?}");
        handle.shutdown();
        handle.shutdown();
        assert_eq!(w.stops(), 1);
    }

    #[test]
    fn handle_lists_through_the_backend_and_configure_restarts() {
        let w = World::new();
        let mut deps = w.deps();
        deps.clock = Box::new(SystemClock::new());
        let handle =
            SupervisorHandle::spawn(Box::new(FakeBackend(w.calls.clone())), cfg(), RecordingMode::Always, deps);
        let timeout = Duration::from_secs(5);
        assert_eq!(handle.list_displays(timeout).unwrap()[0].id, "d1");
        assert_eq!(handle.list_audio_devices(timeout).unwrap()[0].id, "m1");
        assert_eq!(w.starts(), 1);
        handle.configure(RecordConfig { fps: 30, ..cfg() }, RecordingMode::Always);
        // Listing after `configure` is answered after it was handled: inputs are in order.
        handle.list_displays(timeout).unwrap();
        assert_eq!((w.stops(), w.starts()), (1, 2), "stopped and started again with the new settings");
        handle.shutdown();
        assert!(handle.list_displays(timeout).is_err(), "a stopped supervisor answers with an error");
    }
}
