//! Receipt-preserving storage RPC shared by hostd and the offline writer.
use crate::migrations::{clean_shutdown, open_and_migrate};
use crate::writer::{error_json, execute_op};
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::path::Path;

/// Stateless filesystem reads can finish out of order. Only the owner thread
/// may touch authentication, database or listener state.
pub enum HostReply {
    Ready(Value),
    /// A single generation can be joining. Never discard this job on queue pressure.
    Join(Box<dyn FnOnce() -> Result<Value, String> + Send>),
    Read(Box<dyn FnOnce() -> Result<Value, String> + Send>),
}

fn host_response(id: &Value, result: Result<Value, String>) -> Value {
    match result {
        Ok(result) => json!({"id":id,"ok":true,"result":result}),
        Err(message) => {
            json!({"id":id,"ok":false,"error":{"code":"host-refused","message":message}})
        }
    }
}

type ReadJob = Box<dyn FnOnce() + Send>;
fn read_queue<'a>(scope: &'a std::thread::Scope<'a, '_>) -> std::sync::mpsc::SyncSender<ReadJob> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<ReadJob>(128);
    let rx = std::sync::Arc::new(std::sync::Mutex::new(rx));
    for _ in 0..2 {
        let rx = rx.clone();
        scope.spawn(move || {
            loop {
                let next = rx.lock().unwrap_or_else(|error| error.into_inner()).recv();
                let Ok(job) = next else { break };
                job();
            }
        });
    }
    tx
}

/// Serve a single private stdin/stdout connection until shutdown or EOF.
pub fn serve(database: &Path) -> Result<(), String> {
    serve_with_host(database, |_, _| {
        Err("Host operations require a managed owner.".into())
    })
}

/// Share the inherited private pipe with the owning host. Keep host
/// capabilities out of the standalone writer and its public operation table.
pub fn serve_with_host(
    database: &Path,
    mut dispatch: impl FnMut(&str, &Value) -> Result<HostReply, String>,
) -> Result<(), String> {
    let conn = open_and_migrate(database)?;
    // Join every read-only export before the final checkpoint, including
    // after EOF or a broken pipe. The write loop stays responsive meanwhile.
    let result = std::thread::scope(|scope| serve_requests(scope, database, &conn, &mut dispatch));
    // EOF can indicate an abrupt parent loss. Join the managed runtime
    // before marking the profile clean or releasing the lease.
    drop(dispatch);
    clean_shutdown(&conn);
    drop(conn);
    if let Some(id) = result? {
        send(&json!({"id": id, "ok": true, "result": Value::Null}))?;
    }
    Ok(())
}

fn send(response: &Value) -> Result<(), String> {
    let mut out = std::io::BufWriter::with_capacity(64 * 1024, std::io::stdout().lock());
    serde_json::to_writer(&mut out, response).map_err(|e| e.to_string())?;
    out.write_all(b"\n").map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())
}

fn serve_requests<'scope>(
    scope: &'scope std::thread::Scope<'scope, '_>,
    database: &Path,
    conn: &rusqlite::Connection,
    dispatch: &mut impl FnMut(&str, &Value) -> Result<HostReply, String>,
) -> Result<Option<Value>, String> {
    let mut reads = None;
    let mut profile = crate::reader::profile::Rollups::default();
    let mut epoch = crate::writer::runtime_epoch::RuntimeEpoch::default();
    let mut subscribed = false;
    let stdin = std::io::stdin();
    let mut reader = std::io::BufReader::new(stdin.lock());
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
        let mut request: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(error) => {
                let response = json!({
                    "id": Value::Null,
                    "ok": false,
                    "error": {"code": "bad-request", "message": error.to_string()},
                });
                send(&response)?;
                continue;
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        // Avoid cloning entire transcripts and credential payloads.
        let params = request
            .get_mut("params")
            .map(Value::take)
            .unwrap_or_default();
        let op = request
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if op.starts_with("host.") {
            match dispatch(&op, &params) {
                Ok(HostReply::Ready(value)) => send(&host_response(&id, Ok(value)))?,
                Err(error) => send(&host_response(&id, Err(error)))?,
                Ok(HostReply::Join(job)) => {
                    scope.spawn(move || {
                        let _ = send(&host_response(&id, job()));
                    });
                }
                Ok(HostReply::Read(job)) => {
                    let tx = reads.get_or_insert_with(|| read_queue(scope));
                    let reply_id = id.clone();
                    if tx
                        .try_send(Box::new(move || {
                            let _ = send(&host_response(&reply_id, job()));
                        }))
                        .is_err()
                    {
                        send(&host_response(&id, Err("Host file read queue full".into())))?;
                    }
                }
            }
            continue;
        }
        if op == "stage_thread_transfer" {
            match crate::reader::transfer::Export::pin(database, &params) {
                Err(error) => send(&json!({"id":id,"ok":false,"error":error_json(&error)}))?,
                Ok(export) => {
                    send(&json!({"id":id,"snapshotReady":true}))?;
                    let response_id = id.clone();
                    let worker = std::thread::Builder::new()
                        .name("transfer-export".into())
                        .spawn_scoped(scope, move || {
                            let response = match export.stage() {
                                Ok(result) => json!({"id":response_id,"ok":true,"result":result}),
                                Err(error) => {
                                    json!({"id":response_id,"ok":false,"error":error_json(&error)})
                                }
                            };
                            let _ = send(&response);
                        });
                    if let Err(error) = worker {
                        send(&json!({"id":id,"ok":false,"error":{"message":error.to_string()}}))?;
                    }
                }
            }
            continue;
        }
        if op == "shutdown" {
            return Ok(Some(id));
        }
        let before = conn.total_changes();
        let mut response = if op == "ping" && !subscribed && params["activityVersion"] == 2 {
            match crate::writer::activity::subscribe(conn) {
                Ok(snapshot) => {
                    subscribed = true;
                    let mut response = json!({"id":id,"ok":true,"result":{"pong":true}});
                    response["activity"] = snapshot;
                    response
                }
                Err(error) => json!({"id":id,"ok":false,"error":error_json(&error)}),
            }
        } else if op == "ping" {
            json!({"id": id, "ok": true, "result": {"pong": true}})
        } else if op == "migrate" {
            profile = Default::default();
            match crate::migrations::migrate_on_connection(conn) {
                Ok(version) => json!({"id": id, "ok": true, "result": {"schemaVersion": version}}),
                Err(message) => json!({
                    "id": id,
                    "ok": false,
                    "error": {"code": "migration-failed", "message": message},
                }),
            }
        } else {
            let result = match op.as_str() {
                "prepare_runtime_epoch" => {
                    profile = Default::default();
                    crate::migrations::validate_managed_profile(conn)
                        .map_err(crate::writer::failed)
                        .and_then(|()| epoch.arm(conn))
                }
                "read_profile_core_stats" | "read_profile_token_stats" => {
                    profile.read(conn, &op, &params)
                }
                "touch_runtime_threads" => epoch.touch(conn, &params),
                "record_runtime_gap" => epoch.record(conn, &params),
                "close_runtime_epoch" => epoch.close(conn, &params),
                _ => execute_op(conn, &op, &params),
            };
            match result {
                Ok(result) => json!({"id": id, "ok": true, "result": result}),
                Err(error) => {
                    json!({"id": id, "ok": false, "error": error_json(&error)})
                }
            }
        };
        // Never allow the next supervisor decision to use a stale projection.
        // Lost receipts keep write custody with the caller.
        if subscribed
            && before != conn.total_changes()
            && let Some(patch) = crate::writer::activity::changes(conn).map_err(|e| e.message)?
        {
            response["activity"] = patch;
        }
        send(&response)?;
    }
    Ok(None)
}
