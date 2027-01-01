//! Bounded native helper handshakes and backend selection.

pub mod backend;
pub mod launch;

use std::io;
use std::path::Path;
use std::process::{Output, Stdio};
use std::time::Duration;

use tokio::io::AsyncReadExt;

pub const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

/// Bound both process lifetime and pipe drain, even if a descendant inherits stdout.
pub fn probe(path: &Path, max_bytes: u64) -> io::Result<Output> {
    if tokio::runtime::Handle::try_current().is_ok() {
        // Synchronous host callbacks can already be on a Tokio worker.
        return std::thread::scope(|scope| {
            std::thread::Builder::new()
                .spawn_scoped(scope, || run_hello(path, max_bytes, HELLO_TIMEOUT))?
                .join()
                .map_err(|_| io::Error::other("helper probe worker failed"))?
        });
    }
    run_hello(path, max_bytes, HELLO_TIMEOUT)
}

fn run_hello(path: &Path, max_bytes: u64, timeout: Duration) -> io::Result<Output> {
    run_probe(path, "--hello", max_bytes, timeout, false)
}

fn run_probe(
    path: &Path,
    flag: &str,
    max_bytes: u64,
    timeout: Duration,
    isolated: bool,
) -> io::Result<Output> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let mut command = tokio::process::Command::new(path);
        #[cfg(windows)]
        command.creation_flags(0x0000_0008); // DETACHED_PROCESS avoids allocating a hidden console per probe.
        if isolated {
            // A startup probe needs neither host tokens nor the user's provider environment.
            command.env_clear();
            for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
        }
        let mut child = command
            .arg(flag)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("helper stdout unavailable"))?;
        let exchange = async {
            let mut bytes = Vec::new();
            let (_, status) = tokio::try_join!(
                async {
                    stdout
                        .take(max_bytes.saturating_add(1))
                        .read_to_end(&mut bytes)
                        .await?;
                    if bytes.len() as u64 > max_bytes {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "exceeded the output limit",
                        ));
                    }
                    Ok(())
                },
                child.wait()
            )?;
            Ok(Output {
                status,
                stdout: bytes,
                stderr: Vec::new(),
            })
        };
        let result = tokio::time::timeout(timeout, exchange)
            .await
            .unwrap_or_else(|_| Err(io::Error::new(io::ErrorKind::TimedOut, "timed out")));
        if result.is_err() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        result
    })
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Hello<'a> {
    pub helper_version: &'a str,
    pub protocol_version: u32,
}

impl Hello<'_> {
    pub const fn supports_protocol(&self, version: u32) -> bool {
        self.protocol_version == version
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn probe_from_runtime_reports_missing_executable() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let result = probe(&dir.path().join("missing-helper"), 1024);
        assert!(matches!(result, Err(error) if error.kind() == io::ErrorKind::NotFound));
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn windows_probe_is_hidden_and_bounds_output_and_exit() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("helper.rs");
        let binary = dir.path().join("helper.exe");
        std::fs::write(
            &source,
            r#"
use std::io::Write;
#[link(name = "kernel32")]
extern "system" { fn GetConsoleWindow() -> isize; }
#[link(name = "user32")]
extern "system" { fn IsWindowVisible(hwnd: isize) -> i32; }
fn main() {
    if unsafe { IsWindowVisible(GetConsoleWindow()) } != 0 { std::process::exit(1); }
    match std::fs::read_to_string(std::env::current_exe().unwrap().with_extension("mode")).unwrap().as_str() {
        "overflow" => { let _ = std::io::stdout().write_all(&[0; 131072]); }
        "stall" => std::thread::sleep(std::time::Duration::from_secs(30)),
        _ => println!("ready"),
    }
}
"#,
        )?;
        assert!(
            std::process::Command::new("rustc")
                .arg("--edition=2021")
                .arg(&source)
                .arg("-o")
                .arg(&binary)
                .status()?
                .success()
        );
        let mode = binary.with_extension("mode");
        std::fs::write(&mode, "ok")?;
        assert_eq!(probe(&binary, 1024)?.stdout, b"ready\n");
        std::fs::write(&mode, "overflow")?;
        assert!(
            matches!(probe(&binary, 1024), Err(error) if error.kind() == io::ErrorKind::InvalidData)
        );
        std::fs::write(&mode, "stall")?;
        assert!(
            matches!(run_hello(&binary, 1024, Duration::from_millis(200)), Err(error) if error.kind() == io::ErrorKind::TimedOut)
        );
        Ok(())
    }

    #[test]
    fn protocol_compatibility_is_exact() {
        let hello = Hello {
            helper_version: "1.0.0",
            protocol_version: 2,
        };
        assert!(hello.supports_protocol(2));
        assert!(!hello.supports_protocol(1));
        assert!(!hello.supports_protocol(3));
    }
}

// A sibling probe can fork while we write and keep the script open until exec,
// even with close-on-exec. Linux rejects that script with ETXTBSY. Let only a
// separate shell open it for writing and wait for that shell to exit.
#[cfg(all(test, unix))]
fn write_test_script(path: &Path, script: &str, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    let status = std::process::Command::new("/bin/sh")
        .args(["-c", r#"printf '%s' "$1" > "$2""#, "write", script])
        .arg(path)
        .status()?;
    if !status.success() {
        return Err(io::Error::other(format!(
            "write {}: {status}",
            path.display()
        )));
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(all(test, unix))]
mod probe_tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn script(directory: &Path, body: &str) -> std::path::PathBuf {
        let path = directory.join("helper");
        write_test_script(&path, &format!("#!/bin/sh\n{body}\n"), 0o700).unwrap();
        path
    }

    #[test]
    fn hello_drains_output_and_rejects_oversized_output() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(dir.path(), "head -c 131072 /dev/zero");
        assert!(matches!(
            run_hello(&path, 64 * 1024, Duration::from_secs(5)),
            Err(error) if error.kind() == io::ErrorKind::InvalidData
        ));
        let valid = tempfile::tempdir().unwrap();
        let path = script(valid.path(), "printf 'hello\\n'");
        assert_eq!(
            run_hello(&path, 64 * 1024, Duration::from_secs(5))
                .unwrap()
                .stdout,
            b"hello\n"
        );
    }

    #[test]
    fn hello_timeout_includes_stdout_held_by_a_descendant() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(dir.path(), "sleep 1 & exit 0");
        assert!(matches!(
            run_hello(&path, 64 * 1024, Duration::from_millis(100)),
            Err(error) if error.kind() == io::ErrorKind::TimedOut
        ));
    }
}
