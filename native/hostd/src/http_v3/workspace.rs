//! Remote-v3 workspace, files, media, images, schedules, PR watches, ports,
//! procedures, project commands, and push route handlers.

use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use poracode_hostdb_writer::stdio::HostReply;
use poracode_hostdb_writer::writer::now_iso;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::app_controls::redact_mcp_server;
use crate::attachments::AttachmentStore;
use crate::auth::AuthenticatedSession;

use super::session::sanitize_remote_project;
use super::{V3DispatchContext, V3Request, V3Response};

const IMAGE_TICKET_TTL_MS: u64 = 30_000;
const MAX_IMAGE_TICKETS: usize = 256;
const MAX_LOCAL_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_CHUNK_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone)]
struct ImageTicketEntry {
    digest: String,
    path: String,
    session_id: String,
    expires_ms: u64,
}

static IMAGE_TICKETS: OnceLock<Mutex<VecDeque<ImageTicketEntry>>> = OnceLock::new();

fn image_tickets() -> &'static Mutex<VecDeque<ImageTicketEntry>> {
    IMAGE_TICKETS.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn issue_image_ticket(path: &str, session_id: &str) -> Result<Value, V3Response> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| V3Response::error(500, "internal_error", "Image ticket generation failed."))?;
    let ticket = format!("pc_img_{}", URL_SAFE_NO_PAD.encode(bytes));
    let now = now_ms();
    let expires_ms = now.saturating_add(IMAGE_TICKET_TTL_MS);
    let digest: String = Sha256::digest(ticket.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let mut guard = image_tickets().lock().unwrap_or_else(|p| p.into_inner());
    guard.retain(|e| e.expires_ms > now);
    if guard.len() >= MAX_IMAGE_TICKETS {
        guard.pop_front();
    }
    guard.push_back(ImageTicketEntry {
        digest,
        path: path.to_owned(),
        session_id: session_id.to_owned(),
        expires_ms,
    });
    Ok(json!({
        "ticket": ticket,
        "expiresAt": format_iso_ms(expires_ms),
    }))
}

fn consume_image_ticket(ticket: &str, path: &str) -> Result<String, V3Response> {
    let now = now_ms();
    let digest: String = Sha256::digest(ticket.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let mut guard = image_tickets().lock().unwrap_or_else(|p| p.into_inner());
    let Some(pos) = guard.iter().position(|e| e.digest == digest) else {
        return Err(V3Response::error(
            401,
            "invalid_image_ticket",
            "Invalid or expired image ticket.",
        ));
    };
    let Some(entry) = guard.remove(pos) else {
        return Err(V3Response::error(
            401,
            "invalid_image_ticket",
            "Invalid or expired image ticket.",
        ));
    };
    if entry.path == path && entry.expires_ms > now {
        Ok(entry.session_id)
    } else {
        Err(V3Response::error(
            401,
            "invalid_image_ticket",
            "Invalid or expired image ticket.",
        ))
    }
}

/// Dispatch one route in the `Workspace` group.
pub fn handle(
    route_id: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    match route_id {
        "file-media-renew" => forward_media_or_unavailable(req, ctx, "renewFileMediaTicket"),
        "file-media-ticket" => forward_media_or_unavailable(req, ctx, "issueFileMediaTicket"),
        "file-media-release" => forward_media_or_unavailable(req, ctx, "releaseFileMediaTicket"),
        "file-media" => handle_file_media(req, ctx, session),
        "environment-media-renew" => {
            forward_env_media(req, ctx, params, "renewEnvironmentMediaTicket")
        }
        "environment-media-release" => {
            forward_env_media(req, ctx, params, "releaseEnvironmentMediaTicket")
        }
        "environment-media-ticket" => {
            forward_env_media(req, ctx, params, "issueEnvironmentMediaTicket")
        }
        "local-image-ticket" => handle_local_image_ticket(req, session),
        "local-image" => handle_local_image(req, ctx, session),
        "runtime-image" => handle_runtime_image(req, ctx, params, session),
        "attachment-upload" => handle_attachment_upload(req, ctx),
        "attachment-upload-create" => handle_attachment_upload_create(req, ctx, session),
        "attachment-upload-chunk" => handle_attachment_upload_chunk(req, ctx, params, session),
        "attachment-upload-cancel" => handle_attachment_upload_cancel(ctx, params, session),
        "schedules-read" => handle_schedules_read(ctx),
        "schedules-command" => handle_schedules_command(req, ctx),
        "schedule-runs-read" => handle_schedule_runs_read(req, ctx),
        "automations-snapshot" => handle_automations_snapshot(req, ctx),
        "schedule-run-inbox" => handle_schedule_run_inbox(req, ctx),
        "schedule-run-command" => handle_schedule_run_command(req, ctx),
        "pr-watch-read" => handle_pr_watch_read(req, ctx),
        "pr-watch-check" => handle_pr_watch_check(req, ctx),
        "pr-watch-agent-sync" => handle_pr_watch_agent_sync(req, ctx),
        "pr-watch-upsert" | "pr-watch-scoped-upsert" => handle_pr_watch_upsert(req, ctx),
        "pr-watch-delete" => handle_pr_watch_delete(req, ctx),
        "browser-state" => handle_browser_state(ctx),
        "browser-command" => handle_browser_command(req, ctx),
        "ports-read" => handle_ports_read(ctx),
        "port-forward" => handle_port_forward(req, ctx),
        "port-enter" => handle_port_enter(req, ctx),
        "port-unforward" => handle_port_unforward(req, ctx),
        "procedure-call" | "thread-runtime-procedure" => handle_procedure_call(req, ctx, session),
        "project-command" => handle_project_command(req, ctx),
        "project-settings" => handle_project_settings(ctx, params),
        "push-config" => handle_push_config(ctx),
        "push-register" => handle_push_register(req, ctx),
        "push-unregister" => handle_push_unregister(req, ctx),
        _ => V3Response::error(404, "not_found", "Remote endpoint not found."),
    }
}

fn forward_media_or_unavailable(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    method: &str,
) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(bridge) = ctx.supervisor_bridge else {
        return V3Response::error(
            503,
            "media_unavailable",
            "Media playback is not available on this host.",
        );
    };
    match bridge.request(method, body) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn forward_env_media(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    method: &str,
) -> V3Response {
    let env_id = match V3DispatchContext::path_param(params, "environmentId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("environmentId".to_owned(), json!(env_id));
    }
    let Some(bridge) = ctx.supervisor_bridge else {
        return V3Response::error(
            503,
            "media_unavailable",
            "Media playback is not available on this host.",
        );
    };
    match bridge.request(method, body) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(502, "supervisor_bridge_error", &err.to_string()),
    }
}

fn handle_file_media(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let ticket = req.query_param("ticket").unwrap_or("").trim();
    if ticket.is_empty() && session.is_none() {
        return V3Response::error(401, "invalid_media_ticket", "A media ticket is required.");
    }
    if let Some(cm_mutex) = ctx.child_media
        && let Some(port_val) = req.query_i64("port")
        && let Ok(port) = u16::try_from(port_val)
    {
        let reply = {
            let mut cm = cm_mutex.lock().unwrap_or_else(|p| p.into_inner());
            let req_id = uuid::Uuid::new_v4().to_string();
            cm.dispatch(
                "host.childMedia.read",
                &json!({ "requestId": req_id, "port": port, "ticket": ticket }),
            )
            .and_then(resolve_host_reply)
        };
        if let Ok(val) = reply {
            return V3Response::json(200, val);
        }
    }
    V3Response::error(
        503,
        "media_unavailable",
        "Media playback is not available on this host.",
    )
}

fn handle_local_image_ticket(
    req: &V3Request<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let Some(sess) = session else {
        return V3Response::error(401, "missing_access_token", "Missing access session.");
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(path) = body
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return V3Response::error(400, "invalid_path", "Image path is required.");
    };
    match issue_image_ticket(path, &sess.session_id) {
        Ok(val) => V3Response::json(200, val),
        Err(resp) => resp,
    }
}

fn handle_local_image(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let image_path = req.query_param("path").unwrap_or("");
    if session.is_none() {
        let Some(ticket) = req.query_param("ticket").filter(|t| !t.is_empty()) else {
            return V3Response::error(401, "missing_access_token", "Missing access token.");
        };
        if let Err(resp) = consume_image_ticket(ticket, image_path) {
            return resp;
        }
    }
    if image_path.trim().is_empty() {
        return V3Response::error(400, "invalid_path", "Image path is required.");
    }
    if let Some(local_images_mutex) = ctx.local_images {
        let opened = {
            let mut local_images = local_images_mutex.lock().unwrap_or_else(|p| p.into_inner());
            local_images
                .dispatch("host.localImage.open", &json!({ "path": image_path }))
                .and_then(resolve_host_reply)
        };
        if let Ok(open_val) = opened
            && let Some(read_id) = open_val.get("readId").and_then(Value::as_str)
            && let Some(mime) = open_val.get("mime").and_then(Value::as_str)
        {
            let total_size = open_val.get("size").and_then(Value::as_u64).unwrap_or(0);
            let mut bytes = Vec::new();
            let mut offset = 0u64;
            loop {
                let chunk_res = {
                    let mut local_images =
                        local_images_mutex.lock().unwrap_or_else(|p| p.into_inner());
                    local_images
                        .dispatch(
                            "host.localImage.read",
                            &json!({ "readId": read_id, "offset": offset }),
                        )
                        .and_then(resolve_host_reply)
                };
                let Ok(chunk_val) = chunk_res else {
                    break;
                };
                let Some(b64) = chunk_val.get("dataBase64").and_then(Value::as_str) else {
                    break;
                };
                let Ok(decoded) = STANDARD.decode(b64) else {
                    break;
                };
                if decoded.is_empty() {
                    break;
                }
                offset = offset.saturating_add(u64::try_from(decoded.len()).unwrap_or(0));
                bytes.extend_from_slice(&decoded);
                if offset >= total_size {
                    break;
                }
            }
            {
                let mut local_images = local_images_mutex.lock().unwrap_or_else(|p| p.into_inner());
                let _ =
                    local_images.dispatch("host.localImage.close", &json!({ "readId": read_id }));
            }
            if !bytes.is_empty() || total_size == 0 {
                return hardened_image_response(mime, bytes);
            }
        }
    }
    read_local_image_fallback(Path::new(image_path))
}

fn read_local_image_fallback(path: &Path) -> V3Response {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return V3Response::error(400, "invalid_path", "Unsupported image extension.");
    };
    let mime = match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        _ => return V3Response::error(400, "invalid_path", "Unsupported image extension."),
    };
    let Ok(meta) = std::fs::metadata(path) else {
        return V3Response::error(404, "image_not_found", "Image not found.");
    };
    if !meta.is_file() || meta.len() > MAX_LOCAL_IMAGE_BYTES {
        return V3Response::error(404, "image_not_found", "Image not found.");
    }
    match std::fs::read(path) {
        Ok(bytes) => hardened_image_response(mime, bytes),
        Err(_) => V3Response::error(404, "image_not_found", "Image not found."),
    }
}

fn handle_runtime_image(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let raw_path = req.query_param("path").unwrap_or("");
    if session.is_none() {
        let Some(ticket) = req.query_param("ticket").filter(|t| !t.is_empty()) else {
            return V3Response::error(401, "missing_access_token", "Missing access token.");
        };
        if let Err(resp) = consume_image_ticket(ticket, raw_path) {
            return resp;
        }
    }
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let thread_id = match V3DispatchContext::path_param(params, "threadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let item_id = match V3DispatchContext::path_param(params, "itemId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if raw_path.trim().is_empty() {
        return V3Response::error(400, "invalid_path", "An image reference path is required.");
    }
    match db.execute_op(
        "read_image_reference",
        &json!({
            "threadId": thread_id,
            "itemId": item_id,
            "path": raw_path,
        }),
    ) {
        Ok(val) => {
            let Some(mime) = val.get("mime").and_then(Value::as_str) else {
                return V3Response::error(
                    404,
                    "image_not_found",
                    "No inline image at that reference.",
                );
            };
            let Some(b64) = val.get("dataBase64").and_then(Value::as_str) else {
                return V3Response::error(
                    404,
                    "image_not_found",
                    "No inline image at that reference.",
                );
            };
            let Ok(bytes) = STANDARD.decode(b64) else {
                return V3Response::error(500, "internal_error", "Corrupt inline image payload.");
            };
            hardened_image_response(mime, bytes)
        }
        Err(_) => V3Response::error(404, "image_not_found", "No inline image at that reference."),
    }
}

fn hardened_image_response(mime: &str, bytes: Vec<u8>) -> V3Response {
    let mut headers = Vec::new();
    if mime.eq_ignore_ascii_case("image/svg+xml") {
        headers.push(("content-disposition".to_owned(), "attachment".to_owned()));
    }
    V3Response::binary(
        200,
        mime,
        bytes,
        Some("private, max-age=31536000, immutable"),
        headers,
    )
}

fn handle_attachment_upload(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let Some(base_dir) = ctx.base_dir else {
        return V3Response::error(
            503,
            "attachments_unavailable",
            "Remote attachment uploads are unavailable.",
        );
    };
    let thread_id = req.query_param("threadId").unwrap_or("").trim();
    let file_name = req.query_param("name").unwrap_or("").trim();
    if thread_id.is_empty() || file_name.is_empty() || file_name.len() > 255 {
        return V3Response::error(
            400,
            "invalid_attachment",
            "An attachment thread id and file name are required.",
        );
    }
    if req.body.is_empty() {
        return V3Response::error(400, "empty_attachment", "The attachment is empty.");
    }
    let store = AttachmentStore::new(base_dir);
    let b64 = STANDARD.encode(req.body);
    let mime = req
        .header("content-type")
        .unwrap_or("application/octet-stream");
    match store.put_json(&json!({
        "name": file_name,
        "mimeType": mime,
        "dataBase64": b64,
    })) {
        Ok(record) => V3Response::json(200, json!({ "path": record.id })),
        Err(_) => V3Response::error(400, "invalid_attachment", "Attachment upload failed."),
    }
}

fn handle_attachment_upload_create(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let (Some(base_dir), Some(uploads_mutex)) = (ctx.base_dir, ctx.uploads) else {
        return V3Response::error(
            503,
            "attachments_unavailable",
            "Chunked attachment uploads are unavailable.",
        );
    };
    let mut body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let scope_key = session.map(|s| s.session_id.as_str()).unwrap_or("local");
    let attachments_dir = base_dir.join("attachments");
    if let Some(obj) = body.as_object_mut() {
        obj.insert("scopeKey".to_owned(), json!(scope_key));
        obj.insert(
            "attachmentsDir".to_owned(),
            json!(attachments_dir.to_string_lossy()),
        );
    }
    let reply = {
        let mut uploads = uploads_mutex.lock().unwrap_or_else(|p| p.into_inner());
        uploads
            .dispatch(base_dir, "host.upload.create", &body)
            .and_then(resolve_host_reply)
    };
    match reply {
        Ok(val) => upload_reply_to_response(val),
        Err(_) => V3Response::error(500, "attachment_store_error", "Upload create failed."),
    }
}

fn handle_attachment_upload_chunk(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let (Some(base_dir), Some(uploads_mutex)) = (ctx.base_dir, ctx.uploads) else {
        return V3Response::error(
            503,
            "attachments_unavailable",
            "Chunked attachment uploads are unavailable.",
        );
    };
    let upload_id = match V3DispatchContext::path_param(params, "uploadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if req.body.len() > MAX_CHUNK_BYTES {
        return V3Response::error(413, "attachment_too_large", "The attachment is too large.");
    }
    let offset = req.query_i64("offset").unwrap_or(-1);
    if offset < 0 {
        return V3Response::error(400, "invalid_attachment", "Invalid chunk offset.");
    }
    let scope_key = session.map(|s| s.session_id.as_str()).unwrap_or("local");
    let attachments_dir = base_dir.join("attachments");
    let params_val = json!({
        "scopeKey": scope_key,
        "attachmentsDir": attachments_dir.to_string_lossy(),
        "uploadId": upload_id,
        "offset": offset,
        "dataBase64": STANDARD.encode(req.body),
    });
    let reply = {
        let mut uploads = uploads_mutex.lock().unwrap_or_else(|p| p.into_inner());
        uploads
            .dispatch(base_dir, "host.upload.append", &params_val)
            .and_then(resolve_host_reply)
    };
    match reply {
        Ok(val) => upload_reply_to_response(val),
        Err(_) => V3Response::error(500, "attachment_store_error", "Upload chunk failed."),
    }
}

fn handle_attachment_upload_cancel(
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let (Some(base_dir), Some(uploads_mutex)) = (ctx.base_dir, ctx.uploads) else {
        return V3Response::error(
            503,
            "attachments_unavailable",
            "Chunked attachment uploads are unavailable.",
        );
    };
    let upload_id = match V3DispatchContext::path_param(params, "uploadId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let scope_key = session.map(|s| s.session_id.as_str()).unwrap_or("local");
    let attachments_dir = base_dir.join("attachments");
    let params_val = json!({
        "scopeKey": scope_key,
        "attachmentsDir": attachments_dir.to_string_lossy(),
        "uploadId": upload_id,
    });
    let reply = {
        let mut uploads = uploads_mutex.lock().unwrap_or_else(|p| p.into_inner());
        uploads
            .dispatch(base_dir, "host.upload.cancel", &params_val)
            .and_then(resolve_host_reply)
    };
    match reply {
        Ok(val) => upload_reply_to_response(val),
        Err(_) => V3Response::error(500, "attachment_store_error", "Upload cancel failed."),
    }
}

fn resolve_host_reply(reply: HostReply) -> Result<Value, String> {
    match reply {
        HostReply::Ready(val) => Ok(val),
        HostReply::Read(job) | HostReply::Join(job) => job(),
    }
}

fn upload_reply_to_response(val: Value) -> V3Response {
    if let Some(err) = val.get("error") {
        let status =
            u16::try_from(err.get("status").and_then(Value::as_u64).unwrap_or(400)).unwrap_or(400);
        let code = err
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("invalid_attachment");
        let message = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Attachment upload error.");
        return V3Response::error(status, code, message);
    }
    V3Response::json(200, val)
}

fn handle_schedules_read(ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    match db.schedules() {
        Ok(val) => V3Response::json(200, val),
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_schedules_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(kind) = body.get("kind").and_then(Value::as_str) else {
        return V3Response::error(
            400,
            "invalid_schedule",
            "Schedule command kind is required.",
        );
    };
    match kind {
        "delete" => {
            let Some(id) = body.get("id").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_schedule", "Schedule id is required.");
            };
            if let Err(msg) = db.delete_schedule(id, ctx.events) {
                return V3Response::error(400, "invalid_schedule", &msg);
            }
            match db.schedules() {
                Ok(val) => V3Response::json(200, val),
                Err(_) => {
                    V3Response::error(500, "database_error", "The host database read failed.")
                }
            }
        }
        "create" | "update" => {
            let Some(task) = body.get("task").filter(|v| v.is_object()) else {
                return V3Response::error(400, "invalid_schedule", "Schedule task is required.");
            };
            let stored = match db.upsert_schedule(task, ctx.events) {
                Ok(s) => s,
                Err(msg) => return V3Response::error(400, "invalid_schedule", &msg),
            };
            let list = db
                .schedules()
                .unwrap_or_else(|_| json!({ "schedules": [] }));
            let schedules = list.get("schedules").cloned().unwrap_or_else(|| json!([]));
            V3Response::json(200, json!({ "schedule": stored, "schedules": schedules }))
        }
        "run-now" | "runNow" => {
            let Some(id) = body.get("id").and_then(Value::as_str) else {
                return V3Response::error(400, "invalid_schedule", "Schedule id is required.");
            };
            let now = format_iso_ms(now_ms());
            let _ = db.execute_op(
                "patch_schedule_runtime",
                &json!({ "id": id, "patch": { "nextRunAt": now, "updatedAt": now } }),
            );
            if let Some(durable) = ctx.durable {
                let _ = durable.tick_schedules_once(now_ms());
            }
            match db.schedules() {
                Ok(val) => V3Response::json(200, val),
                Err(_) => {
                    V3Response::error(500, "database_error", "The host database read failed.")
                }
            }
        }
        _ => V3Response::error(400, "invalid_schedule", "Unknown schedule command kind."),
    }
}

fn handle_schedule_runs_read(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let Some(id) = req.query_param("id").filter(|s| !s.is_empty()) else {
        return V3Response::error(400, "invalid_schedule", "Schedule id is required.");
    };
    match db.execute_op("read_schedule_runs", &json!({ "id": id })) {
        Ok(runs) => V3Response::json(200, json!({ "runs": runs })),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_automations_snapshot(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let query = inbox_query_json(req);
    match db.execute_op("read_automations_snapshot", &query) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_schedule_run_inbox(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let query = inbox_query_json(req);
    match db.execute_op("read_schedule_inbox", &query) {
        Ok(val) => V3Response::json(200, val),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_schedule_run_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match body.get("kind").and_then(Value::as_str) {
        Some("cancel") => {
            let id = body.get("id").and_then(Value::as_str).unwrap_or("");
            let _ = db.execute_op("interrupt_schedule_runs", &json!({ "id": id }));
            V3Response::json(200, json!({ "cancelled": true }))
        }
        Some(_) => {
            let payload = body.get("payload").unwrap_or(&body);
            match db.execute_op("update_schedule_run_state", payload) {
                Ok(run) => V3Response::json(200, json!({ "run": run })),
                Err(err) => V3Response::error(400, &err.code, &err.message),
            }
        }
        None => V3Response::error(400, "invalid_request", "Run command kind is required."),
    }
}

fn inbox_query_json(req: &V3Request<'_>) -> Value {
    let mut map = Map::new();
    if let Some(filter) = req.query_param("filter") {
        map.insert("filter".to_owned(), json!(filter));
    }
    if let Some(limit) = req.query_i64("limit") {
        map.insert("limit".to_owned(), json!(limit));
    }
    if let Some(cursor) = req.query_param("cursor") {
        map.insert("cursor".to_owned(), json!(cursor));
    }
    if let Some(search) = req.query_param("search") {
        map.insert("search".to_owned(), json!(search));
    }
    Value::Object(map)
}

fn handle_pr_watch_read(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let project_id = req.query_param("projectId").unwrap_or("").trim();
    let pr_number = req.query_i64("prNumber").unwrap_or(0);
    if project_id.is_empty() || pr_number <= 0 {
        return V3Response::error(
            400,
            "invalid_pr_watch",
            "projectId and positive prNumber are required.",
        );
    }
    match db.pr_watches() {
        Ok(doc) => {
            let found = doc
                .get("prWatches")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter().find(|w| {
                        w.get("projectId").and_then(Value::as_str) == Some(project_id)
                            && w.get("prNumber").and_then(Value::as_i64) == Some(pr_number)
                    })
                })
                .cloned()
                .unwrap_or(Value::Null);
            V3Response::json(200, json!({ "watch": found }))
        }
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_pr_watch_check(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let _body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(durable) = ctx.durable {
        let _ = durable.tick_pr_watches_once(now_ms());
    }
    V3Response::json(200, json!({ "ok": true }))
}

fn handle_pr_watch_agent_sync(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match db.execute_op("patch_pr_watch_runtime", &body) {
        Ok(_) => V3Response::json(200, json!({ "ok": true })),
        Err(err) => V3Response::error(400, &err.code, &err.message),
    }
}

fn handle_pr_watch_upsert(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match db.upsert_pr_watch(&body, ctx.events) {
        Ok(watch) => V3Response::json(200, json!({ "watch": watch })),
        Err(msg) => V3Response::error(400, "invalid_pr_watch", &msg),
    }
}

fn handle_pr_watch_delete(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let project_id = body.get("projectId").and_then(Value::as_str).unwrap_or("");
    let pr_number = body.get("prNumber").and_then(Value::as_i64).unwrap_or(0);
    match db.delete_pr_watch(project_id, pr_number, ctx.events) {
        Ok(_) => V3Response::json(200, json!({ "ok": true })),
        Err(msg) => V3Response::error(400, "invalid_pr_watch", &msg),
    }
}

fn handle_browser_state(ctx: &V3DispatchContext<'_>) -> V3Response {
    if let Some(bridge) = ctx.supervisor_bridge
        && let Ok(val) = bridge.request("getBrowserState", json!({}))
    {
        return V3Response::json(200, json!({ "state": val }));
    }
    V3Response::json(200, json!({ "state": { "tabs": [], "activeTabId": null } }))
}

fn handle_browser_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match ctx.call_supervisor("browserCommand", body) {
        Ok(val) => V3Response::json(200, json!({ "state": val })),
        Err(resp) => resp,
    }
}

fn handle_ports_read(ctx: &V3DispatchContext<'_>) -> V3Response {
    if let Some(bridge) = ctx.supervisor_bridge
        && let Ok(val) = bridge.request("listPorts", json!({}))
    {
        return V3Response::json(200, val);
    }
    V3Response::json(200, json!({ "detected": [], "forwards": [] }))
}

fn handle_port_forward(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match ctx.call_supervisor("forwardPort", body) {
        Ok(val) => V3Response::json(200, val),
        Err(resp) => resp,
    }
}

fn handle_port_enter(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match ctx.call_supervisor("enterPortForward", body) {
        Ok(val) => V3Response::json(200, val),
        Err(resp) => resp,
    }
}

fn handle_port_unforward(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match ctx.call_supervisor("unforwardPort", body) {
        Ok(_) => V3Response::json(200, json!({ "ok": true })),
        Err(resp) => resp,
    }
}

const MAX_LOCAL_PROJECT_FILE_BYTES: u64 = 64 * 1024 * 1024;

fn try_read_local_project_file(payload: &Value) -> Option<Value> {
    let loc = payload.get("projectLocation")?;
    if loc.get("kind").and_then(Value::as_str) != Some("posix") {
        return None;
    }
    let root_raw = loc.get("path").and_then(Value::as_str)?;
    let req_path = payload.get("path").and_then(Value::as_str)?;
    let root = std::fs::canonicalize(root_raw).ok()?;
    let candidate = Path::new(req_path);
    let resolved = if candidate.is_absolute() {
        std::fs::canonicalize(candidate).ok()?
    } else {
        std::fs::canonicalize(root.join(candidate)).ok()?
    };
    if !resolved.starts_with(&root) {
        return None;
    }
    let meta = std::fs::metadata(&resolved).ok()?;
    if !meta.is_file() || meta.len() > MAX_LOCAL_PROJECT_FILE_BYTES {
        return None;
    }
    let bytes = std::fs::read(&resolved).ok()?;
    let content = String::from_utf8(bytes).ok()?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(0))
        .unwrap_or(0);
    Some(json!({
        "path": req_path,
        "status": "ready",
        "modifiedAtMs": modified_ms,
        "content": content,
    }))
}

fn handle_procedure_call(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(procedure) = body
        .get("procedure")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return V3Response::error(400, "invalid_request", "procedure is required.");
    };
    let Some(scope) = remote_procedure_scope(procedure) else {
        return V3Response::error(
            403,
            "git_procedure_not_allowed",
            &format!("Procedure \"{procedure}\" is not available to remote clients."),
        );
    };
    if let Err(resp) = ctx.require_bearer(req, &[scope]) {
        return resp;
    }
    if scope != "session:read"
        && let Err(resp) = ctx.require_current_protocol(req)
    {
        return resp;
    }
    let cmd_id = match req.command_id() {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let payload = body.get("payload").cloned().unwrap_or_else(|| json!({}));
    if let (Some(cid), Some(db)) = (cmd_id.as_deref(), ctx.db) {
        let digest: String = Sha256::digest(payload.to_string().as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let principal_id = session.map(|s| json!(s.session_id)).unwrap_or(Value::Null);
        match db.execute_op(
            "claim_remote_command",
            &json!({
                "commandId": cid,
                "route": format!("procedure:{procedure}"),
                "principalId": principal_id,
                "requestDigest": digest,
            }),
        ) {
            Ok(val) => match val.get("state").and_then(Value::as_str) {
                Some("claimed") => {}
                Some("completed") => {
                    return V3Response::json(
                        200,
                        val.get("response")
                            .cloned()
                            .unwrap_or_else(|| json!({ "result": Value::Null })),
                    );
                }
                Some("in_progress") => {
                    return V3Response::error(
                        409,
                        "command_in_progress",
                        "This command is already running.",
                    );
                }
                Some("conflict") => {
                    return V3Response::error(
                        409,
                        "command_id_conflict",
                        "Command ID already used for a different request.",
                    );
                }
                Some("uncertain") => {
                    return V3Response::error(
                        409,
                        "command_outcome_uncertain",
                        "Previous attempt outcome is uncertain.",
                    );
                }
                Some("failed") => {
                    return V3Response::error(
                        409,
                        "command_failed",
                        "Previous command execution failed.",
                    );
                }
                _ => {}
            },
            Err(err) => return V3Response::error(500, "database_error", &err.message),
        }
    }
    if procedure == "readProjectFile"
        && let Some(local) = try_read_local_project_file(&payload)
    {
        let out = json!({ "result": local });
        if let (Some(cid), Some(db)) = (cmd_id.as_deref(), ctx.db) {
            let _ = db.execute_op(
                "complete_remote_command",
                &json!({ "commandId": cid, "response": out }),
            );
        }
        return V3Response::json(200, out);
    }
    match ctx.call_supervisor(procedure, payload) {
        Ok(result) => {
            let out = json!({ "result": result });
            if let (Some(cid), Some(db)) = (cmd_id.as_deref(), ctx.db) {
                let _ = db.execute_op(
                    "complete_remote_command",
                    &json!({ "commandId": cid, "response": out }),
                );
            }
            V3Response::json(200, out)
        }
        Err(resp) => {
            if let (Some(cid), Some(db)) = (cmd_id.as_deref(), ctx.db) {
                if procedure == "startThread" && resp.status >= 500 {
                    let _ = db.execute_op(
                        "mark_remote_command_uncertain",
                        &json!({ "commandId": cid }),
                    );
                } else {
                    let _ = db.execute_op(
                        "fail_remote_command",
                        &json!({ "commandId": cid, "response": json!({ "status": resp.status }) }),
                    );
                }
            }
            resp
        }
    }
}

fn remote_procedure_scope(name: &str) -> Option<&'static str> {
    match name {
        // session:read procedures
        "getProviderUsage"
        | "getAvailableWindowsShells"
        | "resolveLinkMetadata"
        | "getLatestAgentVersion"
        | "resolveAgentAccount"
        | "getAgentConfigDefaults"
        | "getNativeMcpSetup"
        | "getAgentHookPluginStatuses"
        | "listThreadSessionActions"
        | "getThreadFollowUpQueue"
        | "listFileCheckpoints"
        | "subagentSubscribe"
        | "subagentUnsubscribe"
        | "workflowGetRun"
        | "workflowAgentChat"
        | "scanSkills"
        | "listSkillMarketplace"
        | "listPlugins"
        | "refreshPlugins"
        | "discoverExternalMcpServers"
        | "getMcpOauthStatus"
        | "searchProjectFiles"
        | "listProjectTree"
        | "searchProjectTree"
        | "readProjectFile"
        | "detectSetupScript"
        | "getGitStatus"
        | "getGitDiff"
        | "getGitDiffBatch"
        | "getGitFileContent"
        | "gitListBranches"
        | "gitListWorktrees"
        | "gitProjectSnapshot"
        | "gitWorktreeStatusBatch"
        | "gitGetWorktreeSourceBranch"
        | "gitWorktreeSourceBranchBatch"
        | "gitGetWorktreeOwner"
        | "ghCheckAvailable"
        | "ghGetPrForBranch"
        | "ghPollPullRequests"
        | "ghListPrs"
        | "forgeGetRepository"
        | "forgeGetPrViewedFiles"
        | "forgeGetPrReviewGuide"
        | "forgeGetPrForBranch"
        | "forgeListPrs"
        | "forgeListPullRequests"
        | "forgeGetPrChecks"
        | "forgeGetPrFiles"
        | "forgeGetPrDiff"
        | "forgeGetPrDetails"
        | "forgeGetPrReviewComments"
        | "forgeListPullRequestsInState"
        | "forgeListPrLabelCandidates"
        | "forgeListPrReviewerCandidates"
        | "forgeGetPrCommitDiff"
        | "ghListPullRequests"
        | "ghGetPrChecks"
        | "ghGetPrFiles"
        | "ghGetPrDiff"
        | "ghGetPrDetails"
        | "ghGetPrReviewComments"
        | "ghListAccounts"
        | "ghListRepos"
        | "ghListWorkflows"
        | "ghListWorkflowRuns"
        | "ghGetWorkflowRun"
        | "ghGetWorkflowDefinition"
        | "readTerminalScrollback"
        | "readTerminalSize"
        | "readTerminalSnapshot"
        | "readThreadBackgroundTasks" => Some("session:read"),

        // projects:manage procedures
        "listImportableSessions"
        | "browseHostDirectory"
        | "readAbsoluteFile"
        | "readExternalFile"
        | "writeExternalFile"
        | "relocateProject"
        | "cloneRepo" => Some("projects:manage"),

        // session:operate procedures
        "hexVoice"
        | "refreshProviderUsage"
        | "applyNativeMcpSetup"
        | "reloadAgentMcpServers"
        | "installAgentHookPlugin"
        | "uninstallAgentHookPlugin"
        | "manageAgentPlugins"
        | "manageAgentCredentials"
        | "manageModelProviders"
        | "refreshAgentStatuses"
        | "listAcpRegistry"
        | "installAcpRegistryAgent"
        | "removeAcpRegistryAgent"
        | "updateAgentBinary"
        | "updateAcpRegistryAgent"
        | "setAcpRegistryAgentAuth"
        | "authenticateAcpAgent"
        | "logoutAcpAgent"
        | "invokeThreadSessionAction"
        | "rollbackThreadConversation"
        | "queueThreadFollowUp"
        | "removeQueuedThreadFollowUp"
        | "reorderQueuedThreadFollowUp"
        | "editQueuedThreadFollowUp"
        | "steerQueuedThreadFollowUp"
        | "pauseThreadFollowUps"
        | "resumeThreadFollowUps"
        | "createFileCheckpoint"
        | "finalizeFileCheckpoint"
        | "restoreFileCheckpoint"
        | "stageThreadInput"
        | "controlMcpApp"
        | "setSkillEnabled"
        | "deleteSkill"
        | "importSkills"
        | "installMarketplaceSkill"
        | "pluginCatalog"
        | "pluginAccounts"
        | "probeMcpServer"
        | "beginMcpServerOauth"
        | "waitMcpServerOauth"
        | "clearMcpServerOauth"
        | "writeProjectFile"
        | "createProjectEntry"
        | "renameProjectEntry"
        | "moveProjectEntry"
        | "deleteProjectEntry"
        | "forgeWritePrReviewGuide"
        | "forgeSetPrFileViewed"
        | "forgeEditPrComment"
        | "gitStage"
        | "gitUnstage"
        | "gitRevert"
        | "gitStageAll"
        | "gitUnstageAll"
        | "gitRevertAll"
        | "gitCommit"
        | "gitInit"
        | "gitAddRemote"
        | "generateCommitMessage"
        | "generateTitle"
        | "generatePrSummary"
        | "gitFetch"
        | "gitPull"
        | "gitPullRebase"
        | "gitPush"
        | "gitSync"
        | "gitSyncRebase"
        | "gitSwitchBranch"
        | "gitDeleteBranch"
        | "gitAddWorktree"
        | "gitRemoveWorktree"
        | "gitPruneWorktrees"
        | "gitMergeToSource"
        | "gitPullFromSource"
        | "gitAbortMerge"
        | "gitFinishMerge"
        | "ghCreatePr"
        | "forgeCreatePr"
        | "forgeMergePr"
        | "forgeMergePrAtHead"
        | "forgeClosePr"
        | "forgeReopenPr"
        | "forgeMarkPrReady"
        | "forgeSubmitPrReview"
        | "forgeUpdatePrBranch"
        | "forgePostPrComment"
        | "forgeEditPr"
        | "forgeSetPrLabels"
        | "forgeRequestPrReviewers"
        | "forgeConvertPrToDraft"
        | "forgeSetPrReaction"
        | "forgeSubmitPrReviewDraft"
        | "ghMergePr"
        | "ghClosePr"
        | "ghReopenPr"
        | "ghMarkPrReady"
        | "ghSubmitPrReview"
        | "ghUpdatePrBranch"
        | "ghPostPrComment"
        | "ghDispatchWorkflow"
        | "ghRerunWorkflowRun"
        | "ghCancelWorkflowRun"
        | "ghDeleteWorkflowRun"
        | "gitWatchProject"
        | "gitWatchWorktrees"
        | "gitUnwatchProject"
        | "startThread"
        | "ensureThreadRunning"
        | "createRevertAnchor"
        | "restoreToRevertAnchor"
        | "extractContext"
        | "cancelExtractContext"
        | "connectThreadVoice"
        | "disconnectThreadVoice"
        | "lspStart" => Some("session:operate"),

        _ => None,
    }
}

fn derive_project_location(path: &str) -> Value {
    if let Some(rest) = path
        .strip_prefix("\\\\wsl.localhost\\")
        .or_else(|| path.strip_prefix("\\\\wsl$\\"))
    {
        let mut parts = rest.splitn(2, '\\');
        if let (Some(distro), Some(tail)) = (parts.next(), parts.next())
            && !distro.is_empty()
        {
            let linux_path = format!("/{}", tail.replace('\\', "/"));
            return json!({
                "kind": "wsl",
                "distro": distro,
                "linuxPath": linux_path,
                "uncPath": path,
            });
        }
    }
    let is_windows = (path.len() >= 3
        && path.as_bytes()[0].is_ascii_alphabetic()
        && path.as_bytes()[1] == b':'
        && matches!(path.as_bytes()[2], b'\\' | b'/'))
        || path.starts_with("\\\\");
    if is_windows {
        json!({ "kind": "windows", "path": path })
    } else {
        json!({ "kind": "posix", "path": path })
    }
}

fn default_project_name_from_path(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_owned()
}

fn read_sanitized_projects(db: &crate::db::EmbeddedDb) -> Result<Vec<Value>, String> {
    let val = db
        .execute_op("read_projects", &json!({}))
        .map_err(|e| e.message)?;
    let mut projects = val.as_array().cloned().unwrap_or_default();
    for project in &mut projects {
        sanitize_remote_project(project);
    }
    Ok(projects)
}

fn read_sanitized_project(db: &crate::db::EmbeddedDb, id: &str) -> Result<Option<Value>, String> {
    let mut val = db
        .execute_op("read_project", &json!({ "id": id }))
        .map_err(|e| e.message)?;
    if val.is_null() {
        return Ok(None);
    }
    sanitize_remote_project(&mut val);
    Ok(Some(val))
}

type ProjectCommandOutcome = Result<(Option<Value>, Option<bool>), (u16, &'static str, String)>;

fn execute_project_command(
    db: &crate::db::EmbeddedDb,
    ctx: &V3DispatchContext<'_>,
    kind: &str,
    body: &Value,
) -> ProjectCommandOutcome {
    match kind {
        "add-existing" => {
            let path = body
                .get("path")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    (
                        400,
                        "invalid_project",
                        "Project path is required.".to_owned(),
                    )
                })?;
            let location = derive_project_location(path);
            let existing = db
                .execute_op("read_project_by_location", &json!({ "location": location }))
                .map_err(|e| (400, "invalid_project", e.message))?;
            if !existing.is_null() {
                let mut proj = existing;
                sanitize_remote_project(&mut proj);
                return Ok((Some(proj), Some(false)));
            }
            let id = uuid::Uuid::new_v4().to_string();
            let name = body
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| default_project_name_from_path(path));
            let existing_count = read_sanitized_projects(db).map(|v| v.len()).unwrap_or(0);
            let sort_order = i64::try_from(existing_count).unwrap_or(0);
            let mut project_obj = Map::new();
            project_obj.insert("id".to_owned(), json!(id));
            project_obj.insert("name".to_owned(), json!(name));
            project_obj.insert("location".to_owned(), location);
            if let Some(ws) = body.get("workspaceId").and_then(Value::as_str) {
                project_obj.insert("workspaceId".to_owned(), json!(ws));
            }
            project_obj.insert("mcpServers".to_owned(), json!([]));
            project_obj.insert("disabled".to_owned(), json!(false));
            project_obj.insert("createdAt".to_owned(), json!(now_iso()));
            db.execute_op(
                "upsert_project",
                &json!({ "project": Value::Object(project_obj), "sortOrder": sort_order }),
            )
            .map_err(|e| (400, "invalid_project", e.message))?;
            let stored = read_sanitized_project(db, &id).map_err(|m| (500, "database_error", m))?;
            Ok((stored, Some(true)))
        }
        "create" => {
            if let Some(project) = body.get("project") {
                let sort_order = body.get("sortOrder").and_then(Value::as_i64).unwrap_or(0);
                let id = project
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                db.execute_op(
                    "upsert_project",
                    &json!({ "project": project, "sortOrder": sort_order }),
                )
                .map_err(|e| (400, "invalid_project", e.message))?;
                let stored = if id.is_empty() {
                    None
                } else {
                    read_sanitized_project(db, &id).map_err(|m| (500, "database_error", m))?
                };
                return Ok((stored, Some(true)));
            }
            let parent = body
                .get("parentPath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| (400, "invalid_project", "parentPath is required.".to_owned()))?;
            let name = body
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    (
                        400,
                        "invalid_project",
                        "Project name is required.".to_owned(),
                    )
                })?;
            let target = Path::new(parent).join(name);
            if let Err(err) = std::fs::create_dir(&target) {
                return Err((
                    400,
                    "invalid_project",
                    format!("Cannot create project folder: {err}"),
                ));
            }
            let path_str = target.to_string_lossy().into_owned();
            let id = uuid::Uuid::new_v4().to_string();
            let existing_count = read_sanitized_projects(db).map(|v| v.len()).unwrap_or(0);
            let sort_order = i64::try_from(existing_count).unwrap_or(0);
            let project_val = json!({
                "id": id,
                "name": name,
                "location": derive_project_location(&path_str),
                "mcpServers": [],
                "disabled": false,
                "createdAt": now_iso(),
            });
            db.execute_op(
                "upsert_project",
                &json!({ "project": project_val, "sortOrder": sort_order }),
            )
            .map_err(|e| (400, "invalid_project", e.message))?;
            let stored = read_sanitized_project(db, &id).map_err(|m| (500, "database_error", m))?;
            Ok((stored, Some(true)))
        }
        "upsert" => {
            let project = body.get("project").unwrap_or(body);
            let sort_order = body.get("sortOrder").and_then(Value::as_i64).unwrap_or(0);
            let id = project
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            db.execute_op(
                "upsert_project",
                &json!({ "project": project, "sortOrder": sort_order }),
            )
            .map_err(|e| (400, "invalid_project", e.message))?;
            let stored = if id.is_empty() {
                None
            } else {
                read_sanitized_project(db, &id).map_err(|m| (500, "database_error", m))?
            };
            Ok((stored, None))
        }
        "clone" => {
            let parent = body
                .get("parentPath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| (400, "invalid_project", "parentPath is required.".to_owned()))?;
            let name = body
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    (
                        400,
                        "invalid_project",
                        "Project name is required.".to_owned(),
                    )
                })?;
            let source = body
                .get("source")
                .ok_or_else(|| (400, "invalid_project", "source is required.".to_owned()))?;
            let cloned = ctx
                .call_supervisor(
                    "cloneRepo",
                    json!({
                        "parentLocation": derive_project_location(parent),
                        "name": name,
                        "source": source,
                    }),
                )
                .map_err(|resp| (resp.status, "invalid_project", "Clone failed.".to_owned()))?;
            let cloned_path = cloned
                .get("path")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| Path::new(parent).join(name).to_string_lossy().into_owned());
            let id = uuid::Uuid::new_v4().to_string();
            let existing_count = read_sanitized_projects(db).map(|v| v.len()).unwrap_or(0);
            let sort_order = i64::try_from(existing_count).unwrap_or(0);
            let project_val = json!({
                "id": id,
                "name": name,
                "location": derive_project_location(&cloned_path),
                "mcpServers": [],
                "disabled": false,
                "createdAt": now_iso(),
            });
            db.execute_op(
                "upsert_project",
                &json!({ "project": project_val, "sortOrder": sort_order }),
            )
            .map_err(|e| (400, "invalid_project", e.message))?;
            let stored = read_sanitized_project(db, &id).map_err(|m| (500, "database_error", m))?;
            Ok((stored, Some(true)))
        }
        "update" => {
            let project_id = body
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| (400, "invalid_project", "projectId is required.".to_owned()))?;
            let existing = db
                .execute_op("read_project", &json!({ "id": project_id }))
                .map_err(|e| (400, "invalid_project", e.message))?;
            if existing.is_null() {
                return Err((404, "project_not_found", "Project not found.".to_owned()));
            }
            let mut updated = existing.clone();
            if let (Some(target), Some(patch)) = (
                updated.as_object_mut(),
                body.get("patch").and_then(Value::as_object),
            ) {
                for (k, v) in patch {
                    if v.is_null() {
                        target.remove(k);
                    } else {
                        target.insert(k.clone(), v.clone());
                    }
                }
            }
            let sort_order = updated
                .get("sortOrder")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            db.execute_op(
                "upsert_project",
                &json!({ "project": updated, "sortOrder": sort_order }),
            )
            .map_err(|e| (400, "invalid_project", e.message))?;
            let stored =
                read_sanitized_project(db, project_id).map_err(|m| (500, "database_error", m))?;
            Ok((stored, None))
        }
        "relocate" => {
            let project_id = body
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| (400, "invalid_project", "projectId is required.".to_owned()))?;
            let path = body
                .get("path")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    (
                        400,
                        "invalid_project",
                        "Project path is required.".to_owned(),
                    )
                })?;
            let existing = db
                .execute_op("read_project", &json!({ "id": project_id }))
                .map_err(|e| (400, "invalid_project", e.message))?;
            if existing.is_null() {
                return Err((404, "project_not_found", "Project not found.".to_owned()));
            }
            let new_loc = derive_project_location(path);
            if let Some(bridge) = ctx.supervisor_bridge {
                bridge
                    .request(
                        "relocateProjectRuntime",
                        json!({ "projectId": project_id, "location": new_loc }),
                    )
                    .map_err(|e| (400, "invalid_project", e.to_string()))?;
            }
            let mut updated = existing.clone();
            if let Some(obj) = updated.as_object_mut() {
                obj.insert("location".to_owned(), new_loc);
            }
            let sort_order = updated
                .get("sortOrder")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            db.execute_op(
                "upsert_project",
                &json!({ "project": updated, "sortOrder": sort_order }),
            )
            .map_err(|e| (400, "invalid_project", e.message))?;
            let stored =
                read_sanitized_project(db, project_id).map_err(|m| (500, "database_error", m))?;
            Ok((stored, None))
        }
        "remove" | "delete" => {
            let project_id = body
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| (400, "invalid_project", "projectId is required.".to_owned()))?;
            let existing = db
                .execute_op("read_project", &json!({ "id": project_id }))
                .map_err(|e| (400, "invalid_project", e.message))?;
            if existing.is_null() {
                return Err((404, "project_not_found", "Project not found.".to_owned()));
            }
            let op_name = if body.get("reviewToken").is_some() {
                "delete_project_reviewed"
            } else {
                "delete_project"
            };
            db.execute_op(op_name, &json!({ "projectId": project_id }))
                .map_err(|e| (400, "invalid_project", e.message))?;
            Ok((None, None))
        }
        "reorder" => {
            let project_id = body
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| (400, "invalid_project", "projectId is required.".to_owned()))?;
            let target_id = body
                .get("targetProjectId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    (
                        400,
                        "invalid_project",
                        "targetProjectId is required.".to_owned(),
                    )
                })?;
            let placement = body
                .get("placement")
                .and_then(Value::as_str)
                .ok_or_else(|| (400, "invalid_project", "placement is required.".to_owned()))?;
            let res = db
                .execute_op(
                    "catalog_intent_v2",
                    &json!({
                        "kind": "reorder-project",
                        "projectId": project_id,
                        "targetProjectId": target_id,
                        "placement": placement,
                    }),
                )
                .map_err(|e| (400, "invalid_project", e.message))?;
            let status = res.get("status").and_then(Value::as_str).unwrap_or("");
            if status.ends_with("_missing") {
                Err((
                    404,
                    "project_not_found",
                    "Project or target not found.".to_owned(),
                ))
            } else {
                Ok((None, None))
            }
        }
        "set-workspace" => {
            let project_id = body
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| (400, "invalid_project", "projectId is required.".to_owned()))?;
            let workspace_id = body.get("workspaceId").cloned().unwrap_or(Value::Null);
            let res = db
                .execute_op(
                    "catalog_intent_v2",
                    &json!({
                        "kind": "project-workspace",
                        "projectId": project_id,
                        "workspaceId": workspace_id,
                    }),
                )
                .map_err(|e| (400, "invalid_project", e.message))?;
            if res.get("status").and_then(Value::as_str) == Some("missing") {
                return Err((404, "project_not_found", "Project not found.".to_owned()));
            }
            let stored =
                read_sanitized_project(db, project_id).map_err(|m| (500, "database_error", m))?;
            Ok((stored, None))
        }
        "set-draft-config" => {
            let project_id = body
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| (400, "invalid_project", "projectId is required.".to_owned()))?;
            let last_draft = body.get("lastDraftConfig").cloned().unwrap_or(Value::Null);
            let res = db
                .execute_op(
                    "catalog_intent_v2",
                    &json!({
                        "kind": "project-draft",
                        "projectId": project_id,
                        "lastDraftConfig": last_draft,
                    }),
                )
                .map_err(|e| (400, "invalid_project", e.message))?;
            if res.get("status").and_then(Value::as_str) == Some("missing") {
                return Err((404, "project_not_found", "Project not found.".to_owned()));
            }
            let stored =
                read_sanitized_project(db, project_id).map_err(|m| (500, "database_error", m))?;
            Ok((stored, None))
        }
        _ => Err((
            400,
            "invalid_project",
            format!("Unsupported project command kind: {kind}"),
        )),
    }
}

fn handle_project_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(kind) = body.get("kind").and_then(Value::as_str) else {
        return V3Response::error(400, "invalid_project", "Project command kind is required.");
    };
    let is_catalog = matches!(kind, "reorder" | "set-workspace" | "set-draft-config");
    let bounded = is_catalog || req.project_command_result_is_bounded();
    let cmd_id = match req.command_id() {
        Ok(Some(id)) => Some(id),
        Ok(None) if bounded => {
            return match req.require_command_id(kind) {
                Ok(_) => V3Response::error(400, "command_id_required", "Command ID is required."),
                Err(resp) => resp,
            };
        }
        Ok(None) => None,
        Err(resp) => return resp,
    };
    if let Some(ref cid) = cmd_id {
        let digest: String = Sha256::digest(body.to_string().as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        match db.execute_op(
            "claim_remote_command",
            &json!({
                "commandId": cid,
                "route": req.path,
                "requestDigest": digest,
            }),
        ) {
            Ok(claim) => match claim.get("state").and_then(Value::as_str) {
                Some("claimed") => {}
                Some("completed") => {
                    return V3Response::json(
                        200,
                        claim
                            .get("response")
                            .cloned()
                            .unwrap_or_else(|| json!({ "ok": true })),
                    );
                }
                Some("in_progress") => {
                    return V3Response::error(
                        409,
                        "command_in_progress",
                        "This command is already running.",
                    );
                }
                Some("conflict") => {
                    return V3Response::error(
                        409,
                        "command_id_conflict",
                        "Command ID already used for a different request.",
                    );
                }
                Some("uncertain") => {
                    return V3Response::error(
                        409,
                        "command_outcome_uncertain",
                        "Previous attempt outcome is uncertain.",
                    );
                }
                Some("failed") => {
                    return V3Response::error(
                        409,
                        "command_failed",
                        "Previous command execution failed.",
                    );
                }
                _ => {}
            },
            Err(err) => return V3Response::error(500, "database_error", &err.message),
        }
    }

    let op_res = execute_project_command(db, ctx, kind, &body);

    match op_res {
        Ok((project, created)) => {
            let all_projects = read_sanitized_projects(db).unwrap_or_default();
            let mut out = Map::new();
            if bounded {
                out.insert("ok".to_owned(), json!(true));
            } else {
                out.insert("projects".to_owned(), Value::Array(all_projects.clone()));
            }
            if let Some(proj) = project {
                out.insert("project".to_owned(), proj);
            }
            if let Some(flag) = created {
                out.insert("created".to_owned(), json!(flag));
            }
            let response = Value::Object(out);
            if let Some(ref cid) = cmd_id {
                let _ = db.execute_op(
                    "complete_remote_command",
                    &json!({ "commandId": cid, "response": response }),
                );
            }
            ctx.events.publish(json!({
                "type": "remote-projects-changed",
                "projects": all_projects,
            }));
            V3Response::json(200, response)
        }
        Err((status, code, msg)) => {
            if let Some(ref cid) = cmd_id {
                let _ = db.execute_op(
                    "fail_remote_command",
                    &json!({
                        "commandId": cid,
                        "response": json!({ "error": { "code": code, "message": msg } }),
                    }),
                );
            }
            V3Response::error(status, code, &msg)
        }
    }
}

fn handle_project_settings(
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let project_id = match V3DispatchContext::path_param(params, "projectId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let project = match db.execute_op("read_project", &json!({ "id": project_id })) {
        Ok(val) if !val.is_null() => val,
        Ok(_) => return V3Response::error(404, "project_not_found", "Project not found."),
        Err(_) => {
            return V3Response::error(500, "database_error", "The host database read failed.");
        }
    };
    let mut out = Map::new();
    if let Some(servers) = project.get("mcpServers").and_then(Value::as_array) {
        let redacted: Vec<Value> = servers.iter().map(redact_mcp_server).collect();
        out.insert("mcpServers".to_owned(), Value::Array(redacted));
    }
    V3Response::json(200, Value::Object(out))
}

fn handle_push_config(ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let public_key = db
        .execute_op("get_state", &json!({ "key": "web-push-public-key" }))
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default();
    V3Response::json(200, json!({ "publicKey": public_key }))
}

fn handle_push_register(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(target_desktop) = body.pointer("/routing/desktopId").and_then(Value::as_str)
        && target_desktop != ctx.desktop_id
    {
        return V3Response::error(
            409,
            "push_routing_desktop_mismatch",
            "Push registration targets a different desktop.",
        );
    }
    let _ = db.execute_op(
        "set_state",
        &json!({
            "key": format!(
                "push-reg:{}",
                body.get("deviceId").and_then(Value::as_str).unwrap_or("default")
            ),
            "value": body.to_string(),
        }),
    );
    if let Some(ver) = body.pointer("/routing/version").cloned() {
        V3Response::json(200, json!({ "ok": true, "routing": { "version": ver } }))
    } else {
        V3Response::json(200, json!({ "ok": true }))
    }
}

fn handle_push_unregister(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(target_desktop) = body.pointer("/routing/desktopId").and_then(Value::as_str)
        && target_desktop != ctx.desktop_id
    {
        return V3Response::error(
            409,
            "push_routing_desktop_mismatch",
            "Push unregistration targets a different desktop.",
        );
    }
    let device_id = body
        .get("deviceId")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let _ = db.execute_op(
        "set_state",
        &json!({ "key": format!("push-reg:{device_id}"), "value": Value::Null }),
    );
    V3Response::json(200, json!({ "ok": true }))
}

fn now_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
    )
    .unwrap_or(u64::MAX)
}

fn format_iso_ms(epoch_ms: u64) -> String {
    let millis = epoch_ms % 1000;
    let total_secs = i64::try_from(epoch_ms / 1000).unwrap_or(0);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        secs_of_day / 3600,
        (secs_of_day % 3600) / 60,
        secs_of_day % 60
    )
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;
    use crate::auth::{AuthStore, OPERATOR_SCOPES};
    use crate::db::EmbeddedDb;
    use crate::events::EventBus;
    use crate::http_v3::{
        REMOTE_COMMAND_ID_HEADER, REMOTE_PROTOCOL_VERSION_HEADER, dispatch_v3_api,
    };

    #[test]
    fn project_commands_reorder_via_catalog_intent_and_read_local_large_file() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&tmp.path().join("auth.json"));
        let events = EventBus::new();

        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
                    label: None,
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint");
        let token = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("token")
            .to_owned();

        let repo_a = tmp.path().join("repo-a");
        let repo_b = tmp.path().join("repo-b");
        std::fs::create_dir_all(&repo_a).expect("mkdir a");
        std::fs::create_dir_all(&repo_b).expect("mkdir b");
        let large_bytes = vec![b'x'; 20 * 1024 * 1024];
        std::fs::write(repo_a.join("big.txt"), &large_bytes).expect("write big file");

        db.upsert_project(
            &json!({
                "id": "p1",
                "name": "A",
                "location": { "kind": "posix", "path": repo_a.to_string_lossy() },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("p1");
        db.upsert_project(
            &json!({
                "id": "p2",
                "name": "B",
                "location": { "kind": "posix", "path": repo_b.to_string_lossy() },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            1,
            &events,
        )
        .expect("p2");

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            base_dir: None,
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
        };

        let (_, rx) = events.subscribe();
        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
            (REMOTE_COMMAND_ID_HEADER.to_owned(), "reorder-1".to_owned()),
        ];
        let reorder_body = serde_json::to_vec(&json!({
            "kind": "reorder",
            "projectId": "p2",
            "targetProjectId": "p1",
            "placement": "before"
        }))
        .expect("body");
        let resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/projects/command",
                query: &[],
                headers: &headers,
                body: &reorder_body,
            },
            &ctx,
        )
        .expect("matched reorder");
        assert_eq!(resp.status, 200);
        let parsed: Value = serde_json::from_slice(&resp.body).expect("json");
        assert_eq!(parsed["ok"], json!(true));
        let mut saw_projects_changed = false;
        while let Ok((_, raw)) = rx.try_recv() {
            if raw.contains("remote-projects-changed") {
                saw_projects_changed = true;
            }
        }
        assert!(saw_projects_changed);

        // Local 20 MiB readProjectFile succeeds directly without supervisor bridge.
        let proc_headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        let proc_body = serde_json::to_vec(&json!({
            "procedure": "readProjectFile",
            "payload": {
                "projectLocation": { "kind": "posix", "path": repo_a.to_string_lossy() },
                "path": "big.txt"
            }
        }))
        .expect("proc body");
        let file_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/git/call",
                query: &[],
                headers: &proc_headers,
                body: &proc_body,
            },
            &ctx,
        )
        .expect("matched proc");
        assert_eq!(file_resp.status, 200);
        let file_json: Value = serde_json::from_slice(&file_resp.body).expect("file json");
        assert_eq!(
            file_json["result"]["content"].as_str().map(str::len),
            Some(20 * 1024 * 1024)
        );
    }
}
