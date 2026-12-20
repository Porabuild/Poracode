use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

use super::{Request, Response, Scheduler};

const SCRIPT: &str = include_str!("../windows_task.ps1");
const MAX_MESSAGE: u64 = 64 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

pub(super) struct Windows;

fn powershell_path() -> Result<PathBuf, String> {
    let mut buffer = vec![0u16; 32768];
    // SAFETY: the buffer is writable for the supplied number of UTF-16 units.
    let length = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length == 0 || length >= buffer.len() {
        return Err("Cannot locate Windows PowerShell.".into());
    }
    Ok(PathBuf::from(OsString::from_wide(&buffer[..length]))
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe"))
}

async fn exchange(script: &str, input: Vec<u8>) -> Result<Response, String> {
    if input.len() as u64 > MAX_MESSAGE {
        return Err("Windows scheduler request is too large.".into());
    }
    let encoded = STANDARD.encode(script);
    let command = format!(
        "[scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{encoded}'))).Invoke()"
    );
    let executable = powershell_path()?;
    // CreateProcessW limits the complete command line to 32767 UTF-16 units.
    if command.encode_utf16().count() + executable.as_os_str().encode_wide().count() + 128 >= 32767
    {
        return Err("Windows scheduler script exceeds the command limit.".into());
    }
    let operation = async {
        let modules = executable
            .parent()
            .ok_or("Missing PowerShell directory.")?
            .join("Modules");
        let mut child = tokio::process::Command::new(executable)
            .env("PSModulePath", modules)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-NoLogo",
                "-Command",
                &command,
            ])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(if cfg!(test) {
                Stdio::inherit()
            } else {
                Stdio::null()
            })
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "Cannot start Windows PowerShell.".to_owned())?;
        let mut stdin = child.stdin.take().ok_or("Cannot open scheduler input.")?;
        let stdout = child.stdout.take().ok_or("Cannot open scheduler output.")?;
        let write = async {
            stdin
                .write_all(&input)
                .await
                .map_err(|_| "Cannot write scheduler request.")?;
            stdin
                .shutdown()
                .await
                .map_err(|_| "Cannot close scheduler input.")?;
            drop(stdin);
            Ok::<_, String>(())
        };
        let read = async {
            let mut output = Vec::new();
            stdout
                .take(MAX_MESSAGE + 1)
                .read_to_end(&mut output)
                .await
                .map_err(|_| "Cannot read scheduler response.")?;
            if output.len() as u64 > MAX_MESSAGE {
                return Err("Windows scheduler response is too large.".to_owned());
            }
            Ok(output)
        };
        let wait = async {
            child
                .wait()
                .await
                .map_err(|_| "Cannot wait for Windows PowerShell.".to_owned())
        };
        let (_, output, status) = tokio::try_join!(write, read, wait)?;
        if !status.success() {
            return Err("Windows scheduler operation failed.".to_owned());
        }
        let output = output.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&output);
        serde_json::from_slice(output).map_err(|_| "Invalid Windows scheduler response.".to_owned())
    };
    tokio::time::timeout(TIMEOUT, operation)
        .await
        .map_err(|_| "Windows scheduler operation timed out.".to_owned())?
}

fn run_script(script: impl Into<String>, input: Vec<u8>) -> Result<Response, String> {
    // Avoid competing cold PowerShell launches in the transport and COM fixtures.
    #[cfg(test)]
    static FIXTURE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    #[cfg(test)]
    let _fixture = FIXTURE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    let script = script.into();
    // The scheduler trait is synchronous. Keep its runtime independent of any
    // runtime already entered by the caller.
    std::thread::Builder::new()
        .name("windows-scheduler".into())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|_| "Cannot initialize Windows scheduler transport.".to_owned())?;
            runtime.block_on(exchange(&script, input))
        })
        .map_err(|_| "Cannot start Windows scheduler transport.".to_owned())?
        .join()
        .map_err(|_| "Windows scheduler transport failed.".to_owned())?
}

impl Scheduler for Windows {
    fn run(&self, request: &Request<'_>) -> Result<Response, String> {
        let input = serde_json::to_vec(request)
            .map_err(|_| "Cannot encode Windows scheduler request.".to_owned())?;
        run_script(SCRIPT, input)
    }
}

#[cfg(test)]
pub(super) fn check_definition(record: &super::Registration) -> Result<(), String> {
    // Exercise the real COM serializer without including registration or start operations.
    let (helpers, body) = SCRIPT
        .split_once("try {")
        .ok_or("Missing controller helpers.")?;
    let (_, definitions) = body
        .split_once("    Add-Type -TypeDefinition")
        .ok_or("Missing argv parser.")?;
    let (definitions, _) = definitions
        .split_once("    function Assert-Definition")
        .ok_or("Missing definition builder.")?;
    let script=[helpers,"    Add-Type -TypeDefinition",definitions,r#"
$service=New-Object -ComObject 'Schedule.Service'
$service.Connect()
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$request=[Console]::In.ReadToEnd() | ConvertFrom-Json
$request.definition.accountSid=$sid
$expected=New-Definition $request.definition
if ($null -eq $expected -or $expected.Actions.Count -ne 1 -or $expected.Actions.Item(1).Arguments -cne $request.definition.arguments) { exit 1 }
$loaded=$service.NewTask(0)
$loaded.XmlText=$expected.XmlText
if ($loaded.XmlText -cne $expected.XmlText) { exit 1 }
[Console]::Out.Write('{"accountSid":"fixture","task":null}')
"#].concat();
    let input = serde_json::to_vec(&Request {
        version: 2,
        operation: "inspect",
        id: Some(&super::task_id(&record.root)),
        definition: Some(&record.definition()?),
        previous: None,
    })
    .map_err(|e| e.to_string())?;
    run_script(script, input)?;
    Ok(())
}
#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]
    use super::*;

    #[test]
    fn static_transport_fixture_accepts_utf8_and_bom() {
        const SHIM: &str = r#"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($request.version -ne 2 -or $request.operation -ne 'context') { exit 1 }
[Console]::Out.Write([char]0xfeff)
[Console]::Out.Write('{"accountSid":"S-1-5-18","task":null}')
"#;
        let request = Request {
            version: 2,
            operation: "context",
            id: None,
            definition: None,
            previous: None,
        };
        let input = serde_json::to_vec(&request).expect("request JSON");
        let response = run_script(SHIM, input).expect("transport response");
        assert_eq!(response.account_sid, "S-1-5-18");
        assert!(response.task.is_none());
    }
}
