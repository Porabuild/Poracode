//! Stdio roles shared by hostd and the separately named Windows desktop binaries.
use crate::ownership::ProfileAdmission;
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::path::Path;

#[cfg(windows)]
pub fn install_console_handler(on_shutdown: fn()) -> Result<(), String> {
    const CTRL_C_EVENT: u32 = 0;
    const CTRL_BREAK_EVENT: u32 = 1;
    const CTRL_CLOSE_EVENT: u32 = 2;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCtrlHandler(
            handler: Option<unsafe extern "system" fn(u32) -> i32>,
            add: i32,
        ) -> i32;
    }

    static ON_SHUTDOWN: std::sync::OnceLock<fn()> = std::sync::OnceLock::new();
    unsafe extern "system" fn console_control(event: u32) -> i32 {
        if matches!(event, CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT) {
            if let Some(shutdown) = ON_SHUTDOWN.get() {
                shutdown();
            }
            return 1;
        }
        0
    }

    static CONSOLE_INIT: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
    CONSOLE_INIT
        .get_or_init(|| {
            ON_SHUTDOWN.get_or_init(|| on_shutdown);
            // SAFETY: `console_control` is a 'static handler matching the Win32 ABI.
            let installed = unsafe { SetConsoleCtrlHandler(Some(console_control), 1) };
            if installed == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            Ok(())
        })
        .clone()
}

/// # Safety
/// Call only at single-threaded startup, before any worker can read the environment.
pub unsafe fn clear_host_environment() {
    poracode_hello::launch::capture();
    // SAFETY: this is the single-threaded entry point, before any service,
    // signal handler or worker starts reading the process environment.
    unsafe {
        for (key, _) in std::env::vars_os() {
            if key
                .to_str()
                .is_some_and(crate::native_supervisor::host_only_env)
            {
                std::env::remove_var(key);
            }
        }
    }
}

pub fn validate_registry(version: &str, digest: &str) -> Result<(), String> {
    use poracode_hostdb_writer::migrations::{LATEST_SCHEMA_VERSION, registry_digest};
    if version != LATEST_SCHEMA_VERSION.to_string() || digest != registry_digest() {
        return Err("managed host database registry mismatch".into());
    }
    Ok(())
}

pub fn acquire_profile(root: &Path) -> Result<ProfileAdmission, String> {
    ProfileAdmission::acquire(root).map_err(|error| {
        let message = error.to_string();
        let code = if message.contains("data custody held") {
            "data-busy"
        } else if message.contains("held by another owner") {
            "owner-busy"
        } else {
            "invalid-profile"
        };
        println!("{}", serde_json::json!({"code":code,"message":message}));
        message
    })
}

pub fn serve_desktop_owner(root: &Path, profile: ProfileAdmission) -> Result<(), String> {
    let generation = profile.generation().to_owned();
    let _namespace = profile.into_desktop_namespace();
    println!("{}", json!({"generation": generation}));
    serve_desktop_requests(root, &generation)
}

const DESKTOP_OWNER_REQUEST_MAX_BYTES: u64 = 16 * 1024;

/// Keep the desktop namespace lease while serving a deliberately tiny private
/// request surface. No source path crosses this pipe: the operation derives
/// it from the owned root and can only checkpoint the legacy sibling database.
fn serve_desktop_requests(root: &Path, generation: &str) -> Result<(), String> {
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let stdout = std::io::stdout();
    let mut output = stdout.lock();
    loop {
        let mut line = Vec::new();
        let count = (&mut input)
            .take(DESKTOP_OWNER_REQUEST_MAX_BYTES + 1)
            .read_until(b'\n', &mut line)
            .map_err(|error| error.to_string())?;
        if count == 0 {
            return Ok(());
        }
        if line.len() as u64 > DESKTOP_OWNER_REQUEST_MAX_BYTES || !line.ends_with(b"\n") {
            return Err("desktop owner request exceeds its size limit".into());
        }
        let request: Value = serde_json::from_slice(&line)
            .map_err(|_| "invalid desktop owner request".to_owned())?;
        let result = if request.get("generation").and_then(Value::as_str) != Some(generation) {
            Err("desktop owner generation mismatch".to_owned())
        } else if request.get("op").and_then(Value::as_str) == Some("checkpointPlainRootDatabase") {
            crate::promotion::checkpoint_plain_root_database(root)
        } else {
            Err("unknown desktop owner operation".to_owned())
        };
        let reply = match result {
            Ok(()) => json!({ "ok": true }),
            Err(error) => json!({ "ok": false, "error": error }),
        };
        serde_json::to_writer(&mut output, &reply).map_err(|error| error.to_string())?;
        output.write_all(b"\n").map_err(|error| error.to_string())?;
        output.flush().map_err(|error| error.to_string())?;
    }
}

#[cfg(feature = "windows-desktop")]
fn init_stdio_helper() -> Result<(), String> {
    // SAFETY: the helper entry points run this before starting any threads.
    unsafe { clear_host_environment() };
    // These roles live until the parent closes stdin, even on a group interrupt.
    #[cfg(windows)]
    install_console_handler(|| {})?;
    Ok(())
}

#[cfg(feature = "windows-desktop")]
pub fn listener_main() -> Result<(), String> {
    init_stdio_helper()?;
    if std::env::args().skip(1).ne(["--shell-listeners-v1"]) {
        return Err("expected --shell-listeners-v1".into());
    }
    crate::managed_listener::serve_shell().map_err(|error| error.to_string())
}

#[cfg(feature = "windows-desktop")]
pub fn profile_owner_main() -> Result<(), String> {
    init_stdio_helper()?;
    let args: Vec<_> = std::env::args().skip(1).collect();
    if let [mode, root, version, digest] = args.as_slice()
        && mode == "--own-desktop-v2"
    {
        validate_registry(version, digest)?;
        let root = Path::new(root);
        return serve_desktop_owner(root, acquire_profile(root)?);
    }
    Err("expected --own-desktop-v2, root, schema version and registry digest".into())
}
