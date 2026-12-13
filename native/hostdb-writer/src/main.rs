//! CLI entry point for `poracode-hostdb-writer`:
//! `--hello`, `--migrate --database <path> [--data-dir <dir>]`,
//! `--serve --database <path> [--data-dir <dir>]` (NDJSON RPC over stdio),
//! `--export-session --database <path> --thread-id <id> [--runtime-notice <json>]`
//! (read-only session export JSON to stdout; ready/complete/error JSON lines
//! on stderr), and
//! `--import-transfer <package> [--parse-only] [--items-out <path>] |
//!  --import-transfer <package> --database <path> --thread-file <json>`
//! (streaming thread-transfer import).

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use poracode_hostdb_writer::migrations::{
    LATEST_SCHEMA_VERSION, clean_shutdown, migrate_database, open_and_migrate, registry_digest,
};
use poracode_hostdb_writer::transfer_import::{ImportMode, import_transfer};
use poracode_hostdb_writer::writer::{error_json, execute_op};
use serde_json::{Value, json};

const HELPER_NAME: &str = "poracode-hostdb-writer";
const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");
const PROTOCOL_VERSION: i64 = 1;

fn hello_json() -> Value {
    json!({
        "helper": HELPER_NAME,
        "helperVersion": HELPER_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "latestSchemaVersion": LATEST_SCHEMA_VERSION,
        "registryDigest": registry_digest(),
    })
}

struct CliOptions {
    hello: bool,
    migrate: bool,
    serve: bool,
    batch: bool,
    export_session: bool,
    import_transfer: Option<PathBuf>,
    parse_only: bool,
    items_out: Option<PathBuf>,
    thread_file: Option<PathBuf>,
    database: Option<PathBuf>,
    thread_id: Option<String>,
    runtime_notice: Option<String>,
    #[allow(dead_code)]
    data_dir: Option<PathBuf>,
}

fn parse_args(args: &[String]) -> Result<CliOptions, String> {
    let mut options = CliOptions {
        hello: false,
        migrate: false,
        serve: false,
        batch: false,
        export_session: false,
        import_transfer: None,
        parse_only: false,
        items_out: None,
        thread_file: None,
        database: None,
        thread_id: None,
        runtime_notice: None,
        data_dir: None,
    };
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_str();
        match arg {
            "--hello" => options.hello = true,
            "--migrate" => options.migrate = true,
            "--serve" => options.serve = true,
            "--batch" => options.batch = true,
            "--export-session" => options.export_session = true,
            "--parse-only" => options.parse_only = true,
            "--import-transfer" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| "--import-transfer requires a package path".to_string())?;
                options.import_transfer = Some(PathBuf::from(value));
            }
            "--items-out" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| "--items-out requires a path".to_string())?;
                options.items_out = Some(PathBuf::from(value));
            }
            "--thread-file" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| "--thread-file requires a path".to_string())?;
                options.thread_file = Some(PathBuf::from(value));
            }
            "--thread-id" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| "--thread-id requires an id".to_string())?;
                options.thread_id = Some(value.clone());
            }
            "--runtime-notice" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| "--runtime-notice requires JSON text".to_string())?;
                options.runtime_notice = Some(value.clone());
            }
            "--database" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| "--database requires a path".to_string())?;
                options.database = Some(PathBuf::from(value));
            }
            "--data-dir" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| "--data-dir requires a path".to_string())?;
                options.data_dir = Some(PathBuf::from(value));
            }
            other => return Err(format!("unknown argument: {other}")),
        }
        index += 1;
    }
    Ok(options)
}

fn run_migrate(database: &Path) -> Result<i64, String> {
    migrate_database(database)
}

fn serve(database: &Path) -> Result<(), String> {
    let conn = open_and_migrate(database)?;
    let stdin = std::io::stdin();
    let mut reader = std::io::BufReader::new(stdin.lock());
    let stdout = std::io::stdout();
    let mut writer = std::io::BufWriter::new(stdout.lock());
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(error) => {
                let response = json!({
                    "id": Value::Null,
                    "ok": false,
                    "error": {"code": "bad-request", "message": error.to_string()},
                });
                writeln!(writer, "{response}").map_err(|e| e.to_string())?;
                writer.flush().map_err(|e| e.to_string())?;
                continue;
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let op = request
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let params = request.get("params").cloned().unwrap_or(Value::Null);
        if op == "shutdown" {
            let response = json!({"id": id, "ok": true, "result": Value::Null});
            writeln!(writer, "{response}").map_err(|e| e.to_string())?;
            writer.flush().map_err(|e| e.to_string())?;
            clean_shutdown(&conn);
            drop(conn);
            return Ok(());
        }
        let response = if op == "ping" {
            json!({"id": id, "ok": true, "result": {"pong": true}})
        } else if op == "migrate" {
            match poracode_hostdb_writer::migrations::migrate_on_connection(&conn) {
                Ok(version) => json!({"id": id, "ok": true, "result": {"schemaVersion": version}}),
                Err(message) => json!({
                    "id": id,
                    "ok": false,
                    "error": {"code": "migration-failed", "message": message},
                }),
            }
        } else {
            match execute_op(&conn, &op, &params) {
                Ok(result) => json!({"id": id, "ok": true, "result": result}),
                Err(error) => {
                    json!({"id": id, "ok": false, "error": error_json(&error)})
                }
            }
        };
        writeln!(writer, "{response}").map_err(|e| e.to_string())?;
        writer.flush().map_err(|e| e.to_string())?;
    }
    clean_shutdown(&conn);
    drop(conn);
    Ok(())
}

/// Synchronous batch mode: read every NDJSON request line from stdin, execute
/// sequentially on one connection, write one response line per request, then
/// checkpoint/truncate and close cleanly at EOF. The synchronous
/// `runDualWriteParity` harness drives Cluster 1 sequences through this mode;
/// `--serve` remains the long-lived RPC mode.
fn serve_batch(database: &Path) -> Result<(), String> {
    let conn = open_and_migrate(database)?;
    let stdin = std::io::stdin();
    let reader = std::io::BufReader::new(stdin.lock());
    let stdout = std::io::stdout();
    let mut writer = std::io::BufWriter::new(stdout.lock());
    for line in reader.lines() {
        let line = line.map_err(|e| e.to_string())?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(error) => {
                let response = json!({
                    "id": Value::Null,
                    "ok": false,
                    "error": {"code": "bad-request", "message": error.to_string()},
                });
                writeln!(writer, "{response}").map_err(|e| e.to_string())?;
                writer.flush().map_err(|e| e.to_string())?;
                continue;
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let op = request
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let params = request.get("params").cloned().unwrap_or(Value::Null);
        if op == "shutdown" {
            let response = json!({"id": id, "ok": true, "result": Value::Null});
            writeln!(writer, "{response}").map_err(|e| e.to_string())?;
            writer.flush().map_err(|e| e.to_string())?;
            break;
        }
        let response = if op == "ping" {
            json!({"id": id, "ok": true, "result": {"pong": true}})
        } else if op == "migrate" {
            match poracode_hostdb_writer::migrations::migrate_on_connection(&conn) {
                Ok(version) => json!({"id": id, "ok": true, "result": {"schemaVersion": version}}),
                Err(message) => json!({
                    "id": id,
                    "ok": false,
                    "error": {"code": "migration-failed", "message": message},
                }),
            }
        } else {
            match execute_op(&conn, &op, &params) {
                Ok(result) => json!({"id": id, "ok": true, "result": result}),
                Err(error) => {
                    json!({"id": id, "ok": false, "error": error_json(&error)})
                }
            }
        };
        writeln!(writer, "{response}").map_err(|e| e.to_string())?;
        writer.flush().map_err(|e| e.to_string())?;
    }
    clean_shutdown(&conn);
    drop(conn);
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let options = match parse_args(&args) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("error[bad-request]: {message}");
            return ExitCode::from(2);
        }
    };
    if options.hello {
        println!("{}", hello_json());
        return ExitCode::SUCCESS;
    }
    if let Some(package) = options.import_transfer.as_deref() {
        let mode = if options.parse_only {
            ImportMode::ParseOnly {
                items_out: options.items_out.as_deref(),
            }
        } else {
            let Some(database) = options.database.as_deref() else {
                eprintln!(
                    "error[bad-request]: --database <path> is required for --import-transfer"
                );
                return ExitCode::from(2);
            };
            let Some(thread_file) = options.thread_file.as_deref() else {
                eprintln!(
                    "error[bad-request]: --thread-file <path> is required for --import-transfer"
                );
                return ExitCode::from(2);
            };
            ImportMode::Database {
                database,
                thread_file,
            }
        };
        let stdout = std::io::stdout();
        let mut out = stdout.lock();
        return match import_transfer(package, mode, &mut out) {
            Ok(_) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("error[{}]: {}", error.code, error.message);
                match error.code {
                    "bad-request" => ExitCode::from(2),
                    "invalid-package" => ExitCode::from(3),
                    _ => ExitCode::FAILURE,
                }
            }
        };
    }
    let Some(database) = options.database else {
        eprintln!("error[bad-request]: --database <path> is required");
        return ExitCode::from(2);
    };
    if options.export_session {
        let Some(thread_id) = options.thread_id.as_deref() else {
            eprintln!("error[bad-request]: --thread-id <id> is required for --export-session");
            return ExitCode::from(2);
        };
        let stdout = std::io::stdout();
        let mut out = stdout.lock();
        let stderr = std::io::stderr();
        let mut err = stderr.lock();
        return match poracode_hostdb_writer::export_session::export_session(
            &database,
            thread_id,
            options.runtime_notice.as_deref(),
            &mut out,
            &mut err,
        ) {
            Ok(_) => ExitCode::SUCCESS,
            Err(error) => {
                if error.code == "bad_request" {
                    ExitCode::from(2)
                } else {
                    ExitCode::FAILURE
                }
            }
        };
    }
    if options.migrate {
        return match run_migrate(&database) {
            Ok(version) => {
                println!(
                    "{}",
                    json!({"helper": HELPER_NAME, "schemaVersion": version})
                );
                ExitCode::SUCCESS
            }
            Err(message) => {
                eprintln!("error[migration-failed]: {message}");
                ExitCode::FAILURE
            }
        };
    }
    if options.batch {
        return match serve_batch(&database) {
            Ok(()) => ExitCode::SUCCESS,
            Err(message) => {
                eprintln!("error[serve-failed]: {message}");
                ExitCode::FAILURE
            }
        };
    }
    if options.serve {
        return match serve(&database) {
            Ok(()) => ExitCode::SUCCESS,
            Err(message) => {
                eprintln!("error[serve-failed]: {message}");
                ExitCode::FAILURE
            }
        };
    }
    eprintln!(
        "error[bad-request]: one of --hello, --migrate, --batch, --serve, --export-session, or --import-transfer is required"
    );
    ExitCode::from(2)
}
