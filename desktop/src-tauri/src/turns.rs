//! Background work that must not run twice at once, and is asked for more often than it's worth
//! running: sending the edits of uploaded clips.

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};

/// Runs work one at a time. Asking with [`Turns::soon`] while a run already waits for its turn
/// does nothing: that run starts later, so it sees everything there is now.
pub struct Turns {
    running: tokio::sync::Mutex<()>,
    waiting: AtomicBool,
}

impl Turns {
    pub const fn new() -> Turns {
        Turns { running: tokio::sync::Mutex::const_new(()), waiting: AtomicBool::new(false) }
    }

    /// Runs `work` once the run going on now is done, unless another run is already waiting.
    pub async fn soon(&self, work: impl Future<Output = ()>) {
        if self.waiting.swap(true, Ordering::SeqCst) {
            return;
        }
        let _turn = self.running.lock().await;
        // From here on `work` looks at what there is to do: whoever asks later needs another run.
        self.waiting.swap(false, Ordering::SeqCst);
        work.await;
    }

    /// Runs `work` once the run going on now is done, always.
    pub async fn now(&self, work: impl Future<Output = ()>) {
        let _turn = self.running.lock().await;
        work.await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::time::Duration;

    #[tokio::test]
    async fn asking_many_times_runs_once_more_not_many_times_and_never_two_at_once() {
        let turns = Turns::new();
        let (asked, seen, runs, at_once) = (AtomicUsize::new(0), AtomicUsize::new(0), AtomicUsize::new(0), AtomicUsize::new(0));
        let ask = || {
            asked.fetch_add(1, Ordering::SeqCst);
            turns.soon(async {
                assert_eq!(at_once.fetch_add(1, Ordering::SeqCst), 0, "two ran at once");
                // Looks at what there is to do, then takes a while to do it.
                seen.store(asked.load(Ordering::SeqCst), Ordering::SeqCst);
                runs.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(30)).await;
                at_once.fetch_sub(1, Ordering::SeqCst);
            })
        };
        let first = ask();
        let during = async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            tokio::join!(ask(), ask(), ask(), ask());
        };
        tokio::join!(first, during);
        assert_eq!(runs.load(Ordering::SeqCst), 2, "one run, and one for all who asked during it");
        assert_eq!(seen.load(Ordering::SeqCst), 5, "the last run saw everything asked for");

        ask().await;
        assert_eq!((runs.load(Ordering::SeqCst), seen.load(Ordering::SeqCst)), (3, 6), "asking later runs again");
    }
}
