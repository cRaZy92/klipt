//! HTTP clients shared between requests.
//!
//! A `reqwest::Client` holds its own TLS setup and open connections, so a new one per call means
//! loading the system's certificates and a new TCP and TLS handshake every time: a few round
//! trips before the request itself. Requests that follow each other (opening the Feed asks for
//! the clips, the games and what's new) share one instead.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime};

use reqwest::Client;

/// A client unused for this long is replaced by a fresh one. Its connections may be dead without
/// anyone having said so (the PC slept, or moved to another network), and a request sent into one
/// would hang until its timeout. By the wall clock: it goes on while the PC sleeps.
const REUSE_FOR: Duration = Duration::from_secs(30);

/// What sets one client apart from another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ClientOptions {
    pub connect_timeout: Duration,
    /// For the whole request, answer included; None: no limit.
    pub timeout: Option<Duration>,
    /// How long the server may go quiet; None: no limit.
    pub read_timeout: Option<Duration>,
    /// Sends the header that says which version of the server's API this app speaks.
    pub api: bool,
}

/// A client with these options: the one of the last request like it, or a new one.
pub fn client(options: ClientOptions) -> reqwest::Result<Client> {
    // Each test runs on its own async runtime, and a connection dies with the runtime it was
    // opened on. The app has a single one.
    if cfg!(test) {
        return build(options);
    }
    static CLIENTS: LazyLock<Mutex<Recent<ClientOptions, Client>>> = LazyLock::new(Mutex::default);
    let mut clients = CLIENTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clients.get(options, SystemTime::now(), || build(options))
}

fn build(options: ClientOptions) -> reqwest::Result<Client> {
    // rustls needs a crypto provider; `ring` avoids a C toolchain on Windows. Already installed
    // is fine.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut builder = Client::builder().connect_timeout(options.connect_timeout).pool_idle_timeout(REUSE_FOR);
    if let Some(timeout) = options.timeout {
        builder = builder.timeout(timeout);
    }
    if let Some(quiet) = options.read_timeout {
        builder = builder.read_timeout(quiet);
    }
    if options.api {
        // Tells the server this app knows the visibilities link/friends/public (older apps get
        // 'feed' instead, see the server's compat/legacyVisibility.ts).
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("x-klipt-api", reqwest::header::HeaderValue::from_static("2"));
        builder = builder.default_headers(headers);
    }
    builder.build()
}

/// Values handed out again while they keep being asked for within `REUSE_FOR`.
struct Recent<K, V> {
    entries: HashMap<K, (V, SystemTime)>,
}

impl<K, V> Default for Recent<K, V> {
    fn default() -> Self {
        Recent { entries: HashMap::new() }
    }
}

impl<K: Eq + Hash, V: Clone> Recent<K, V> {
    fn get<E>(&mut self, key: K, now: SystemTime, make: impl FnOnce() -> Result<V, E>) -> Result<V, E> {
        // A clock set back reads as "too old" too: a new value is always safe.
        self.entries.retain(|_, (_, used)| now.duration_since(*used).is_ok_and(|age| age < REUSE_FOR));
        let value = match self.entries.get(&key) {
            Some((value, _)) => value.clone(),
            None => make()?,
        };
        self.entries.insert(key, (value.clone(), now));
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000 + secs)
    }

    #[test]
    fn a_value_is_reused_while_it_is_in_use_and_replaced_after_a_pause() {
        let mut recent: Recent<&str, u32> = Recent::default();
        let mut made = 0;
        let mut get = |key, secs| {
            recent
                .get(key, at(secs), || {
                    made += 1;
                    Ok::<_, ()>(made)
                })
                .unwrap()
        };
        assert_eq!(get("a", 0), 1);
        assert_eq!(get("a", 20), 1);
        assert_eq!(get("a", 40), 1, "each use keeps it");
        assert_eq!(get("b", 41), 2, "another key has its own");
        assert_eq!(get("a", 80), 3, "too long unused (the PC may have slept)");
        assert_eq!(get("a", 10), 4, "the clock was set back");
    }

    #[test]
    fn a_failure_is_not_kept() {
        let mut recent: Recent<&str, u32> = Recent::default();
        assert_eq!(recent.get("a", at(0), || Err("no")), Err("no"));
        assert_eq!(recent.get("a", at(1), || Ok::<_, &str>(7)), Ok(7));
    }
}
