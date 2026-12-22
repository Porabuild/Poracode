//! Remote-v3 workspace, files, media, images, schedules, PR watches, ports,
//! procedures, project commands, and push route handlers.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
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
use crate::auth::AuthenticatedSession;
use crate::managed_upload::{MAX_CHUNK_BYTES, save_attachment};

use super::session::sanitize_remote_project;
use super::{V3DispatchContext, V3Request, V3Response};

const IMAGE_TICKET_TTL_MS: u64 = 30_000;
const MAX_IMAGE_TICKETS: usize = 256;
const FILE_MEDIA_TICKET_TTL_MS: u64 = 120_000;
const MAX_FILE_MEDIA_TICKETS: usize = 512;
const MAX_LOCAL_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const SINGLE_REQUEST_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;

#[derive(Clone)]
struct FileMediaTicket {
    canonical_path: PathBuf,
    content_type: String,
    attachment: bool,
    session_id: String,
    expires_ms: u64,
}

static FILE_MEDIA_TICKETS: OnceLock<Mutex<HashMap<String, FileMediaTicket>>> = OnceLock::new();

fn file_media_tickets() -> &'static Mutex<HashMap<String, FileMediaTicket>> {
    FILE_MEDIA_TICKETS.get_or_init(|| Mutex::new(HashMap::new()))
}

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

fn consume_image_ticket(
    ticket: &str,
    path: &str,
    auth: Option<&crate::auth::AuthStore>,
) -> Result<String, V3Response> {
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
    if entry.path == path
        && entry.expires_ms > now
        && auth.is_some_and(|auth| auth.session_exists(&entry.session_id))
    {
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
        "file-media-renew" => handle_file_media_renew(req, ctx, session),
        "file-media-ticket" => handle_file_media_ticket(req, ctx, session),
        "file-media-release" => handle_file_media_release(req, session),
        "file-media" => handle_file_media(req, ctx, session),
        "environment-media-renew" => {
            forward_env_media(req, ctx, params, "renewEnvironmentMediaTicket", session)
        }
        "environment-media-release" => {
            forward_env_media(req, ctx, params, "releaseEnvironmentMediaTicket", session)
        }
        "environment-media-ticket" => {
            forward_env_media(req, ctx, params, "issueEnvironmentMediaTicket", session)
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
        "ports-read" => handle_port_operation("listPorts", req, ctx, session),
        "port-forward" => handle_port_operation("forwardPort", req, ctx, session),
        "port-enter" => handle_port_operation("enterPortForward", req, ctx, session),
        "port-unforward" => handle_port_operation("unforwardPort", req, ctx, session),
        "procedure-call" | "thread-runtime-procedure" => {
            handle_procedure_call(req, ctx, session, route_id == "thread-runtime-procedure")
        }
        "project-command" => handle_project_command(req, ctx),
        "project-settings" => handle_project_settings(ctx, params),
        "push-config" => handle_push_config(ctx),
        "push-register" => handle_push_register(req, ctx),
        "push-unregister" => handle_push_unregister(req, ctx),
        _ => V3Response::error(404, "not_found", "Remote endpoint not found."),
    }
}

fn media_content_type_for_path(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "avif" => Some("image/avif"),
        "svg" => Some("image/svg+xml"),
        "wav" => Some("audio/wav"),
        "mp3" => Some("audio/mpeg"),
        "ogg" => Some("audio/ogg"),
        "m4a" => Some("audio/mp4"),
        "flac" => Some("audio/flac"),
        "aac" => Some("audio/aac"),
        "webm" => Some("video/webm"),
        "mp4" => Some("video/mp4"),
        "mov" => Some("video/quicktime"),
        _ => None,
    }
}

fn extract_project_location_path(loc: &Value) -> Result<&str, V3Response> {
    let Some(obj) = loc.as_object() else {
        return Err(V3Response::error(
            400,
            "invalid_project_location",
            "A valid projectLocation object is required.",
        ));
    };
    let path = match obj.get("kind").and_then(Value::as_str) {
        Some("posix" | "windows") => obj.get("path").and_then(Value::as_str),
        Some("wsl") => {
            if cfg!(windows) {
                obj.get("uncPath").and_then(Value::as_str)
            } else {
                obj.get("linuxPath").and_then(Value::as_str)
            }
        }
        _ => None,
    };
    path.filter(|s| !s.trim().is_empty() && !s.contains('\0'))
        .ok_or_else(|| {
            V3Response::error(
                400,
                "invalid_project_location",
                "A valid projectLocation path is required.",
            )
        })
}

fn validate_regular_media_file(path: &Path) -> Result<(u64, u64), V3Response> {
    let sym_meta = std::fs::symlink_metadata(path)
        .map_err(|_| V3Response::error(404, "file_not_found", "File not found."))?;
    if sym_meta.file_type().is_symlink() {
        return Err(V3Response::error(
            403,
            "invalid_path",
            "Symlinks are not allowed.",
        ));
    }
    if sym_meta.is_dir() {
        return Err(V3Response::error(
            400,
            "invalid_path",
            "Directories cannot be served as media.",
        ));
    }
    if !sym_meta.file_type().is_file() {
        return Err(V3Response::error(
            403,
            "invalid_path",
            "Only regular files can be served as media.",
        ));
    }
    let size_bytes = sym_meta.len();
    if size_bytes > MAX_LOCAL_PROJECT_FILE_BYTES {
        return Err(V3Response::error(
            413,
            "file_too_large",
            "File exceeds the maximum supported media size.",
        ));
    }
    let modified_at_ms = sym_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(0))
        .unwrap_or(0);
    Ok((size_bytes, modified_at_ms))
}

fn open_regular_file_nofollow(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::File::open(path)
    }
}

fn can_manage_host_files(session: Option<&AuthenticatedSession>) -> bool {
    session.is_some_and(|s| s.scopes.iter().any(|sc| sc == "projects:manage"))
}

fn normalize_posix_path(raw: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let absolute = raw.starts_with('/');
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if !absolute && parts.last().is_none_or(|p| *p == "..") {
                parts.push("..");
            } else {
                parts.pop();
            }
        } else {
            parts.push(seg);
        }
    }
    if absolute {
        if parts.is_empty() {
            "/".to_owned()
        } else {
            format!("/{}", parts.join("/"))
        }
    } else if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    }
}

fn normalize_windows_path(raw: &str) -> String {
    raw.trim_end_matches(['/', '\\'])
        .replace('/', "\\")
        .to_ascii_lowercase()
}

fn same_registered_location(left: &Value, right: &Value) -> bool {
    let Some(l) = left.as_object() else {
        return false;
    };
    let Some(r) = right.as_object() else {
        return false;
    };
    let kind = l.get("kind").and_then(Value::as_str);
    if kind.is_none() || kind != r.get("kind").and_then(Value::as_str) {
        return false;
    }
    let l_remote = l
        .get("remoteServerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let r_remote = r
        .get("remoteServerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    if l_remote != r_remote {
        return false;
    }
    match kind {
        Some("wsl") => {
            let l_distro = l.get("distro").and_then(Value::as_str).unwrap_or("");
            let r_distro = r.get("distro").and_then(Value::as_str).unwrap_or("");
            let l_linux = l.get("linuxPath").and_then(Value::as_str).unwrap_or("");
            let r_linux = r.get("linuxPath").and_then(Value::as_str).unwrap_or("");
            !l_distro.is_empty()
                && l_distro.eq_ignore_ascii_case(r_distro)
                && !l_linux.is_empty()
                && normalize_posix_path(l_linux) == normalize_posix_path(r_linux)
        }
        Some("windows") => {
            let l_path = l.get("path").and_then(Value::as_str).unwrap_or("");
            let r_path = r.get("path").and_then(Value::as_str).unwrap_or("");
            !l_path.is_empty() && normalize_windows_path(l_path) == normalize_windows_path(r_path)
        }
        Some("posix") => {
            let l_path = l.get("path").and_then(Value::as_str).unwrap_or("");
            let r_path = r.get("path").and_then(Value::as_str).unwrap_or("");
            if l_path.is_empty() || r_path.is_empty() {
                return false;
            }
            if normalize_posix_path(l_path) == normalize_posix_path(r_path) {
                return true;
            }
            match (std::fs::canonicalize(l_path), std::fs::canonicalize(r_path)) {
                (Ok(cl), Ok(cr)) => cl == cr,
                _ => false,
            }
        }
        _ => false,
    }
}

fn build_worktree_location(project_loc: &Value, worktree_path: &str) -> Option<Value> {
    let obj = project_loc.as_object()?;
    let remote = obj.get("remoteServerId").cloned();
    match obj.get("kind").and_then(Value::as_str) {
        Some("posix") => {
            let mut out = Map::new();
            out.insert("kind".to_owned(), json!("posix"));
            out.insert("path".to_owned(), json!(worktree_path));
            if let Some(r) = remote.filter(|v| !v.is_null()) {
                out.insert("remoteServerId".to_owned(), r);
            }
            Some(Value::Object(out))
        }
        Some("windows") => {
            let mut out = Map::new();
            out.insert("kind".to_owned(), json!("windows"));
            out.insert("path".to_owned(), json!(worktree_path));
            if let Some(r) = remote.filter(|v| !v.is_null()) {
                out.insert("remoteServerId".to_owned(), r);
            }
            Some(Value::Object(out))
        }
        Some("wsl") => {
            let distro = obj.get("distro").and_then(Value::as_str)?;
            let linux_trimmed = worktree_path.trim_start_matches('/');
            let unc_prefix = obj
                .get("uncPath")
                .and_then(Value::as_str)
                .and_then(|unc| {
                    let marker = format!("\\{distro}\\");
                    unc.to_ascii_lowercase()
                        .find(&marker.to_ascii_lowercase())
                        .map(|idx| &unc[..idx + marker.len()])
                })
                .map(str::to_owned)
                .unwrap_or_else(|| format!("\\\\wsl.localhost\\{distro}\\"));
            let unc_path = format!("{unc_prefix}{}", linux_trimmed.replace('/', "\\"));
            let mut out = Map::new();
            out.insert("kind".to_owned(), json!("wsl"));
            out.insert("distro".to_owned(), json!(distro));
            out.insert("linuxPath".to_owned(), json!(worktree_path));
            out.insert("uncPath".to_owned(), json!(unc_path));
            if let Some(r) = remote.filter(|v| !v.is_null()) {
                out.insert("remoteServerId".to_owned(), r);
            }
            Some(Value::Object(out))
        }
        _ => None,
    }
}

fn collect_registered_locations(
    ctx: &V3DispatchContext<'_>,
    include_home: bool,
) -> Result<Vec<(String, Value)>, V3Response> {
    let db = ctx.db.ok_or_else(|| {
        V3Response::error(
            503,
            "project_registry_unavailable",
            "Project ownership could not be verified.",
        )
    })?;
    let snapshot = db.snapshot().map_err(|_| {
        V3Response::error(
            503,
            "project_registry_unavailable",
            "Project ownership could not be verified.",
        )
    })?;
    let mut locations: Vec<(String, Value)> = Vec::new();
    let mut project_locs: HashMap<String, Value> = HashMap::new();
    if let Some(projects) = snapshot.get("projects").and_then(Value::as_array) {
        for project in projects {
            let Some(id) = project.get("id").and_then(Value::as_str) else {
                continue;
            };
            if !include_home && id == crate::db::HOME_PROJECT_ID {
                continue;
            }
            let Some(loc) = project.get("location").filter(|v| v.is_object()) else {
                continue;
            };
            project_locs.insert(id.to_owned(), loc.clone());
            locations.push((id.to_owned(), loc.clone()));
        }
    }
    if let Some(threads) = snapshot.get("threads").and_then(Value::as_array) {
        for thread in threads {
            let Some(project_id) = thread.get("projectId").and_then(Value::as_str) else {
                continue;
            };
            let Some(wt_path) = thread
                .get("worktreePath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if let Some(project_loc) = project_locs.get(project_id)
                && let Some(wt_loc) = build_worktree_location(project_loc, wt_path)
            {
                locations.push((project_id.to_owned(), wt_loc));
            }
        }
    }
    Ok(locations)
}

fn authorize_registered_location(
    ctx: &V3DispatchContext<'_>,
    requested: &Value,
    include_home: bool,
) -> Result<Value, V3Response> {
    let _ = extract_project_location_path(requested)?;
    let locations = collect_registered_locations(ctx, include_home)?;
    locations
        .into_iter()
        .find(|(_, loc)| same_registered_location(loc, requested))
        .map(|(_, loc)| loc)
        .ok_or_else(|| {
            V3Response::error(
                403,
                "project_location_not_registered",
                "Project location is not registered on this desktop.",
            )
        })
}

fn resolve_media_file_target(
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
    body: &Value,
) -> Result<(PathBuf, String, bool, u64, u64), V3Response> {
    let access = match body.get("access") {
        None => "project",
        Some(v) => match v.as_str() {
            Some("project") => "project",
            Some("external") => "external",
            _ => {
                return Err(V3Response::error(
                    400,
                    "invalid_request",
                    "Media access mode must be \"project\" or \"external\".",
                ));
            }
        },
    };
    let attachment = match body.get("disposition") {
        None | Some(Value::Null) => false,
        Some(v) if v.as_str() == Some("attachment") => true,
        Some(_) => {
            return Err(V3Response::error(
                400,
                "invalid_request",
                "Unsupported media disposition.",
            ));
        }
    };
    let raw_path = body
        .get("path")
        .and_then(Value::as_str)
        .or_else(|| body.get("relativePath").and_then(Value::as_str))
        .unwrap_or("");
    if raw_path.is_empty() || raw_path.len() > 4096 || raw_path.contains('\0') {
        return Err(V3Response::error(
            400,
            "invalid_path",
            "A valid file path is required.",
        ));
    }
    if raw_path.split(['/', '\\']).any(|seg| seg == "..")
        || Path::new(raw_path)
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(V3Response::error(
            403,
            "path_outside_root",
            "The file path is outside the project root.",
        ));
    }

    let canonical_target = if access == "external" {
        if !can_manage_host_files(session) {
            return Err(V3Response::error(
                403,
                "insufficient_scope",
                "External media access requires projects:manage scope.",
            ));
        }
        if let Some(loc) = body.get("projectLocation") {
            let _ = extract_project_location_path(loc)?;
        }
        let target_path = Path::new(raw_path);
        if !target_path.is_absolute() {
            return Err(V3Response::error(
                400,
                "invalid_path",
                "External media path must be absolute.",
            ));
        }
        let sym_meta = std::fs::symlink_metadata(target_path)
            .map_err(|_| V3Response::error(404, "file_not_found", "File not found."))?;
        if sym_meta.file_type().is_symlink() {
            return Err(V3Response::error(
                403,
                "invalid_path",
                "Symlinks are not allowed.",
            ));
        }
        std::fs::canonicalize(target_path)
            .map_err(|_| V3Response::error(404, "file_not_found", "File not found."))?
    } else {
        let loc = body.get("projectLocation").ok_or_else(|| {
            V3Response::error(
                400,
                "invalid_project_location",
                "projectLocation is required.",
            )
        })?;
        let stored_loc = authorize_registered_location(ctx, loc, can_manage_host_files(session))?;
        let root_raw = extract_project_location_path(&stored_loc)?;
        let canonical_root = std::fs::canonicalize(root_raw).map_err(|_| {
            V3Response::error(404, "project_not_found", "Project directory not found.")
        })?;
        if !canonical_root.is_dir() {
            return Err(V3Response::error(
                400,
                "invalid_project_location",
                "Project location is not a directory.",
            ));
        }
        let candidate = Path::new(raw_path);
        let canonical_target = if candidate.is_absolute() {
            let sym_meta = std::fs::symlink_metadata(candidate)
                .map_err(|_| V3Response::error(404, "file_not_found", "File not found."))?;
            if sym_meta.file_type().is_symlink() {
                return Err(V3Response::error(
                    403,
                    "invalid_path",
                    "Symlinks are not allowed.",
                ));
            }
            std::fs::canonicalize(candidate)
                .map_err(|_| V3Response::error(404, "file_not_found", "File not found."))?
        } else {
            let rel = raw_path.trim_start_matches(['/', '\\']);
            if rel.is_empty() {
                return Err(V3Response::error(
                    400,
                    "invalid_path",
                    "A valid file path is required.",
                ));
            }
            let mut cur = canonical_root.clone();
            for comp in Path::new(rel).components() {
                match comp {
                    Component::Normal(seg) => {
                        cur.push(seg);
                        let step_meta = std::fs::symlink_metadata(&cur).map_err(|_| {
                            V3Response::error(404, "file_not_found", "File not found.")
                        })?;
                        if step_meta.file_type().is_symlink() {
                            return Err(V3Response::error(
                                403,
                                "invalid_path",
                                "Symlinks are not allowed.",
                            ));
                        }
                    }
                    Component::CurDir => {}
                    _ => {
                        return Err(V3Response::error(
                            403,
                            "path_outside_root",
                            "The file path is outside the project root.",
                        ));
                    }
                }
            }
            std::fs::canonicalize(&cur)
                .map_err(|_| V3Response::error(404, "file_not_found", "File not found."))?
        };
        if !canonical_target.starts_with(&canonical_root) || canonical_target == canonical_root {
            return Err(V3Response::error(
                403,
                "path_outside_root",
                "The file path is outside the project root.",
            ));
        }
        canonical_target
    };

    let (size_bytes, modified_at_ms) = validate_regular_media_file(&canonical_target)?;
    let content_type = if attachment {
        "application/octet-stream".to_owned()
    } else {
        let Some(mime) = media_content_type_for_path(&canonical_target) else {
            return Err(V3Response::error(
                415,
                "unsupported_media_type",
                "Unsupported media file type.",
            ));
        };
        mime.to_owned()
    };
    Ok((
        canonical_target,
        content_type,
        attachment,
        size_bytes,
        modified_at_ms,
    ))
}

fn handle_file_media_ticket(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (canonical_path, content_type, attachment, size_bytes, modified_at_ms) =
        match resolve_media_file_target(ctx, session, &body) {
            Ok(resolved) => resolved,
            Err(resp) => return resp,
        };
    let mut bytes = [0u8; 32];
    if getrandom::fill(&mut bytes).is_err() {
        return V3Response::error(500, "internal_error", "Media ticket generation failed.");
    }
    let ticket = format!("pc_media_{}", URL_SAFE_NO_PAD.encode(bytes));
    let now = now_ms();
    let expires_ms = now.saturating_add(FILE_MEDIA_TICKET_TTL_MS);
    let session_id = session.map(|s| s.session_id.clone()).unwrap_or_default();

    let mut guard = file_media_tickets()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    guard.retain(|_, entry| entry.expires_ms > now);
    if guard.len() >= MAX_FILE_MEDIA_TICKETS
        && let Some(oldest_key) = guard
            .iter()
            .min_by_key(|(_, entry)| entry.expires_ms)
            .map(|(k, _)| k.clone())
    {
        guard.remove(&oldest_key);
    }
    guard.insert(
        ticket.clone(),
        FileMediaTicket {
            canonical_path,
            content_type: content_type.clone(),
            attachment,
            session_id,
            expires_ms,
        },
    );

    V3Response::json(
        200,
        json!({
            "ticket": ticket,
            "expiresAt": format_iso_ms(expires_ms),
            "sizeBytes": size_bytes,
            "modifiedAtMs": modified_at_ms,
            "contentType": content_type,
        }),
    )
}

fn handle_file_media_renew(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(ticket) = body
        .get("ticket")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return V3Response::error(400, "invalid_media_ticket", "A media ticket is required.");
    };
    let now = now_ms();
    let entry_snapshot = {
        let mut guard = file_media_tickets()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let Some(existing) = guard.get(ticket).cloned() else {
            guard.retain(|_, entry| entry.expires_ms > now);
            return V3Response::error(404, "invalid_media_ticket", "Media ticket not found.");
        };
        if existing.expires_ms <= now
            || (!existing.session_id.is_empty()
                && ctx
                    .auth
                    .is_some_and(|auth| !auth.session_exists(&existing.session_id)))
        {
            guard.remove(ticket);
            guard.retain(|_, entry| entry.expires_ms > now);
            return V3Response::error(410, "media_ticket_expired", "Media ticket has expired.");
        }
        if let Some(sess) = session
            && !existing.session_id.is_empty()
            && existing.session_id != sess.session_id
        {
            return V3Response::error(404, "invalid_media_ticket", "Media ticket not found.");
        }
        guard.retain(|_, entry| entry.expires_ms > now);
        existing
    };

    let (size_bytes, modified_at_ms) =
        match validate_regular_media_file(&entry_snapshot.canonical_path) {
            Ok(meta) => meta,
            Err(resp) => {
                let mut guard = file_media_tickets()
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                guard.remove(ticket);
                return resp;
            }
        };

    let expires_ms = now.saturating_add(FILE_MEDIA_TICKET_TTL_MS);
    {
        let mut guard = file_media_tickets()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(entry) = guard.get_mut(ticket) {
            entry.expires_ms = expires_ms;
        } else {
            return V3Response::error(404, "invalid_media_ticket", "Media ticket not found.");
        }
    }

    V3Response::json(
        200,
        json!({
            "ticket": ticket,
            "expiresAt": format_iso_ms(expires_ms),
            "sizeBytes": size_bytes,
            "modifiedAtMs": modified_at_ms,
            "contentType": entry_snapshot.content_type,
        }),
    )
}

fn handle_file_media_release(
    req: &V3Request<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(ticket) = body
        .get("ticket")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return V3Response::error(400, "invalid_media_ticket", "A media ticket is required.");
    };
    let now = now_ms();
    let mut guard = file_media_tickets()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    guard.retain(|_, entry| entry.expires_ms > now);
    if let Some(existing) = guard.get(ticket)
        && session
            .is_none_or(|s| existing.session_id.is_empty() || existing.session_id == s.session_id)
    {
        guard.remove(ticket);
    }
    V3Response::json(200, json!({ "ok": true }))
}

fn parse_media_byte_range(header: &str, total_len: u64) -> Result<(u64, u64), ()> {
    let value = header.trim();
    let Some(prefix) = value.get(..6) else {
        return Err(());
    };
    if !prefix.eq_ignore_ascii_case("bytes=") {
        return Err(());
    }
    let spec = &value[6..];
    if spec.contains(',') {
        return Err(());
    }
    let Some((raw_start, raw_end)) = spec.split_once('-') else {
        return Err(());
    };
    if raw_start.is_empty() && raw_end.is_empty() {
        return Err(());
    }
    if !raw_start.bytes().all(|b| b.is_ascii_digit())
        || !raw_end.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(());
    }
    if total_len == 0 {
        return Err(());
    }
    if raw_start.is_empty() {
        let suffix = raw_end.parse::<u64>().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        return Ok((total_len.saturating_sub(suffix), total_len - 1));
    }
    let start = raw_start.parse::<u64>().map_err(|_| ())?;
    if start >= total_len {
        return Err(());
    }
    let end = if raw_end.is_empty() {
        total_len - 1
    } else {
        let end = raw_end.parse::<u64>().map_err(|_| ())?;
        if end < start {
            return Err(());
        }
        end.min(total_len - 1)
    };
    Ok((start, end))
}

fn forward_env_media(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    params: &BTreeMap<String, String>,
    method: &str,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    use crate::environment_proxy::{ProxyTarget, proxy_http_request, target_identity};
    use crate::http::environment_media_grants as grants;

    let env_id = match V3DispatchContext::path_param(params, "environmentId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let Some(session) = session else {
        return V3Response::error(401, "missing_access_token", "Missing access session.");
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let field = if method == "issueEnvironmentMediaTicket" {
        "childTicket"
    } else {
        "ticket"
    };
    let Some(ticket) = body
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| grants::valid_ticket(s))
    else {
        return V3Response::error(
            400,
            "invalid_media_ticket",
            "A valid media ticket is required.",
        );
    };
    let Some(runtime) = ctx.environments else {
        return V3Response::error(
            503,
            "media_unavailable",
            "Media playback is not available on this host.",
        );
    };
    if method == "releaseEnvironmentMediaTicket" {
        grants::release(&runtime.media, ticket, &session.session_id, env_id);
        return V3Response::json(200, json!({"ok": true}));
    }
    let invalid = || {
        V3Response::error(
            401,
            "invalid_media_ticket",
            "The media preview has expired.",
        )
    };
    let (Some(base), Some(auth)) = (ctx.base_dir, ctx.auth) else {
        return V3Response::error(
            503,
            "media_unavailable",
            "Media playback is not available on this host.",
        );
    };
    let Some(identity) = target_identity(base, runtime, env_id) else {
        return V3Response::error(
            503,
            "environment_disconnected",
            "An authenticated environment connection is required.",
        );
    };
    let mut renewal_lifetime = None;
    let child_ticket = if method == "issueEnvironmentMediaTicket" {
        ticket.to_owned()
    } else {
        let Some(grant) = grants::read(&runtime.media, ticket, now_ms()) else {
            return invalid();
        };
        if grant.session_id != session.session_id
            || grant.environment_id != env_id
            || grant.identity != identity
        {
            return invalid();
        }
        renewal_lifetime = Some(grant.lifetime.clone());
        grant.child_ticket
    };
    let target = ProxyTarget {
        environment_id: env_id.to_owned(),
        raw_child_path: "/api/files/media".to_owned(),
        raw_query: format!("ticket={child_ticket}"),
    };
    let probe = proxy_http_request(
        base,
        Some(runtime),
        &target,
        "GET",
        &[("range".to_owned(), "bytes=0-0".to_owned())],
        hyper::body::Bytes::new(),
        None,
        Some(&identity),
    );
    let header = |name: &str| {
        let mut values = probe
            .headers
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name));
        let value = values.next().map(|(_, value)| value.as_str());
        if values.next().is_some() { None } else { value }
    };
    let empty = probe.status == 416
        && header("content-range") == Some("bytes */0")
        && probe.body.is_empty();
    let partial = probe.status == 206
        && probe.body.len() == 1
        && header("content-range").is_some_and(|range| {
            range.starts_with("bytes 0-0/") && range[10..].parse::<u64>().is_ok_and(|size| size > 0)
        });
    let Some(child_expiry) = header("x-poracode-media-expires-at")
        .and_then(crate::child_media::parse_iso8601_ms)
        .and_then(|ms| u64::try_from(ms).ok())
    else {
        return invalid();
    };
    let now = now_ms();
    if (!empty && !partial)
        || child_expiry <= now
        || target_identity(base, runtime, env_id).as_ref() != Some(&identity)
        || auth
            .authenticate_session(&session.session_id, super::ENV_USE)
            .is_err()
    {
        return invalid();
    }
    let Some(authority_expiry) = auth.session_expiry_ms(&session.session_id) else {
        return invalid();
    };
    let attachment = header("content-disposition").is_some_and(|value| {
        value
            .split(';')
            .next()
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("attachment"))
    });
    let lifetime = crate::forward_registry::ForwardLifetime::new(0, None);
    let result = if method == "issueEnvironmentMediaTicket" {
        grants::issue(
            &runtime.media,
            grants::Grant {
                environment_id: env_id.to_owned(),
                identity,
                child_ticket,
                session_id: session.session_id.clone(),
                expires_ms: 0,
                attachment,
                hard_expires_ms: authority_expiry,
                lifetime: lifetime.clone(),
                holds: std::sync::Arc::default(),
            },
            now,
            authority_expiry,
            child_expiry,
        )
        .ok()
    } else {
        grants::renew(
            &runtime.media,
            ticket,
            &session.session_id,
            env_id,
            &identity,
            now,
            authority_expiry,
            child_expiry,
            attachment,
        )
        .map(|expires| (ticket.to_owned(), expires))
    };
    let active_lifetime = renewal_lifetime.as_ref().unwrap_or(&lifetime);
    if result.is_some()
        && !auth.register_media_lifetime(&session.session_id, active_lifetime, authority_expiry)
    {
        if let Some((ticket, _)) = result.as_ref() {
            grants::release(&runtime.media, ticket, &session.session_id, env_id);
        }
        return invalid();
    }
    match result {
        Some((ticket, expires)) => V3Response::json(
            200,
            json!({"ticket": ticket, "expiresAt": format_iso_ms(expires)}),
        ),
        None => V3Response::error(
            429,
            "media_grants_busy",
            "Too many media previews are open or the grant has expired.",
        ),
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
    if ticket.is_empty() {
        return V3Response::error(400, "invalid_media_ticket", "A media ticket is required.");
    }
    let now = now_ms();
    let entry = {
        let mut guard = file_media_tickets()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let Some(existing) = guard.get(ticket).cloned() else {
            guard.retain(|_, entry| entry.expires_ms > now);
            return V3Response::error(
                401,
                "invalid_media_ticket",
                "Invalid or expired media ticket.",
            );
        };
        if existing.expires_ms <= now
            || (!existing.session_id.is_empty()
                && ctx
                    .auth
                    .is_some_and(|auth| !auth.session_exists(&existing.session_id)))
        {
            guard.remove(ticket);
            guard.retain(|_, entry| entry.expires_ms > now);
            return V3Response::error(
                401,
                "invalid_media_ticket",
                "Invalid or expired media ticket.",
            );
        }
        guard.retain(|_, entry| entry.expires_ms > now);
        if let Some(sess) = session
            && !existing.session_id.is_empty()
            && existing.session_id != sess.session_id
        {
            return V3Response::error(
                403,
                "invalid_media_ticket",
                "Media ticket belongs to another session.",
            );
        }
        existing
    };

    if let Err(resp) = validate_regular_media_file(&entry.canonical_path) {
        return resp;
    }
    if std::fs::canonicalize(&entry.canonical_path).ok().as_ref() != Some(&entry.canonical_path) {
        return V3Response::error(403, "invalid_path", "Symlinks are not allowed.");
    }

    let mut file = match open_regular_file_nofollow(&entry.canonical_path) {
        Ok(f) => f,
        Err(_) => return V3Response::error(404, "file_not_found", "File not found."),
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return V3Response::error(404, "file_not_found", "File not found."),
    };
    if !meta.is_file() {
        return V3Response::error(404, "file_not_found", "File not found.");
    }
    let total_len = meta.len();
    if total_len > MAX_LOCAL_PROJECT_FILE_BYTES {
        return V3Response::error(
            413,
            "file_too_large",
            "File exceeds the maximum supported media size.",
        );
    }

    let mut base_headers = vec![
        ("accept-ranges".to_owned(), "bytes".to_owned()),
        ("x-content-type-options".to_owned(), "nosniff".to_owned()),
        (
            "x-poracode-media-expires-at".to_owned(),
            format_iso_ms(entry.expires_ms),
        ),
    ];
    if entry.attachment || entry.content_type.eq_ignore_ascii_case("image/svg+xml") {
        base_headers.push(("content-disposition".to_owned(), "attachment".to_owned()));
    }

    if let Some(range_header) = req.header("range") {
        let Ok((start, end)) = parse_media_byte_range(range_header, total_len) else {
            return V3Response::binary(
                416,
                "text/plain; charset=utf-8",
                Vec::new(),
                Some("no-store"),
                vec![
                    ("accept-ranges".to_owned(), "bytes".to_owned()),
                    ("content-range".to_owned(), format!("bytes */{total_len}")),
                    ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                    (
                        "x-poracode-media-expires-at".to_owned(),
                        format_iso_ms(entry.expires_ms),
                    ),
                ],
            );
        };
        let count = end - start + 1;
        if file.seek(SeekFrom::Start(start)).is_err() {
            return V3Response::error(500, "internal_error", "Media file read failed.");
        }
        base_headers.push((
            "content-range".to_owned(),
            format!("bytes {start}-{end}/{total_len}"),
        ));
        let mut response = V3Response::binary(
            206,
            &entry.content_type,
            Vec::new(),
            Some("no-store"),
            base_headers,
        );
        response.content_length = Some(count as usize);
        response.file = Some(std::sync::Arc::new(file));
        return response;
    }

    let mut response = V3Response::binary(
        200,
        &entry.content_type,
        Vec::new(),
        Some("no-store"),
        base_headers,
    );
    response.content_length = Some(total_len as usize);
    response.file = Some(std::sync::Arc::new(file));
    response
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
        if let Err(resp) = consume_image_ticket(ticket, image_path, ctx.auth) {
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
            if offset == total_size {
                return hardened_image_response(mime, bytes);
            }
            return V3Response::error(502, "image_read_failed", "Image read failed.");
        }
        return V3Response::error(404, "image_not_found", "Image not found.");
    }
    read_local_image_fallback(Path::new(image_path))
}

fn read_local_image_fallback(path: &Path) -> V3Response {
    if !path.is_absolute()
        || path.to_str().is_none_or(|s| s.contains('\0'))
        || path.components().any(|c| matches!(c, Component::ParentDir))
    {
        return V3Response::error(
            403,
            "invalid_path",
            "Image path must be canonical absolute.",
        );
    }
    let Ok(sym_meta) = std::fs::symlink_metadata(path) else {
        return V3Response::error(404, "image_not_found", "Image not found.");
    };
    if sym_meta.file_type().is_symlink() {
        return V3Response::error(403, "invalid_path", "Symlinks are not allowed.");
    }
    let Ok(canonical) = std::fs::canonicalize(path) else {
        return V3Response::error(404, "image_not_found", "Image not found.");
    };
    let Some(ext) = canonical.extension().and_then(|e| e.to_str()) else {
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
    let Ok(file) = open_regular_file_nofollow(&canonical) else {
        return V3Response::error(404, "image_not_found", "Image not found.");
    };
    let Ok(meta) = file.metadata() else {
        return V3Response::error(404, "image_not_found", "Image not found.");
    };
    if !meta.is_file() || meta.len() > MAX_LOCAL_IMAGE_BYTES {
        return V3Response::error(404, "image_not_found", "Image not found.");
    }
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    match file.take(MAX_LOCAL_IMAGE_BYTES + 1).read_to_end(&mut bytes) {
        Ok(_) if bytes.len() as u64 <= MAX_LOCAL_IMAGE_BYTES => {
            hardened_image_response(mime, bytes)
        }
        _ => V3Response::error(404, "image_not_found", "Image not found."),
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
        if let Err(resp) = consume_image_ticket(ticket, raw_path, ctx.auth) {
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
    let Ok(path) = serde_json::from_str::<Vec<Value>>(raw_path) else {
        return V3Response::error(400, "invalid_path", "Invalid image reference path.");
    };
    if !(1..=8).contains(&path.len())
        || !path.iter().all(|part| {
            part.is_string()
                || part
                    .as_i64()
                    .is_some_and(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
        })
    {
        return V3Response::error(400, "invalid_path", "Invalid image reference path.");
    }
    let reference = db.execute_op(
        "read_image_reference",
        &json!({
            "threadId": thread_id,
            "itemId": item_id,
            "path": path,
            "mode": "full",
        }),
    );
    if let Ok(value) = reference
        && let Some((mime, bytes)) = poracode_hostdb_writer::reader::decode_image_reference(&value)
        && let Some(subtype) = mime.strip_prefix("image/")
        && !subtype.is_empty()
        && subtype
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return hardened_image_response(&mime, bytes);
    }
    V3Response::error(404, "image_not_found", "No inline image at that reference.")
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
    if thread_id.is_empty()
        || thread_id.encode_utf16().count() > 1024
        || file_name.is_empty()
        || file_name.encode_utf16().count() > 255
    {
        return V3Response::error(
            400,
            "invalid_attachment",
            "An attachment thread id and file name are required.",
        );
    }
    if req.body.is_empty() {
        return V3Response::error(400, "empty_attachment", "The attachment is empty.");
    }
    if req.body.len() > SINGLE_REQUEST_ATTACHMENT_BYTES {
        return V3Response::error(413, "attachment_too_large", "The attachment is too large.");
    }
    match save_attachment(
        &base_dir.join("attachments"),
        thread_id,
        file_name,
        req.body,
    ) {
        Ok(path) => V3Response::json(200, json!({ "path": path.to_string_lossy() })),
        Err(_) => V3Response::error(
            500,
            "attachment_storage_error",
            "Unable to save the attachment.",
        ),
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
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let scope_key = session.map(|s| s.session_id.as_str()).unwrap_or("local");
    let params = json!({
        "scopeKey": scope_key,
        "attachmentsDir": base_dir.join("attachments").to_string_lossy(),
        "threadId": body["threadId"],
        "name": body["name"],
        "size": body["size"],
    });
    let reply = {
        let mut uploads = uploads_mutex.lock().unwrap_or_else(|p| p.into_inner());
        uploads
            .dispatch(base_dir, "host.upload.create", &params)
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
        Ok(val) if val["cancelled"] == true => V3Response::json(200, json!({ "ok": true })),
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

fn compute_next_schedule_run_at(task: &Map<String, Value>, now: u64) -> Value {
    crate::durable::compute_next_run_iso(&Value::Object(task.clone()), now)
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
        "create" => {
            let Some(task) = body.get("task").and_then(Value::as_object) else {
                return V3Response::error(400, "invalid_schedule", "Schedule task is required.");
            };
            let mut task_obj = task.clone();
            let has_id = task_obj
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            if !has_id {
                task_obj.insert("id".to_owned(), json!(uuid::Uuid::new_v4().to_string()));
            }
            let now = now_ms();
            let now_iso_str = format_iso_ms(now);
            if task_obj.get("createdAt").is_none_or(Value::is_null) {
                task_obj.insert("createdAt".to_owned(), json!(now_iso_str));
            }
            if task_obj.get("updatedAt").is_none_or(Value::is_null) {
                task_obj.insert("updatedAt".to_owned(), json!(now_iso_str));
            }
            if task_obj.get("lastStatus").is_none_or(Value::is_null) {
                task_obj.insert("lastStatus".to_owned(), json!("never"));
            }
            if task_obj.get("nextRunAt").is_none_or(Value::is_null) {
                let next_run_at = compute_next_schedule_run_at(&task_obj, now);
                task_obj.insert("nextRunAt".to_owned(), next_run_at);
            }
            let task_val = Value::Object(task_obj);
            let stored = match db.upsert_schedule(&task_val, ctx.events) {
                Ok(s) => s,
                Err(msg) => return V3Response::error(400, "invalid_schedule", &msg),
            };
            let list = db
                .schedules()
                .unwrap_or_else(|_| json!({ "schedules": [] }));
            let schedules = list.get("schedules").cloned().unwrap_or_else(|| json!([]));
            V3Response::json(200, json!({ "schedule": stored, "schedules": schedules }))
        }
        "update" => {
            let Some(task) = body.get("task").and_then(Value::as_object) else {
                return V3Response::error(400, "invalid_schedule", "Schedule task is required.");
            };
            let mut task_obj = task.clone();
            let id = task_obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    body.get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .map(str::to_owned);
            let Some(id) = id else {
                return V3Response::error(400, "invalid_schedule", "Schedule id is required.");
            };
            task_obj.insert("id".to_owned(), json!(id));

            let existing = db.schedules().ok().and_then(|val| {
                val.get("schedules")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter()
                            .find(|s| s.get("id").and_then(Value::as_str) == Some(id.as_str()))
                            .cloned()
                    })
            });

            let now = now_ms();
            let now_iso_str = format_iso_ms(now);
            if task_obj.get("createdAt").is_none_or(Value::is_null) {
                let created_at = existing
                    .as_ref()
                    .and_then(|e| e.get("createdAt"))
                    .filter(|v| !v.is_null())
                    .cloned()
                    .unwrap_or_else(|| json!(now_iso_str));
                task_obj.insert("createdAt".to_owned(), created_at);
            }
            task_obj.insert("updatedAt".to_owned(), json!(now_iso_str));

            if task_obj.get("lastStatus").is_none_or(Value::is_null) {
                let last_status = existing
                    .as_ref()
                    .and_then(|e| e.get("lastStatus"))
                    .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                    .cloned()
                    .unwrap_or_else(|| json!("never"));
                task_obj.insert("lastStatus".to_owned(), last_status);
            }
            for field in [
                "lastRunAt",
                "lastCompletedAt",
                "lastResult",
                "lastError",
                "iterationCount",
            ] {
                if !task_obj.contains_key(field)
                    && let Some(val) = existing.as_ref().and_then(|e| e.get(field))
                {
                    task_obj.insert(field.to_owned(), val.clone());
                }
            }
            if task_obj.get("nextRunAt").is_none_or(Value::is_null) {
                let enabled = task_obj
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let next_run_at = if !enabled {
                    Value::Null
                } else {
                    existing
                        .as_ref()
                        .and_then(|e| e.get("nextRunAt"))
                        .filter(|v| !v.is_null())
                        .cloned()
                        .unwrap_or_else(|| compute_next_schedule_run_at(&task_obj, now))
                };
                task_obj.insert("nextRunAt".to_owned(), next_run_at);
            }

            let task_val = Value::Object(task_obj);
            let stored = match db.upsert_schedule(&task_val, ctx.events) {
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
            let advanced = db.execute_op(
                "patch_schedule_runtime",
                &json!({ "id": id, "patch": { "nextRunAt": now, "updatedAt": now } }),
            );
            if advanced.is_ok() {
                ctx.events
                    .publish(json!({"type":"schedule-updated","scheduleId":id}));
            }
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
    match db.execute_op("read_schedule_runs", &json!({ "scheduleId": id })) {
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
        Ok(runs) => V3Response::json(200, json!({ "runs": runs })),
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
            if let Some(durable) = ctx.durable {
                match durable.cancel_schedule_run(id) {
                    Ok(cancelled) => V3Response::json(200, json!({ "cancelled": cancelled })),
                    Err(msg) => V3Response::error(400, "invalid_schedule", &msg),
                }
            } else {
                let now_iso_str = format_iso_ms(now_ms());
                let res = db.execute_op(
                    "update_schedule_run",
                    &json!({
                        "id": id,
                        "patch": {
                            "status": "cancelled",
                            "completedAt": now_iso_str,
                        }
                    }),
                );
                if res.is_ok() {
                    ctx.events.publish(json!({"type":"schedule-run-updated","kind":"schedule-run-updated","runId":id,"status":"cancelled"}));
                }
                V3Response::json(200, json!({ "cancelled": res.is_ok() }))
            }
        }
        Some(_) => {
            let payload = body.get("payload").unwrap_or(&body);
            match db.update_schedule_run_state(payload, ctx.events) {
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

fn remote_pr_watch(mut watch: Value) -> Value {
    if let Some(fields) = watch.as_object_mut() {
        fields.retain(|key, _| !key.contains('_'));
        for key in ["watchEnabled", "autoMerge"] {
            if let Some(value) = fields.get_mut(key) {
                *value = json!(*value == 1 || *value == true);
            }
        }
        for key in ["worktreePath", "agentKind", "config", "reviewScope"] {
            if fields.get(key).is_some_and(Value::is_null) {
                fields.remove(key);
            }
        }
        for key in ["config", "reviewScope"] {
            if let Some(raw) = fields.get(key).and_then(Value::as_str)
                && let Ok(parsed) = serde_json::from_str(raw)
            {
                fields.insert(key.to_owned(), parsed);
            }
        }
    }
    watch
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
            V3Response::json(200, json!({ "watch": remote_pr_watch(found) }))
        }
        Err(_) => V3Response::error(500, "database_error", "The host database read failed."),
    }
}

fn handle_pr_watch_check(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (Some(project_id), Some(pr_number)) = (
        body["projectId"].as_str().filter(|s| !s.trim().is_empty()),
        body["prNumber"].as_i64().filter(|n| *n > 0),
    ) else {
        return V3Response::error(400, "invalid_request", "Expected a project and PR number.");
    };
    if let Some(durable) = ctx.durable {
        // The wire reply acknowledges a request, including a watch removed
        // since the client's last read. A missing key must never tick all PRs.
        if durable
            .check_existing_pr_watch(project_id, pr_number)
            .is_err()
        {
            return V3Response::error(
                400,
                "pr_watch_check_failed",
                "The host could not check this PR watch.",
            );
        }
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
    let Some(project_id) = body
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return V3Response::error(
            400,
            "invalid_pr_watch",
            "pr watch agent sync requires projectId",
        );
    };
    let Some(agent_kind) = body
        .get("agentKind")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return V3Response::error(
            400,
            "invalid_pr_watch",
            "pr watch agent sync requires agentKind",
        );
    };
    let Some(config) = body.get("config").filter(|v| v.is_object()) else {
        return V3Response::error(
            400,
            "invalid_pr_watch",
            "pr watch agent sync requires config object",
        );
    };
    match db.sync_pr_watch_agent(project_id, agent_kind, config, ctx.events) {
        Ok(_) => V3Response::json(200, json!({ "ok": true })),
        Err(message) => V3Response::error(400, "invalid_pr_watch", &message),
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
        Ok(watch) => V3Response::json(200, json!({ "watch": remote_pr_watch(watch) })),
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
    if let Some(Ok(val)) = ctx.call_native_request("browser-state", json!({})) {
        return V3Response::json(200, json!({ "state": val }));
    }
    if let Some(Ok(val)) = ctx.call_supervisor_opt("getBrowserState", json!({})) {
        return V3Response::json(200, json!({ "state": val }));
    }
    V3Response::json(200, json!({ "state": { "tabs": [], "activeTabId": null } }))
}

fn handle_browser_command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let Some(res) = ctx.call_native_request("browser-command", body.clone()) {
        return match res {
            Ok(val) => V3Response::json(200, json!({ "state": val })),
            Err(msg) => V3Response::error(502, "browser_command_failed", &msg),
        };
    }
    match ctx.call_supervisor("browserCommand", body) {
        Ok(val) => V3Response::json(200, json!({ "state": val })),
        Err(resp) => resp,
    }
}

fn handle_port_operation(
    method: &str,
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let Some(session) = session else {
        return V3Response::error(401, "missing_access_token", "Missing access token.");
    };
    let Some(forwards) = ctx.forwards else {
        return V3Response::error(
            503,
            "forward_unavailable",
            "Port forwarding is unavailable.",
        );
    };
    let body = if method == "listPorts" {
        json!({})
    } else {
        match req.json_body() {
            Ok(body) => body,
            Err(resp) => return resp,
        }
    };
    let response = forwards.handle(method, &body, session);
    if response.status != 200 || !matches!(method, "forwardPort" | "enterPortForward") {
        return response;
    }
    let Ok(mut result) = serde_json::from_slice::<Value>(&response.body) else {
        return V3Response::error(500, "internal_error", "Invalid port forwarding response.");
    };
    let id = if method == "forwardPort" {
        result
            .get("forward")
            .and_then(|forward| forward.get("id"))
            .and_then(Value::as_str)
    } else {
        body.get("id").and_then(Value::as_str)
    };
    let Some(id) = id else {
        return V3Response::error(500, "internal_error", "Invalid port forwarding response.");
    };
    let enter_path = ctx
        .forward_origin(req, id)
        .and_then(|origin| forwards.auth.issue_enter(id, &origin));
    if method == "enterPortForward" {
        return match enter_path {
            Some(path) => V3Response::json(200, json!({ "enterPath": path })),
            None => V3Response::error(
                503,
                "forward_browser_unavailable",
                "Browser forwarding requires a configured forward origin on this host.",
            ),
        };
    }
    if let Some(path) = enter_path {
        result["enterPath"] = json!(path);
    }
    V3Response::json(200, result)
}

const MAX_LOCAL_PROJECT_FILE_BYTES: u64 = 64 * 1024 * 1024;

fn try_read_local_project_file(payload: &Value) -> Option<Value> {
    use crate::native_supervisor::git_workspace::{MAX_EDITABLE_FILE_SIZE, is_media_or_pdf_path};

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
    if is_media_or_pdf_path(req_path) {
        return None;
    }
    let file = open_regular_file_nofollow(&resolved).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    if meta.len() > MAX_EDITABLE_FILE_SIZE as u64 {
        return Some(json!({
            "path": req_path,
            "status": "too_large",
            "modifiedAtMs": modified_ms,
            "sizeBytes": meta.len(),
        }));
    }
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    file.take(MAX_EDITABLE_FILE_SIZE as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_EDITABLE_FILE_SIZE || bytes.contains(&0) {
        return None;
    }
    let has_bom = bytes.starts_with(&[0xef, 0xbb, 0xbf]);
    if has_bom {
        drop(bytes.drain(..3));
    }
    let content = String::from_utf8(bytes).ok()?;
    let line_ending = if content.contains("\r\n") {
        "crlf"
    } else {
        "lf"
    };
    Some(json!({
        "path": req_path,
        "status": "ready",
        "modifiedAtMs": modified_ms,
        "content": content,
        "lineEnding": line_ending,
        "hasBom": has_bom,
    }))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ProcedureLocationOwner {
    NoneOrNonLocation,
    ProjectLocation,
    OptionalProjectLocation,
    WorktreeLocation,
    Location,
    PluginCatalog,
}

fn remote_procedure_owner(procedure: &str, scope: &str) -> ProcedureLocationOwner {
    if scope == "projects:manage" {
        return ProcedureLocationOwner::NoneOrNonLocation;
    }
    match procedure {
        "pluginCatalog" => ProcedureLocationOwner::PluginCatalog,
        "scanSkills"
        | "setSkillEnabled"
        | "deleteSkill"
        | "installMarketplaceSkill"
        | "listPlugins"
        | "refreshPlugins"
        | "discoverExternalMcpServers"
        | "probeMcpServer"
        | "getMcpOauthStatus"
        | "beginMcpServerOauth"
        | "waitMcpServerOauth"
        | "clearMcpServerOauth" => ProcedureLocationOwner::OptionalProjectLocation,
        "gitPullFromSource" | "gitAbortMerge" | "gitFinishMerge" => {
            ProcedureLocationOwner::WorktreeLocation
        }
        "workflowGetRun" | "workflowAgentChat" => ProcedureLocationOwner::Location,
        "hexVoice"
        | "getProviderUsage"
        | "getAvailableWindowsShells"
        | "refreshProviderUsage"
        | "resolveLinkMetadata"
        | "getLatestAgentVersion"
        | "resolveAgentAccount"
        | "getAgentConfigDefaults"
        | "getNativeMcpSetup"
        | "applyNativeMcpSetup"
        | "reloadAgentMcpServers"
        | "getAgentHookPluginStatuses"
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
        | "listSkillMarketplace"
        | "pluginAccounts"
        | "importSkills"
        | "ghListAccounts"
        | "ghListRepos"
        | "gitWatchWorktrees"
        | "gitUnwatchProject"
        | "listThreadSessionActions"
        | "invokeThreadSessionAction"
        | "rollbackThreadConversation"
        | "queueThreadFollowUp"
        | "removeQueuedThreadFollowUp"
        | "reorderQueuedThreadFollowUp"
        | "editQueuedThreadFollowUp"
        | "steerQueuedThreadFollowUp"
        | "pauseThreadFollowUps"
        | "resumeThreadFollowUps"
        | "getThreadFollowUpQueue"
        | "createFileCheckpoint"
        | "finalizeFileCheckpoint"
        | "listFileCheckpoints"
        | "restoreFileCheckpoint"
        | "subagentSubscribe"
        | "subagentUnsubscribe"
        | "stageThreadInput"
        | "controlMcpApp"
        | "createRevertAnchor"
        | "restoreToRevertAnchor"
        | "extractContext"
        | "cancelExtractContext"
        | "connectThreadVoice"
        | "disconnectThreadVoice"
        | "readTerminalScrollback"
        | "readTerminalSize"
        | "readTerminalSnapshot"
        | "readThreadBackgroundTasks" => ProcedureLocationOwner::NoneOrNonLocation,
        _ => ProcedureLocationOwner::ProjectLocation,
    }
}

fn authorize_project_procedure_payload(
    ctx: &V3DispatchContext<'_>,
    procedure: &str,
    scope: &str,
    payload: &mut Value,
    can_manage: bool,
) -> Result<(), V3Response> {
    let owner = remote_procedure_owner(procedure, scope);
    match owner {
        ProcedureLocationOwner::NoneOrNonLocation => Ok(()),
        ProcedureLocationOwner::PluginCatalog => {
            let Some(map) = payload.as_object_mut() else {
                return Ok(());
            };
            let action = map.get("action").and_then(Value::as_str);
            if action == Some("add")
                && map
                    .get("source")
                    .and_then(|s| s.get("type"))
                    .and_then(Value::as_str)
                    == Some("local")
                && !can_manage
            {
                return Err(V3Response::error(
                    403,
                    "plugin_catalog_local_source_forbidden",
                    "Adding a local plugin marketplace requires projects:manage scope.",
                ));
            }
            if action == Some("artwork") && !can_manage {
                let requested = map
                    .get("target")
                    .filter(|t| t.get("type").and_then(Value::as_str) == Some("plugin"))
                    .and_then(|t| t.get("projectFsPath"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                if let Some(req_fs) = requested {
                    let locations = collect_registered_locations(ctx, false)?;
                    let matched = locations.into_iter().find_map(|(_, loc)| {
                        let stored_fs = extract_project_location_path(&loc).ok()?;
                        let same = if loc.get("kind").and_then(Value::as_str) == Some("posix") {
                            normalize_posix_path(stored_fs) == normalize_posix_path(&req_fs)
                                || matches!(
                                    (std::fs::canonicalize(stored_fs), std::fs::canonicalize(&req_fs)),
                                    (Ok(cl), Ok(cr)) if cl == cr
                                )
                        } else {
                            normalize_windows_path(stored_fs) == normalize_windows_path(&req_fs)
                        };
                        same.then(|| stored_fs.to_owned())
                    });
                    let Some(stored_fs) = matched else {
                        return Err(V3Response::error(
                            403,
                            "project_location_not_registered",
                            "Project location is not registered on this desktop.",
                        ));
                    };
                    if let Some(target_obj) = map.get_mut("target").and_then(Value::as_object_mut) {
                        target_obj.insert("projectFsPath".to_owned(), json!(stored_fs));
                    }
                }
            }
            Ok(())
        }
        ProcedureLocationOwner::ProjectLocation
        | ProcedureLocationOwner::OptionalProjectLocation
        | ProcedureLocationOwner::WorktreeLocation
        | ProcedureLocationOwner::Location => {
            let field = match owner {
                ProcedureLocationOwner::WorktreeLocation => "worktreeLocation",
                ProcedureLocationOwner::Location => "location",
                _ => "projectLocation",
            };
            let Some(requested) = payload.get(field).filter(|v| !v.is_null()).cloned() else {
                if owner == ProcedureLocationOwner::OptionalProjectLocation {
                    return Ok(());
                }
                return Err(V3Response::error(
                    403,
                    "project_location_not_registered",
                    "Project location is not registered on this desktop.",
                ));
            };
            let include_home = scope != "session:read"
                || owner != ProcedureLocationOwner::ProjectLocation
                || can_manage;
            let stored = authorize_registered_location(ctx, &requested, include_home)?;
            if let Some(map) = payload.as_object_mut() {
                map.insert(field.to_owned(), stored);
            }
            Ok(())
        }
    }
}

// Resolve each relative path through the same contained read as readProjectFile.
// A timestamp alone misses edits from tools that preserve the original mtime.
fn file_revisions(ctx: &V3DispatchContext<'_>, location: &Value, batch: &Value) -> V3Response {
    let Some(paths) = batch["paths"].as_array().filter(|paths| {
        batch["version"] == 1
            && (1..=32).contains(&paths.len())
            && paths.iter().all(|v| {
                v.as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 4096
                        && !s.starts_with(['/', '\\'])
                        && !s.contains(':')
                        && !s.contains('\0')
                        && !s.split(['/', '\\']).any(|segment| segment == "..")
                })
            })
    }) else {
        return V3Response::error(400, "invalid_request", "Invalid file revision batch.");
    };
    let revisions: Vec<_> = paths
        .iter()
        .map(|path| {
            let input = json!({"projectLocation":location,"path":path});
            let result = try_read_local_project_file(&input)
                .or_else(|| ctx.call_supervisor("readProjectFile", input).ok())?;
            let content = result["content"].as_str()?;
            Some(json!({
                "path":path, "modifiedAtMs":result["modifiedAtMs"],
                "sha256":crate::auth::sha256_hex(content),
            }))
        })
        .collect();
    V3Response::json(200, json!({"result":{"version":1,"revisions":revisions}}))
}

fn handle_procedure_call(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
    versioned: bool,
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
    let mut payload = body.get("payload").cloned().unwrap_or_else(|| json!({}));
    let launch = matches!(procedure, "startThread" | "ensureThreadRunning");
    if let Err(resp) = super::require_runtime_route(launch.then_some(&payload), versioned) {
        return resp;
    }
    if super::has_untrusted_launch_overrides(procedure, &payload) {
        return V3Response::error(
            400,
            "invalid_request",
            "Process launch overrides are not allowed.",
        );
    }
    if procedure == "ensureThreadRunning" {
        if crate::native_supervisor::sessions::has_reopen_input_or_switch(&payload) {
            return V3Response::error(
                400,
                "invalid_reopen",
                "Thread reopen cannot include new input or a provider switch.",
            );
        }
        let Some(id) = payload["threadId"].as_str().filter(|s| !s.is_empty()) else {
            return V3Response::error(
                400,
                "thread_id_required",
                "Thread reopen requires a thread id.",
            );
        };
        payload = match ctx
            .require_db()
            .and_then(|db| super::threads::build_reopen_launch_payload(db, id, &payload))
        {
            Ok(saved) => saved,
            Err(resp) => return resp,
        };
    }
    if let Err(resp) = authorize_project_procedure_payload(
        ctx,
        procedure,
        scope,
        &mut payload,
        can_manage_host_files(session),
    ) {
        return resp;
    }
    if procedure == "readProjectFile"
        && let Some(batch) = body.get("fileRevisions")
    {
        return file_revisions(ctx, &payload["projectLocation"], batch);
    }
    let cmd_id = match req.command_id() {
        // An earlier success cannot prove the thread is still loaded.
        Ok(id) => id.filter(|_| procedure != "ensureThreadRunning"),
        Err(resp) => return resp,
    };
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
                        val.get("response").cloned().unwrap_or_else(|| {
                            if is_void_remote_procedure(procedure) {
                                json!({})
                            } else {
                                json!({ "result": Value::Null })
                            }
                        }),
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
            let out = if is_void_remote_procedure(procedure) {
                json!({})
            } else {
                json!({ "result": result })
            };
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

fn is_void_remote_procedure(name: &str) -> bool {
    matches!(
        name,
        "cancelJudgeExperiment"
            | "forgeEditPrComment"
            | "forgeEditPr"
            | "forgeMergePr"
            | "forgeMergePrAtHead"
            | "forgeAttachPrFiles"
            | "forgeSetPrAutoMerge"
            | "forgeClosePr"
            | "forgeReopenPr"
            | "forgeMarkPrReady"
            | "forgeUpdatePrBranch"
            | "forgeSubmitPrReview"
            | "forgeSetPrLabels"
            | "forgeRequestPrReviewers"
            | "forgeConvertPrToDraft"
            | "forgeSetPrReaction"
            | "forgeSubmitPrReviewDraft"
            | "restoreFileCheckpoint"
            | "gitStage"
            | "gitStagePaths"
            | "gitUnstage"
            | "gitRevert"
            | "gitStageAll"
            | "gitUnstageAll"
            | "gitRevertAll"
            | "gitInit"
            | "gitAddRemote"
            | "gitFetch"
            | "gitRemoveWorktree"
            | "gitPruneWorktrees"
            | "gitDeleteBranch"
            | "gitPull"
            | "gitPullRebase"
            | "gitPush"
            | "gitWatchProject"
            | "gitWatchWorktrees"
            | "gitUnwatchProject"
            | "ghDispatchWorkflow"
            | "ghRerunWorkflowRun"
            | "ghCancelWorkflowRun"
            | "ghDeleteWorkflowRun"
            | "ghMergePr"
            | "ghMergePrAtHead"
            | "ghClosePr"
            | "ghReopenPr"
            | "ghMarkPrReady"
            | "ghSubmitPrReview"
            | "ghUpdatePrBranch"
            | "disconnectThreadVoice"
            | "lspStart"
            | "reloadAgentMcpServers"
            | "clearMcpServerOauth"
            | "createProjectEntry"
            | "renameProjectEntry"
            | "moveProjectEntry"
            | "deleteProjectEntry"
            | "revealProjectEntry"
            | "setSkillEnabled"
            | "deleteSkill"
            | "authenticateAcpAgent"
            | "logoutAcpAgent"
            | "rollbackThreadConversation"
            | "restoreToRevertAnchor"
            | "queueThreadFollowUp"
            | "removeQueuedThreadFollowUp"
            | "reorderQueuedThreadFollowUp"
            | "editQueuedThreadFollowUp"
            | "steerQueuedThreadFollowUp"
            | "pauseThreadFollowUps"
            | "resumeThreadFollowUps"
            | "stageThreadInput"
            | "cancelExtractContext"
            | "cancelCrossagentRun"
            | "subagentUnsubscribe"
    )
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
            if let Some(res) = ctx.call_supervisor_opt(
                "relocateProjectRuntime",
                json!({ "projectId": project_id, "location": new_loc }),
            ) {
                res.map_err(|resp| {
                    let message = resp
                        .error_message()
                        .unwrap_or_else(|| "Failed to relocate project runtime.".to_owned());
                    (400, "invalid_project", message)
                })?;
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
    let public_key = if let Some(base_dir) = ctx.base_dir {
        crate::web_push::ensure_vapid_public_key(base_dir).unwrap_or_default()
    } else if let Some(db) = ctx.db {
        db.execute_op("get_state", &json!({ "key": "web-push-public-key" }))
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default()
    } else {
        String::new()
    };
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
    if let Some(base_dir) = ctx.base_dir {
        if let Err(err) = crate::managed_push::dispatch(
            base_dir,
            "host.push.upsert",
            &json!({ "registration": body }),
        ) {
            return V3Response::error(400, "invalid_push_registration", &err);
        }
    } else {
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
    }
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
    if let Some(base_dir) = ctx.base_dir {
        let mut params = serde_json::Map::new();
        params.insert("deviceId".to_owned(), json!(device_id));
        if let Some(routing) = body.get("routing")
            && !routing.is_null()
        {
            params.insert("routing".to_owned(), routing.clone());
        }
        if let Err(err) =
            crate::managed_push::dispatch(base_dir, "host.push.remove", &Value::Object(params))
        {
            return V3Response::error(400, "invalid_push_unregister", &err);
        }
    } else {
        let _ = db.execute_op(
            "set_state",
            &json!({ "key": format!("push-reg:{device_id}"), "value": Value::Null }),
        );
    }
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
    fn local_editor_read_respects_size_and_encoding() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let read = |path: &str| {
            super::try_read_local_project_file(&json!({
                "projectLocation": { "kind": "posix", "path": tmp.path().to_string_lossy() },
                "path": path
            }))
        };

        std::fs::write(tmp.path().join("text.txt"), b"\xef\xbb\xbfhello\r\nworld")
            .expect("write text");
        let text = read("text.txt").expect("read text");
        assert_eq!(text["content"], json!("hello\r\nworld"));
        assert_eq!(text["lineEnding"], json!("crlf"));
        assert_eq!(text["hasBom"], json!(true));

        std::fs::write(tmp.path().join("binary.txt"), b"a\0b").expect("write binary");
        std::fs::write(tmp.path().join("invalid.txt"), [0xff]).expect("write invalid");
        std::fs::write(tmp.path().join("image.png"), b"text").expect("write media");
        assert!(read("binary.txt").is_none());
        assert!(read("invalid.txt").is_none());
        assert!(read("image.png").is_none());

        let file = std::fs::File::create(tmp.path().join("large.txt")).expect("create large");
        file.set_len(1_000_001).expect("size large");
        let large = read("large.txt").expect("read large metadata");
        assert_eq!(large["status"], json!("too_large"));
        assert_eq!(large["sizeBytes"], json!(1_000_001));
        assert!(large.get("content").is_none());
    }

    #[test]
    fn project_commands_reorder_via_catalog_intent_and_read_local_file() {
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
        std::fs::File::create(repo_a.join("big.txt"))
            .expect("create big file")
            .set_len(20 * 1024 * 1024)
            .expect("size big file");
        let large_payload = json!({
            "projectLocation": { "kind": "posix", "path": repo_a.to_string_lossy() },
            "path": "big.txt"
        });
        let large = super::try_read_local_project_file(&large_payload).expect("large metadata");
        assert_eq!(large["status"], json!("too_large"));
        assert_eq!(large["sizeBytes"], json!(20 * 1024 * 1024));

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
            forwards: None,
            environments: None,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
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
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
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

        // Local editor reads return size metadata directly without the supervisor bridge.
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
        assert_eq!(file_json["result"]["status"], json!("too_large"));
        assert_eq!(file_json["result"]["sizeBytes"], json!(20 * 1024 * 1024));
        assert!(file_json["result"].get("content").is_none());
    }

    #[test]
    fn schedules_command_create_without_id_update_and_delete() {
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

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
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
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };

        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];

        // 1. Create schedule with no id -> server assigns UUID, timestamps, nextRunAt
        let create_body = serde_json::to_vec(&json!({
            "kind": "create",
            "task": {
                "name": "Morning check",
                "prompt": "Summarize overnight changes",
                "agentKind": "codex",
                "config": { "model": "gpt-5" },
                "recurrence": { "kind": "interval", "everyMinutes": 30 },
                "enabled": true
            }
        }))
        .expect("create body");
        let create_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/schedules/command",
                query: &[],
                headers: &headers,
                body: &create_body,
            },
            &ctx,
        )
        .expect("matched create");
        assert_eq!(create_resp.status, 200);
        let created_json: Value = serde_json::from_slice(&create_resp.body).expect("create json");
        let created_id = created_json["schedule"]["id"]
            .as_str()
            .expect("created id")
            .to_owned();
        assert!(!created_id.is_empty());
        assert!(uuid::Uuid::parse_str(&created_id).is_ok());
        let created_at = created_json["schedule"]["createdAt"]
            .as_str()
            .expect("createdAt")
            .to_owned();
        assert!(!created_at.is_empty());
        assert!(created_json["schedule"]["nextRunAt"].is_string());
        assert_eq!(created_json["schedule"]["lastStatus"], "never");
        assert!(
            !created_json["schedule"]
                .as_object()
                .expect("schedule obj")
                .contains_key("projectId"),
            "device schedule must omit projectId when unset"
        );
        assert_eq!(created_json["schedules"].as_array().map(Vec::len), Some(1));

        // 2. Update schedule with id at top level and enabled: false -> preserves createdAt
        let update_body = serde_json::to_vec(&json!({
            "kind": "update",
            "id": created_id,
            "task": {
                "name": "Morning check",
                "prompt": "Summarize overnight changes",
                "agentKind": "codex",
                "config": { "model": "gpt-5" },
                "recurrence": { "kind": "interval", "everyMinutes": 30 },
                "enabled": false
            }
        }))
        .expect("update body");
        let update_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/schedules/command",
                query: &[],
                headers: &headers,
                body: &update_body,
            },
            &ctx,
        )
        .expect("matched update");
        assert_eq!(update_resp.status, 200);
        let updated_json: Value = serde_json::from_slice(&update_resp.body).expect("update json");
        assert_eq!(updated_json["schedule"]["id"], created_id);
        assert_eq!(updated_json["schedule"]["enabled"], false);
        assert_eq!(updated_json["schedule"]["createdAt"], created_at);
        assert_eq!(updated_json["schedule"]["lastStatus"], "never");

        // 3. Delete schedule
        let delete_body = serde_json::to_vec(&json!({
            "kind": "delete",
            "id": created_id
        }))
        .expect("delete body");
        let delete_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/schedules/command",
                query: &[],
                headers: &headers,
                body: &delete_body,
            },
            &ctx,
        )
        .expect("matched delete");
        assert_eq!(delete_resp.status, 200);
        let deleted_json: Value = serde_json::from_slice(&delete_resp.body).expect("delete json");
        assert_eq!(deleted_json["schedules"].as_array().map(Vec::len), Some(0));
    }

    #[test]
    fn image_tickets_reject_revoked_sessions_and_reuse() {
        let tmp = tempfile::tempdir().unwrap();
        let auth = crate::auth::AuthStore::open(&tmp.path().join("auth.json"));
        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: crate::auth::OPERATOR_SCOPES
                        .iter()
                        .map(|s| (*s).to_owned())
                        .collect(),
                    label: None,
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .unwrap();
        let grant = auth.exchange_pairing(&pairing, None, None).unwrap();
        let session = grant["sessionId"].as_str().unwrap();
        let first = issue_image_ticket("image.png", session).unwrap();
        let second = issue_image_ticket("image.png", session).unwrap();
        let ticket = first["ticket"].as_str().unwrap();
        assert_eq!(
            consume_image_ticket(ticket, "image.png", Some(&auth)).unwrap(),
            session
        );
        assert!(consume_image_ticket(ticket, "image.png", Some(&auth)).is_err());
        assert!(auth.revoke_session(session).unwrap());
        assert!(
            consume_image_ticket(second["ticket"].as_str().unwrap(), "image.png", Some(&auth))
                .is_err()
        );
    }
    #[test]
    fn file_media_ticket_range_renew_release_lifecycle() {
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

        let media_dir = tmp.path().join("media-proj");
        std::fs::create_dir_all(&media_dir).expect("mkdir media-proj");
        let wav_bytes: Vec<u8> = (0u8..64).collect();
        std::fs::write(media_dir.join("tone.wav"), &wav_bytes).expect("write wav");
        db.upsert_project(
            &json!({
                "id": "p-media",
                "name": "Media",
                "location": { "kind": "posix", "path": media_dir.to_string_lossy() },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("register media project");

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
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
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };

        let auth_headers = vec![("authorization".to_owned(), format!("Bearer {token}"))];

        // Escape attempt with .. must be rejected.
        let escape_body = serde_json::to_vec(&json!({
            "access": "project",
            "projectLocation": { "kind": "posix", "path": media_dir.to_string_lossy() },
            "path": "../secret.wav"
        }))
        .expect("escape body");
        let escape_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/media-ticket",
                query: &[],
                headers: &auth_headers,
                body: &escape_body,
            },
            &ctx,
        )
        .expect("matched escape");
        assert_eq!(escape_resp.status, 403);

        // 1. Issue media ticket
        let ticket_body = serde_json::to_vec(&json!({
            "access": "project",
            "projectLocation": { "kind": "posix", "path": media_dir.to_string_lossy() },
            "path": "tone.wav"
        }))
        .expect("ticket body");
        let ticket_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/media-ticket",
                query: &[],
                headers: &auth_headers,
                body: &ticket_body,
            },
            &ctx,
        )
        .expect("matched media-ticket");
        assert_eq!(ticket_resp.status, 200);
        let ticket_json: Value = serde_json::from_slice(&ticket_resp.body).expect("ticket json");
        let ticket = ticket_json["ticket"].as_str().expect("ticket").to_owned();
        assert!(ticket.starts_with("pc_media_"));
        assert_eq!(ticket.len(), 52);
        assert_eq!(ticket_json["sizeBytes"], 64);
        assert_eq!(ticket_json["contentType"], "audio/wav");
        assert!(ticket_json["expiresAt"].is_string());
        assert!(ticket_json["modifiedAtMs"].is_number());

        // 2. GET /api/files/media?ticket=... WITHOUT Authorization header -> 200 full body
        let query = vec![("ticket".to_owned(), ticket.clone())];
        let full_resp = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/files/media",
                query: &query,
                headers: &[],
                body: &[],
            },
            &ctx,
        )
        .expect("matched media full");
        assert_eq!(full_resp.status, 200);
        assert_eq!(full_resp.content_type, "audio/wav");
        assert!(full_resp.body.is_empty());
        let mut full_bytes = Vec::new();
        std::io::Read::read_to_end(
            &mut full_resp.file.as_ref().unwrap().as_ref(),
            &mut full_bytes,
        )
        .unwrap();
        assert_eq!(full_bytes, wav_bytes);
        assert_eq!(full_resp.cache_control.as_deref(), Some("no-store"));
        assert!(
            full_resp
                .headers
                .iter()
                .any(|(k, v)| k == "accept-ranges" && v == "bytes")
        );
        assert!(
            full_resp
                .headers
                .iter()
                .any(|(k, v)| k == "x-content-type-options" && v == "nosniff")
        );

        // 3. GET /api/files/media?ticket=... with Range: bytes=8-15 -> 206 Partial Content
        let range_headers = vec![("range".to_owned(), "bytes=8-15".to_owned())];
        let range_resp = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/files/media",
                query: &query,
                headers: &range_headers,
                body: &[],
            },
            &ctx,
        )
        .expect("matched media range");
        assert_eq!(range_resp.status, 206);
        assert_eq!(range_resp.content_type, "audio/wav");
        assert!(range_resp.body.is_empty());
        let mut range_bytes = Vec::new();
        std::io::Read::read_to_end(
            &mut range_resp.file.as_ref().unwrap().as_ref().take(8),
            &mut range_bytes,
        )
        .unwrap();
        assert_eq!(range_bytes, wav_bytes[8..=15]);
        assert!(
            range_resp
                .headers
                .iter()
                .any(|(k, v)| k == "content-range" && v == "bytes 8-15/64")
        );
        assert!(
            range_resp
                .headers
                .iter()
                .any(|(k, v)| k == "accept-ranges" && v == "bytes")
        );

        // 4. Bad range -> 416 Range Not Satisfiable
        let bad_range_headers = vec![("range".to_owned(), "bytes=100-200".to_owned())];
        let bad_range_resp = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/files/media",
                query: &query,
                headers: &bad_range_headers,
                body: &[],
            },
            &ctx,
        )
        .expect("matched media bad range");
        assert_eq!(bad_range_resp.status, 416);
        assert!(
            bad_range_resp
                .headers
                .iter()
                .any(|(k, v)| k == "content-range" && v == "bytes */64")
        );

        // 5. Renew media ticket
        let renew_body = serde_json::to_vec(&json!({ "ticket": ticket })).expect("renew body");
        let renew_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/media-renew",
                query: &[],
                headers: &auth_headers,
                body: &renew_body,
            },
            &ctx,
        )
        .expect("matched media-renew");
        assert_eq!(renew_resp.status, 200);
        let renew_json: Value = serde_json::from_slice(&renew_resp.body).expect("renew json");
        assert_eq!(renew_json["ticket"], ticket);
        assert_eq!(renew_json["sizeBytes"], 64);
        assert_eq!(renew_json["contentType"], "audio/wav");

        // 6. Release media ticket
        let release_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/media-release",
                query: &[],
                headers: &auth_headers,
                body: &renew_body,
            },
            &ctx,
        )
        .expect("matched media-release");
        assert_eq!(release_resp.status, 200);
        let release_json: Value = serde_json::from_slice(&release_resp.body).expect("release json");
        assert_eq!(release_json["ok"], true);

        // 7. Rejected after release
        let after_release_resp = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/files/media",
                query: &query,
                headers: &[],
                body: &[],
            },
            &ctx,
        )
        .expect("matched media after release");
        assert_eq!(after_release_resp.status, 401);

        let renew_after_release = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/media-renew",
                query: &[],
                headers: &auth_headers,
                body: &renew_body,
            },
            &ctx,
        )
        .expect("matched renew after release");
        assert_eq!(renew_after_release.status, 404);
    }

    #[test]
    fn void_remote_procedures_omit_result_field_on_wire() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let skills_root = tmp.path().join("home").join(".claude").join("skills");
        let skill_dir = skills_root.join("sample-skill");
        std::fs::create_dir_all(&skill_dir).expect("mkdir skill");
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: sample-skill\ndescription: demo\n---\nBody\n",
        )
        .expect("write skill");

        let db = std::sync::Arc::new(
            EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("open db"),
        );
        let auth = AuthStore::open(&tmp.path().join("auth.json"));
        let events = std::sync::Arc::new(EventBus::new());
        let scrollback = std::sync::Arc::new(
            crate::scrollback::TerminalScrollbackPersistence::with_defaults(std::sync::Arc::clone(
                &db,
            )),
        );
        let sessions = std::sync::Arc::new(poracode_supervisor::SupervisorSessionRegistry::new());
        let supervisor =
            std::sync::Arc::new(crate::native_supervisor::NativeSupervisor::new_direct(
                tmp.path().join("home"),
                std::sync::Arc::clone(&db),
                std::sync::Arc::clone(&events),
                scrollback,
                sessions,
            ));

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

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(db.as_ref()),
            auth: Some(&auth),
            events: events.as_ref(),
            native_supervisor: Some(&supervisor),
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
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
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };

        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];

        assert!(is_void_remote_procedure("setSkillEnabled"));
        assert!(is_void_remote_procedure("deleteSkill"));
        assert!(!is_void_remote_procedure("scanSkills"));

        // Non-void procedure returns { result: ... }
        let scan_body = serde_json::to_vec(&json!({
            "procedure": "scanSkills",
            "payload": {}
        }))
        .expect("scan body");
        let scan_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/git/call",
                query: &[],
                headers: &headers,
                body: &scan_body,
            },
            &ctx,
        )
        .expect("matched scan");
        assert_eq!(scan_resp.status, 200);
        let scan_json: Value = serde_json::from_slice(&scan_resp.body).expect("scan json");
        assert!(scan_json.as_object().expect("obj").contains_key("result"));

        // Void procedure `setSkillEnabled` returns {} without "result" key
        let toggle_body = serde_json::to_vec(&json!({
            "procedure": "setSkillEnabled",
            "payload": {
                "absolutePath": skill_dir.to_string_lossy(),
                "enabled": false
            }
        }))
        .expect("toggle body");
        let toggle_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/git/call",
                query: &[],
                headers: &headers,
                body: &toggle_body,
            },
            &ctx,
        )
        .expect("matched setSkillEnabled");
        assert_eq!(toggle_resp.status, 200);
        let toggle_json: Value = serde_json::from_slice(&toggle_resp.body).expect("toggle json");
        assert_eq!(toggle_json, json!({}));
        assert!(!toggle_json.as_object().expect("obj").contains_key("result"));
    }

    #[test]
    fn session_read_only_caller_is_blocked_from_external_media_unregistered_projects_and_symlinks()
    {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = EmbeddedDb::open(&tmp.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&tmp.path().join("auth.json"));
        let events = EventBus::new();

        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: vec!["session:read".to_owned()],
                    label: None,
                    ttl_ms: crate::auth::PAIRING_TTL_MS,
                    ephemeral: false,
                    session_ttl_ms: None,
                },
                false,
            )
            .expect("mint");
        let read_token = auth
            .exchange_pairing(&pairing, None, None)
            .expect("exchange")["accessToken"]
            .as_str()
            .expect("token")
            .to_owned();

        let secret_dir = tmp.path().join("unregistered-dir");
        std::fs::create_dir_all(&secret_dir).expect("mkdir secret");
        std::fs::write(secret_dir.join("note.txt"), b"secret").expect("write txt");
        std::fs::write(secret_dir.join("tone.wav"), b"RIFF").expect("write wav");

        let home_dir = tmp.path().join("home-dir");
        std::fs::create_dir_all(&home_dir).expect("mkdir home");
        std::fs::write(home_dir.join("home.txt"), b"home").expect("write home txt");
        db.upsert_project(
            &json!({
                "id": crate::db::HOME_PROJECT_ID,
                "name": "Home",
                "location": { "kind": "posix", "path": home_dir.to_string_lossy() },
                "createdAt": "2026-01-01T00:00:00.000Z"
            }),
            0,
            &events,
        )
        .expect("register home project");

        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Host",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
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
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };
        let headers = vec![("authorization".to_owned(), format!("Bearer {read_token}"))];

        let ext_body = serde_json::to_vec(&json!({
            "access": "external",
            "path": secret_dir.join("tone.wav").to_string_lossy(),
        }))
        .expect("ext body");
        let ext_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/media-ticket",
                query: &[],
                headers: &headers,
                body: &ext_body,
            },
            &ctx,
        )
        .expect("matched ext");
        assert_eq!(ext_resp.status, 403);

        let unreg_media_body = serde_json::to_vec(&json!({
            "access": "project",
            "projectLocation": { "kind": "posix", "path": secret_dir.to_string_lossy() },
            "path": "tone.wav",
        }))
        .expect("unreg media");
        let unreg_media_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/files/media-ticket",
                query: &[],
                headers: &headers,
                body: &unreg_media_body,
            },
            &ctx,
        )
        .expect("matched unreg media");
        assert_eq!(unreg_media_resp.status, 403);

        let unreg_proc_body = serde_json::to_vec(&json!({
            "procedure": "readProjectFile",
            "payload": {
                "projectLocation": { "kind": "posix", "path": secret_dir.to_string_lossy() },
                "path": "note.txt",
            }
        }))
        .expect("unreg proc");
        let unreg_proc_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/git/call",
                query: &[],
                headers: &headers,
                body: &unreg_proc_body,
            },
            &ctx,
        )
        .expect("matched unreg proc");
        assert_eq!(unreg_proc_resp.status, 403);

        let home_proc_body = serde_json::to_vec(&json!({
            "procedure": "readProjectFile",
            "payload": {
                "projectLocation": { "kind": "posix", "path": home_dir.to_string_lossy() },
                "path": "home.txt",
            }
        }))
        .expect("home proc");
        let home_proc_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/git/call",
                query: &[],
                headers: &headers,
                body: &home_proc_body,
            },
            &ctx,
        )
        .expect("matched home proc");
        assert_eq!(home_proc_resp.status, 403);

        let rel_img = read_local_image_fallback(Path::new("relative.png"));
        assert_eq!(rel_img.status, 403);

        #[cfg(unix)]
        {
            let target_png = secret_dir.join("real.png");
            std::fs::write(&target_png, b"pngdata").expect("write png");
            let link_png = secret_dir.join("link.png");
            std::os::unix::fs::symlink(&target_png, &link_png).expect("symlink png");
            let link_resp = read_local_image_fallback(&link_png);
            assert_eq!(link_resp.status, 403);
        }
    }

    #[test]
    fn push_config_register_and_unregister_use_vapid_and_managed_push() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = crate::db::EmbeddedDb::open(&dir.path().join("state.sqlite")).expect("db");
        let auth = AuthStore::open(&dir.path().join("auth.json"));
        let (pairing, _, _) = auth
            .mint_pairing_with_options(
                crate::auth::PairingOptions {
                    scopes: vec!["session:operate".to_owned()],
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
        let events = EventBus::new();
        let headers = vec![
            ("authorization".to_owned(), format!("Bearer {token}")),
            (
                crate::http_v3::REMOTE_PROTOCOL_VERSION_HEADER.to_owned(),
                crate::REMOTE_PROTOCOL_VERSION.to_string(),
            ),
        ];
        let ctx = V3DispatchContext {
            owner_generation: "gen-1",
            desktop_id: "desk-1",
            host_label: "Test",
            host_mode: "desktop",
            app_version: "1.0.0",
            http_base_url: "http://127.0.0.1:8080",
            ws_base_url: "ws://127.0.0.1:8080/ws",
            direct_loopback_peer: true,
            forwards: None,
            environments: None,
            db: Some(&db),
            auth: Some(&auth),
            events: &events,
            native_supervisor: None,
            supervisor_bridge: None,
            supervisor_sessions: None,
            provider_dispatcher: None,
            settings: None,
            base_dir: Some(dir.path()),
            durable: None,
            uploads: None,
            local_images: None,
            image_store: None,
            child_media: None,
            uptime_ms: 0,
            requests_total: 0,
            ws_active: 0,
            helpers: None,
            service_support: None,
            native_requests: None,
            host_capabilities: None,
            computer_use: None,
        };

        let cfg = dispatch_v3_api(
            &V3Request {
                method: "GET",
                path: "/api/push/config",
                query: &[],
                headers: &headers,
                body: &[],
            },
            &ctx,
        )
        .expect("push-config");
        assert_eq!(cfg.status, 200);
        let cfg_json: Value = serde_json::from_slice(&cfg.body).expect("json");
        assert!(!cfg_json["publicKey"].as_str().unwrap_or("").is_empty());

        let reg_body = serde_json::to_vec(&json!({
            "deviceId": "web-device-1234",
            "platform": "web",
            "webPushSubscription": {
                "endpoint": "https://push.example/send/1",
                "expirationTime": Value::Null,
                "keys": {
                    "p256dh": "BTestKey",
                    "auth": "TestAuth",
                }
            },
            "webAppBasePath": "/",
        }))
        .expect("body");
        let reg_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/push/register",
                query: &[],
                headers: &headers,
                body: &reg_body,
            },
            &ctx,
        )
        .expect("register");
        assert_eq!(reg_resp.status, 200);
        let list =
            crate::managed_push::dispatch(dir.path(), "host.push.list", &json!({})).expect("list");
        assert_eq!(list.as_array().expect("arr").len(), 1);

        let wrong_body = serde_json::to_vec(&json!({
            "deviceId": "ios-device-1234",
            "platform": "ios",
            "deviceToken": "tok-1",
            "activityTokens": {},
            "routing": {
                "version": 1,
                "clientConnectionId": "abcdefab-1234-4123-8123-123456789abc",
                "desktopId": "wrong-desktop",
            }
        }))
        .expect("wrong body");
        let wrong_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/push/register",
                query: &[],
                headers: &headers,
                body: &wrong_body,
            },
            &ctx,
        )
        .expect("mismatch");
        assert_eq!(wrong_resp.status, 409);

        let unreg_body =
            serde_json::to_vec(&json!({ "deviceId": "web-device-1234" })).expect("unreg");
        let unreg_resp = dispatch_v3_api(
            &V3Request {
                method: "POST",
                path: "/api/push/unregister",
                query: &[],
                headers: &headers,
                body: &unreg_body,
            },
            &ctx,
        )
        .expect("unregister");
        assert_eq!(unreg_resp.status, 200);
        let list_after = crate::managed_push::dispatch(dir.path(), "host.push.list", &json!({}))
            .expect("list after");
        assert_eq!(list_after.as_array().expect("arr").len(), 0);
    }
}
