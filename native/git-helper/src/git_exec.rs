//! Bounded, timeout-enforced `git` subprocess execution with concurrency gating.

use std::io::Read;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_STDOUT_BYTES: usize = 50 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 1024 * 1024;
const READ_CHUNK_BYTES: usize = 16 * 1024;

/// Counting semaphore bounding the number of concurrent `git` child processes
/// spawned inside a single `statusBatch` request.
#[derive(Debug)]
pub struct SubprocessLimiter {
    state: Mutex<usize>,
    cond: Condvar,
    limit: usize,
}

/// RAII permit releasing one slot on drop.
pub struct Permit<'a> {
    limiter: &'a SubprocessLimiter,
}

impl SubprocessLimiter {
    /// Create a limiter allowing at least 1 and at most `limit` concurrent spawns.
    #[must_use]
    pub fn new(limit: usize) -> Self {
        Self {
            state: Mutex::new(0),
            cond: Condvar::new(),
            limit: limit.max(1),
        }
    }

    /// Acquire one subprocess slot, blocking the worker thread until available.
    pub fn acquire(&self) -> Permit<'_> {
        let mut active = match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        while *active >= self.limit {
            active = match self.cond.wait(active) {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
        *active += 1;
        Permit { limiter: self }
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut active = match self.limiter.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        *active = active.saturating_sub(1);
        self.limiter.cond.notify_one();
    }
}

/// Result of running a `git` command.
#[derive(Debug, Clone)]
pub struct GitOutput {
    /// Whether `git` exited with code `0`.
    pub ok: bool,
    /// Decoded UTF-8 stdout.
    pub stdout: String,
    /// Decoded UTF-8 stderr.
    pub stderr: String,
}

/// Take ownership of a bounded reader's bytes without a copy when they are
/// valid UTF-8 (virtually all Git output); only invalid bytes take the lossy
/// allocation path that the previous `Vec -> from_utf8_lossy -> owned String`
/// pipeline always paid twice.
fn into_string(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    }
}

/// Borrow valid UTF-8 lines; only invalid bytes take the lossy allocation.
fn line_text(line: &[u8]) -> std::borrow::Cow<'_, str> {
    match std::str::from_utf8(line) {
        Ok(text) => std::borrow::Cow::Borrowed(text),
        Err(_) => std::borrow::Cow::Owned(String::from_utf8_lossy(line).into_owned()),
    }
}

fn read_bounded<R: Read>(mut reader: R, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut chunk = [0u8; READ_CHUNK_BYTES];
    loop {
        let n = reader.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        if out.len() + n > max_bytes {
            return Err(format!("Git output exceeded the {max_bytes}-byte limit"));
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(out)
}

/// Split a byte stream into lines incrementally so `ls-files` consumers never
/// buffer the whole 50 MiB output before parsing it.
struct LineSplitter {
    pending: Vec<u8>,
    total: usize,
}

impl LineSplitter {
    fn new() -> Self {
        Self {
            pending: Vec::new(),
            total: 0,
        }
    }

    fn push(
        &mut self,
        chunk: &[u8],
        on_line: &mut impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        self.total += chunk.len();
        if self.total > MAX_STDOUT_BYTES {
            return Err(format!(
                "Git output exceeded the {MAX_STDOUT_BYTES}-byte limit"
            ));
        }
        let mut start = 0;
        for (index, byte) in chunk.iter().enumerate() {
            if *byte != b'\n' {
                continue;
            }
            if self.pending.is_empty() {
                on_line(&chunk[start..index])?;
            } else {
                self.pending.extend_from_slice(&chunk[start..index]);
                on_line(&self.pending)?;
                self.pending.clear();
            }
            start = index + 1;
        }
        if start < chunk.len() {
            self.pending.extend_from_slice(&chunk[start..]);
        }
        Ok(())
    }

    fn finish(
        &mut self,
        on_line: &mut impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        if self.pending.is_empty() {
            return Ok(());
        }
        on_line(&self.pending)?;
        self.pending.clear();
        Ok(())
    }
}

fn spawn_git(cwd: &str, args: &[&str]) -> Result<Child, String> {
    let mut cmd = Command::new("git");
    cmd.args(["-c", "core.quotepath=false"]);
    // A worktree's own prefix takes deep repositories past MAX_PATH. Git then
    // skips those folders and still reports success.
    #[cfg(windows)]
    cmd.args(["-c", "core.longpaths=true"]);
    cmd.args(args)
        .current_dir(cwd)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd.spawn().map_err(|e| e.to_string())
}

/// Wait on an uncontended Condvar for exponential backoff slices (1ms..8ms)
/// up to `timeout` so `child.kill()` requires no cross-thread `&mut Child`.
fn wait_for_child(child: &mut Child, timeout: Duration) -> Result<(ExitStatus, bool), String> {
    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut backoff_ms = 1u64;
    let sleep_pair = Arc::new((Mutex::new(()), Condvar::new()));

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    break child.wait().map_err(|e| e.to_string())?;
                }
                let remaining = deadline.saturating_duration_since(now);
                let wait_dur = Duration::from_millis(backoff_ms).min(remaining);
                if let Ok(guard) = sleep_pair.0.lock() {
                    let _ = sleep_pair.1.wait_timeout(guard, wait_dur);
                }
                backoff_ms = (backoff_ms * 2).min(8);
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    Ok((status, timed_out))
}

/// Execute `git -c core.quotepath=false <args...>` in `cwd` with `GIT_OPTIONAL_LOCKS=0`,
/// acquiring a slot from `limiter` and enforcing `timeout` via exponential backoff.
pub fn run_git_command(
    cwd: &str,
    args: &[&str],
    timeout: Duration,
    limiter: &SubprocessLimiter,
) -> Result<GitOutput, String> {
    let _permit = limiter.acquire();
    let mut child = spawn_git(cwd, args)?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let (exit_status, did_time_out, stdout_bytes, stderr_bytes) = thread::scope(|scope| {
        let stdout_handle = scope.spawn(move || {
            stdout_pipe.map_or_else(|| Ok(Vec::new()), |p| read_bounded(p, MAX_STDOUT_BYTES))
        });
        let stderr_handle = scope.spawn(move || {
            stderr_pipe.map_or_else(|| Ok(Vec::new()), |p| read_bounded(p, MAX_STDERR_BYTES))
        });

        let (status, timed_out) = wait_for_child(&mut child, timeout)?;
        let out_bytes = stdout_handle
            .join()
            .map_err(|_| "stdout reader thread panicked".to_owned())??;
        let err_bytes = stderr_handle
            .join()
            .map_err(|_| "stderr reader thread panicked".to_owned())??;
        Ok::<_, String>((status, timed_out, out_bytes, err_bytes))
    })?;

    if did_time_out {
        return Err(format!(
            "git {:?} timed out after {}ms",
            args.first().unwrap_or(&""),
            timeout.as_millis()
        ));
    }

    Ok(GitOutput {
        ok: exit_status.success(),
        stdout: into_string(stdout_bytes),
        stderr: into_string(stderr_bytes),
    })
}

/// Run `git` and stream decoded stdout lines to `on_line` without buffering the
/// whole output. Returns whether `git` exited successfully; stderr is drained
/// but discarded so a failing child can never block on a full pipe.
pub fn run_git_command_lines<F>(
    cwd: &str,
    args: &[&str],
    timeout: Duration,
    limiter: &SubprocessLimiter,
    mut on_line: F,
) -> Result<bool, String>
where
    F: FnMut(&str) -> Result<(), String> + Send,
{
    let _permit = limiter.acquire();
    let mut child = spawn_git(cwd, args)?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let (exit_status, did_time_out) = thread::scope(|scope| {
        let stderr_handle = scope.spawn(move || {
            stderr_pipe.map_or_else(|| Ok(Vec::new()), |p| read_bounded(p, MAX_STDERR_BYTES))
        });
        let stdout_handle = scope.spawn(move || -> Result<(), String> {
            let Some(pipe) = stdout_pipe else {
                return Ok(());
            };
            let mut reader = pipe;
            let mut splitter = LineSplitter::new();
            let mut chunk = [0u8; READ_CHUNK_BYTES];
            let mut emit = |line: &[u8]| on_line(line_text(line).as_ref());
            loop {
                let n = reader.read(&mut chunk).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                splitter.push(&chunk[..n], &mut emit)?;
            }
            splitter.finish(&mut emit)
        });

        let (status, timed_out) = wait_for_child(&mut child, timeout)?;
        stdout_handle
            .join()
            .map_err(|_| "stdout reader thread panicked".to_owned())??;
        let _stderr_bytes = stderr_handle
            .join()
            .map_err(|_| "stderr reader thread panicked".to_owned())??;
        Ok::<_, String>((status, timed_out))
    })?;

    if did_time_out {
        return Err(format!(
            "git {:?} timed out after {}ms",
            args.first().unwrap_or(&""),
            timeout.as_millis()
        ));
    }
    Ok(exit_status.success())
}

#[cfg(test)]
mod tests {
    use super::{LineSplitter, into_string};

    fn collect(chunks: &[&[u8]]) -> Result<Vec<String>, String> {
        let mut splitter = LineSplitter::new();
        let mut lines = Vec::new();
        for chunk in chunks {
            splitter.push(chunk, &mut |line| {
                let text = std::str::from_utf8(line)
                    .map_err(|error| error.to_string())?
                    .to_owned();
                lines.push(text);
                Ok(())
            })?;
        }
        splitter.finish(&mut |line| {
            let text = std::str::from_utf8(line)
                .map_err(|error| error.to_string())?
                .to_owned();
            lines.push(text);
            Ok(())
        })?;
        Ok(lines)
    }

    #[test]
    fn splits_lines_across_chunk_boundaries_without_buffering_the_stream() -> Result<(), String> {
        assert_eq!(
            collect(&[b"src/a.ts\nsrc/b", b".ts\nsrc/c.ts", b"\nsrc/last.ts",])?,
            ["src/a.ts", "src/b.ts", "src/c.ts", "src/last.ts"]
        );
        assert_eq!(collect(&[b"a\n\nb\n"])?, ["a", "", "b"]);
        assert_eq!(collect(&[b"a\nb"])?, ["a", "b"]);
        Ok(())
    }

    #[test]
    fn keeps_valid_utf8_in_the_streamed_bytes() -> Result<(), String> {
        assert_eq!(collect(&["src/café.ts\n".as_bytes()])?, ["src/café.ts"]);
        Ok(())
    }

    #[test]
    fn adopts_valid_utf8_without_copying_its_buffer() {
        let bytes = b"git output".to_vec();
        let original = bytes.as_ptr();
        let text = into_string(bytes);
        assert_eq!(text, "git output");
        assert_eq!(text.as_ptr(), original);
    }

    #[test]
    fn replaces_invalid_utf8_lossily() {
        let text = into_string(vec![b'o', b'k', b'\n', 0xff, b'!']);
        assert_eq!(text, "ok\n\u{fffd}!");
    }
}
