//! Detached launch for user-owned device processes.
//!
//! The launcher watches the child while its caller is alive so startup exits
//! remain observable. If the caller closes its control pipe, the child is
//! intentionally detached and continues running (for example, an Android
//! emulator must outlive the preview and the host app).

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

const MAX_REQUEST_BYTES: usize = 1024 * 1024;
const MAX_ARGUMENTS: usize = 256;
const MAX_ARGUMENT_BYTES: usize = 32 * 1024;

struct LaunchRequest {
    command: String,
    args: Vec<String>,
}

fn parse_request(value: Value) -> Result<LaunchRequest, &'static str> {
    let object = value.as_object().ok_or("invalid device launch request")?;
    if object.len() != 3 || object.get("op").and_then(Value::as_str) != Some("launch") {
        return Err("invalid device launch request");
    }
    let command = object
        .get("command")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && !value.contains('\0'))
        .ok_or("invalid device launch command")?;
    if !std::path::Path::new(command).is_absolute() {
        return Err("device launch command must be an absolute path");
    }
    let values = object
        .get("args")
        .and_then(Value::as_array)
        .filter(|values| values.len() <= MAX_ARGUMENTS)
        .ok_or("invalid device launch arguments")?;
    let mut args = Vec::with_capacity(values.len());
    for value in values {
        let argument = value
            .as_str()
            .filter(|value| !value.contains('\0') && value.len() <= MAX_ARGUMENT_BYTES)
            .ok_or("invalid device launch argument")?;
        args.push(argument.to_owned());
    }
    Ok(LaunchRequest {
        command: command.to_owned(),
        args,
    })
}

fn launch(request: LaunchRequest) -> Result<Child, String> {
    let mut command = Command::new(request.command);
    command
        .args(request.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
        .spawn()
        .map_err(|_| "device process could not be launched".to_owned())
}

fn write_json(value: &Value) -> Result<(), String> {
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, value).map_err(|_| "device launcher output failed")?;
    stdout
        .write_all(b"\n")
        .and_then(|_| stdout.flush())
        .map_err(|_| "device launcher output failed".to_owned())
}

fn exit_reply(status: ExitStatus) -> Value {
    let code = status.code();
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    };
    #[cfg(not(unix))]
    let signal: Option<i32> = None;
    json!({"op":"exit", "code":code, "signal":signal})
}

/// Read one bounded launch request, then report its pid and eventual exit.
/// EOF on stdin relinquishes custody without signalling the launched process.
pub fn serve() -> Result<(), String> {
    let (request_tx, request_rx) = mpsc::channel();
    let (eof_tx, eof_rx) = mpsc::channel();
    let stdin = std::io::stdin();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdin.lock());
        let mut line = Vec::new();
        let result = reader
            .by_ref()
            .take((MAX_REQUEST_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)
            .map(|_| line);
        if request_tx.send(result).is_ok() {
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
            let _ = eof_tx.send(());
        }
    });
    let line = request_rx
        .recv()
        .map_err(|_| "device launch request could not be read".to_owned())?
        .map_err(|_| "device launch request could not be read".to_owned())?;
    if line.len() > MAX_REQUEST_BYTES || !line.ends_with(b"\n") {
        return Err("device launch request is too large or incomplete".to_owned());
    }
    let value: Value =
        serde_json::from_slice(&line).map_err(|_| "invalid device launch request".to_owned())?;
    let request = parse_request(value).map_err(str::to_owned)?;
    let mut child = launch(request)?;
    write_json(&json!({"op":"started", "pid":child.id()}))?;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let succeeded = status.success();
                write_json(&exit_reply(status))?;
                return if succeeded {
                    Ok(())
                } else {
                    Err("device process exited during startup".to_owned())
                };
            }
            Ok(None) => {}
            Err(_) => return Err("device process status could not be read".to_owned()),
        }
        if eof_rx.try_recv().is_ok() {
            // Dropping std::process::Child closes only our process handle;
            // it does not terminate the emulator.
            drop(child);
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn launch_request_requires_absolute_command_and_bounded_string_arguments() -> std::io::Result<()>
    {
        let absolute = std::env::current_exe()?.to_string_lossy().into_owned();
        assert!(
            parse_request(json!({
                "op": "launch",
                "command": "relative",
                "args": []
            }))
            .is_err()
        );
        assert!(
            parse_request(json!({
                "op": "launch",
                "command": absolute.as_str(),
                "args": [1]
            }))
            .is_err()
        );
        assert!(
            parse_request(json!({
                "op": "launch",
                "command": absolute.as_str(),
                "args": [],
                "cwd": "/tmp"
            }))
            .is_err()
        );
        assert!(
            parse_request(json!({
                "op": "launch",
                "command": absolute.as_str(),
                "args": []
            }))
            .is_ok()
        );
        Ok(())
    }
}
