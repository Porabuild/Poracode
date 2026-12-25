//! `logs` tail for `poracode-cli`.
//!
//! `poracode-hostd` appends its line-oriented diagnostics to
//! `<root>/logs/server.log`. The command reads only that local file: it never
//! starts or contacts an owner, so it is safe on a stopped profile.

use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::args::LogsOptions;
use crate::status::default_host_root;

/// Host log path relative to the owned root.
pub const HOST_LOG_RELATIVE_PATH: &str = "logs/server.log";
/// Where hosts before the rotated log wrote.
const PREVIOUS_LOG_RELATIVE_PATH: &str = "logs/host.log";
const FOLLOW_INTERVAL: Duration = Duration::from_millis(250);
/// Most bytes read per follow step; also the longest line it prints.
const FOLLOW_CHUNK_BYTES: u64 = 64 * 1024;
/// Bytes read per backward seek while locating the start of the tail.
const TAIL_CHUNK_BYTES: u64 = 16 * 1024;

/// The host log for `root`: the older file only while it is all there is.
pub fn host_log_path(root: &Path) -> PathBuf {
    let current = root.join(HOST_LOG_RELATIVE_PATH);
    let previous = root.join(PREVIOUS_LOG_RELATIVE_PATH);
    if !current.exists() && previous.exists() {
        previous
    } else {
        current
    }
}

/// Read the last `count` complete lines of `path`.
///
/// Reads backwards from the end so a large log does not have to be loaded in
/// full. A leading partial line is dropped whenever the window starts inside
/// the file.
pub fn tail_lines(path: &Path, count: usize) -> std::io::Result<Vec<String>> {
    if count == 0 {
        return Ok(Vec::new());
    }
    let mut file = File::open(path)?;
    let length = file.metadata()?.len();
    let mut position = length;
    let mut newlines = 0usize;
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    while position > 0 && newlines <= count {
        let size = TAIL_CHUNK_BYTES.min(position);
        position -= size;
        file.seek(SeekFrom::Start(position))?;
        let mut chunk = vec![0u8; size as usize];
        file.read_exact(&mut chunk)?;
        newlines += chunk.iter().filter(|byte| **byte == b'\n').count();
        chunks.push(chunk);
    }
    let mut bytes = Vec::new();
    for chunk in chunks.iter().rev() {
        bytes.extend_from_slice(chunk);
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    if position > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    let start = lines.len().saturating_sub(count);
    Ok(lines[start..]
        .iter()
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_owned())
        .collect())
}

/// One output line: the log's own text, or a note about reading it.
fn emit(out: &mut impl Write, json: bool, kind: &str, text: &str) -> std::io::Result<()> {
    if json {
        let record = serde_json::json!({
            "formatVersion": 1,
            "view": "local-log",
            "kind": kind,
            "text": text,
        });
        writeln!(out, "{record}")?;
    } else if kind == "notice" {
        writeln!(out, "[logs] {text}")?;
    } else {
        writeln!(out, "{text}")?;
    }
    out.flush()
}

/// Reads complete lines appended to a log, across rotation and truncation.
struct Follow {
    path: PathBuf,
    identity: Option<same_file::Handle>,
    offset: u64,
}

impl Follow {
    /// Start after the last complete line currently in `path`.
    fn at_end(path: &Path) -> Self {
        let identity = same_file::Handle::from_path(path).ok();
        let offset = File::open(path)
            .and_then(|mut file| {
                let length = file.metadata()?.len();
                let start = length.saturating_sub(FOLLOW_CHUNK_BYTES);
                file.seek(SeekFrom::Start(start))?;
                let mut tail = Vec::new();
                file.take(length - start).read_to_end(&mut tail)?;
                Ok(tail
                    .iter()
                    .rposition(|byte| *byte == b'\n')
                    .map_or(length, |end| start + end as u64 + 1))
            })
            .unwrap_or(0);
        Follow {
            path: path.to_owned(),
            identity,
            offset,
        }
    }

    /// Lines completed since the last call, and whether the file was replaced.
    fn poll(&mut self) -> std::io::Result<(bool, Vec<String>)> {
        let identity = match same_file::Handle::from_path(&self.path) {
            Ok(identity) => identity,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok((false, Vec::new())),
            Err(error) => return Err(error),
        };
        let mut file = File::open(&self.path)?;
        let length = file.metadata()?.len();
        let replaced = self.identity.as_ref() != Some(&identity) || length < self.offset;
        if replaced {
            self.identity = Some(identity);
            self.offset = 0;
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut chunk = Vec::new();
        file.take(FOLLOW_CHUNK_BYTES).read_to_end(&mut chunk)?;
        let complete = match chunk.iter().rposition(|byte| *byte == b'\n') {
            Some(end) => end + 1,
            // A line longer than a whole chunk is passed on in pieces.
            None if chunk.len() as u64 == FOLLOW_CHUNK_BYTES => chunk.len(),
            None => 0,
        };
        self.offset += complete as u64;
        let lines = String::from_utf8_lossy(&chunk[..complete])
            .lines()
            .map(str::to_owned)
            .collect();
        Ok((replaced, lines))
    }
}

/// Run `logs` and print the tail.
pub fn run(options: &LogsOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let path = options
        .log_file
        .clone()
        .unwrap_or_else(|| host_log_path(&root));
    if std::fs::symlink_metadata(&path).is_ok_and(|metadata| !metadata.is_file()) {
        eprintln!("poracode-cli: the log must be a regular file, not a link or directory");
        return 1;
    }
    // Taken before the tail so nothing written in between is missed.
    let mut follow = options.follow.then(|| Follow::at_end(&path));
    let mut out = std::io::stdout().lock();
    match tail_lines(&path, options.lines) {
        Ok(lines) => {
            for line in lines {
                if emit(&mut out, options.json, "line", &line).is_err() {
                    return 1;
                }
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if follow.is_none() {
                eprintln!(
                    "poracode-cli: no host log at {}; start the host with `poracode-cli serve` or pass --root",
                    path.display()
                );
                return 1;
            }
            let waiting = "Waiting for the local log file. No server was started.";
            if emit(&mut out, options.json, "notice", waiting).is_err() {
                return 1;
            }
        }
        Err(error) => {
            eprintln!("poracode-cli: could not read {}: {error}", path.display());
            return 1;
        }
    }
    while let Some(follow) = follow.as_mut() {
        std::thread::sleep(FOLLOW_INTERVAL);
        let (replaced, lines) = match follow.poll() {
            Ok(step) => step,
            Err(error) => {
                eprintln!("poracode-cli: could not read {}: {error}", path.display());
                return 1;
            }
        };
        let notice =
            replaced.then_some(("notice", "Log replaced or truncated; reading the new file."));
        let lines = lines.iter().map(|line| ("line", line.as_str()));
        for (kind, text) in notice.into_iter().chain(lines) {
            if emit(&mut out, options.json, kind, text).is_err() {
                return 1;
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    fn write_log(root: &Path, text: &str) -> PathBuf {
        let path = host_log_path(root);
        std::fs::create_dir_all(path.parent().expect("log parent")).expect("create log dir");
        std::fs::write(&path, text).expect("write log fixture");
        path
    }

    #[test]
    fn tail_returns_the_requested_number_of_trailing_lines() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_log(dir.path(), "one\ntwo\nthree\nfour\n");
        assert_eq!(
            tail_lines(&path, 2).expect("tail"),
            vec!["three".to_owned(), "four".to_owned()]
        );
        assert_eq!(tail_lines(&path, 1).expect("tail"), vec!["four".to_owned()]);
        assert_eq!(
            tail_lines(&path, 10).expect("tail"),
            vec![
                "one".to_owned(),
                "two".to_owned(),
                "three".to_owned(),
                "four".to_owned(),
            ]
        );
    }

    #[test]
    fn tail_handles_missing_trailing_newline_and_crlf() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_log(dir.path(), "one\r\ntwo\r\nthree");
        assert_eq!(
            tail_lines(&path, 2).expect("tail"),
            vec!["two".to_owned(), "three".to_owned()]
        );
    }

    #[test]
    fn tail_of_an_empty_log_is_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_log(dir.path(), "");
        assert!(tail_lines(&path, 100).expect("tail").is_empty());
        assert!(tail_lines(&path, 0).expect("tail").is_empty());
    }

    #[test]
    fn tail_spans_multiple_read_chunks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines: Vec<String> = (0..500)
            .map(|index| format!("line-{index:04}-{}", "x".repeat(64)))
            .collect();
        let path = write_log(dir.path(), &format!("{}\n", lines.join("\n")));
        let tail = tail_lines(&path, 10).expect("tail");
        assert_eq!(tail, lines[lines.len() - 10..]);
    }

    #[test]
    fn follow_reports_new_complete_lines_across_rotation() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write_log(dir.path(), "old\npart");
        let mut follow = Follow::at_end(&path);
        assert_eq!(follow.poll().expect("idle"), (false, Vec::new()));
        std::fs::write(&path, "old\npartial done\nnew").expect("append");
        assert_eq!(
            follow.poll().expect("appended"),
            (false, vec!["partial done".to_owned()])
        );
        std::fs::rename(&path, path.with_extension("log.1")).expect("rotate");
        assert_eq!(follow.poll().expect("between"), (false, Vec::new()));
        std::fs::write(&path, "fresh\n").expect("new file");
        assert_eq!(
            follow.poll().expect("rotated"),
            (true, vec!["fresh".to_owned()])
        );
    }

    #[test]
    fn missing_log_reports_not_found() {
        let dir = tempfile::tempdir().expect("tempdir");
        let error = tail_lines(&host_log_path(dir.path()), 100).expect_err("missing log");
        assert_eq!(error.kind(), ErrorKind::NotFound);
    }
}
