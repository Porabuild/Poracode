//! CLI entry point for `poracode-hostd`.
//!
//! `--hello` prints the fixed handshake JSON. `--serve --root <dir>` owns
//! the host root (exclusive owner lease + data fence), probes the
//! configured helpers, prints one ready JSON line, and serves the ops HTTP
//! surface until SIGTERM/SIGINT (or stdin EOF with `--exit-on-stdin-eof`):
//! HTTP stops accepting, supervised helpers drain within
//! `--shutdown-drain-ms`, the data fence is released, and the owner lease
//! is released last.

use std::io::{Read, Write};
use std::net::ToSocketAddrs;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::thread::JoinHandle;
use std::time::Duration;

use poracode_hostd::auth::AuthStore;
use poracode_hostd::db::EmbeddedDb;
use poracode_hostd::events::EventBus;
use poracode_hostd::framed_ipc::{FramedIpcHandler, FramedIpcListener};
use poracode_hostd::helpers::HelperSupervisor;
use poracode_hostd::http::{HttpServer, ServerState};
use poracode_hostd::ownership::{CustodyGuard, DataFence, OwnerLease};
use poracode_hostd::static_web::StaticWeb;
use poracode_hostd::supervisor_bridge::{SupervisorBridgeAddress, SupervisorBridgeClient};
use serde_json::{Value, json};

/// Environment fallback for the framed IPC shared session token.
const FRAMED_IPC_TOKEN_ENV: &str = "PORACODE_HOSTD_FRAMED_IPC_TOKEN";
/// Environment fallback for the supervisor's framed IPC address.
const SUPERVISOR_FRAMED_ADDR_ENV: &str = "PORACODE_HOSTD_SUPERVISOR_FRAMED_ADDR";
/// Environment fallback for the supervisor's framed IPC session token.
const SUPERVISOR_FRAMED_TOKEN_ENV: &str = "PORACODE_HOSTD_SUPERVISOR_FRAMED_TOKEN";
/// Environment fallback for the loopback hook-ingress bearer secret.
const HOOK_SECRET_ENV: &str = "PORACODE_HOSTD_HOOK_SECRET";

static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_shutdown_signal(_signal: libc::c_int) {
    SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
}

#[cfg(unix)]
fn install_signal_handlers() -> Result<(), String> {
    for signal in [libc::SIGINT, libc::SIGTERM] {
        // SAFETY: the handler only stores to a static AtomicBool, which is
        // async-signal-safe; registration itself runs on the main thread
        // before serving starts.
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

#[cfg(not(unix))]
fn install_signal_handlers() -> Result<(), String> {
    Ok(())
}

/// `<root>/logs/host.log`, the line-oriented owner diagnostics file
/// `poracode-cli logs` tails.
const HOST_LOG_RELATIVE_PATH: &str = "logs/host.log";
/// Cap on `host.log`; an oversized file is truncated before the next append
/// so a long-lived owner cannot grow it without bound.
const HOST_LOG_MAX_BYTES: u64 = 1024 * 1024;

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
    mint_pairing_token: bool,
    framed_ipc: bool,
    framed_ipc_token: Option<String>,
    supervisor_framed_addr: Option<String>,
    supervisor_framed_token: Option<String>,
    hook_ingress: bool,
    hook_secret: Option<String>,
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
        mint_pairing_token: false,
        framed_ipc: false,
        framed_ipc_token: None,
        supervisor_framed_addr: None,
        supervisor_framed_token: None,
        hook_ingress: false,
        hook_secret: None,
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
            "--mint-pairing-token" => {
                if inline.is_some() {
                    return Err("--mint-pairing-token does not take a value".to_owned());
                }
                options.mint_pairing_token = true;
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
            "--exit-on-stdin-eof" => {
                if inline.is_some() {
                    return Err("--exit-on-stdin-eof does not take a value".to_owned());
                }
                options.exit_on_stdin_eof = true;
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
fn dispatch_framed_ipc_request(db: &EmbeddedDb, custody: CustodyGuard, request: &Value) -> Value {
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

fn framed_ipc_handler(db: Arc<EmbeddedDb>, custody: CustodyGuard) -> Arc<FramedIpcHandler> {
    Arc::new(move |request: Value| Ok(dispatch_framed_ipc_request(&db, custody, &request)))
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

impl SupervisorAttachment {
    fn connect(options: &SupervisorBridgeOptions, events: Arc<EventBus>) -> Result<Self, String> {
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

fn run_serve(options: ServeOptions) -> Result<(), String> {
    let root = options
        .root
        .clone()
        .ok_or_else(|| "--serve requires --root <host_root_dir>".to_owned())?;
    let supervisor_options = resolve_supervisor_bridge(&options)?;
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
    let mut fence = match DataFence::acquire(&root) {
        Ok(fence) => fence,
        Err(error) => {
            lease.release();
            return Err(format!("data fence refused: {error}"));
        }
    };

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
    let auth = Arc::new(AuthStore::open(&root.join("remote-access-auth.json")));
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
            SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
        });
    }

    let mut state = ServerState::new(lease.generation().to_owned(), supervisor.infos_json())
        .with_db(Arc::clone(&db))
        .with_auth(Arc::clone(&auth))
        .with_base_dir(root.clone());
    if let Some(web) = web {
        state = state.with_web(web);
    }
    // The bus must exist before the bridge connects so the push-event pump
    // and every WebSocket subscriber share one event log.
    let events = Arc::new(EventBus::new());
    state = state.with_events(Arc::clone(&events));
    if let Some((secret, _)) = &hook_secret {
        state = state.with_hook_secret(secret.clone());
    }
    let mut supervisor_attachment = match &supervisor_options {
        Some(options) => match SupervisorAttachment::connect(options, Arc::clone(&events)) {
            Ok(attachment) => Some(attachment),
            Err(error) => {
                db.clean_shutdown();
                fence.release();
                lease.release();
                return Err(error);
            }
        },
        None => None,
    };
    if let Some(attachment) = &supervisor_attachment {
        state = state.with_supervisor_bridge(Arc::clone(&attachment.client));
    }
    let server = match HttpServer::bind(&options.host, options.port, state) {
        Ok(server) => server,
        Err(error) => {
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
            db.clean_shutdown();
            fence.release();
            lease.release();
            return Err(format!("failed to read bound address: {error}"));
        }
    };

    let custody = lease.custody();
    let mut framed_ipc = None;
    let mut framed_ipc_token = None;
    if options.framed_ipc {
        let (token, generated) = resolve_framed_ipc_token(options.framed_ipc_token.as_deref());
        match FramedIpcListener::bind(framed_ipc_handler(Arc::clone(&db), custody), token.clone()) {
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
    if options.mint_pairing_token {
        match auth.mint_pairing() {
            Ok((pairing_token, pairing_expires_at, _id)) => {
                if let Some(object) = ready.as_object_mut() {
                    object.insert("pairingToken".to_owned(), json!(pairing_token));
                    object.insert("pairingExpiresAt".to_owned(), json!(pairing_expires_at));
                }
            }
            Err(error) => {
                db.clean_shutdown();
                fence.release();
                lease.release();
                return Err(format!("pairing token mint refused: {error}"));
            }
        }
    }
    println!("{ready}");
    let _ = std::io::stdout().flush();
    host_log.write(&format!(
        "ready http://{}:{} ownerGeneration={} schemaVersion={}",
        addr.ip(),
        addr.port(),
        lease.generation(),
        db.schema_version()
    ));

    server.serve(&SHUTDOWN_REQUESTED);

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
    if let Some(attachment) = supervisor_attachment.as_mut() {
        attachment.shutdown();
    }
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

fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--hello") {
        println!("{}", poracode_hostd::hello_line());
        return Ok(());
    }
    if !args.iter().any(|arg| arg == "--serve") {
        return Err(
            "usage: poracode-hostd --hello | --serve --root <dir> [--host <ip>] [--port <n>] [--framed-ipc [--framed-ipc-token <token>]] [--supervisor-framed-addr <host:port | unix:path> --supervisor-framed-token <token>] [--hook-ingress [--hook-secret <token>]]"
                .to_owned(),
        );
    }
    let options = parse_serve_args(&args)?;
    run_serve(options)
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("poracode-hostd: {error}");
            ExitCode::from(1)
        }
    }
}
