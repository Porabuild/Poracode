//! CLI entry point for `poracode-hostd`.
//!
//! `--hello` prints the fixed handshake JSON. `--serve --root <dir>` owns
//! the host root (exclusive owner lease + data fence), probes the
//! configured helpers, prints one ready JSON line, and serves the ops HTTP
//! surface until SIGTERM/SIGINT (or stdin EOF with `--exit-on-stdin-eof`):
//! HTTP stops accepting, supervised helpers drain within
//! `--shutdown-drain-ms`, the data fence is released, and the owner lease
//! is released last.

use std::collections::BTreeMap;
use std::io::{BufRead, Read, Write};
use std::net::{Ipv6Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use poracode_hostd::auth::{
    ACCESS_TTL_MS, AuthStore, OPERATOR_SCOPES, PAIRING_TTL_MS, PairingOptions,
};
use poracode_hostd::child_media::ChildMedia;
use poracode_hostd::db::EmbeddedDb;
use poracode_hostd::desktop_ipc::protocol::BackendBrowserEvent;
use poracode_hostd::desktop_ipc::protocol::NativeRequestManager;
#[cfg(unix)]
use poracode_hostd::desktop_ipc::protocol::{DesktopHandshakeConfig, DesktopIpcChannel};
#[cfg(unix)]
use poracode_hostd::desktop_ipc::serve_desktop_channel;
use poracode_hostd::desktop_ipc::service_rpc::{EmbeddedServiceSupport, HostdServiceContext};
use poracode_hostd::desktop_ipc::supervisor_launcher::SupervisorLauncher;
use poracode_hostd::desktop_ipc::{
    BrowserEventSink, DesktopHostRouter, DesktopRouterOptions, bind_desktop_tcp_listener,
};
use poracode_hostd::desktop_remote_access::{
    DesktopHttpRuntimeDeps, DesktopRemoteAccessController,
};
use poracode_hostd::durable::{DurableConfig, DurableServices, HostBuildIdentity};
use poracode_hostd::events::EventBus;
use poracode_hostd::framed_ipc::{
    FramedIpcHandler, FramedIpcListener, dispatch_supervisor_operation,
};
use poracode_hostd::helpers::HelperSupervisor;
use poracode_hostd::http::{HttpServer, ServerState};
use poracode_hostd::image_store::ImageStore;
use poracode_hostd::local_image::LocalImages;
use poracode_hostd::managed_upload::Uploads;
use poracode_hostd::native_supervisor::NativeSupervisor;
use poracode_hostd::native_supervisor::execd_client::{ExecdClient, ExecdClientConfig};
use poracode_hostd::native_supervisor::sidecar_host::{SidecarHostConfig, SidecarManager};
use poracode_hostd::ownership::{
    CustodyGuard, DataFence, DelegatedCustody, OwnerLease, ensure_host_root_manifest,
};
use poracode_hostd::relay_client::{
    RelayClientConfig, RelayHostClient, RelayRequest, RelayResponse,
};
use poracode_hostd::scrollback::{
    ScrollbackEvent, StreamCommitRef, TerminalScrollbackOptions, TerminalScrollbackPersistence,
};
use poracode_hostd::settings_authority::SettingsAuthority;
use poracode_hostd::shutdown::ShutdownSignal;
use poracode_hostd::static_web::StaticWeb;
use poracode_hostd::supervisor_bridge::{SupervisorBridgeAddress, SupervisorBridgeClient};
use poracode_hostd::supervisor_core::{ProviderRuntimeDispatcher, SupervisorSessionRegistry};
use serde_json::{Value, json};

/// Environment fallback for the framed IPC shared session token.
const FRAMED_IPC_TOKEN_ENV: &str = "PORACODE_HOSTD_FRAMED_IPC_TOKEN";
/// Environment fallback for the supervisor's framed IPC address.
const SUPERVISOR_FRAMED_ADDR_ENV: &str = "PORACODE_HOSTD_SUPERVISOR_FRAMED_ADDR";
/// Environment fallback for the supervisor's framed IPC session token.
const SUPERVISOR_FRAMED_TOKEN_ENV: &str = "PORACODE_HOSTD_SUPERVISOR_FRAMED_TOKEN";
/// Environment fallback for the loopback hook-ingress bearer secret.
const HOOK_SECRET_ENV: &str = "PORACODE_HOSTD_HOOK_SECRET";
/// Environment fallbacks for the v3 relay host link.
const RELAY_ADDR_ENV: &str = "PORACODE_HOSTD_RELAY_ADDR";
const RELAY_SERVER_ID_ENV: &str = "PORACODE_HOSTD_RELAY_SERVER_ID";
const RELAY_SECRET_ENV: &str = "PORACODE_HOSTD_RELAY_SECRET";
const RELAY_ORIGIN_SECRET_ENV: &str = "PORACODE_HOSTD_RELAY_ORIGIN_SECRET";

static SHUTDOWN_SIGNAL: ShutdownSignal = ShutdownSignal::new();

#[cfg(unix)]
static SIGNAL_WAKE_WRITE_FD: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

fn request_shutdown() {
    SHUTDOWN_SIGNAL.trigger();
}

#[cfg(unix)]
extern "C" fn handle_shutdown_signal(_signal: libc::c_int) {
    SHUTDOWN_SIGNAL.flag().store(true, Ordering::SeqCst);
    let fd = SIGNAL_WAKE_WRITE_FD.load(Ordering::Relaxed);
    if fd >= 0 {
        let byte: [u8; 1] = [1];
        // SAFETY: `libc::write` on a valid non-blocking pipe fd is async-signal-safe.
        #[allow(unsafe_code)]
        unsafe {
            let _ = libc::write(fd, byte.as_ptr().cast(), 1);
        }
    }
}

#[cfg(unix)]
fn install_signal_handlers() -> Result<(), String> {
    use std::os::fd::AsRawFd;
    static SIGNAL_INIT: std::sync::Once = std::sync::Once::new();
    let mut pipe_err: Option<String> = None;
    SIGNAL_INIT.call_once(|| {
        let (read_fd, write_fd) = match poracode_hostd::shutdown::cloexec_pipe(false, true) {
            Ok(pair) => pair,
            Err(err) => {
                pipe_err = Some(err.to_string());
                return;
            }
        };
        SIGNAL_WAKE_WRITE_FD.store(write_fd.as_raw_fd(), Ordering::Release);
        std::mem::forget(write_fd);
        let _ = std::thread::Builder::new()
            .name("hostd-signal-wait".to_owned())
            .spawn(move || {
                let mut byte = [0u8; 1];
                loop {
                    // SAFETY: `read_fd` is owned exclusively by this thread.
                    #[allow(unsafe_code)]
                    let n = unsafe { libc::read(read_fd.as_raw_fd(), byte.as_mut_ptr().cast(), 1) };
                    if n < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR)
                    {
                        continue;
                    }
                    break;
                }
                request_shutdown();
            });
    });
    if let Some(err) = pipe_err {
        return Err(err);
    }
    for signal in [libc::SIGINT, libc::SIGTERM] {
        // SAFETY: the handler only stores to an AtomicBool and writes one byte to
        // a non-blocking pipe, both of which are async-signal-safe.
        let previous = unsafe {
            libc::signal(
                signal,
                handle_shutdown_signal as *const () as libc::sighandler_t,
            )
        };
        if previous == libc::SIG_ERR {
            return Err(std::io::Error::last_os_error().to_string());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn install_signal_handlers() -> Result<(), String> {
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

    unsafe extern "system" fn console_control(event: u32) -> i32 {
        if matches!(event, CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT) {
            request_shutdown();
            return 1;
        }
        0
    }

    static CONSOLE_INIT: std::sync::Once = std::sync::Once::new();
    let mut init_err: Option<String> = None;
    CONSOLE_INIT.call_once(|| {
        // SAFETY: `console_control` is a 'static handler matching the Win32 ABI.
        let installed = unsafe { SetConsoleCtrlHandler(Some(console_control), 1) };
        if installed == 0 {
            init_err = Some(std::io::Error::last_os_error().to_string());
        }
    });
    match init_err {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

#[cfg(not(any(unix, windows)))]
fn install_signal_handlers() -> Result<(), String> {
    Ok(())
}

/// `<root>/logs/host.log`, the line-oriented owner diagnostics file
/// `poracode-cli logs` tails.
const HOST_LOG_RELATIVE_PATH: &str = "logs/host.log";
/// Cap on `host.log`; an oversized file is truncated before the next append
/// so a long-lived owner cannot grow it without bound.
const HOST_LOG_MAX_BYTES: u64 = 1024 * 1024;
/// Cap on the `--acp-manifests` document read; provider manifests are small
/// arrays, so anything past this is refused instead of buffered.
const ACP_MANIFESTS_MAX_BYTES: u64 = 1024 * 1024;

/// Best-effort append-only writer for `<root>/logs/host.log`.
///
/// Logging is diagnostic, never load-bearing: a root that cannot be written
/// (read-only fixtures, a permission-restricted profile) leaves the owner
/// serving with logging disabled instead of failing startup.
struct HostLog {
    file: Option<std::fs::File>,
}

impl HostLog {
    /// Create `<root>/logs/` and open `host.log` for append.
    fn open(root: &std::path::Path) -> Self {
        HostLog {
            file: Self::open_file(&root.join(HOST_LOG_RELATIVE_PATH)).ok(),
        }
    }

    fn open_file(path: &std::path::Path) -> std::io::Result<std::fs::File> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if std::fs::metadata(path).is_ok_and(|meta| meta.len() > HOST_LOG_MAX_BYTES) {
            std::fs::write(path, b"")?;
        }
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
    }

    /// Append one timestamped line and flush it. A failed write disables
    /// logging for the rest of the process.
    fn write(&mut self, message: &str) {
        let Some(file) = self.file.as_mut() else {
            return;
        };
        let line = format!("{} [poracode-hostd] {message}\n", utc_timestamp_now());
        if file.write_all(line.as_bytes()).is_err() || file.flush().is_err() {
            self.file = None;
        }
    }
}

/// ISO-8601 UTC log timestamp with millisecond precision.
fn utc_timestamp_now() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0);
    let seconds = millis / 1000;
    let days = i64::try_from(seconds / 86_400).unwrap_or(i64::MAX);
    let seconds_of_day = seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        seconds_of_day / 3600,
        (seconds_of_day % 3600) / 60,
        seconds_of_day % 60,
        millis % 1000
    )
}

/// Civil `(year, month, day)` for a day count since 1970-01-01 (Howard
/// Hinnant's `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

struct ServeOptions {
    root: Option<PathBuf>,
    host: String,
    port: u16,
    shutdown_drain_ms: u64,
    exit_on_stdin_eof: bool,
    hostdb_writer: Option<PathBuf>,
    execd: Option<PathBuf>,
    mcp_relay: Option<PathBuf>,
    credstore: Option<PathBuf>,
    database: Option<PathBuf>,
    web_root: Option<PathBuf>,
    acp_manifests: Option<PathBuf>,
    mint_pairing_token: bool,
    session_ttl_ms: Option<u64>,
    framed_ipc: bool,
    framed_ipc_token: Option<String>,
    supervisor_framed_addr: Option<String>,
    supervisor_framed_token: Option<String>,
    hook_ingress: bool,
    hook_secret: Option<String>,
    relay_addr: Option<String>,
    relay_server_id: Option<String>,
    relay_secret: Option<String>,
    relay_origin_secret: Option<String>,
    desktop_ipc: bool,
    desktop_fd3: bool,
    delegated_owner: bool,
    data_fence: Option<PathBuf>,
    owner_generation: Option<String>,
    supervisor_executable: Option<PathBuf>,
    supervisor_entry: Option<PathBuf>,
    electron_run_as_node: bool,
    host_control: bool,
    server_banner: bool,
    port_explicit: bool,
    open: bool,
    profile_namespace: String,
    staging: bool,
    host_mode: String,
    build_version: Option<String>,
    build_revision: Option<String>,
    build_entrypoint_sha256: Option<String>,
    build_root: Option<String>,
    build_layout_kind: Option<String>,
}

fn flag_value(
    args: &[String],
    index: &mut usize,
    inline: Option<String>,
    flag: &str,
) -> Result<String, String> {
    if let Some(value) = inline {
        if value.is_empty() {
            return Err(format!("{flag} requires a value"));
        }
        return Ok(value);
    }
    *index += 1;
    args.get(*index)
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or_else(|| format!("{flag} requires a value"))
}

fn parse_serve_args(args: &[String]) -> Result<ServeOptions, String> {
    let mut options = ServeOptions {
        root: None,
        host: "127.0.0.1".to_owned(),
        port: 0,
        shutdown_drain_ms: 10_000,
        exit_on_stdin_eof: false,
        hostdb_writer: None,
        execd: None,
        mcp_relay: None,
        credstore: None,
        database: None,
        web_root: None,
        acp_manifests: None,
        mint_pairing_token: false,
        session_ttl_ms: None,
        framed_ipc: false,
        framed_ipc_token: None,
        supervisor_framed_addr: None,
        supervisor_framed_token: None,
        hook_ingress: false,
        hook_secret: None,
        relay_addr: None,
        relay_server_id: None,
        relay_secret: None,
        relay_origin_secret: None,
        desktop_ipc: false,
        desktop_fd3: false,
        delegated_owner: false,
        data_fence: None,
        owner_generation: None,
        supervisor_executable: None,
        supervisor_entry: None,
        electron_run_as_node: false,
        host_control: false,
        server_banner: false,
        port_explicit: false,
        open: false,
        profile_namespace: "default".to_owned(),
        staging: false,
        host_mode: "helper".to_owned(),
        build_version: None,
        build_revision: None,
        build_entrypoint_sha256: None,
        build_root: None,
        build_layout_kind: None,
    };
    let mut index = 0;
    while index < args.len() {
        let argument = &args[index];
        let (name, inline) = match argument.split_once('=') {
            Some((name, value)) => (name, Some(value.to_owned())),
            None => (argument.as_str(), None),
        };
        match name {
            "--serve" => {
                if inline.is_some() {
                    return Err("--serve does not take a value".to_owned());
                }
            }
            "--desktop-ipc" => {
                if inline.is_some() {
                    return Err("--desktop-ipc does not take a value".to_owned());
                }
                options.desktop_ipc = true;
            }
            "--fd3" | "--desktop-fd3" => {
                if inline.is_some() {
                    return Err(format!("{name} does not take a value"));
                }
                options.desktop_fd3 = true;
            }
            "--delegated-owner" => {
                if inline.is_some() {
                    return Err("--delegated-owner does not take a value".to_owned());
                }
                options.delegated_owner = true;
            }
            "--data-fence" => {
                options.data_fence = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--data-fence",
                )?));
            }
            "--owner-generation" => {
                options.owner_generation =
                    Some(flag_value(args, &mut index, inline, "--owner-generation")?);
            }
            "--supervisor-executable" => {
                options.supervisor_executable = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--supervisor-executable",
                )?));
            }
            "--supervisor-entry" => {
                options.supervisor_entry = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--supervisor-entry",
                )?));
            }
            "--electron-run-as-node" => {
                if inline.is_some() {
                    return Err("--electron-run-as-node does not take a value".to_owned());
                }
                options.electron_run_as_node = true;
            }
            "--host-control" => {
                if inline.is_some() {
                    return Err("--host-control does not take a value".to_owned());
                }
                options.host_control = true;
            }
            "--server-banner" => {
                if inline.is_some() {
                    return Err("--server-banner does not take a value".to_owned());
                }
                options.server_banner = true;
            }
            "--root" => {
                options.root = Some(PathBuf::from(flag_value(
                    args, &mut index, inline, "--root",
                )?));
            }
            "--host" => {
                options.host = flag_value(args, &mut index, inline, "--host")?;
            }
            "--port" => {
                let value = flag_value(args, &mut index, inline, "--port")?;
                options.port = value
                    .parse()
                    .map_err(|_| format!("--port must be a port number, got {value}"))?;
                options.port_explicit = true;
            }
            "--shutdown-drain-ms" => {
                let value = flag_value(args, &mut index, inline, "--shutdown-drain-ms")?;
                options.shutdown_drain_ms = value.parse().map_err(|_| {
                    format!("--shutdown-drain-ms must be milliseconds, got {value}")
                })?;
            }
            "--hostdb-writer" => {
                options.hostdb_writer = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--hostdb-writer",
                )?));
            }
            "--execd" => {
                options.execd = Some(PathBuf::from(flag_value(
                    args, &mut index, inline, "--execd",
                )?));
            }
            "--mcp-relay" => {
                options.mcp_relay = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--mcp-relay",
                )?));
            }
            "--credstore" => {
                options.credstore = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--credstore",
                )?));
            }
            "--database" => {
                options.database = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--database",
                )?));
            }
            "--web-root" => {
                options.web_root = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--web-root",
                )?));
            }
            "--acp-manifests" => {
                options.acp_manifests = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--acp-manifests",
                )?));
            }
            "--mint-pairing-token" => {
                if inline.is_some() {
                    return Err("--mint-pairing-token does not take a value".to_owned());
                }
                options.mint_pairing_token = true;
            }
            "--session-ttl-ms" => {
                let raw = flag_value(args, &mut index, inline, "--session-ttl-ms")?;
                let parsed: u64 = raw
                    .parse()
                    .map_err(|_| format!("invalid --session-ttl-ms value: {raw}"))?;
                if parsed == 0 || parsed > ACCESS_TTL_MS {
                    return Err(format!(
                        "--session-ttl-ms must be between 1 and {ACCESS_TTL_MS}"
                    ));
                }
                options.session_ttl_ms = Some(parsed);
            }
            "--framed-ipc" => {
                if inline.is_some() {
                    return Err("--framed-ipc does not take a value".to_owned());
                }
                options.framed_ipc = true;
            }
            "--framed-ipc-token" => {
                options.framed_ipc_token =
                    Some(flag_value(args, &mut index, inline, "--framed-ipc-token")?);
            }
            "--supervisor-framed-addr" => {
                options.supervisor_framed_addr = Some(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--supervisor-framed-addr",
                )?);
            }
            "--supervisor-framed-token" => {
                options.supervisor_framed_token = Some(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--supervisor-framed-token",
                )?);
            }
            "--hook-ingress" => {
                if inline.is_some() {
                    return Err("--hook-ingress does not take a value".to_owned());
                }
                options.hook_ingress = true;
            }
            "--hook-secret" => {
                options.hook_secret = Some(flag_value(args, &mut index, inline, "--hook-secret")?);
            }
            "--relay-addr" => {
                options.relay_addr = Some(flag_value(args, &mut index, inline, "--relay-addr")?);
            }
            "--relay-server-id" => {
                options.relay_server_id =
                    Some(flag_value(args, &mut index, inline, "--relay-server-id")?);
            }
            "--relay-secret" => {
                options.relay_secret =
                    Some(flag_value(args, &mut index, inline, "--relay-secret")?);
            }
            "--relay-origin-secret" => {
                options.relay_origin_secret = Some(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--relay-origin-secret",
                )?);
            }
            "--exit-on-stdin-eof" => {
                if inline.is_some() {
                    return Err("--exit-on-stdin-eof does not take a value".to_owned());
                }
                options.exit_on_stdin_eof = true;
            }
            "--profile-namespace" => {
                options.profile_namespace =
                    flag_value(args, &mut index, inline, "--profile-namespace")?;
            }
            "--staging" => {
                if inline.is_some() {
                    return Err("--staging does not take a value".to_owned());
                }
                options.staging = true;
                options.host_control = true;
            }
            "--host-mode" => {
                let mode = flag_value(args, &mut index, inline, "--host-mode")?;
                if !matches!(mode.as_str(), "desktop" | "helper" | "cli") {
                    return Err("--host-mode must be 'desktop', 'helper', or 'cli'".to_owned());
                }
                options.host_mode = mode;
            }
            "--build-version" => {
                options.build_version =
                    Some(flag_value(args, &mut index, inline, "--build-version")?);
            }
            "--build-revision" => {
                options.build_revision =
                    Some(flag_value(args, &mut index, inline, "--build-revision")?);
            }
            "--build-entrypoint-sha256" => {
                let sha = flag_value(args, &mut index, inline, "--build-entrypoint-sha256")?;
                if sha.len() != 64 || !sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
                    return Err(
                        "--build-entrypoint-sha256 must be 64 lowercase hex characters".to_owned(),
                    );
                }
                options.build_entrypoint_sha256 = Some(sha);
            }
            "--build-root" => {
                options.build_root = Some(flag_value(args, &mut index, inline, "--build-root")?);
            }
            "--build-layout-kind" => {
                let kind = flag_value(args, &mut index, inline, "--build-layout-kind")?;
                if kind != "prefix" && kind != "checkout" {
                    return Err("--build-layout-kind must be 'prefix' or 'checkout'".to_owned());
                }
                options.build_layout_kind = Some(kind);
            }
            "--open" => {
                if inline.is_some() {
                    return Err("--open does not take a value".to_owned());
                }
                options.open = true;
            }
            _ => return Err(format!("unknown argument: {argument}")),
        }
        index += 1;
    }
    if options.framed_ipc_token.is_some() && !options.framed_ipc {
        return Err("--framed-ipc-token requires --framed-ipc".to_owned());
    }
    Ok(options)
}

/// The framed IPC shared session token and whether it was auto-generated.
///
/// `--framed-ipc-token` wins, then `PORACODE_HOSTD_FRAMED_IPC_TOKEN`; with
/// neither, a 256-bit random token is generated and echoed in the ready line
/// so the supervising client can authenticate.
fn resolve_framed_ipc_token(explicit: Option<&str>) -> (String, bool) {
    if let Some(token) = explicit {
        return (token.to_owned(), false);
    }
    if let Ok(token) = std::env::var(FRAMED_IPC_TOKEN_ENV)
        && !token.is_empty()
    {
        return (token, false);
    }
    let random = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    (random, true)
}

/// The loopback hook-ingress bearer secret and whether it was auto-generated.
///
/// `--hook-secret` wins, then `PORACODE_HOSTD_HOOK_SECRET`; with neither (but
/// ingress enabled) a 256-bit random secret is generated and echoed in the
/// ready line so the hook installer can authenticate.
fn resolve_hook_secret(explicit: Option<&str>) -> (String, bool) {
    if let Some(secret) = explicit {
        return (secret.to_owned(), false);
    }
    if let Ok(secret) = std::env::var(HOOK_SECRET_ENV)
        && !secret.is_empty()
    {
        return (secret, false);
    }
    let random = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    (random, true)
}

/// One configured v3 relay host link.
struct RelayOptions {
    addr: String,
    server_id: String,
    secret: String,
    origin_secret: Option<String>,
}

/// Resolve the optional relay host link from flags, then env.
///
/// `--relay-addr`, `--relay-server-id`, and `--relay-secret` are required
/// together; `--relay-origin-secret` is optional and never implies a link on
/// its own.
fn resolve_relay(options: &ServeOptions) -> Result<Option<RelayOptions>, String> {
    let addr = options
        .relay_addr
        .clone()
        .or_else(|| non_empty_env(RELAY_ADDR_ENV));
    let server_id = options
        .relay_server_id
        .clone()
        .or_else(|| non_empty_env(RELAY_SERVER_ID_ENV));
    let secret = options
        .relay_secret
        .clone()
        .or_else(|| non_empty_env(RELAY_SECRET_ENV));
    let origin_secret = options
        .relay_origin_secret
        .clone()
        .or_else(|| non_empty_env(RELAY_ORIGIN_SECRET_ENV));
    if addr.is_none() && server_id.is_none() && secret.is_none() {
        if origin_secret.is_some() {
            return Err(format!(
                "--relay-origin-secret requires --relay-addr, --relay-server-id, and --relay-secret ({RELAY_ADDR_ENV}, {RELAY_SERVER_ID_ENV}, {RELAY_SECRET_ENV})"
            ));
        }
        return Ok(None);
    }
    let missing = |flag: &str, env: &str| {
        format!("relay host link requires {flag} ({env}) along with its other relay settings")
    };
    Ok(Some(RelayOptions {
        addr: addr.ok_or_else(|| missing("--relay-addr", RELAY_ADDR_ENV))?,
        server_id: server_id.ok_or_else(|| missing("--relay-server-id", RELAY_SERVER_ID_ENV))?,
        secret: secret.ok_or_else(|| missing("--relay-secret", RELAY_SECRET_ENV))?,
        origin_secret,
    }))
}

/// A registered v3 relay host link and the loopback HTTP bridge for its
/// tunneled requests.
struct RelayAttachment {
    client: RelayHostClient,
}

impl RelayAttachment {
    /// Register with the relay and start forwarding its `req` frames to this
    /// process's bound HTTP listener.
    fn connect(options: &RelayOptions, local_addr: SocketAddr) -> Result<Self, String> {
        let config = RelayClientConfig {
            relay_addr: options.addr.clone(),
            server_id: options.server_id.clone(),
            secret: options.secret.clone(),
            origin_secret: options.origin_secret.clone(),
        };
        let client = RelayHostClient::connect(config, move |request: RelayRequest| {
            forward_relay_request(local_addr, request)
        })
        .map_err(|error| format!("relay host link refused: {error}"))?;
        Ok(Self { client })
    }

    /// The `relay` object echoed in the ready line.
    fn ready_json(&self) -> Value {
        let registration = self.client.registration();
        let forward_origin = registration
            .forward_origin
            .as_ref()
            .map_or(Value::Null, |origin| {
                json!({
                    "baseUrl": origin.base_url,
                    "ownerId": origin.owner_id,
                })
            });
        json!({
            "publicUrl": registration.public_url,
            "forwardOrigin": forward_origin,
        })
    }

    /// Close the relay control link and join its pump. Idempotent.
    fn shutdown(&mut self) {
        self.client.close();
    }
}

/// Timeouts for the loopback hop; they also bound relay shutdown while the
/// pump is inside a handler.
const RELAY_FORWARD_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const RELAY_FORWARD_IO_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound for one proxied response body. The relay control frame budget
/// is 128 MiB; staying below it keeps a single response from exhausting the
/// host while the relay could not carry it anyway.
const RELAY_FORWARD_MAX_RESPONSE_BYTES: u64 = 64 * 1024 * 1024;

/// Bridge one relay-dispatched request to the local HTTP listener.
fn forward_relay_request(local_addr: SocketAddr, request: RelayRequest) -> RelayResponse {
    match forward_http_request(local_addr, &request) {
        Ok(response) => response,
        Err(error) => {
            eprintln!("poracode-hostd: relay forward failed: {error}");
            relay_error_response(502, "relay_forward_failed")
        }
    }
}

fn relay_error_response(status: u16, code: &str) -> RelayResponse {
    RelayResponse {
        status,
        headers: BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]),
        set_cookies: Vec::new(),
        body: json!({ "ok": false, "error": code })
            .to_string()
            .into_bytes(),
    }
}

/// Refuse a relay-dispatched request that targets a loopback-only route. The
/// relay's peer is remote, so it must never reach `/metrics` or the hook
/// ingress even through an encoded or otherwise equivalent spelling.
fn relay_loopback_only_response() -> RelayResponse {
    RelayResponse {
        status: 403,
        headers: BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]),
        set_cookies: Vec::new(),
        body: json!({
            "error": {
                "code": "loopback_only",
                "message": "This endpoint is only available on loopback.",
            }
        })
        .to_string()
        .into_bytes(),
    }
}

/// True when a relay target path resolves to a route the local listener only
/// serves to loopback peers. Query strings are ignored, percent escapes are
/// decoded once (matching the local parser), repeated slashes collapse, dot
/// segments resolve, and trailing slashes are trimmed.
fn is_loopback_only_relay_path(path: &str) -> bool {
    let decoded = loopback_percent_decode(path.split(['?', '#']).next().unwrap_or(path));
    let mut segments: Vec<&str> = Vec::new();
    for segment in decoded.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            segment => segments.push(segment),
        }
    }
    let normalized = if segments.is_empty() {
        "/".to_owned()
    } else {
        format!("/{}", segments.join("/"))
    };
    matches!(normalized.as_str(), "/metrics" | "/v1/agent-event")
}

fn loopback_percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) = (
                loopback_hex_digit(bytes[index + 1]),
                loopback_hex_digit(bytes[index + 2]),
            )
        {
            decoded.push((high << 4) | low);
            index += 3;
            continue;
        }
        decoded.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn loopback_hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Send the relayed request as raw HTTP/1.1 to the local listener and parse
/// the full response. The local server closes after every response, so the
/// body is read to EOF and bounded by `Content-Length`.
fn forward_http_request(
    local_addr: SocketAddr,
    request: &RelayRequest,
) -> std::io::Result<RelayResponse> {
    if !valid_http_token(&request.method) || !valid_request_path(&request.path) {
        return Ok(relay_error_response(400, "invalid_relay_request"));
    }
    if is_loopback_only_relay_path(&request.path) {
        return Ok(relay_loopback_only_response());
    }
    let target = relay_forward_target(local_addr);
    let mut stream = TcpStream::connect_timeout(&target, RELAY_FORWARD_CONNECT_TIMEOUT)?;
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(RELAY_FORWARD_IO_TIMEOUT))?;
    stream.set_write_timeout(Some(RELAY_FORWARD_IO_TIMEOUT))?;

    let mut head = format!(
        "{} {} HTTP/1.1\r\nHost: {}\r\n",
        request.method, request.path, target
    );
    for (name, value) in &request.headers {
        let lower = name.to_ascii_lowercase();
        if lower == "host"
            || lower == "content-length"
            || lower == "accept-encoding"
            || lower == "expect"
            || lower == "x-forwarded-for"
            || lower.starts_with("x-poracode-forward-")
            || is_hop_by_hop(&lower)
        {
            continue;
        }
        if !valid_http_token(name) || !valid_header_value(value) {
            continue;
        }
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    head.push_str(&format!(
        "Accept-Encoding: identity\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        request.body.len()
    ));
    stream.write_all(head.as_bytes())?;
    if !request.body.is_empty() {
        stream.write_all(&request.body)?;
    }
    stream.flush()?;

    let mut raw = Vec::new();
    (&mut stream)
        .take(RELAY_FORWARD_MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut raw)?;
    if u64::try_from(raw.len()).unwrap_or(u64::MAX) > RELAY_FORWARD_MAX_RESPONSE_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "local response exceeded the relay forwarding body limit",
        ));
    }
    parse_http_response(&raw, request.method.eq_ignore_ascii_case("HEAD"))
}

/// Loopback address for the bound listener: an unspecified bind (`0.0.0.0`,
/// `::`) is reached through its family's loopback address.
fn relay_forward_target(addr: SocketAddr) -> SocketAddr {
    if !addr.ip().is_unspecified() {
        return addr;
    }
    match addr {
        SocketAddr::V4(_) => SocketAddr::from(([127, 0, 0, 1], addr.port())),
        SocketAddr::V6(_) => SocketAddr::from((Ipv6Addr::LOCALHOST, addr.port())),
    }
}

fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "transfer-encoding"
            | "te"
            | "trailer"
            | "upgrade"
    )
}

fn valid_http_token(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

fn valid_header_value(value: &str) -> bool {
    !value.chars().any(char::is_control)
}

/// A relayed request path is origin-form: starts with `/` and carries no
/// spaces or control bytes that could split the loopback request head.
fn valid_request_path(path: &str) -> bool {
    path.starts_with('/') && path.bytes().all(|byte| byte > b' ' && byte != 0x7f)
}

fn parse_http_response(raw: &[u8], head_request: bool) -> std::io::Result<RelayResponse> {
    let Some(head_end) = raw.windows(4).position(|window| window == b"\r\n\r\n") else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "local response head missing terminator",
        ));
    };
    let head = std::str::from_utf8(&raw[..head_end]).map_err(|error| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("local response head is not UTF-8: {error}"),
        )
    })?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let mut status_parts = status_line.splitn(3, ' ');
    let version = status_parts.next().unwrap_or_default();
    let status = status_parts
        .next()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|status| (100..=599).contains(status))
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("local response has an invalid status line: {status_line}"),
            )
        })?;
    if !version.starts_with("HTTP/1.") {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("local response has an unsupported version: {version}"),
        ));
    }

    let mut headers = BTreeMap::new();
    let mut set_cookies = Vec::new();
    let mut content_length = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().to_owned();
        if name == "set-cookie" {
            set_cookies.push(value);
            continue;
        }
        if name == "content-length" {
            content_length = value.parse::<usize>().ok();
            continue;
        }
        if name == "transfer-encoding" && !value.eq_ignore_ascii_case("identity") {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "local response used an unsupported transfer-encoding",
            ));
        }
        if is_hop_by_hop(&name) {
            continue;
        }
        headers.insert(name, value);
    }

    let mut body = raw[head_end + 4..].to_vec();
    if head_request {
        body.clear();
    } else if let Some(length) = content_length {
        if body.len() < length {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "local response body ended before Content-Length",
            ));
        }
        body.truncate(length);
    }
    Ok(RelayResponse {
        status,
        headers,
        set_cookies,
        body,
    })
}

fn framed_ipc_ok(id: Value, result: Value) -> Value {
    json!({ "id": id, "ok": true, "result": result })
}

fn framed_ipc_error(id: Value, code: &str, message: impl Into<String>) -> Value {
    json!({
        "id": id,
        "ok": false,
        "error": { "code": code, "message": message.into() },
    })
}

/// Map a TypeScript procedure-name alias to the equivalent
/// `poracode-hostdb-writer` op. The full read/write surface stays reachable
/// through `db.op` / `db.executeOp`.
fn framed_ipc_db_alias(operation: &str) -> Option<&'static str> {
    match operation {
        "dbGetProjects" => Some("read_projects"),
        "dbGetThreads" => Some("read_threads"),
        "dbGetTraySnapshot" => Some("read_tray_snapshot"),
        "dbGetState" => Some("get_state"),
        "dbSetState" => Some("set_state"),
        "dbGetProjectNotes" => Some("read_project_notes"),
        "dbGetSchedules" => Some("read_schedules"),
        "dbListScheduleRuns" => Some("read_schedule_runs"),
        _ => None,
    }
}

/// Dispatch one authenticated framed IPC request:
/// `{ id, operation, payload }` -> `{ id, ok, result | error }`.
fn dispatch_framed_ipc_request(
    db: &EmbeddedDb,
    custody: CustodyGuard,
    supervisor_sessions: &SupervisorSessionRegistry,
    provider_dispatcher: &ProviderRuntimeDispatcher,
    request: &Value,
) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let Some(operation) = request.get("operation").and_then(Value::as_str) else {
        return framed_ipc_error(id, "invalid_request", "request.operation must be a string");
    };
    if operation == "ping" {
        return framed_ipc_ok(
            id,
            json!({
                "pong": true,
                "hostRootId": custody.host_root_id_hex(),
                "fencingEpoch": custody.fencing_epoch().0,
            }),
        );
    }
    let payload = request.get("payload").cloned().unwrap_or(Value::Null);
    if let Some(result) = dispatch_supervisor_operation(
        operation,
        &payload,
        supervisor_sessions,
        provider_dispatcher,
    ) {
        return match result {
            Ok(result) => framed_ipc_ok(id, result),
            Err(error) => framed_ipc_error(id, error.code, error.message),
        };
    }
    let (op, params) = match operation {
        "db.op" | "db.executeOp" => {
            let Some(op) = payload.get("op").and_then(Value::as_str) else {
                return framed_ipc_error(
                    id,
                    "invalid_request",
                    "db.op payload.op must be a string",
                );
            };
            let params = payload.get("params").cloned().unwrap_or_else(|| json!({}));
            (op, params)
        }
        alias => match framed_ipc_db_alias(alias) {
            Some(op) => (op, payload),
            None => {
                return framed_ipc_error(
                    id,
                    "unsupported_operation",
                    format!("unsupported framed IPC operation: {alias}"),
                );
            }
        },
    };
    match db.execute_op(op, &params) {
        Ok(result) => framed_ipc_ok(id, result),
        Err(error) => framed_ipc_error(id, &error.code, error.message),
    }
}

fn framed_ipc_handler(
    db: Arc<EmbeddedDb>,
    custody: CustodyGuard,
    supervisor_sessions: Arc<SupervisorSessionRegistry>,
    provider_dispatcher: Arc<ProviderRuntimeDispatcher>,
) -> Arc<FramedIpcHandler> {
    Arc::new(move |request: Value| {
        Ok(dispatch_framed_ipc_request(
            &db,
            custody,
            &supervisor_sessions,
            &provider_dispatcher,
            &request,
        ))
    })
}

/// One configured supervisor framed IPC endpoint.
struct SupervisorBridgeOptions {
    address: SupervisorBridgeAddress,
    token: String,
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

/// Parse `--supervisor-framed-addr` as `<host:port>` or `unix:<path>`.
fn parse_supervisor_address(raw: &str) -> Result<SupervisorBridgeAddress, String> {
    if let Some(path) = raw.strip_prefix("unix:") {
        #[cfg(unix)]
        {
            if path.is_empty() {
                return Err("--supervisor-framed-addr unix: requires a socket path".to_owned());
            }
            return Ok(SupervisorBridgeAddress::Unix(PathBuf::from(path)));
        }
        #[cfg(not(unix))]
        {
            let _ = path;
            return Err(
                "--supervisor-framed-addr unix: paths are not supported on this platform"
                    .to_owned(),
            );
        }
    }
    let mut resolved = raw.to_socket_addrs().map_err(|error| {
        format!("--supervisor-framed-addr must be <host:port> or unix:<path>: {error}")
    })?;
    resolved
        .next()
        .map(SupervisorBridgeAddress::Tcp)
        .ok_or_else(|| format!("--supervisor-framed-addr {raw} did not resolve to an address"))
}

/// Resolve the optional supervisor bridge endpoint from flags, then env.
fn resolve_supervisor_bridge(
    options: &ServeOptions,
) -> Result<Option<SupervisorBridgeOptions>, String> {
    let address = options
        .supervisor_framed_addr
        .clone()
        .or_else(|| non_empty_env(SUPERVISOR_FRAMED_ADDR_ENV));
    let token = options
        .supervisor_framed_token
        .clone()
        .or_else(|| non_empty_env(SUPERVISOR_FRAMED_TOKEN_ENV));
    let Some(address) = address else {
        if token.is_some() {
            return Err(format!(
                "--supervisor-framed-token requires --supervisor-framed-addr ({SUPERVISOR_FRAMED_ADDR_ENV})"
            ));
        }
        return Ok(None);
    };
    let token = token.ok_or_else(|| {
        format!(
            "--supervisor-framed-addr requires --supervisor-framed-token ({SUPERVISOR_FRAMED_TOKEN_ENV})"
        )
    })?;
    Ok(Some(SupervisorBridgeOptions {
        address: parse_supervisor_address(&address)?,
        token,
    }))
}

/// The background bridge event pump. Stopping sets the flag and joins the
/// thread, which wakes within one 100 ms receive poll.
struct SupervisorEventPump {
    stop_flag: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl SupervisorEventPump {
    fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for SupervisorEventPump {
    fn drop(&mut self) {
        self.stop();
    }
}

/// A connected supervisor bridge plus its push-event pump. Every supervisor
/// frame without `replyTo` is published verbatim onto the hostd event bus, so
/// connected WebSocket clients receive it as a normal `event` frame.
struct SupervisorAttachment {
    client: Arc<SupervisorBridgeClient>,
    pump: SupervisorEventPump,
}

fn map_scrollback_event(event: &Value) -> Option<ScrollbackEvent> {
    let event_type = event.get("type").and_then(Value::as_str)?;
    match event_type {
        "thread-output" => {
            let thread_id = event.get("threadId").and_then(Value::as_str)?.to_owned();
            let data = event.get("data").and_then(Value::as_str)?.to_owned();
            let output_length = event
                .get("outputLength")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let terminal_instance_id = event
                .get("terminalInstanceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let terminal_columns = event
                .get("terminalColumns")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok());
            let stream_commit = event
                .get("streamCommit")
                .and_then(|v| serde_json::from_value::<StreamCommitRef>(v.clone()).ok());
            Some(ScrollbackEvent::ThreadOutput {
                thread_id,
                data,
                output_length,
                terminal_instance_id,
                terminal_columns,
                stream_commit,
            })
        }
        "thread-reset" => Some(ScrollbackEvent::ThreadReset {
            thread_id: event.get("threadId").and_then(Value::as_str)?.to_owned(),
        }),
        "thread-exited" => Some(ScrollbackEvent::ThreadExited {
            thread_id: event.get("threadId").and_then(Value::as_str)?.to_owned(),
        }),
        _ => None,
    }
}

impl SupervisorAttachment {
    fn connect(
        options: &SupervisorBridgeOptions,
        events: Arc<EventBus>,
        scrollback: Option<Arc<TerminalScrollbackPersistence<EmbeddedDb>>>,
        db: Option<Arc<EmbeddedDb>>,
    ) -> Result<Self, String> {
        let client =
            SupervisorBridgeClient::connect(options.address.clone(), options.token.clone())
                .map_err(|error| format!("supervisor bridge refused: {error}"))?;
        let client = Arc::new(client);
        let receiver = client
            .take_event_receiver()
            .ok_or_else(|| "supervisor bridge event receiver unavailable".to_owned())?;
        let stop_flag = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop_flag);
        let handle = std::thread::Builder::new()
            .name("hostd-supervisor-events".to_owned())
            .spawn(move || {
                while !thread_stop.load(Ordering::SeqCst) {
                    match receiver.recv_timeout(Duration::from_millis(100)) {
                        Ok(event) => {
                            if let Some(sb) = &scrollback
                                && let Some(mapped) = map_scrollback_event(&event)
                            {
                                let _ = sb.handle_event(mapped);
                            }
                            if event.get("type").and_then(Value::as_str) == Some("thread-state")
                                && let Some(ref embedded_db) = db
                            {
                                let _ = embedded_db.persist_thread_state_event(&event);
                            }
                            events.publish(event);
                        }
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
            })
            .map_err(|error| format!("supervisor event pump failed to start: {error}"))?;
        Ok(Self {
            client,
            pump: SupervisorEventPump {
                stop_flag,
                handle: Some(handle),
            },
        })
    }

    /// Close the bridge, then stop and join the event pump.
    fn shutdown(&mut self) {
        let _ = self.client.close();
        self.pump.stop();
    }
}

/// Build the provider runtime dispatcher: the default Class 2/3 lanes plus
/// the Class 1 ACP manifests from `--acp-manifests <path>` when configured.
///
/// Without the flag the Class 1 manifest set is empty, so only the built-in
/// Class 2 native and Class 3 sidecar providers resolve.
fn resolve_provider_dispatcher(
    manifests_path: Option<&std::path::Path>,
) -> Result<ProviderRuntimeDispatcher, String> {
    let Some(path) = manifests_path else {
        return ProviderRuntimeDispatcher::from_manifests(Vec::new())
            .map_err(|error| format!("provider runtime dispatcher refused: {error}"));
    };
    let json = read_bounded_manifests(path)?;
    ProviderRuntimeDispatcher::from_manifests_json(&json).map_err(|error| {
        format!(
            "--acp-manifests {} is not a valid manifest document: {error}",
            path.display()
        )
    })
}

/// Read one `--acp-manifests` document, refusing anything past
/// [`ACP_MANIFESTS_MAX_BYTES`] before it can be buffered or parsed.
fn read_bounded_manifests(path: &std::path::Path) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|error| {
        format!(
            "--acp-manifests {} could not be read: {error}",
            path.display()
        )
    })?;
    let mut bytes = Vec::new();
    file.take(ACP_MANIFESTS_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| {
            format!(
                "--acp-manifests {} could not be read: {error}",
                path.display()
            )
        })?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > ACP_MANIFESTS_MAX_BYTES {
        return Err(format!(
            "--acp-manifests {} exceeds the {ACP_MANIFESTS_MAX_BYTES} byte limit",
            path.display()
        ));
    }
    String::from_utf8(bytes)
        .map_err(|_| format!("--acp-manifests {} is not valid UTF-8", path.display()))
}

fn build_execd_client(root: &std::path::Path, execd_path: Option<PathBuf>) -> Arc<ExecdClient> {
    let mut execd_cfg = ExecdClientConfig::new(root.join("execd-state"));
    execd_cfg.execd_binary = execd_path.or_else(|| ExecdClient::resolve_execd_binary(None));
    match ExecdClient::new(execd_cfg.clone()) {
        Ok(client) => Arc::new(client),
        Err(_) => {
            let mut fb = execd_cfg;
            fb.force_direct_fallback = true;
            Arc::new(ExecdClient::new(fb).unwrap_or_else(|_| {
                let mut last = ExecdClientConfig::new(root.join("execd-state"));
                last.force_direct_fallback = true;
                #[allow(clippy::expect_used)]
                ExecdClient::new(last).expect("direct fallback cannot fail")
            }))
        }
    }
}

fn build_scrollback_with_execd_acks(
    db: &Arc<EmbeddedDb>,
    execd: Option<&Arc<ExecdClient>>,
) -> Arc<TerminalScrollbackPersistence<EmbeddedDb>> {
    match execd {
        Some(client) => {
            let execd_for_ack = Arc::downgrade(client);
            Arc::new(TerminalScrollbackPersistence::new(
                Arc::clone(db),
                TerminalScrollbackOptions {
                    on_stream_committed: Some(Arc::new(move |ack| {
                        if let Some(execd) = execd_for_ack.upgrade() {
                            let _ = execd
                                .send_output_ack(&ack.execution_generation_id, ack.high_water_byte);
                        }
                    })),
                    ..Default::default()
                },
            ))
        }
        None => Arc::new(TerminalScrollbackPersistence::with_defaults(Arc::clone(db))),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_native_supervisor(
    root: &std::path::Path,
    execd: Arc<ExecdClient>,
    db: &Arc<EmbeddedDb>,
    settings: &Arc<SettingsAuthority>,
    events: &Arc<EventBus>,
    scrollback: &Arc<TerminalScrollbackPersistence<EmbeddedDb>>,
    sessions: &Arc<SupervisorSessionRegistry>,
    dispatcher: Option<&Arc<ProviderRuntimeDispatcher>>,
    options: &ServeOptions,
) -> Arc<NativeSupervisor> {
    let mut sidecar_cfg =
        SidecarHostConfig::new().with_electron_run_as_node(options.electron_run_as_node);
    if let Some(exec) = &options.supervisor_executable {
        sidecar_cfg = sidecar_cfg.with_node_executable(exec);
    }
    if let Some(script) =
        SidecarManager::resolve_sidecar_script(options.supervisor_entry.as_deref())
    {
        sidecar_cfg = sidecar_cfg.with_script_path(script);
    } else if let Some(entry) = &options.supervisor_entry {
        sidecar_cfg = sidecar_cfg.with_script_path(entry);
    }
    Arc::new(NativeSupervisor::with_components_full(
        root.to_path_buf(),
        Arc::clone(db),
        Arc::clone(events),
        Arc::clone(scrollback),
        Arc::clone(sessions),
        execd,
        dispatcher.map(Arc::clone),
        Some(sidecar_cfg),
        Some(Arc::clone(settings)),
    ))
}

fn resolve_serve_tls_config(
    root: &std::path::Path,
    settings: &SettingsAuthority,
) -> Option<Arc<rustls::ServerConfig>> {
    let env_cert = non_empty_env("PORACODE_TLS_CERT_PATH");
    let env_key = non_empty_env("PORACODE_TLS_KEY_PATH");
    let (cfg_cert, cfg_key, tls_requested) = settings
        .read_full()
        .ok()
        .and_then(|snap| snap.settings.get("remoteAccess").cloned())
        .map_or((None, None, false), |ra| {
            let cert = ra
                .get("tlsCertPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let key = ra
                .get("tlsKeyPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let enabled = ra
                .get("tlsEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || ra
                    .pointer("/tls/enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            (cert, key, enabled)
        });
    let cert_path = env_cert.or(cfg_cert);
    let key_path = env_key.or(cfg_key);
    if !tls_requested && cert_path.is_none() && key_path.is_none() {
        return None;
    }
    let loaded = poracode_hostd::managed_tls::dispatch(
        root,
        "host.tls.load",
        &json!({ "certPath": cert_path, "keyPath": key_path }),
    )
    .ok()?;
    if loaded.is_null() {
        return None;
    }
    poracode_hostd::managed_tls::server_config(&loaded).ok()
}

fn port_available(host: &str, port: u16) -> bool {
    std::net::TcpListener::bind((host, port)).is_ok()
}

fn bind_serve_listener(
    root: &std::path::Path,
    options: &ServeOptions,
    state: ServerState,
    tls_config: Option<Arc<rustls::ServerConfig>>,
) -> Result<HttpServer, String> {
    let target_port = if options.port != 0 || options.port_explicit || !options.server_banner {
        options.port
    } else if let Some(pref) = poracode_hostd::remote_profile::preferred_port(root, &options.host)
        .filter(|&p| port_available(&options.host, p))
    {
        pref
    } else {
        (49152_u16..=49252_u16)
            .find(|&p| port_available(&options.host, p))
            .unwrap_or(0)
    };
    HttpServer::bind_with_tls(&options.host, target_port, state, tls_config)
        .map_err(|e| e.to_string())
}

fn open_url_in_browser(url: &str) {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("cmd")
            .args(["/c", "start", "", url])
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

fn parse_ssh_pair_args(rest: &[String]) -> Option<(String, Option<String>)> {
    let mut root: Option<String> = None;
    let mut scope: Option<String> = None;
    let mut i = 0;
    while i < rest.len() {
        match rest[i].as_str() {
            "--root" => {
                let val = rest.get(i + 1)?;
                root = Some(val.clone());
                i += 2;
            }
            "--scope" => {
                let val = rest.get(i + 1)?;
                scope = Some(val.clone());
                i += 2;
            }
            _ => return None,
        }
    }
    root.map(|r| (r, scope))
}

fn run_serve(options: ServeOptions) -> Result<(), String> {
    let root = options
        .root
        .clone()
        .ok_or_else(|| "--serve requires --root <host_root_dir>".to_owned())?;
    let supervisor_options = resolve_supervisor_bridge(&options)?;
    let relay_options = resolve_relay(&options)?;
    let configured_hook_secret = options
        .hook_secret
        .clone()
        .or_else(|| non_empty_env(HOOK_SECRET_ENV));
    let hook_ingress_enabled = options.hook_ingress || configured_hook_secret.is_some();
    let hook_secret = if hook_ingress_enabled {
        Some(resolve_hook_secret(configured_hook_secret.as_deref()))
    } else {
        None
    };
    // The supervisor session registry and provider dispatcher are host state,
    // not data-root state: build them before taking the owner lease so a
    // refused manifest file cannot strand a lease or the embedded DB.
    let supervisor_sessions = Arc::new(SupervisorSessionRegistry::new());
    let provider_dispatcher = Arc::new(resolve_provider_dispatcher(
        options.acp_manifests.as_deref(),
    )?);
    install_signal_handlers()?;

    let mut lease = OwnerLease::acquire(&root).map_err(|e| format!("owner lease refused: {e}"))?;
    // Diagnostics go to `<root>/logs/host.log` for `poracode-cli logs`. The
    // owner lease is already held, so only the active owner writes here.
    let mut host_log = HostLog::open(&root);
    host_log.write(&format!(
        "starting root={} host={} port={}",
        root.display(),
        options.host,
        options.port
    ));
    let mut fence = match lease.acquire_data_fence() {
        Ok(fence) => fence,
        Err(error) => {
            lease.release();
            return Err(format!("data fence refused: {error}"));
        }
    };
    let manifest_namespace = (options.profile_namespace != "default"
        && !options.profile_namespace.trim().is_empty())
    .then_some(options.profile_namespace.as_str());
    if let Err(error) = ensure_host_root_manifest(&root, manifest_namespace) {
        fence.release();
        lease.release();
        return Err(format!("host root manifest failed: {error}"));
    }

    // Embedded host database: opened and migrated in-process; the owner
    // lease above already guarantees this process is the sole owner.
    let database_path = options
        .database
        .clone()
        .unwrap_or_else(|| root.join("state.sqlite"));
    let db = match EmbeddedDb::open(&database_path) {
        Ok(db) => Arc::new(db),
        Err(error) => {
            fence.release();
            lease.release();
            return Err(format!("embedded database refused: {error}"));
        }
    };
    if let Err(error) = db.arm_runtime_persistence_epoch() {
        db.clean_shutdown();
        fence.release();
        lease.release();
        return Err(format!("runtime persistence epoch refused: {error}"));
    }
    let auth = Arc::new(AuthStore::open(&root.join("remote-access-auth.json")));
    let settings = match SettingsAuthority::open_with_legacy_db(&root, Some(&db)) {
        Ok(settings) => Arc::new(settings),
        Err(error) => {
            db.clean_shutdown();
            fence.release();
            lease.release();
            return Err(format!("settings authority refused: {error}"));
        }
    };
    let serve_execd = supervisor_options
        .is_none()
        .then(|| build_execd_client(&root, options.execd.clone()));
    let scrollback = build_scrollback_with_execd_acks(&db, serve_execd.as_ref());
    let _scrollback_worker = scrollback.spawn_flush_worker();
    let uploads = Arc::new(Mutex::new(Uploads::default()));
    let local_images = Arc::new(Mutex::new(LocalImages::default()));
    let image_store = Arc::new(Mutex::new(ImageStore::default()));
    let child_media = Arc::new(Mutex::new(ChildMedia::default()));
    let web = match &options.web_root {
        Some(web_root) => match StaticWeb::new(web_root) {
            Ok(web) => Some(Arc::new(web)),
            Err(error) => {
                db.clean_shutdown();
                fence.release();
                lease.release();
                return Err(format!("static web root refused: {error}"));
            }
        },
        None => None,
    };

    let mut supervisor = HelperSupervisor::new();
    let configured: [(&str, &Option<PathBuf>); 4] = [
        ("hostdb-writer", &options.hostdb_writer),
        ("execd", &options.execd),
        ("mcp-relay", &options.mcp_relay),
        ("credstore", &options.credstore),
    ];
    for (slot, path) in configured {
        if let Some(path) = path
            && let Err(error) = supervisor.probe(slot, path)
        {
            db.clean_shutdown();
            fence.release();
            lease.release();
            return Err(format!("helper {slot} verification failed: {error}"));
        }
    }

    if options.exit_on_stdin_eof {
        std::thread::spawn(|| {
            let stdin = std::io::stdin();
            let mut input = stdin.lock();
            let mut buffer = [0u8; 1024];
            loop {
                match input.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
            request_shutdown();
        });
    }

    let mut state = ServerState::new(lease.generation().to_owned(), supervisor.infos_json())
        .with_host_mode(options.host_mode.clone())
        .with_db(Arc::clone(&db))
        .with_auth(Arc::clone(&auth))
        .with_base_dir(root.clone())
        .with_supervisor_sessions(Arc::clone(&supervisor_sessions))
        .with_provider_dispatcher(Arc::clone(&provider_dispatcher));
    if let Some(web) = web {
        state = state.with_web(web);
    }
    // The bus must exist before the bridge connects so the push-event pump
    // and every WebSocket subscriber share one event log.
    let events = Arc::new(EventBus::new());
    let mut supervisor_attachment = match &supervisor_options {
        Some(options) => {
            match SupervisorAttachment::connect(
                options,
                Arc::clone(&events),
                Some(Arc::clone(&scrollback)),
                Some(Arc::clone(&db)),
            ) {
                Ok(attachment) => Some(attachment),
                Err(error) => {
                    let _ = scrollback.drain(None);
                    db.clean_shutdown();
                    fence.release();
                    lease.release();
                    return Err(error);
                }
            }
        }
        None => None,
    };
    let computer_use = Arc::new(poracode_hostd::computer_use::ComputerUseService::new());
    poracode_hostd::computer_use::install_settings_listener(&computer_use, &settings);
    let native_supervisor = if supervisor_attachment.is_none() {
        let explicit_dispatcher = options
            .acp_manifests
            .is_some()
            .then_some(&provider_dispatcher);
        let execd = serve_execd.unwrap_or_else(|| build_execd_client(&root, options.execd.clone()));
        let native = build_native_supervisor(
            &root,
            execd,
            &db,
            &settings,
            &events,
            &scrollback,
            &supervisor_sessions,
            explicit_dispatcher,
            &options,
        );
        native.set_computer_use(Some(Arc::clone(&computer_use)));
        let native_weak = Arc::downgrade(&native);
        computer_use.set_pooled_identity_resolver(Some(Arc::new(move |metadata, server_id| {
            let Some(sup) = native_weak.upgrade() else {
                return Ok(None);
            };
            let req = json!({
                "metadata": metadata,
                "serverId": server_id,
            });
            poracode_hostd::computer_use::parse_pooled_identity_response(
                sup.try_dispatch("resolveMcpSessionIdentity", &req),
            )
        })));
        if let Some(helper_root) =
            poracode_hostd::computer_use::driver::resolve_default_helper_root()
        {
            let (locked_enabled, dim_display) =
                poracode_hostd::computer_use::read_initial_locked_use_flags(
                    Some(&settings),
                    Some(&db),
                );
            let cu_config = poracode_hostd::computer_use::ComputerUseConfig {
                helper_root_dir: helper_root,
                state_dir: root.join("computer-use"),
                locked_use_resources_dir: None,
                observation_settle_ms: None,
            };
            if let Err(err) =
                computer_use.configure_and_start(cu_config, locked_enabled, dim_display)
            {
                host_log.write(&format!("computer-use start failed: {err}"));
            }
        }
        Some(native)
    } else {
        None
    };
    state = state
        .with_events(Arc::clone(&events))
        .with_settings(Arc::clone(&settings))
        .with_computer_use(Arc::clone(&computer_use))
        .with_media_stores(uploads, local_images, image_store, child_media);
    if let Some(native) = &native_supervisor {
        state = state.with_native_supervisor(Arc::clone(native));
    }
    if let Some((secret, _)) = &hook_secret {
        state = state.with_hook_secret(secret.clone());
    }
    let mut build_identity = HostBuildIdentity::default_for(poracode_hostd::HELPER_VERSION, &root);
    if let Some(ver) = &options.build_version {
        build_identity.version = ver.clone();
    }
    if let Some(rev) = &options.build_revision {
        build_identity.source_revision = Some(rev.clone());
    }
    if let Some(sha) = &options.build_entrypoint_sha256 {
        build_identity.entrypoint_sha256 = Some(sha.clone());
    }
    if let Some(broot) = &options.build_root {
        build_identity.root = broot.clone();
    }
    if let Some(kind) = &options.build_layout_kind {
        build_identity.layout_kind = kind.clone();
    }

    let mut durable_builder = DurableServices::new(
        DurableConfig {
            base_dir: root.clone(),
            database_path: database_path.clone(),
            host_id: lease.generation().to_owned(),
            owner_generation: lease.generation().to_owned(),
            profile_namespace: options.profile_namespace.clone(),
            mode: "headless".to_owned(),
            app_version: build_identity.version.clone(),
            http_base_url: None,
            ws_base_url: None,
            build: build_identity,
            staging: options.staging,
        },
        lease.custody(),
        Arc::clone(&db),
        Arc::clone(&events),
    )
    .with_settings(Arc::clone(&settings))
    .with_auth(Arc::clone(&auth));
    if let Some(native) = &native_supervisor {
        durable_builder = durable_builder.with_native_supervisor(Arc::clone(native));
    }
    if let Some(attachment) = &supervisor_attachment {
        state = state.with_supervisor_bridge(Arc::clone(&attachment.client));
        durable_builder = durable_builder.with_supervisor_bridge(Arc::clone(&attachment.client));
    }
    let tls_config = resolve_serve_tls_config(&root, &settings);
    let tls_enabled = tls_config.is_some();
    state = state.with_tls_enabled(tls_enabled);
    if let Some(ver) = &options.build_version {
        state = state.with_app_version(ver.clone());
    }
    let durable = Arc::new(durable_builder);
    state = state.with_durable(Arc::clone(&durable));
    let staging_barrier = if options.staging {
        Some(Arc::new((Mutex::new(false), Condvar::new())))
    } else {
        None
    };
    if options.host_control {
        let shutdown_cb = Arc::new(|| {
            request_shutdown();
        });
        let admit_cb = staging_barrier.as_ref().map(|barrier| {
            let b = Arc::clone(barrier);
            Arc::new(move || -> Result<(), String> {
                let (lock, cv) = &*b;
                let mut admitted = lock.lock().unwrap_or_else(|p| p.into_inner());
                *admitted = true;
                cv.notify_all();
                Ok(())
            }) as poracode_hostd::durable::AdmitCallback
        });
        durable.start_host_control_with_admit(Some(shutdown_cb), admit_cb)?;
    }
    if let Some(barrier) = &staging_barrier {
        println!(
            "{}",
            json!({
                "type": "staging",
                "ownerGeneration": lease.generation(),
                "schemaVersion": db.schema_version(),
            })
        );
        let _ = std::io::stdout().flush();
        let (lock, cv) = &**barrier;
        loop {
            if SHUTDOWN_SIGNAL.is_triggered() {
                durable.shutdown();
                db.clean_shutdown();
                fence.release();
                lease.release();
                return Ok(());
            }
            let admitted = lock.lock().unwrap_or_else(|p| p.into_inner());
            if *admitted {
                break;
            }
            let (_guard, _) = cv
                .wait_timeout(admitted, Duration::from_millis(200))
                .unwrap_or_else(|p| p.into_inner());
        }
    }
    let _ = durable.start_background_loops();
    let standalone_push_id = poracode_hostd::remote_profile::identity(&root, "Poracode")
        .ok()
        .and_then(|v| v["desktopId"].as_str().map(str::to_owned))
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| lease.generation().to_owned());
    let mut push_coordinator = poracode_hostd::web_push::PushCoordinator::new(
        root.clone(),
        Arc::clone(&db),
        Some(Arc::clone(&settings)),
        Arc::clone(&events),
        standalone_push_id,
    )
    .spawn();
    let server = match bind_serve_listener(&root, &options, state, tls_config) {
        Ok(server) => server,
        Err(error) => {
            durable.shutdown();
            db.clean_shutdown();
            fence.release();
            lease.release();
            return Err(format!(
                "failed to bind {}:{}: {error}",
                options.host, options.port
            ));
        }
    };
    let addr = match server.local_addr() {
        Ok(addr) => addr,
        Err(error) => {
            durable.shutdown();
            db.clean_shutdown();
            fence.release();
            lease.release();
            return Err(format!("failed to read bound address: {error}"));
        }
    };
    if options.server_banner {
        let _ = poracode_hostd::remote_profile::remember_port(&root, &options.host, addr.port());
    }
    let http_scheme = if tls_enabled { "https" } else { "http" };
    let ws_scheme = if tls_enabled { "wss" } else { "ws" };
    durable.set_control_ready(Some(format!(
        "{http_scheme}://{}:{}",
        addr.ip(),
        addr.port()
    )));

    let custody = lease.custody();
    let mut framed_ipc = None;
    let mut framed_ipc_token = None;
    if options.framed_ipc {
        let (token, generated) = resolve_framed_ipc_token(options.framed_ipc_token.as_deref());
        match FramedIpcListener::bind(
            framed_ipc_handler(
                Arc::clone(&db),
                custody,
                Arc::clone(&supervisor_sessions),
                Arc::clone(&provider_dispatcher),
            ),
            token.clone(),
        ) {
            Ok(listener) => {
                framed_ipc = Some(listener);
                framed_ipc_token = Some((token, generated));
            }
            Err(error) => {
                db.clean_shutdown();
                fence.release();
                lease.release();
                return Err(format!("failed to bind framed IPC listener: {error}"));
            }
        }
    }
    // Mint the pairing credential before the relay registration: a failed
    // startup must not leave a live relay registration behind.
    let pairing = if options.mint_pairing_token {
        let mint_result = match options.session_ttl_ms {
            Some(ttl_ms) => auth.mint_pairing_with_options(
                PairingOptions {
                    scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                    label: None,
                    ttl_ms: PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: Some(ttl_ms),
                },
                false,
            ),
            None => auth.mint_pairing(),
        };
        match mint_result {
            Ok((pairing_token, pairing_expires_at, _id)) => {
                Some((pairing_token, pairing_expires_at))
            }
            Err(error) => {
                if let Some(listener) = framed_ipc.as_mut() {
                    listener.shutdown();
                }
                db.clean_shutdown();
                fence.release();
                lease.release();
                return Err(format!("pairing token mint refused: {error}"));
            }
        }
    } else {
        None
    };
    // The relay link starts last: the local listener address is known and the
    // IPC and pairing setup succeeded, so a startup failure cannot strand a
    // relay registration.
    let mut relay_attachment = match &relay_options {
        Some(relay_options) => match RelayAttachment::connect(relay_options, addr) {
            Ok(attachment) => Some(attachment),
            Err(error) => {
                if let Some(listener) = framed_ipc.as_mut() {
                    listener.shutdown();
                }
                if let Some(attachment) = supervisor_attachment.as_mut() {
                    attachment.shutdown();
                }
                db.clean_shutdown();
                fence.release();
                lease.release();
                return Err(error);
            }
        },
        None => None,
    };
    let mut ready = json!({
        "type": "ready",
        "host": addr.ip().to_string(),
        "port": addr.port(),
        "ownerGeneration": lease.generation(),
        "custody": {
            "hostRootId": custody.host_root_id_hex(),
            "fencingEpoch": custody.fencing_epoch().0,
        },
        "helpers": supervisor.infos_json(),
        "schemaVersion": db.schema_version(),
    });
    if let Some(listener) = &framed_ipc
        && let Some(object) = ready.as_object_mut()
    {
        let mut framed = json!({
            "transport": "tcp",
            "host": listener.local_addr().ip().to_string(),
            "port": listener.local_addr().port(),
        });
        // Only an auto-generated token is echoed; an explicitly configured
        // token is already known to the supervisor and never reprinted.
        if let Some((token, true)) = &framed_ipc_token
            && let Some(framed_object) = framed.as_object_mut()
        {
            framed_object.insert("token".to_owned(), json!(token));
            framed_object.insert("tokenGenerated".to_owned(), json!(true));
        }
        object.insert("framedIpc".to_owned(), framed);
    }
    if supervisor_attachment.is_some()
        && let Some(object) = ready.as_object_mut()
    {
        object.insert("supervisorBridge".to_owned(), json!(true));
    }
    if let Some(attachment) = &relay_attachment
        && let Some(object) = ready.as_object_mut()
    {
        object.insert("relay".to_owned(), attachment.ready_json());
    }
    if let Some((secret, generated)) = &hook_secret
        && let Some(object) = ready.as_object_mut()
    {
        let mut ingress = json!({
            "url": format!("http://127.0.0.1:{}/v1/agent-event", addr.port()),
            "protocolVersion": poracode_hostd::AGENT_EVENT_PROTOCOL_VERSION,
        });
        // Only an auto-generated secret is echoed; an explicitly configured
        // secret is already known to the supervisor and never reprinted.
        if *generated && let Some(ingress_object) = ingress.as_object_mut() {
            ingress_object.insert("secret".to_owned(), json!(secret));
            ingress_object.insert("secretGenerated".to_owned(), json!(true));
        }
        object.insert("hookIngress".to_owned(), ingress);
    }
    if let Some((pairing_token, pairing_expires_at)) = &pairing
        && let Some(object) = ready.as_object_mut()
    {
        object.insert("pairingToken".to_owned(), json!(pairing_token));
        object.insert("pairingExpiresAt".to_owned(), json!(pairing_expires_at));
    }
    // Consumers may tail the log as soon as stdout announces readiness.
    host_log.write(&format!(
        "ready {http_scheme}://{}:{} ownerGeneration={} schemaVersion={}",
        addr.ip(),
        addr.port(),
        lease.generation(),
        db.schema_version()
    ));
    println!("{ready}");
    if options.server_banner {
        println!(
            "[poracode-server] listening at:      {http_scheme}://{}:{}",
            addr.ip(),
            addr.port()
        );
        println!(
            "[poracode-server] websocket at:      {ws_scheme}://{}:{}",
            addr.ip(),
            addr.port()
        );
    }
    let _ = std::io::stdout().flush();
    if options.open {
        let open_host = if addr.ip().is_unspecified() {
            "127.0.0.1".to_owned()
        } else {
            addr.ip().to_string()
        };
        open_url_in_browser(&format!("{http_scheme}://{open_host}:{}", addr.port()));
    }

    server.serve_with_signal(SHUTDOWN_SIGNAL.flag(), &SHUTDOWN_SIGNAL);

    // Upgraded WS handlers poll the shared shutdown flag (1001 Close); wait
    // briefly for them to drain so the WAL checkpoint below cannot race a
    // live connection.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while server.ws_active() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    if let Some(listener) = framed_ipc.as_mut() {
        listener.shutdown();
    }
    if let Some(attachment) = relay_attachment.as_mut() {
        attachment.shutdown();
    }
    if let Some(attachment) = supervisor_attachment.as_mut() {
        attachment.shutdown();
    }
    durable.shutdown();
    push_coordinator.shutdown();
    if let Some(native) = &native_supervisor {
        native.clean_shutdown();
    }
    computer_use.dispose();
    let _ = scrollback.drain(None);
    supervisor.shutdown(options.shutdown_drain_ms);
    // Clean embedded-DB shutdown (WAL checkpoint) before the fence drops.
    db.clean_shutdown();
    fence.release();
    // The owner lease is released last: after the fence, no new owner can
    // take the root while data access was still being torn down.
    lease.release();
    host_log.write("shutdown");
    Ok(())
}

fn serve_managed(
    root: &std::path::Path,
    generation: &str,
    lease: &OwnerLease,
) -> Result<(), String> {
    // Public listeners require an explicit bind on this generation’s private pipe.
    let mut listeners = poracode_hostd::managed_listener::Listeners::default();
    let mut auth = poracode_hostd::managed_auth::ManagedAuth::default();
    let mut supervisor = poracode_hostd::managed_supervisor::Supervisor::default();
    let mut mdns = poracode_hostd::mdns::MdnsAdvertiser::default();
    let mut child_media = poracode_hostd::child_media::ChildMedia::default();
    let mut local_images = poracode_hostd::local_image::LocalImages::default();
    let mut images = poracode_hostd::image_store::ImageStore::default();
    let mut uploads = poracode_hostd::managed_upload::Uploads::default();
    let mut routes = poracode_hostd::managed_routes::ManagedRoutes::default();
    poracode_hostdb_writer::stdio::serve_with_host(&root.join("state.sqlite"), move |op, params| {
        use poracode_hostdb_writer::stdio::HostReply;
        if op == "host.tailscale.run" {
            return poracode_hostd::managed_supervisor::tailscale::dispatch(params);
        }
        if op.starts_with("host.localImage.") {
            return local_images.dispatch(op, params);
        }
        if op.starts_with("host.childMedia.") {
            return child_media.dispatch(op, params);
        }
        if op.starts_with("host.imagePreview.") || op.starts_with("host.imageVariant.") {
            return images.dispatch(root, op, params);
        }
        if op.starts_with("host.upload.") || op == "host.attachment.saveEmpty" {
            return uploads.dispatch(root, op, params);
        }
        if op.starts_with("host.supervisor.") {
            return supervisor.dispatch(root, op, params);
        }
        let result = match op {
            "host.custody" => Ok(serde_json::json!({
                "ownerGeneration": generation,
                "writerGeneration": lease.generation(),
                "fencingEpoch": lease.custody().fencing_epoch().0,
            })),
            _ if op.starts_with("host.remote.") => {
                poracode_hostd::remote_profile::dispatch(root, op, params)
            }
            "host.forwardOriginSecret" => {
                poracode_hostd::managed_secret::read_or_create(root).map(serde_json::Value::String)
            }
            _ if op.starts_with("host.mdns.") => mdns.dispatch(op, params),
            _ if op.starts_with("host.listener.") => listeners.dispatch(op, params),
            _ if op.starts_with("host.settings.") => {
                poracode_hostd::managed_settings::dispatch(root, op, params)
            }
            "host.prWatch.evaluate" => poracode_hostd::managed_pr_watch::evaluate(params),
            "host.tls.load" | "host.tls.probe" => {
                poracode_hostd::managed_tls::dispatch(root, op, params)
            }
            "host.audit.append" => poracode_hostd::managed_audit::append_events(root, params),
            _ if op.starts_with("host.push.") => {
                poracode_hostd::managed_push::dispatch(root, op, params)
            }
            _ if op.starts_with("host.auth.") => auth.dispatch(root, op, params),
            _ if op.starts_with("host.route.") => routes.dispatch(root, op, params, &mut auth),
            _ => Err("Unknown managed host operation.".into()),
        }?;
        if op == "host.route.match"
            && result["security"]["allowed"] == true
            && result["route"].is_null()
        {
            return Ok(poracode_hostd::managed_static::route(params, result));
        }
        Ok(HostReply::Ready(result))
    })
}

// One process holds the outer locks across key preparation, database service
// and final cleanup. EOF cancels an admission that never reached storage.
fn own_profile(
    root: &std::path::Path,
    desktop: bool,
    desktop_requests: bool,
) -> Result<(), String> {
    use poracode_hostd::ownership::ProfileAdmission;
    install_signal_handlers()?;
    let profile = match ProfileAdmission::acquire(root) {
        Ok(profile) => profile,
        Err(error) => {
            let message = error.to_string();
            let code = if message.contains("data custody held") {
                "data-busy"
            } else if message.contains("held by another owner") {
                "owner-busy"
            } else {
                "invalid-profile"
            };
            println!("{}", serde_json::json!({"code":code,"message":message}));
            return Err(message);
        }
    };
    let generation = profile.generation().to_owned();
    if desktop {
        let _namespace = profile.into_desktop_namespace();
        println!("{}", serde_json::json!({"generation": generation}));
        return if desktop_requests {
            serve_desktop_owner(root, &generation)
        } else {
            wait_for_owner_close()
        };
    }
    if !confirm_admission(
        &generation,
        poracode_hostd::remote_profile::initial_ports(root),
    )? {
        return Ok(());
    }
    let (lease, _fence) = profile.open().map_err(|e| e.to_string())?;
    serve_managed(root, &generation, &lease)?;
    wait_for_owner_close()
}

const DESKTOP_OWNER_REQUEST_MAX_BYTES: u64 = 16 * 1024;

/// Keep the desktop namespace lease while serving a deliberately tiny private
/// request surface. No source path crosses this pipe: the operation derives
/// it from the owned root and can only checkpoint the legacy sibling database.
fn serve_desktop_owner(root: &std::path::Path, generation: &str) -> Result<(), String> {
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
            poracode_hostd::promotion::checkpoint_plain_root_database(root)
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

fn confirm_admission(generation: &str, ports: serde_json::Value) -> Result<bool, String> {
    println!(
        "{}",
        serde_json::json!({"generation":generation,"ports":ports})
    );
    let mut line = String::new();
    if std::io::stdin()
        .read_line(&mut line)
        .map_err(|e| e.to_string())?
        == 0
    {
        return Ok(false);
    }
    if line.trim() != generation {
        return Err("profile admission generation mismatch".into());
    }
    Ok(true)
}

fn wait_for_owner_close() -> Result<(), String> {
    // A storage shutdown can precede the last service cleanup. Only owner
    // close (or process death) may release this profile.
    let mut byte = [0u8; 1];
    if std::io::stdin()
        .read(&mut byte)
        .map_err(|e| e.to_string())?
        != 0
    {
        return Err("unexpected frame after shutdown".into());
    }
    Ok(())
}

fn run_sqlite_op(args: &[String]) -> Result<(), String> {
    let mode = args.first().map(String::as_str).unwrap_or_default();
    let mut database: Option<PathBuf> = None;
    let mut destination: Option<PathBuf> = None;
    let mut lease_path: Option<PathBuf> = None;
    let mut custody = false;
    let mut index = 1;
    while index < args.len() {
        let arg = args[index].as_str();
        let (name, inline) = match arg.split_once('=') {
            Some((name, value)) => (name, Some(value.to_owned())),
            None => (arg, None),
        };
        match name {
            "--database" => {
                database = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--database",
                )?));
            }
            "--destination" => {
                destination = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--destination",
                )?));
            }
            "--lease-path" => {
                lease_path = Some(PathBuf::from(flag_value(
                    args,
                    &mut index,
                    inline,
                    "--lease-path",
                )?));
            }
            "--custody" => {
                if inline.is_some() {
                    return Err("--custody does not take a value".to_owned());
                }
                custody = true;
            }
            other => return Err(format!("unknown argument for {mode}: {other}")),
        }
        index += 1;
    }
    match mode {
        "--read-schema-version" => {
            let db = database
                .as_deref()
                .ok_or_else(|| "--read-schema-version requires --database <path>".to_owned())?;
            let version = poracode_hostd::sqlite_ops::read_schema_version(db)
                .map_err(|error| error.to_string())?;
            println!("{}", json!({ "schemaVersion": version }));
            Ok(())
        }
        "--backup-database" => {
            let db = database
                .as_deref()
                .ok_or_else(|| "--backup-database requires --database <path>".to_owned())?;
            let dest = destination
                .as_deref()
                .ok_or_else(|| "--backup-database requires --destination <path>".to_owned())?;
            let version = poracode_hostd::sqlite_ops::backup_database(db, dest, custody)?;
            println!("{}", json!({ "schemaVersion": version }));
            Ok(())
        }
        "--checkpoint-snapshot" => {
            let db = database
                .as_deref()
                .ok_or_else(|| "--checkpoint-snapshot requires --database <path>".to_owned())?;
            poracode_hostd::sqlite_ops::checkpoint_snapshot(db)?;
            println!("{}", json!({ "ok": true }));
            Ok(())
        }
        "--finalize-custody-snapshot" => {
            let db = database.as_deref().ok_or_else(|| {
                "--finalize-custody-snapshot requires --database <path>".to_owned()
            })?;
            let version = poracode_hostd::sqlite_ops::finalize_custody_snapshot(db)?;
            println!("{}", json!({ "schemaVersion": version }));
            Ok(())
        }
        "--probe-lease" => {
            let path = lease_path
                .as_deref()
                .ok_or_else(|| "--probe-lease requires --lease-path <path>".to_owned())?;
            println!("{}", poracode_hostd::sqlite_ops::probe_lease(path));
            Ok(())
        }
        _ => Err(format!("unsupported sqlite operation: {mode}")),
    }
}

fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(windows)]
    if let [mode, distro] = args.as_slice()
        && mode == "--internal-read-wsl-resolv-conf"
    {
        return poracode_hostd::managed_supervisor::internal_read_resolv_conf(distro);
    }
    if let [mode, flag] = args.as_slice()
        && mode == "--ssh-transport"
        && flag == "--cancel-on-stdin-eof"
    {
        return poracode_hostd::managed_ssh::serve_with_cancel_on_eof(true)
            .map_err(|e| e.to_string());
    }
    if let [mode] = args.as_slice() {
        match mode.as_str() {
            "--ssh-transport" => {
                return poracode_hostd::managed_ssh::serve().map_err(|e| e.to_string());
            }
            "--ssh-environment-v1" => {
                return poracode_hostd::managed_ssh::serve_environment();
            }
            "--ssh-pick-port" => {
                return poracode_hostd::managed_ssh::run_ssh_pick_port();
            }
            "--wsl-staging-v1" => {
                return poracode_hostd::native_supervisor::wsl::serve_wsl_staging();
            }
            "--remote-http-bridge-v1" => {
                return poracode_hostd::remote_http_bridge::serve();
            }
            "--device-hub-stdio" => return poracode_hostd::device_hub::serve(),
            "--device-preview-stdio" => return poracode_hostd::device_preview::serve(),
            "--usage-http-stdio" => return poracode_hostd::usage_http::serve(),
            "--plugin-digest-stdio" => {
                return poracode_hostd::managed_supervisor::serve_plugin_digest();
            }
            "--dev-servers-stdio" => return poracode_hostd::dev_servers::serve(),
            "--device-launch-stdio" => return poracode_hostd::device_launch::serve(),
            "--forward-stdio" => return poracode_hostd::forward_gateway::serve(),
            "--runtime-download-stdio" => return poracode_hostd::runtime_download::serve(),
            "--push-gateway-stdio" => return poracode_hostd::push_gateway::serve(),
            "--forge-http-stdio" => return poracode_forge_http::serve(),
            "--provider-registry-stdio" => return poracode_hostd::provider_registry::serve(),
            "--mcp-private-temp-stdio" => return poracode_hostd::mcp_private_temp::serve(),
            "--windows-registry-path-stdio" => {
                return poracode_hostd::windows_path::serve_stdio().map_err(|e| e.to_string());
            }
            "--provider-store-read" => {
                return poracode_hostd::provider_store::serve()
                    .map_err(|_| "Provider store unavailable".to_owned());
            }
            "--offline-import-stdio" => return poracode_hostd::import_database::serve(),
            "--queue-spill" => {
                return poracode_hostd::queue_spill::serve().map_err(|e| e.to_string());
            }
            "--one-shot-transport" => {
                return poracode_supervisor::provider_transport::serve_provider_transport(
                    "one-shot",
                )
                .map_err(|e| e.to_string());
            }
            "--acp-terminal" => {
                return poracode_supervisor::acp_terminal::serve().map_err(|e| e.to_string());
            }
            "--acp-transport" => {
                return poracode_supervisor::acp_client::serve_acp_transport()
                    .map_err(|e| e.to_string());
            }
            "--codex-transport" => {
                return poracode_supervisor::codex_client::serve_codex_transport()
                    .map_err(|e| e.to_string());
            }
            "--pi-transport" => {
                return poracode_supervisor::pi_client::serve_pi_transport()
                    .map_err(|e| e.to_string());
            }
            "--muse-transport" => {
                return poracode_supervisor::muse_client::serve_muse_transport()
                    .map_err(|e| e.to_string());
            }
            "--shell-listeners-v1" => {
                // Keep listeners callable across a process-group SIGINT/SIGTERM
                // until the owner finishes `host.listener.stop`/`close` and closes stdin.
                install_signal_handlers()?;
                return poracode_hostd::managed_listener::serve_shell().map_err(|e| e.to_string());
            }
            "--tls-probe-stdio" => {
                return poracode_hostd::managed_tls::serve_probe();
            }
            _ => {}
        }
    }
    if args.first().map(String::as_str) == Some("--ssh-pair")
        && let Some((root, preset)) = parse_ssh_pair_args(&args[1..])
    {
        return poracode_hostd::managed_ssh::run_ssh_pair(
            std::path::Path::new(&root),
            preset.as_deref(),
        );
    }
    if let [mode, flag, root] = args.as_slice()
        && mode == "--ssh-owner-status"
        && flag == "--root"
    {
        return poracode_hostd::managed_ssh::run_ssh_owner_status(std::path::Path::new(root));
    }
    if let [mode, flag, root] = args.as_slice()
        && mode == "--host-stop"
        && flag == "--root"
    {
        return poracode_hostd::managed_ssh::run_host_stop(std::path::Path::new(root));
    }
    if args
        .first()
        .is_some_and(|mode| mode == "--local-image-thumb-v1")
    {
        return poracode_hostd::local_image_thumb::serve_cli(&args);
    }
    if let [mode, root] = args.as_slice()
        && mode == "--drain-audit-v1"
    {
        let request = serde_json::from_reader(std::io::stdin().lock().take(64 * 1024 * 1024))
            .map_err(|e| e.to_string())?;
        return poracode_hostd::managed_audit::append(std::path::Path::new(root), &request)
            .map(|_| ());
    }
    if let [mode, root, version, digest] = args.as_slice()
        && matches!(
            mode.as_str(),
            "--own-headless-v1" | "--own-desktop-v1" | "--own-desktop-v2"
        )
    {
        use poracode_hostdb_writer::migrations::{LATEST_SCHEMA_VERSION, registry_digest};
        if *version != LATEST_SCHEMA_VERSION.to_string() || *digest != registry_digest() {
            return Err("managed host database registry mismatch".into());
        }
        let desktop = mode != "--own-headless-v1";
        return own_profile(
            std::path::Path::new(root),
            desktop,
            mode == "--own-desktop-v2",
        );
    }
    if args
        .first()
        .is_some_and(|mode| matches!(mode.as_str(), "--managed-stdio-v2" | "--own-writer-v1"))
    {
        let [mode, root, generation, version, digest] = args.as_slice() else {
            return Err(
                "expected managed root, owner generation, schema version and registry digest"
                    .into(),
            );
        };
        use poracode_hostdb_writer::migrations::{LATEST_SCHEMA_VERSION, registry_digest};
        if *version != LATEST_SCHEMA_VERSION.to_string() || *digest != registry_digest() {
            return Err("managed host database registry mismatch".into());
        }
        // A terminal interrupt or service stop can reach the whole process
        // group. The launcher still has final writes to send. In managed mode
        // only its shutdown frame or pipe EOF ends the request loop. Keep the
        // child in the group so a hard kill can still reach a hung writer.
        install_signal_handlers()?;
        let root = std::path::Path::new(root);
        let (lease, _fence) =
            poracode_hostd::ownership::managed_custody(root, generation, mode == "--own-writer-v1")
                .map_err(|e| e.to_string())?;
        if mode == "--own-writer-v1" {
            if confirm_admission(lease.generation(), serde_json::Value::Null)? {
                serve_managed(root, generation, &lease)?;
                wait_for_owner_close()?;
            }
            return Ok(());
        }
        return serve_managed(root, generation, &lease);
    }
    if args.first().is_some_and(|mode| {
        matches!(
            mode.as_str(),
            "--read-schema-version"
                | "--backup-database"
                | "--checkpoint-snapshot"
                | "--finalize-custody-snapshot"
                | "--probe-lease"
        )
    }) {
        return run_sqlite_op(&args);
    }
    if args.iter().any(|arg| arg == "--hello") {
        println!("{}", poracode_hostd::hello_line());
        return Ok(());
    }
    if args.iter().any(|arg| arg == "--desktop-ipc") {
        let options = parse_serve_args(&args)?;
        return run_desktop_ipc(options);
    }
    if !args.iter().any(|arg| arg == "--serve") {
        return Err(
            "usage: poracode-hostd --hello | --serve --root <dir> | --desktop-ipc --root <dir>"
                .to_owned(),
        );
    }
    let options = parse_serve_args(&args)?;
    run_serve(options)
}

enum DesktopCustody {
    Owned {
        lease: Box<OwnerLease>,
        fence: DataFence,
    },
    Delegated(DelegatedCustody),
}

impl DesktopCustody {
    fn generation(&self) -> &str {
        match self {
            DesktopCustody::Owned { lease, .. } => lease.generation(),
            DesktopCustody::Delegated(delegated) => delegated.generation(),
        }
    }

    fn custody(&self) -> CustodyGuard {
        match self {
            DesktopCustody::Owned { lease, .. } => lease.custody(),
            DesktopCustody::Delegated(delegated) => delegated.custody(),
        }
    }

    fn release(&mut self) {
        match self {
            DesktopCustody::Owned { lease, fence } => {
                fence.release();
                lease.release();
            }
            DesktopCustody::Delegated(delegated) => delegated.release(),
        }
    }
}

fn run_desktop_ipc(options: ServeOptions) -> Result<(), String> {
    let root = options
        .root
        .clone()
        .ok_or_else(|| "--desktop-ipc requires --root <host_root_dir>".to_owned())?;
    let supervisor_sessions = Arc::new(SupervisorSessionRegistry::new());
    let provider_dispatcher = Arc::new(resolve_provider_dispatcher(
        options.acp_manifests.as_deref(),
    )?);
    install_signal_handlers()?;

    let mut custody_holder = if options.delegated_owner {
        DesktopCustody::Delegated(
            DelegatedCustody::acquire(
                &root,
                options.data_fence.as_deref(),
                options.owner_generation.as_deref(),
            )
            .map_err(|e| format!("delegated data fence refused: {e}"))?,
        )
    } else {
        let mut lease =
            OwnerLease::acquire(&root).map_err(|e| format!("owner lease refused: {e}"))?;
        let fence = match lease.acquire_data_fence() {
            Ok(fence) => fence,
            Err(error) => {
                lease.release();
                return Err(format!("data fence refused: {error}"));
            }
        };
        let manifest_namespace = (options.profile_namespace != "default"
            && !options.profile_namespace.trim().is_empty())
        .then_some(options.profile_namespace.as_str());
        if let Err(error) = ensure_host_root_manifest(&root, manifest_namespace) {
            let mut fence = fence;
            fence.release();
            lease.release();
            return Err(format!("host root manifest failed: {error}"));
        }
        DesktopCustody::Owned {
            lease: Box::new(lease),
            fence,
        }
    };
    let mut host_log = HostLog::open(&root);
    host_log.write(&format!(
        "starting desktop-ipc root={} delegated={}",
        root.display(),
        options.delegated_owner
    ));
    let database_path = options
        .database
        .clone()
        .unwrap_or_else(|| root.join("state.sqlite"));
    let db = match EmbeddedDb::open(&database_path) {
        Ok(db) => Arc::new(db),
        Err(error) => {
            custody_holder.release();
            return Err(format!("embedded database refused: {error}"));
        }
    };
    if let Err(error) = db.arm_runtime_persistence_epoch() {
        db.clean_shutdown();
        custody_holder.release();
        return Err(format!("runtime persistence epoch refused: {error}"));
    }
    let auth = Arc::new(AuthStore::open(&root.join("remote-access-auth.json")));
    let settings = match SettingsAuthority::open_with_legacy_db(&root, Some(&db)) {
        Ok(settings) => Arc::new(settings),
        Err(error) => {
            db.clean_shutdown();
            custody_holder.release();
            return Err(format!("settings authority refused: {error}"));
        }
    };
    let events = Arc::new(EventBus::new());
    let _ = db.ensure_home_project(&events);
    let execd = build_execd_client(&root, options.execd.clone());
    let scrollback = build_scrollback_with_execd_acks(&db, Some(&execd));
    let _scrollback_worker = scrollback.spawn_flush_worker();
    let explicit_dispatcher = options
        .acp_manifests
        .is_some()
        .then_some(&provider_dispatcher);
    let native_supervisor = build_native_supervisor(
        &root,
        execd,
        &db,
        &settings,
        &events,
        &scrollback,
        &supervisor_sessions,
        explicit_dispatcher,
        &options,
    );
    let computer_use = Arc::new(poracode_hostd::computer_use::ComputerUseService::new());
    poracode_hostd::computer_use::install_settings_listener(&computer_use, &settings);
    native_supervisor.set_computer_use(Some(Arc::clone(&computer_use)));
    let owner_generation = custody_holder.generation().to_owned();
    let desktop_host_id = poracode_hostd::remote_profile::identity(&root, "Poracode Desktop")
        .ok()
        .and_then(|v| v["desktopId"].as_str().map(str::to_owned))
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| owner_generation.clone());
    let mut desktop_build = HostBuildIdentity::default_for(poracode_hostd::HELPER_VERSION, &root);
    if let Some(ver) = &options.build_version {
        desktop_build.version = ver.clone();
    }
    if let Some(rev) = &options.build_revision {
        desktop_build.source_revision = Some(rev.clone());
    }
    if let Some(sha) = &options.build_entrypoint_sha256 {
        desktop_build.entrypoint_sha256 = Some(sha.clone());
    }
    if let Some(broot) = &options.build_root {
        desktop_build.root = broot.clone();
    }
    if let Some(kind) = &options.build_layout_kind {
        desktop_build.layout_kind = kind.clone();
    }
    let app_version = desktop_build.version.clone();
    let push_desktop_id = desktop_host_id.clone();
    let durable = Arc::new(
        DurableServices::new(
            DurableConfig {
                base_dir: root.clone(),
                database_path,
                host_id: desktop_host_id,
                owner_generation: owner_generation.clone(),
                profile_namespace: options.profile_namespace.clone(),
                mode: "desktop".to_owned(),
                app_version: app_version.clone(),
                http_base_url: None,
                ws_base_url: None,
                build: desktop_build,
                staging: false,
            },
            custody_holder.custody(),
            Arc::clone(&db),
            Arc::clone(&events),
        )
        .with_settings(Arc::clone(&settings))
        .with_auth(Arc::clone(&auth))
        .with_native_supervisor(Arc::clone(&native_supervisor)),
    );
    let _ = durable.start_background_loops();
    let mut push_coordinator = poracode_hostd::web_push::PushCoordinator::new(
        root.clone(),
        Arc::clone(&db),
        Some(Arc::clone(&settings)),
        Arc::clone(&events),
        push_desktop_id,
    )
    .spawn();
    if options.host_control {
        let _ = durable.start_host_control(None);
    }

    let support = Arc::new(EmbeddedServiceSupport::new(
        root.clone(),
        Arc::clone(&db),
        Arc::clone(&auth),
        Arc::clone(&events),
    ));

    let web = match &options.web_root {
        Some(web_root) => StaticWeb::new(web_root).ok().map(Arc::new),
        None => None,
    };
    let app_controls_token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let app_controls = Arc::new(
        poracode_hostd::app_controls::AppControlsMcpServer::new(
            app_controls_token,
            app_version.clone(),
            Arc::clone(&db),
            Arc::clone(&events),
            None,
        )
        .with_native_supervisor(Arc::clone(&native_supervisor)),
    );
    let hook_secret_env = non_empty_env(HOOK_SECRET_ENV);
    let (hook_secret, _) = resolve_hook_secret(
        options
            .hook_secret
            .as_deref()
            .or(hook_secret_env.as_deref()),
    );
    let uploads = Arc::new(Mutex::new(Uploads::default()));
    let local_images = Arc::new(Mutex::new(LocalImages::default()));
    let image_store = Arc::new(Mutex::new(ImageStore::default()));
    let child_media = Arc::new(Mutex::new(ChildMedia::default()));
    let native_requests = Arc::new(NativeRequestManager::default());
    let host_capabilities = Arc::new(Mutex::new(None));

    let remote_access = Arc::new(DesktopRemoteAccessController::new(DesktopHttpRuntimeDeps {
        base_dir: root.clone(),
        owner_generation: owner_generation.clone(),
        db: Arc::clone(&db),
        auth: Arc::clone(&auth),
        settings: Arc::clone(&settings),
        events: Arc::clone(&events),
        durable: Arc::clone(&durable),
        native_supervisor: Arc::clone(&native_supervisor),
        supervisor_sessions,
        provider_dispatcher,
        uploads,
        local_images,
        image_store,
        child_media,
        web,
        app_controls: Some(app_controls),
        hook_secret: Some(hook_secret),
        app_version,
        service_support: Some(Arc::clone(&support)),
        native_requests: Some(Arc::clone(&native_requests)),
        host_capabilities: Arc::clone(&host_capabilities),
        computer_use: Some(Arc::clone(&computer_use)),
    }));

    let http_addr = match remote_access.start_initial() {
        Ok(addr) => addr,
        Err(err) => {
            native_supervisor.clean_shutdown();
            durable.shutdown();
            let _ = scrollback.drain(None);
            db.clean_shutdown();
            custody_holder.release();
            return Err(err);
        }
    };

    let service_ctx = Arc::new(
        HostdServiceContext::new(support, Arc::clone(&settings), Arc::clone(&durable))
            .with_remote_access(Arc::clone(&remote_access)),
    );
    service_ctx.set_listen_addr(http_addr);
    let service_ctx_for_init = Arc::clone(&service_ctx);
    let remote_access_for_init = Arc::clone(&remote_access);
    let host_capabilities_for_init = Arc::clone(&host_capabilities);
    let native_supervisor_for_init = Arc::clone(&native_supervisor);

    let supervisor_launcher = Arc::new(
        SupervisorLauncher::new(Arc::clone(&events), None)
            .with_native(Arc::clone(&native_supervisor)),
    );
    struct EventBusBrowserSink(Arc<EventBus>);
    impl BrowserEventSink for EventBusBrowserSink {
        fn on_browser_event(&self, event: &BackendBrowserEvent) -> Result<(), String> {
            let msg = match event {
                BackendBrowserEvent::Frame {
                    tab_id,
                    data,
                    metadata,
                } => json!({
                    "type": "browser-frame",
                    "tabId": tab_id,
                    "data": data,
                    "metadata": metadata,
                }),
                BackendBrowserEvent::State { state } => json!({
                    "type": "browser-state",
                    "state": state,
                }),
                BackendBrowserEvent::Status { status } => json!({
                    "type": "browser-mirror-status",
                    "status": status,
                }),
            };
            self.0.publish(msg);
            Ok(())
        }
    }
    let router = Arc::new(
        DesktopHostRouter::new(
            Arc::clone(&db),
            Arc::clone(&events),
            service_ctx,
            Arc::clone(&supervisor_launcher),
            Arc::clone(&native_requests),
            DesktopRouterOptions {
                supervisor_executable: options.supervisor_executable.clone(),
                electron_run_as_node: options.electron_run_as_node,
                expected_owner_pid: None,
                db_options: Default::default(),
            },
        )
        .with_computer_use(Arc::clone(&computer_use))
        .with_event_bridge()
        .with_browser_sink(Arc::new(EventBusBrowserSink(Arc::clone(&events))))
        .with_on_initialize(Arc::new(move |init| {
            let secret_key = init.supervisor.secret_storage_key.trim();
            if !secret_key.is_empty() {
                let _ = service_ctx_for_init.set_secret_storage_key(secret_key);
                let mut env_patch = std::collections::BTreeMap::new();
                env_patch.insert(
                    "PORACODE_SECRET_STORAGE_KEY".to_owned(),
                    secret_key.to_owned(),
                );
                native_supervisor_for_init.merge_extra_env(&env_patch);
            }
            if let Some(desktop) = &init.desktop {
                remote_access_for_init.configure_desktop_init(
                    Some(&desktop.channel),
                    desktop.dev_server_url.as_deref(),
                    Some(&init.supervisor.app_version),
                );
                if let Some(caps) = &desktop.host_capabilities {
                    *host_capabilities_for_init
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(caps.clone());
                }
            } else {
                remote_access_for_init.configure_desktop_init(
                    None,
                    None,
                    Some(&init.supervisor.app_version),
                );
            }
            Ok(())
        }))
        .with_on_dispose(Arc::new(request_shutdown)),
    );

    if options.exit_on_stdin_eof {
        std::thread::spawn(|| {
            let stdin = std::io::stdin();
            let mut input = stdin.lock();
            let mut buffer = [0u8; 256];
            while matches!(input.read(&mut buffer), Ok(n) if n > 0) {}
            request_shutdown();
        });
    }

    let (token, generated) = resolve_framed_ipc_token(options.framed_ipc_token.as_deref());
    let shutdown_arc = Arc::new(AtomicBool::new(false));
    let shutdown_bridge = Arc::clone(&shutdown_arc);
    std::thread::spawn(move || {
        SHUTDOWN_SIGNAL.wait();
        shutdown_bridge.store(true, Ordering::SeqCst);
    });
    let result = if options.desktop_fd3 {
        #[cfg(unix)]
        {
            use std::os::fd::FromRawFd;
            // Safety: `--fd3` explicitly contracts that the parent spawned
            // this child with an open duplex IPC pipe on file descriptor 3.
            #[allow(unsafe_code)]
            let fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(3) };
            let channel = DesktopIpcChannel::from_unix_fd(fd).map_err(|e| e.to_string())?;
            serve_desktop_channel(
                channel,
                Arc::clone(&router),
                &DesktopHandshakeConfig::child_pipe(),
                shutdown_arc,
            )
            .map_err(|e| e.to_string())
        }
        #[cfg(not(unix))]
        {
            Err("--fd3 is only supported on Unix platforms".to_owned())
        }
    } else {
        let mut listener = bind_desktop_tcp_listener(Arc::clone(&router), token.clone())
            .map_err(|e| format!("desktop IPC listener failed: {e}"))?;
        let ipc_addr = listener.local_addr();
        let mut desktop_obj = json!({
            "transport": "tcp",
            "host": ipc_addr.ip().to_string(),
            "port": ipc_addr.port(),
        });
        if generated && let Some(map) = desktop_obj.as_object_mut() {
            map.insert("token".to_owned(), json!(token));
            map.insert("tokenGenerated".to_owned(), json!(true));
        }
        println!(
            "{}",
            json!({
                "type": "ready",
                "host": http_addr.ip().to_string(),
                "port": http_addr.port(),
                "ownerGeneration": owner_generation,
                "desktopIpc": desktop_obj,
                "schemaVersion": db.schema_version(),
            })
        );
        let _ = std::io::stdout().flush();
        while !SHUTDOWN_SIGNAL.is_triggered() && !router.is_disposed() {
            SHUTDOWN_SIGNAL.wait();
        }
        listener.shutdown();
        Ok(())
    };

    request_shutdown();
    remote_access.shutdown();
    let _ = poracode_hostd::desktop_ipc::protocol::DesktopIpcRequestHandler::handle_dispose(
        router.as_ref(),
    );
    supervisor_launcher.clean_shutdown();
    native_supervisor.clean_shutdown();
    durable.shutdown();
    push_coordinator.shutdown();
    let _ = scrollback.drain(None);
    db.clean_shutdown();
    custody_holder.release();
    host_log.write("desktop-ipc shutdown");
    result
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let [mode, flag, raw_port] = args.as_slice()
        && mode == "--ssh-probe"
        && flag == "--port"
    {
        let Ok(port) = raw_port.parse::<u16>() else {
            eprintln!("poracode-hostd: invalid --port for --ssh-probe: {raw_port}");
            return ExitCode::from(1);
        };
        let code = poracode_hostd::managed_ssh::run_ssh_probe(port);
        return ExitCode::from(u8::try_from(code).unwrap_or(1));
    }
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("poracode-hostd: {error}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_only_paths_survive_encoding_and_normalization() {
        for path in [
            "/metrics",
            "/metrics?window=60",
            "/metrics/",
            "/metrics//",
            "/%6detrics",
            "/metrics%2F",
            "/api/../metrics",
            "/v1/agent-event",
            "/v1/agent-event?secret=x",
            "/v1/%61gent-event",
            "//v1//agent-event",
        ] {
            assert!(is_loopback_only_relay_path(path), "{path}");
        }
        for path in [
            "/healthz",
            "/metrics-extra",
            "/v1/agent-events",
            "/notmetrics",
        ] {
            assert!(!is_loopback_only_relay_path(path), "{path}");
        }
    }

    #[test]
    fn header_values_reject_control_characters() {
        assert!(valid_header_value("application/json"));
        for value in ["bad\0value", "bad\rvalue", "bad\nvalue", "bad\tvalue"] {
            assert!(!valid_header_value(value), "{value:?}");
        }
    }

    #[test]
    #[allow(clippy::expect_used)]
    fn acp_manifests_flag_loads_class1_manifests_and_refuses_invalid_documents() {
        let directory = tempfile::tempdir().expect("tempdir");
        let manifest_path = directory.path().join("manifests.json");
        std::fs::write(
            &manifest_path,
            json!([{
                "id": "qwen",
                "displayName": "Qwen Code",
                "binary": "qwen",
                "acpArgs": ["--acp"],
                "supportsMcp": true,
                "supportsSteering": false,
                "supportsSessionResume": true,
                "hookSupported": false
            }])
            .to_string(),
        )
        .expect("write manifests");

        let parsed = parse_serve_args(&[
            "--serve".to_owned(),
            "--root".to_owned(),
            "/tmp/hostd-root".to_owned(),
            "--acp-manifests".to_owned(),
            manifest_path.to_string_lossy().into_owned(),
        ])
        .expect("parse serve args");
        assert_eq!(
            parsed.acp_manifests.as_deref(),
            Some(manifest_path.as_path())
        );

        let dispatcher = resolve_provider_dispatcher(Some(&manifest_path)).expect("dispatcher");
        let plan = dispatcher.resolve("qwen").expect("class1 plan");
        assert_eq!(
            plan.class,
            poracode_hostd::supervisor_core::ProviderClass::Class1Acp
        );
        assert!(dispatcher.resolve("codex").is_ok());

        let defaults = resolve_provider_dispatcher(None).expect("default dispatcher");
        assert!(defaults.resolve("qwen").is_err());
        assert!(defaults.resolve("codex").is_ok());

        let broken_path = directory.path().join("broken.json");
        std::fs::write(&broken_path, "{not json").expect("write broken manifests");
        let error = match resolve_provider_dispatcher(Some(&broken_path)) {
            Ok(_) => String::new(),
            Err(error) => error,
        };
        assert!(
            error.contains("is not a valid manifest document"),
            "{error}"
        );

        let oversized_path = directory.path().join("oversized.json");
        let oversized = vec![b' '; usize::try_from(ACP_MANIFESTS_MAX_BYTES).expect("limit") + 1];
        std::fs::write(&oversized_path, oversized).expect("write oversized manifests");
        let error = match resolve_provider_dispatcher(Some(&oversized_path)) {
            Ok(_) => String::new(),
            Err(error) => error,
        };
        assert!(error.contains("exceeds the"), "{error}");
        assert!(error.contains("byte limit"), "{error}");
    }
}
