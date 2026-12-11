//! `logs` tail for `poracode-cli`.
//!
//! `poracode-hostd` appends its line-oriented diagnostics to
//! `<root>/logs/host.log`. The command reads only that local file: it never
//! starts or contacts an owner, so it is safe on a stopped profile.

use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::args::LogsOptions;
use crate::status::default_host_root;

/// Host log path relative to the owned root.
pub const HOST_LOG_RELATIVE_PATH: &str = "logs/host.log";
/// Bytes read per backward seek while locating the start of the tail.
const TAIL_CHUNK_BYTES: u64 = 16 * 1024;

/// The host log for `root`.
pub fn host_log_path(root: &Path) -> PathBuf {
    root.join(HOST_LOG_RELATIVE_PATH)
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

/// Run `logs` and print the tail.
pub fn run(options: &LogsOptions) -> i32 {
    let root = options.root.clone().unwrap_or_else(default_host_root);
    let path = host_log_path(&root);
    match tail_lines(&path, options.lines) {
        Ok(lines) => {
            for line in lines {
                println!("{line}");
            }
            0
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            eprintln!(
                "poracode-cli: no host log at {}; start the host with `poracode-cli serve` or pass --root",
                path.display()
            );
            1
        }
        Err(error) => {
            eprintln!("poracode-cli: could not read {}: {error}", path.display());
            1
        }
    }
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
    fn missing_log_reports_not_found() {
        let dir = tempfile::tempdir().expect("tempdir");
        let error = tail_lines(&host_log_path(dir.path()), 100).expect_err("missing log");
        assert_eq!(error.kind(), ErrorKind::NotFound);
    }
}
