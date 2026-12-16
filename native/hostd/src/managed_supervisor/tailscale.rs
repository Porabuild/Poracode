//! Bounded, fixed-command Tailscale integration for the managed host.
//!
//! Callers choose an operation, never an executable or argv. This keeps the
//! host operation narrow while preserving Tailscale's stdout/stderr and exit
//! status for the remote-access UI.

use poracode_hostdb_writer::stdio::HostReply;
use serde_json::{Value, json};
use std::{
    io::Read,
    path::PathBuf,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const MAX_OUTPUT: usize = 1024 * 1024;
const STATUS_TIMEOUT: Duration = Duration::from_secs(5);
const SERVE_TIMEOUT: Duration = Duration::from_secs(15);
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(10);

/// Dispatch one of the fixed Tailscale operations on a bounded read worker.
pub fn dispatch(params: &Value) -> Result<HostReply, String> {
    let action = params["action"]
        .as_str()
        .ok_or("missing Tailscale action")?;
    let request = match action {
        "status" => Request::Cli(vec!["status".into(), "--json".into()], STATUS_TIMEOUT),
        "serveEnable" => {
            let port = params["port"]
                .as_u64()
                .filter(|port| (1..=65_535).contains(port))
                .ok_or("invalid Tailscale serve port")?;
            Request::Cli(
                vec![
                    "serve".into(),
                    "--bg".into(),
                    "--https=443".into(),
                    format!("http://127.0.0.1:{port}"),
                ],
                SERVE_TIMEOUT,
            )
        }
        "serveDisable" => Request::Cli(
            vec!["serve".into(), "--https=443".into(), "off".into()],
            SERVE_TIMEOUT,
        ),
        "launchGui" => gui_request()?,
        _ => return Err("unknown Tailscale action".into()),
    };
    Ok(HostReply::Read(Box::new(move || execute(request))))
}

enum Request {
    Cli(Vec<String>, Duration),
    OpenApp,
    DetachedGui(PathBuf),
}

fn gui_request() -> Result<Request, String> {
    match std::env::consts::OS {
        "macos" => Ok(Request::OpenApp),
        "windows" => {
            let root = std::env::var_os("ProgramFiles")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
            let path = root.join(r"Tailscale\tailscale-ipn.exe");
            Ok(Request::DetachedGui(path))
        }
        _ => Err("Tailscale GUI launch is unavailable on this platform.".into()),
    }
}

fn cli_path() -> PathBuf {
    #[cfg(windows)]
    let candidates = {
        let root = std::env::var_os("ProgramFiles")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
        vec![root.join(r"Tailscale\tailscale.exe")]
    };
    #[cfg(not(windows))]
    let candidates = [
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/usr/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ]
    .into_iter()
    .map(PathBuf::from)
    .collect::<Vec<_>>();
    candidates
        .into_iter()
        .find(|path| path.exists())
        .unwrap_or_else(|| PathBuf::from("tailscale"))
}

fn execute(request: Request) -> Result<Value, String> {
    match request {
        Request::Cli(args, timeout) => run_cli(args, timeout),
        Request::OpenApp => run_command("open", &["-a", "Tailscale"], LAUNCH_TIMEOUT),
        Request::DetachedGui(path) => {
            if !path.is_file() {
                return Ok(
                    json!({"stdout":"","stderr":"","code":null,"notFound":true,"spawnError":"Tailscale is not installed."}),
                );
            }
            match Command::new(path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(_) => Ok(json!({"stdout":"","stderr":"","code":0,"notFound":false})),
                Err(error) => Ok(
                    json!({"stdout":"","stderr":"","code":null,"notFound":false,"spawnError":error.to_string()}),
                ),
            }
        }
    }
}

fn run_cli(args: Vec<String>, timeout: Duration) -> Result<Value, String> {
    let command = cli_path();
    run_command_path(
        command,
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        timeout,
    )
}

fn run_command(command: &str, args: &[&str], timeout: Duration) -> Result<Value, String> {
    run_command_path(PathBuf::from(command), args, timeout)
}

fn run_command_path(command: PathBuf, args: &[&str], timeout: Duration) -> Result<Value, String> {
    let mut process = Command::new(&command);
    process
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        process.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x0800_0000);
    }
    let mut child = match process.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Ok(json!({
                "stdout":"", "stderr":"", "code":null,
                "notFound":error.kind() == std::io::ErrorKind::NotFound,
                "spawnError":error.to_string()
            }));
        }
    };
    let stdout = child.stdout.take().ok_or("Tailscale stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("Tailscale stderr unavailable")?;
    let stdout_reader = thread::spawn(move || read_bounded(stdout));
    let stderr_reader = thread::spawn(move || read_bounded(stderr));
    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break Some(status);
        }
        if started.elapsed() >= timeout {
            timed_out = true;
            terminate_process_tree(&mut child);
            break child.wait().ok();
        }
        thread::sleep(Duration::from_millis(10));
    };
    let (stdout, stdout_exceeded) = stdout_reader
        .join()
        .map_err(|_| "Tailscale stdout reader failed".to_owned())?
        .map_err(|error| error.to_string())?;
    let (stderr, stderr_exceeded) = stderr_reader
        .join()
        .map_err(|_| "Tailscale stderr reader failed".to_owned())?
        .map_err(|error| error.to_string())?;
    Ok(json!({
        "stdout":String::from_utf8_lossy(&stdout),
        "stderr":String::from_utf8_lossy(&stderr),
        "code":status.and_then(|status| status.code()),
        "notFound":false,
        "timedOut":timed_out,
        "outputExceeded":stdout_exceeded || stderr_exceeded
    }))
}

fn terminate_process_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    if let Ok(pid) = i32::try_from(child.id()) {
        // SAFETY: the command owns a dedicated process group created at spawn.
        let _ = unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let pid = child.id().to_string();
        if let Ok(mut killer) = Command::new(root.join(r"System32\taskkill.exe"))
            .args(["/PID", pid.as_str(), "/T", "/F"])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                match killer.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(10))
                    }
                    _ => {
                        let _ = killer.kill();
                        let _ = killer.wait();
                        break;
                    }
                }
            }
        }
    }
    let _ = child.kill();
}

fn read_bounded(mut reader: impl Read) -> std::io::Result<(Vec<u8>, bool)> {
    let mut output = Vec::with_capacity(8192);
    let mut buffer = [0u8; 8192];
    let mut exceeded = false;
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            return Ok((output, exceeded));
        }
        let keep = MAX_OUTPUT.saturating_sub(output.len()).min(count);
        output.extend_from_slice(&buffer[..keep]);
        exceeded |= keep < count;
        // Continue draining after the cap so a noisy child cannot deadlock.
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_rejects_arbitrary_actions_and_invalid_ports() {
        assert!(dispatch(&json!({"action":"arbitrary","command":"sh"})).is_err());
        assert!(dispatch(&json!({"action":"serveEnable","port":0})).is_err());
        assert!(dispatch(&json!({"action":"serveEnable","port":65536})).is_err());
    }

    #[test]
    fn dispatch_accepts_only_fixed_tailscale_operations() {
        assert!(matches!(
            dispatch(&json!({"action":"status"})),
            Ok(HostReply::Read(_))
        ));
        assert!(matches!(
            dispatch(&json!({"action":"serveDisable"})),
            Ok(HostReply::Read(_))
        ));
        assert!(matches!(
            dispatch(&json!({"action":"serveEnable","port":443})),
            Ok(HostReply::Read(_))
        ));
    }
}
