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
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use poracode_hostd::auth::AuthStore;
use poracode_hostd::db::EmbeddedDb;
use poracode_hostd::framed_ipc::{FramedIpcHandler, FramedIpcListener};
use poracode_hostd::helpers::HelperSupervisor;
use poracode_hostd::http::{HttpServer, ServerState};
use poracode_hostd::ownership::{CustodyGuard, DataFence, OwnerLease};
use poracode_hostd::static_web::StaticWeb;
use serde_json::{Value, json};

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
    Ok(options)
}

fn framed_ipc_handler(custody: CustodyGuard) -> Arc<FramedIpcHandler> {
    Arc::new(move |request: Value| {
        let mut response = match request.get("type").and_then(Value::as_str) {
            Some("ping") => json!({
                "type": "pong",
                "hostRootId": custody.host_root_id_hex(),
                "fencingEpoch": custody.fencing_epoch().0,
            }),
            _ => json!({
                "type": "error",
                "error": { "code": "unsupported_request" },
            }),
        };
        if let (Some(id), Some(object)) = (request.get("id"), response.as_object_mut()) {
            object.insert("id".to_owned(), id.clone());
        }
        Ok(response)
    })
}

fn run_serve(options: ServeOptions) -> Result<(), String> {
    let root = options
        .root
        .clone()
        .ok_or_else(|| "--serve requires --root <host_root_dir>".to_owned())?;
    install_signal_handlers()?;

    let mut lease = OwnerLease::acquire(&root).map_err(|e| format!("owner lease refused: {e}"))?;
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
    let mut framed_ipc = if options.framed_ipc {
        match FramedIpcListener::bind(framed_ipc_handler(custody)) {
            Ok(listener) => Some(listener),
            Err(error) => {
                db.clean_shutdown();
                fence.release();
                lease.release();
                return Err(format!("failed to bind framed IPC listener: {error}"));
            }
        }
    } else {
        None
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
        object.insert(
            "framedIpc".to_owned(),
            json!({
                "transport": "tcp",
                "host": listener.local_addr().ip().to_string(),
                "port": listener.local_addr().port(),
            }),
        );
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
    supervisor.shutdown(options.shutdown_drain_ms);
    // Clean embedded-DB shutdown (WAL checkpoint) before the fence drops.
    db.clean_shutdown();
    fence.release();
    // The owner lease is released last: after the fence, no new owner can
    // take the root while data access was still being torn down.
    lease.release();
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
            "usage: poracode-hostd --hello | --serve --root <dir> [--host <ip>] [--port <n>] [--framed-ipc]"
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
