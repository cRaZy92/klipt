//! CI's smoke test of a built app (`.github/workflows/desktop-windows.yml`): started with
//! `KLIPT_SMOKE_TEST=<seconds>`, Klipt waits for the recorder to start, lets it record that long,
//! saves a clip like the shortcut does, checks the file is there, writes what happened as JSON to
//! `KLIPT_SMOKE_OUT` (when set) and quits: exit code 0 when a clip was saved, 1 when not.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Listener, Manager};

use crate::recorder::{events, SupervisorHandle};

pub const ENV: &str = "KLIPT_SMOKE_TEST";
pub const OUT_ENV: &str = "KLIPT_SMOKE_OUT";
/// How long the recorder may take to start (a runner without a GPU falls back to software).
const START_TIMEOUT: Duration = Duration::from_secs(120);
/// How long saving the clip may take.
const SAVE_TIMEOUT: Duration = Duration::from_secs(90);

enum Seen {
    Started(Value),
    Saved(Value),
    Error(Value),
    Busy,
}

/// Seconds to record, from `KLIPT_SMOKE_TEST`; None when it isn't a smoke test.
pub fn requested() -> Option<u64> {
    let value = std::env::var(ENV).ok()?;
    Some(value.trim().parse::<u64>().unwrap_or(5).clamp(1, 60))
}

/// Starts the smoke test when asked for; call once the recorder is managed.
pub fn start(app: &AppHandle) {
    let Some(seconds) = requested() else { return };
    let out = std::env::var_os(OUT_ENV).map(PathBuf::from);
    let (tx, rx) = mpsc::channel::<Seen>();
    for (name, wrap) in [
        (events::RECORDING_STARTED, Seen::Started as fn(Value) -> Seen),
        (events::CLIP_SAVED, Seen::Saved),
        (events::RECORDER_ERROR, Seen::Error),
        (events::SAVE_BUSY, |_| Seen::Busy),
    ] {
        let tx = tx.clone();
        app.listen(name, move |event| {
            let payload = serde_json::from_str(event.payload()).unwrap_or(Value::Null);
            let _ = tx.send(wrap(payload));
        });
    }
    crate::elog!("klipt: smoke test: recording {seconds} s, then saving a clip");
    let app = app.clone();
    std::thread::spawn(move || {
        let report = run(&app, &rx, seconds);
        let ok = report["ok"].as_bool().unwrap_or(false);
        crate::elog!("klipt: smoke test {}: {report}", if ok { "passed" } else { "FAILED" });
        if let Some(out) = out {
            if let Err(e) = write_report(&out, &report) {
                crate::elog!("klipt: smoke test: can't write {}: {e}", out.display());
            }
        }
        app.exit(if ok { 0 } else { 1 });
    });
}

fn write_report(out: &Path, report: &Value) -> std::io::Result<()> {
    if let Some(dir) = out.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(out, serde_json::to_vec_pretty(report)?)
}

/// Waits for the next event until `deadline`; errors along the way are kept (the recorder retries).
fn next(rx: &Receiver<Seen>, deadline: Instant, errors: &mut Vec<Value>) -> Option<Seen> {
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(Seen::Error(e)) => errors.push(e),
            Ok(seen) => return Some(seen),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => return None,
        }
    }
}

fn run(app: &AppHandle, rx: &Receiver<Seen>, seconds: u64) -> Value {
    let mut errors = Vec::new();
    let fail = |message: &str, errors: &[Value], encoder: &Value| json!({ "ok": false, "message": message, "encoder": encoder, "recorderErrors": errors });

    // The recorder may have started before the listeners did: then its encoder is already known.
    let mut encoder = crate::recorder::current_encoder().map(Value::from).unwrap_or(Value::Null);
    if encoder.is_null() {
        let deadline = Instant::now() + START_TIMEOUT;
        loop {
            match next(rx, deadline, &mut errors) {
                Some(Seen::Started(p)) => {
                    encoder = p.get("encoder").cloned().unwrap_or(Value::Null);
                    break;
                }
                Some(_) => continue,
                None => return fail("the recorder didn't start", &errors, &encoder),
            }
        }
    }

    std::thread::sleep(Duration::from_secs(seconds));
    app.state::<SupervisorHandle>().save();
    let deadline = Instant::now() + SAVE_TIMEOUT;
    let clip = loop {
        match next(rx, deadline, &mut errors) {
            Some(Seen::Saved(clip)) => break clip,
            Some(Seen::Busy) => {
                std::thread::sleep(Duration::from_secs(2));
                app.state::<SupervisorHandle>().save();
            }
            Some(_) => continue,
            None => return fail("no clip was saved", &errors, &encoder),
        }
    };

    let path = clip.get("path").and_then(Value::as_str).map(PathBuf::from);
    let size = path.as_deref().and_then(|p| std::fs::metadata(p).ok()).map(|m| m.len()).unwrap_or(0);
    let summary = json!({
        "path": path,
        "sizeBytes": size,
        "durationMs": clip.get("durationMs"),
        "width": clip.get("width"),
        "height": clip.get("height"),
    });
    if size == 0 {
        return json!({ "ok": false, "message": "the saved clip's file is missing or empty", "clip": summary, "encoder": encoder, "recorderErrors": errors });
    }
    json!({ "ok": true, "message": "a clip was recorded and saved", "clip": summary, "encoder": encoder, "recorderErrors": errors })
}
