//! Reads what a program Klipt started prints (the recorder, ffmpeg).
//!
//! Such text isn't always valid UTF-8: file names, window titles and driver messages come as the
//! system has them. `BufRead::lines` gives an error for such a line, and a reader that stops there
//! closes the pipe, which ends a recording: gpu-screen-recorder is killed (SIGPIPE) the next time
//! it prints something. Here bad bytes become `�` and the reading goes on to the end.

use std::io::{BufRead, BufReader, Read};

/// The lines of `pipe` until it closes, without their line endings.
pub fn lines(pipe: impl Read) -> impl Iterator<Item = String> {
    let mut pipe = BufReader::new(pipe);
    let mut line = Vec::new();
    std::iter::from_fn(move || {
        line.clear();
        // An error here is the pipe breaking (reads that were only interrupted are retried).
        if pipe.read_until(b'\n', &mut line).ok()? == 0 {
            return None;
        }
        let text = line.strip_suffix(b"\n").unwrap_or(&line);
        Some(String::from_utf8_lossy(text.strip_suffix(b"\r").unwrap_or(text)).into_owned())
    })
}

/// Everything `pipe` says until it closes (what came before an error, if reading it fails).
pub fn read_all(mut pipe: impl Read) -> String {
    let mut bytes = Vec::new();
    let _ = pipe.read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_go_on_after_text_that_is_not_utf8() {
        let printed = b"first\r\nbad \xff\xfe name\n\nlast without an end";
        assert_eq!(lines(&printed[..]).collect::<Vec<_>>(), ["first", "bad \u{fffd}\u{fffd} name", "", "last without an end"]);
        assert_eq!(lines(&b""[..]).count(), 0);
    }

    #[test]
    fn everything_is_read_even_when_some_is_not_utf8() {
        assert_eq!(read_all(&b"can't open \xe9t\xe9.mp4\nfailed"[..]), "can't open \u{fffd}t\u{fffd}.mp4\nfailed");
    }
}
