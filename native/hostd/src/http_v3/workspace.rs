//! Remote-v3 workspace, files, media, images, schedules, PR watches, ports,
//! procedures, project commands, and push route handlers.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use poracode_hostdb_writer::stdio::HostReply;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::app_controls::redact_mcp_server;
use crate::auth::AuthenticatedSession;
use crate::command_receipts::CommandReceipt;
use crate::db::WorktreeObservation;
use crate::durable::{ScheduleCaller, ScheduleError};
use crate::forward_registry::ForwardLifetime;
use crate::managed_upload::{MAX_CHUNK_BYTES, save_attachment};
use crate::project_commands::{ProjectCommands, publish_projects_changed};

use super::session::sanitize_remote_project;
use super::{MediaStreamGuard, ResponseFile, V3DispatchContext, V3Request, V3Response};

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
    /// Basename of the requested path.
    name: String,
    session_id: String,
    expires_ms: u64,
    /// The project the file was opened from, whether the session may use the
    /// host's home folder as one, and the folder's real host path. An external
    /// file has none.
    project: Option<(Value, bool, PathBuf)>,
    /// The file the grant was minted for.
    version: FileVersion,
    /// Revoked on release and with the session, cutting streams in flight.
    lifetime: ForwardLifetime,
    /// Instant past which a stream of this grant stops: the grant's expiry,
    /// or the session's for a download the client cannot renew mid-way.
    stream_deadline: Arc<AtomicU64>,
}

/// Length, modification time and file identity (inode, or creation time).
type FileVersion = (u64, Option<SystemTime>, u64);

fn file_version(meta: &std::fs::Metadata) -> FileVersion {
    #[cfg(unix)]
    let identity = std::os::unix::fs::MetadataExt::ino(meta);
    #[cfg(windows)]
    let identity = std::os::windows::fs::MetadataExt::creation_time(meta);
    #[cfg(not(any(unix, windows)))]
    let identity = 0;
    (meta.len(), meta.modified().ok(), identity)
}

impl FileMediaTicket {
    /// A grant ends with the registration of the project it was opened from, or
    /// once the file is no longer inside it.
    fn authorize_project(&self, ctx: &V3DispatchContext<'_>) -> Result<(), V3Response> {
        let Some((location, include_home, root)) = &self.project else {
            return Ok(());
        };
        let stored = authorize_registered_location(ctx, location, *include_home)?;
        if stored["kind"] != "wsl" {
            return Ok(());
        }
        let current = std::fs::canonicalize(extract_project_location_path(&stored)?);
        if current.is_ok_and(|current| current == *root) {
            require_distro_containment(ctx, &stored, root, &self.canonical_path)?;
        } else {
            // A linked project folder: the distribution finds it again.
            let relative = self
                .canonical_path
                .strip_prefix(root)
                .ok()
                .and_then(Path::to_str)
                .ok_or_else(outside_distro_project)?;
            if resolve_in_distro(ctx, &stored, relative)?.1 != self.canonical_path {
                return Err(outside_distro_project());
            }
        }
        // The distribution can take a while to answer.
        authorize_registered_location(ctx, location, *include_home).map(|_| ())
    }
}

fn outside_distro_project() -> V3Response {
    V3Response::error(
        403,
        "path_outside_root",
        "The file could not be verified inside the project.",
    )
}

/// The real host paths of a WSL project's folder and of `relative` in it, for a
/// path Windows cannot follow. The distribution proves containment, and the
/// host opens only what it reports.
fn resolve_in_distro(
    ctx: &V3DispatchContext<'_>,
    location: &Value,
    relative: &str,
) -> Result<(PathBuf, PathBuf), V3Response> {
    let answer = ctx.call_supervisor(
        "resolveDistroProjectPath",
        json!({ "projectLocation": location, "path": relative }),
    )?;
    match answer["refused"].as_str() {
        Some("missing") => {
            return Err(V3Response::error(404, "file_not_found", "File not found."));
        }
        Some(_) => return Err(outside_distro_project()),
        None => {}
    }
    let open = |field: &str| {
        answer[field]
            .as_str()
            .and_then(|path| std::fs::canonicalize(path).ok())
            .ok_or_else(outside_distro_project)
    };
    let (root, target) = (open("root")?, open("path")?);
    if !target.starts_with(&root) {
        return Err(outside_distro_project());
    }
    Ok((root, target))
}

/// [`resolve_in_distro`] for an absolute Linux path outside any project: a link
/// may lead anywhere below the folder that holds it.
fn resolve_external_in_distro(
    ctx: &V3DispatchContext<'_>,
    location: &Value,
    path: &str,
) -> Result<PathBuf, V3Response> {
    use crate::native_supervisor::wsl::location_unc_path;
    let not_found = || V3Response::error(404, "file_not_found", "File not found.");
    let (parent, name) = path.rsplit_once('/').ok_or_else(not_found)?;
    let distro = location["distro"].as_str().unwrap_or_default();
    let parent = if parent.is_empty() { "/" } else { parent };
    let folder = json!({ "kind": "wsl", "distro": distro, "linuxPath": parent,
        "uncPath": location_unc_path(distro, parent) });
    resolve_in_distro(ctx, &folder, name).map(|(_, target)| target)
}

/// Which of `paths` a WSL project's distribution finds inside its checkout.
/// Windows may not resolve a Linux link seen through the WSL share, so only the
/// distribution can prove it, and anything but its confirmation is a no. The
/// whole list costs one launch. `None` for a project outside WSL.
fn distro_containment(
    ctx: &V3DispatchContext<'_>,
    location: &Value,
    paths: &[&str],
) -> Option<Vec<bool>> {
    if location["kind"] != "wsl" {
        return None;
    }
    let paths: Vec<String> = paths
        .iter()
        .map(|path| {
            path.split(['/', '\\'])
                .filter(|part| !part.is_empty() && *part != ".")
                .collect::<Vec<_>>()
                .join("/")
        })
        .collect();
    let answer = ctx
        .call_supervisor(
            "containDistroProjectFiles",
            json!({ "projectLocation": location, "paths": paths }),
        )
        .unwrap_or_default();
    Some((0..paths.len()).map(|at| answer[at] == true).collect())
}

fn require_distro_file(
    ctx: &V3DispatchContext<'_>,
    location: &Value,
    relative: &str,
) -> Result<(), V3Response> {
    match distro_containment(ctx, location, &[relative]) {
        Some(inside) if inside != [true] => Err(outside_distro_project()),
        _ => Ok(()),
    }
}

/// [`require_distro_file`] for the file a host path under `root` would open.
fn require_distro_containment(
    ctx: &V3DispatchContext<'_>,
    location: &Value,
    root: &Path,
    target: &Path,
) -> Result<(), V3Response> {
    if location["kind"] != "wsl" {
        return Ok(());
    }
    let relative = target
        .strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .ok_or_else(outside_distro_project)?;
    require_distro_file(ctx, location, relative)
}

fn media_file_changed() -> V3Response {
    V3Response::error(
        409,
        "media_file_changed",
        "The media file changed; reopen its preview.",
    )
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
        "local-image" => finish_image_response(req, handle_local_image(req, ctx, session)),
        "runtime-image" => {
            finish_image_response(req, handle_runtime_image(req, ctx, params, session))
        }
        "attachment-upload" => handle_attachment_upload(req, ctx),
        "attachment-upload-create" => handle_attachment_upload_create(req, ctx, session),
        "attachment-upload-chunk" => handle_attachment_upload_chunk(req, ctx, params, session),
        "attachment-upload-cancel" => handle_attachment_upload_cancel(ctx, params, session),
        "schedules-read" => handle_schedules_read(ctx),
        "schedules-command" => handle_schedules_command(req, ctx, session),
        "schedule-runs-read" => handle_schedule_runs_read(req, ctx),
        "automations-snapshot" => handle_automations_snapshot(req, ctx),
        "schedule-run-inbox" => handle_schedule_run_inbox(req, ctx),
        "schedule-run-command" => handle_schedule_run_command(req, ctx),
        "pr-watch-read" => handle_pr_watch_read(req, ctx),
        "pr-watch-check" => handle_pr_watch_check(req, ctx),
        "pr-watch-agent-sync" => handle_pr_watch_agent_sync(req, ctx),
        "pr-watch-upsert" => handle_pr_watch_upsert(req, ctx),
        "pr-watch-scoped-upsert" => handle_pr_watch_scoped_upsert(req, ctx),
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
        "project-command" => handle_project_command(req, ctx, session),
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

/// Exact modification time, as the editor's file reads report it. Clients
/// compare the two, so neither may be rounded.
fn modified_at_ms(meta: &std::fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn validate_regular_media_file(path: &Path, attachment: bool) -> Result<(u64, f64), V3Response> {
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
    if !attachment && size_bytes > MAX_LOCAL_PROJECT_FILE_BYTES {
        return Err(V3Response::error(
            413,
            "file_too_large",
            "File exceeds the maximum supported media size.",
        ));
    }
    Ok((size_bytes, modified_at_ms(&sym_meta)))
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

pub(crate) fn normalize_posix_path(raw: &str) -> String {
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
    let (projects, worktrees) = db.workspace_location_rows().map_err(|_| {
        V3Response::error(
            503,
            "project_registry_unavailable",
            "Project ownership could not be verified.",
        )
    })?;
    let mut locations: Vec<(String, Value)> = Vec::new();
    let mut project_locs: HashMap<String, Value> = HashMap::new();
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
    for thread in worktrees {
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
    Ok(locations)
}

fn authorize_registered_location(
    ctx: &V3DispatchContext<'_>,
    requested: &Value,
    include_home: bool,
) -> Result<Value, V3Response> {
    let _ = extract_project_location_path(requested)?;
    let locations = collect_registered_locations(ctx, include_home)?;
    if let Some((_, location)) = locations
        .iter()
        .find(|(_, loc)| same_registered_location(loc, requested))
    {
        return Ok(location.clone());
    }
    found_repository_location(ctx, &locations, requested).ok_or_else(|| {
        V3Response::error(
            403,
            "project_location_not_registered",
            "Project location is not registered on this desktop.",
        )
    })
}

/// A repository inside a registered project folder. Asked last, because it may
/// have to look at the disk.
fn found_repository_location(
    ctx: &V3DispatchContext<'_>,
    locations: &[(String, Value)],
    requested: &Value,
) -> Option<Value> {
    use crate::repositories::parse_location;
    let repositories = ctx.native_supervisor?.repositories();
    let wanted = parse_location(requested)?;
    let mut seen = std::collections::HashSet::new();
    locations
        .iter()
        // A project's own folder is listed before its worktrees.
        .filter(|(project, _)| seen.insert(project.as_str()))
        .filter(|(_, folder)| folder["kind"] == requested["kind"])
        .find_map(|(project, folder)| {
            let path =
                repositories.found_repository_path(project, &parse_location(folder)?, &wanted)?;
            let location = build_worktree_location(folder, &path)?;
            // Also settles the distribution and the server it belongs to.
            same_registered_location(&location, requested).then_some(location)
        })
}

/// A file a media ticket may be minted for.
struct MediaTarget {
    path: PathBuf,
    /// The project folder it was found in; none for an external file.
    root: Option<PathBuf>,
    content_type: String,
    attachment: bool,
    size_bytes: u64,
    modified_at_ms: f64,
}

fn resolve_media_file_target(
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
    body: &Value,
) -> Result<MediaTarget, V3Response> {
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

    let (canonical_target, project_root) = if access == "external" {
        if !can_manage_host_files(session) {
            return Err(V3Response::error(
                403,
                "insufficient_scope",
                "External media access requires projects:manage scope.",
            ));
        }
        let mut host_path = raw_path.to_owned();
        if let Some(loc) = body.get("projectLocation") {
            let _ = extract_project_location_path(loc)?;
            // A Windows host reads a WSL project's Linux paths through the
            // drive mount or the distro share.
            if cfg!(windows) && loc["kind"] == "wsl" && raw_path.starts_with('/') {
                use crate::native_supervisor::wsl;
                let distro = loc["distro"].as_str().unwrap_or_default();
                host_path = wsl::wsl_drvf_to_windows_path(raw_path)
                    .map_or_else(|| wsl::to_wsl_unc_path(distro, raw_path), Ok)
                    .map_err(|message| {
                        V3Response::error(400, "invalid_project_location", &message)
                    })?;
            }
        }
        if !Path::new(&host_path).is_absolute() {
            return Err(V3Response::error(
                400,
                "invalid_path",
                "External media path must be absolute.",
            ));
        }
        let target = match std::fs::canonicalize(&host_path) {
            Ok(target) => target,
            Err(_) => match body.get("projectLocation") {
                Some(loc) if loc["kind"] == "wsl" && raw_path.starts_with('/') => {
                    resolve_external_in_distro(ctx, loc, raw_path)?
                }
                _ => return Err(V3Response::error(404, "file_not_found", "File not found.")),
            },
        };
        (target, None)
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
        let is_wsl = stored_loc["kind"] == "wsl";
        // Windows cannot follow a WSL project folder that is a Linux link.
        let canonical_root = std::fs::canonicalize(root_raw).ok();
        match &canonical_root {
            Some(root) if !root.is_dir() => {
                return Err(V3Response::error(
                    400,
                    "invalid_project_location",
                    "Project location is not a directory.",
                ));
            }
            None if !is_wsl => {
                return Err(V3Response::error(
                    404,
                    "project_not_found",
                    "Project directory not found.",
                ));
            }
            _ => {}
        }
        let candidate = Path::new(raw_path);
        let relative = if candidate.is_absolute() {
            None
        } else {
            let rel = Path::new(raw_path.trim_start_matches(['/', '\\']));
            if rel.as_os_str().is_empty() {
                return Err(V3Response::error(
                    400,
                    "invalid_path",
                    "A valid file path is required.",
                ));
            }
            if !rel
                .components()
                .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
            {
                return Err(V3Response::error(
                    403,
                    "path_outside_root",
                    "The file path is outside the project root.",
                ));
            }
            Some(rel)
        };
        let outside_root = || {
            V3Response::error(
                403,
                "path_outside_root",
                "The file path is outside the project root.",
            )
        };
        // Links are followed first, so containment judges the file served.
        let direct = canonical_root.as_ref().and_then(|root| {
            let requested =
                relative.map_or_else(|| candidate.to_path_buf(), |relative| root.join(relative));
            std::fs::canonicalize(requested)
                .ok()
                .map(|target| (root, target))
        });
        let (root, target) = match direct {
            Some((root, target)) => {
                if !target.starts_with(root) || target == *root {
                    return Err(outside_root());
                }
                require_distro_containment(ctx, &stored_loc, root, &target)?;
                (root.clone(), target)
            }
            None if is_wsl => {
                let relative = relative
                    .or_else(|| candidate.strip_prefix(root_raw).ok())
                    .and_then(Path::to_str)
                    .ok_or_else(outside_root)?;
                let (root, target) = resolve_in_distro(ctx, &stored_loc, relative)?;
                if target == root {
                    return Err(outside_root());
                }
                (root, target)
            }
            None => return Err(V3Response::error(404, "file_not_found", "File not found.")),
        };
        (target, Some(root))
    };

    let (size_bytes, modified_at_ms) = validate_regular_media_file(&canonical_target, attachment)?;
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
    Ok(MediaTarget {
        path: canonical_target,
        root: project_root,
        content_type,
        attachment,
        size_bytes,
        modified_at_ms,
    })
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
    let MediaTarget {
        path: canonical_path,
        root,
        content_type,
        attachment,
        size_bytes,
        modified_at_ms,
    } = match resolve_media_file_target(ctx, session, &body) {
        Ok(resolved) => resolved,
        Err(resp) => return resp,
    };
    let mut bytes = [0u8; 32];
    if getrandom::fill(&mut bytes).is_err() {
        return V3Response::error(500, "internal_error", "Media ticket generation failed.");
    }
    let ticket = format!("pc_media_{}", URL_SAFE_NO_PAD.encode(bytes));
    let name = body
        .get("path")
        .or_else(|| body.get("relativePath"))
        .and_then(Value::as_str)
        .and_then(|path| path.rsplit(['/', '\\']).find(|part| !part.is_empty()))
        .unwrap_or_default()
        .to_owned();
    let now = now_ms();
    let expires_ms = now.saturating_add(FILE_MEDIA_TICKET_TTL_MS);
    let session_id = session.map(|s| s.session_id.clone()).unwrap_or_default();
    let Ok(meta) = std::fs::metadata(&canonical_path) else {
        return V3Response::error(404, "file_not_found", "File not found.");
    };
    let version = file_version(&meta);
    let project = root.map(|root| {
        (
            body["projectLocation"].clone(),
            can_manage_host_files(session),
            root,
        )
    });
    let lifetime = ForwardLifetime::new(0, None);
    let mut deadline_ms = expires_ms;
    if let Some(auth) = ctx.auth
        && !session_id.is_empty()
    {
        if attachment {
            deadline_ms = auth.session_expiry_ms(&session_id).unwrap_or(expires_ms);
        }
        if !auth.register_media_lifetime(&session_id, &lifetime, deadline_ms) {
            return V3Response::error(
                401,
                "invalid_media_ticket",
                "The media preview has expired.",
            );
        }
    }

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
            name,
            session_id,
            expires_ms,
            project,
            version,
            lifetime,
            stream_deadline: Arc::new(AtomicU64::new(deadline_ms)),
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

    if let Err(resp) = entry_snapshot.authorize_project(ctx) {
        return resp;
    }
    let (size_bytes, modified_at_ms) = match validate_regular_media_file(
        &entry_snapshot.canonical_path,
        entry_snapshot.attachment,
    ) {
        Ok(meta) => meta,
        Err(resp) => {
            let mut guard = file_media_tickets()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.remove(ticket);
            return resp;
        }
    };

    if !std::fs::metadata(&entry_snapshot.canonical_path)
        .is_ok_and(|meta| file_version(&meta) == entry_snapshot.version)
    {
        return media_file_changed();
    }
    let expires_ms = now.saturating_add(FILE_MEDIA_TICKET_TTL_MS);
    if !entry_snapshot.attachment {
        if let Some(auth) = ctx.auth
            && !entry_snapshot.session_id.is_empty()
            && !auth.register_media_lifetime(
                &entry_snapshot.session_id,
                &entry_snapshot.lifetime,
                expires_ms,
            )
        {
            return V3Response::error(410, "media_ticket_expired", "Media ticket has expired.");
        }
        entry_snapshot
            .stream_deadline
            .store(expires_ms, Ordering::Release);
    }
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
        && let Some(entry) = guard.remove(ticket)
    {
        entry.lifetime.revoke();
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
        (ctx.http_base_url, ctx.ws_base_url),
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

/// `Content-Disposition` carrying the requested file's name, so a download is
/// saved under it rather than the route's last segment.
fn content_disposition(name: &str, attachment: bool) -> String {
    let name: String = name
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = if name.is_empty() { "preview" } else { &name };
    let ascii: String = name
        .chars()
        .map(|c| {
            if matches!(c, ' '..='~') && !matches!(c, '"' | '\\') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded = crate::web_push::encode_uri_component(name)
        .replace('\'', "%27")
        .replace('(', "%28")
        .replace(')', "%29")
        .replace('*', "%2A");
    let kind = if attachment { "attachment" } else { "inline" };
    format!("{kind}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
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

    if let Err(resp) = entry.authorize_project(ctx) {
        return resp;
    }
    if let Err(resp) = validate_regular_media_file(&entry.canonical_path, entry.attachment) {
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
    if file_version(&meta) != entry.version {
        return media_file_changed();
    }
    let guard = Some(MediaStreamGuard {
        lifetime: entry.lifetime,
        deadline_ms: entry.stream_deadline,
    });
    let total_len = meta.len();
    if !entry.attachment && total_len > MAX_LOCAL_PROJECT_FILE_BYTES {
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
        (
            "content-security-policy".to_owned(),
            "sandbox; default-src 'none'".to_owned(),
        ),
        ("referrer-policy".to_owned(), "no-referrer".to_owned()),
        (
            "content-disposition".to_owned(),
            content_disposition(
                &entry.name,
                entry.attachment || entry.content_type.eq_ignore_ascii_case("image/svg+xml"),
            ),
        ),
    ];

    if let Some(range_header) = req.header("range") {
        let Ok((start, end)) = parse_media_byte_range(range_header, total_len) else {
            base_headers.push(("content-range".to_owned(), format!("bytes */{total_len}")));
            return V3Response::binary(
                416,
                "text/plain; charset=utf-8",
                Vec::new(),
                Some("no-store"),
                base_headers,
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
        response.file = Some(Arc::new(ResponseFile { file, guard }));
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
    response.file = Some(Arc::new(ResponseFile { file, guard }));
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
                // `dispatch` only returns the job: without running it, the read keeps
                // its slot until it expires, and a burst of images is answered 404.
                let _ = local_images
                    .dispatch("host.localImage.close", &json!({ "readId": read_id }))
                    .and_then(resolve_host_reply);
            }
            if offset == total_size {
                return image_response(mime, bytes, HOST_PATH_IMAGE_CACHE);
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
            image_response(mime, bytes, HOST_PATH_IMAGE_CACHE)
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
        return image_response(&mime, bytes, RUNTIME_IMAGE_CACHE);
    }
    V3Response::error(404, "image_not_found", "No inline image at that reference.")
}

/// A host path can be rewritten in place, so its bytes are revalidated (by
/// `ETag`) on every use.
const HOST_PATH_IMAGE_CACHE: &str = "private, no-cache";
/// A runtime item's image never changes under the same reference.
const RUNTIME_IMAGE_CACHE: &str = "private, max-age=31536000, immutable";

fn image_response(mime: &str, bytes: Vec<u8>, cache: &str) -> V3Response {
    V3Response::binary(200, mime, bytes, Some(cache), Vec::new())
}

/// Shrink a served image when the request asks for `?variant=card`, then harden
/// it: the bytes come from agents and project files and are served from this
/// host's own origin.
fn finish_image_response(req: &V3Request<'_>, mut response: V3Response) -> V3Response {
    if response.status != 200 {
        return response;
    }
    if req.query_param("variant") == Some("card")
        && let Some((mime, bytes)) = crate::local_image_thumb::create_card_variant(&response.body)
    {
        mime.clone_into(&mut response.content_type);
        response.content_length = Some(bytes.len());
        response.body = bytes;
    }
    let mime = response.content_type.to_ascii_lowercase();
    let (disposition, filename) = match mime.as_str() {
        "image/png" => ("inline", "image.png"),
        "image/jpeg" => ("inline", "image.jpg"),
        "image/gif" => ("inline", "image.gif"),
        "image/webp" => ("inline", "image.webp"),
        "image/svg+xml" => ("attachment", "image.svg"),
        "image/bmp" => ("inline", "image.bmp"),
        "image/avif" => ("inline", "image.avif"),
        "image/x-icon" => ("inline", "image.ico"),
        _ => ("inline", "image"),
    };
    let etag = format!("\"{}\"", crate::http::sha256_hex_digest(&response.body));
    // `Origin` is named here because CORS adds its own `Vary` only when none is set.
    let mut headers = vec![
        ("vary".to_owned(), "Authorization, Origin".to_owned()),
        ("etag".to_owned(), etag.clone()),
    ];
    if crate::http::if_none_match_matches(req.header("if-none-match"), &etag) {
        response.status = 304;
        response.body.clear();
        response.content_length = None;
    } else {
        headers.push(("content-security-policy".to_owned(), "sandbox".to_owned()));
        headers.push(("x-content-type-options".to_owned(), "nosniff".to_owned()));
        headers.push((
            "content-disposition".to_owned(),
            format!("{disposition}; filename=\"{filename}\""),
        ));
    }
    response.headers.extend(headers);
    response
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

fn schedule_error(error: ScheduleError) -> V3Response {
    let (status, code) = match error {
        ScheduleError::Invalid(_) => (400, "invalid_schedule"),
        ScheduleError::NotFound => (404, "schedule_not_found"),
        ScheduleError::ShellForbidden => (403, "insufficient_scope"),
        ScheduleError::Failed(_) => (500, "schedule_failed"),
    };
    V3Response::error(status, code, &error.to_string())
}

fn handle_schedules_command(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
    let db = match ctx.require_db() {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let Some(durable) = ctx.durable else {
        return V3Response::error(
            500,
            "schedules_not_configured",
            "The host schedule service is not configured.",
        );
    };
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let id = || {
        body.get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| ScheduleError::Invalid("Schedule id is required.".to_owned()))
    };
    let caller = ScheduleCaller::Device {
        terminal: session.is_some_and(|s| s.scopes.iter().any(|sc| sc == "terminal:operate")),
    };
    let outcome = match body.get("kind").and_then(Value::as_str) {
        Some("create") => durable.create_schedule(&body["task"], caller).map(Some),
        Some("update") => id()
            .and_then(|id| durable.update_schedule(id, &body["task"], caller))
            .map(Some),
        Some("delete") => id()
            .and_then(|id| durable.delete_schedule(id))
            .map(|()| None),
        Some("run") => id()
            .and_then(|id| durable.run_schedule_now(id, caller))
            .map(Some),
        _ => Err(ScheduleError::Invalid(
            "Unknown schedule command kind.".to_owned(),
        )),
    };
    let schedule = match outcome {
        Ok(schedule) => schedule,
        Err(error) => return schedule_error(error),
    };
    let Ok(mut response) = db.schedules() else {
        return V3Response::error(500, "database_error", "The host database read failed.");
    };
    if let Some(schedule) = schedule {
        response["schedule"] = schedule;
    }
    V3Response::json(200, response)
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
            let Some(durable) = ctx.durable else {
                return V3Response::error(
                    500,
                    "schedules_not_configured",
                    "The host schedule service is not configured.",
                );
            };
            match durable.cancel_schedule_run(id) {
                Ok(cancelled) => V3Response::json(200, json!({ "cancelled": cancelled })),
                Err(msg) => V3Response::error(400, "invalid_schedule", &msg),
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
    let filter = req.query_param("filter").unwrap_or("unread");
    map.insert("filter".to_owned(), json!(filter));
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
    pr_watch_saved(db.save_pr_watch(&body, None, ctx.events))
}

fn handle_pr_watch_scoped_upsert(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Some(durable) = ctx.durable else {
        return V3Response::error(
            501,
            "forge_watch_scope_unavailable",
            "Scoped review watches are unavailable on this host. Update the host before enabling automation.",
        );
    };
    pr_watch_saved(durable.save_forge_pr_watch(&body))
}

fn pr_watch_saved(saved: Result<Value, String>) -> V3Response {
    match saved {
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
    let modified_ms = modified_at_ms(&meta);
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
        | "listProjectRepositories"
        | "listWorktreeRepositories"
        | "inspectWorktreeRemoval"
        | "createRepositoryWorktree"
        | "addWorktreeRepositories"
        | "moveThreadToRepositoryWorktree"
        | "restoreRepositoryBranch"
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
    let names: Vec<&str> = paths.iter().filter_map(Value::as_str).collect();
    let inside = distro_containment(ctx, location, &names);
    let revisions: Vec<_> = paths
        .iter()
        .enumerate()
        .map(|(at, path)| {
            if inside.as_ref().is_some_and(|inside| !inside[at]) {
                return None;
            }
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
    if super::request_schema::check_procedure(procedure, &mut payload).is_err() {
        return super::malformed_request();
    }
    let launch = matches!(procedure, "startThread" | "ensureThreadRunning");
    if let Err(resp) = super::require_runtime_route(launch.then_some(&payload), versioned) {
        return resp;
    }
    if (launch || matches!(procedure, "sendThreadInput" | "queueThreadFollowUp"))
        && let Err(resp) = super::require_config_model(&payload, false)
    {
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
    if let Some(db) = ctx.db
        && (!session.is_some_and(AuthenticatedSession::is_app_window)
            || crate::experiment_guard::takes_held_branch(procedure, &payload))
        && let Err(error) = crate::experiment_guard::check_procedure(db, procedure, &payload)
    {
        return V3Response::error(error.status, &error.code, &error.message);
    }
    if matches!(
        procedure,
        "gitWatchProject" | "gitWatchWorktrees" | "gitUnwatchProject"
    ) && let Err(resp) = own_project_watch(ctx, session, &mut payload)
    {
        return resp;
    }
    if procedure == "gitAddWorktree" {
        place_new_worktree(ctx, &mut payload);
    }
    if procedure == "readProjectFile"
        && let Some(batch) = body.get("fileRevisions")
    {
        return file_revisions(ctx, &payload["projectLocation"], batch);
    }
    if procedure == "readProjectFile"
        && let Err(resp) = require_distro_file(
            ctx,
            &payload["projectLocation"],
            payload["path"].as_str().unwrap_or_default(),
        )
    {
        return resp;
    }
    let cmd_id = match req.command_id() {
        // An earlier success cannot prove the thread is still loaded.
        Ok(id) => id.filter(|_| procedure != "ensureThreadRunning"),
        Err(resp) => return resp,
    };
    let receipt = match CommandReceipt::claim(
        ctx.db.zip(cmd_id.as_deref()),
        &format!("procedure:{procedure}"),
        session,
        &payload,
    ) {
        Ok(receipt) => receipt,
        Err(resp) => return resp,
    };
    if procedure == "readProjectFile"
        && let Some(local) = try_read_local_project_file(&payload)
    {
        let out = json!({ "result": local });
        receipt.complete(&out);
        return V3Response::json(200, out);
    }
    if procedure == "startThread" && !payload["providerSwitch"].is_null() {
        return super::threads::switch_provider(
            ctx,
            &receipt,
            &payload,
            |started| json!({ "result": started }),
        );
    }
    if let Some(native) = ctx.native_supervisor
        && let Some(outcome) = native.run_repository_procedure(procedure, &payload)
    {
        return match outcome {
            Ok(result) => {
                let out = if is_void_remote_procedure(procedure) {
                    json!({})
                } else {
                    json!({ "result": result })
                };
                receipt.complete(&out);
                V3Response::json(200, out)
            }
            Err(error) => {
                receipt.fail();
                V3Response::error(error.status, &error.code, &error.message)
            }
        };
    }
    // Numbered before Git is asked, so a slow older listing changes nothing.
    let observed = matches!(procedure, "gitProjectSnapshot" | "gitListWorktrees")
        .then(|| observe_worktrees(ctx, &payload["projectLocation"]))
        .flatten();
    let pr_observed = matches!(
        procedure,
        "ghPollPullRequests"
            | "forgeListPullRequests"
            | "forgeListPullRequestsInState"
            | "ghListPullRequests"
            | "forgeGetPrDetails"
            | "ghGetPrDetails"
    )
    .then(|| payload["projectLocation"].clone());
    match ctx.call_supervisor(procedure, payload) {
        Ok(result) => {
            if let Some((location, observation)) = observed {
                repair_worktree_links(ctx, &observation, &location, &result["worktrees"]);
            }
            if let Some(location) = pr_observed {
                sync_thread_pr_snapshots_from_procedure(ctx, &location, &result);
            }
            let out = if is_void_remote_procedure(procedure) {
                json!({})
            } else {
                json!({ "result": result })
            };
            receipt.complete(&out);
            V3Response::json(200, out)
        }
        Err(resp) => {
            if procedure == "startThread" && resp.status >= 500 {
                receipt.uncertain();
            } else {
                receipt.fail();
            }
            resp
        }
    }
}

/// Ties a watch to the client that asked for it and to the project's own
/// folder. Also ends the watches of sessions that expired or were revoked.
fn own_project_watch(
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
    payload: &mut Value,
) -> Result<(), V3Response> {
    // The app's window gets a new session on every reconnect, but it does not
    // register its watches again.
    const APP_WINDOW: &str = "app-window";
    if let (Some(auth), Some(native)) = (ctx.auth, ctx.native_supervisor) {
        native
            .git_workspace()
            .retain_watch_owners(|owner| owner == APP_WINDOW || auth.session_exists(owner));
    }
    payload["watchOwner"] = match session {
        Some(session) if !session.is_app_window() => json!(session.session_id),
        _ => json!(APP_WINDOW),
    };
    if payload["projectLocation"].is_null() {
        return Ok(());
    }
    let project = ctx
        .require_db()?
        .execute_op("read_project", &json!({ "id": payload["projectId"] }))
        .map_err(|e| V3Response::error(500, "database_error", &e.message))?;
    if project.is_null() {
        return Err(V3Response::error(
            404,
            "project_not_found",
            "Project not found.",
        ));
    }
    payload["projectLocation"] = project["location"].clone();
    Ok(())
}

/// Applies the host's worktree folder settings when the client did not choose a
/// place. Mirrors `resolveWorktreePlacement` in `src/shared/worktree.ts`.
pub(crate) fn place_new_worktree(ctx: &V3DispatchContext<'_>, payload: &mut Value) {
    let chosen = |key: &str| payload[key].as_str().is_some_and(|v| !v.trim().is_empty());
    if chosen("path") || chosen("worktreeRoot") {
        return;
    }
    let location = &payload["projectLocation"];
    let saved = ctx
        .settings
        .and_then(|settings| {
            settings.persisted_settings_for_keys(&[
                "worktreeStorageMode",
                "worktreeBasePath",
                "wslWorktreeBasePath",
            ])
        })
        .unwrap_or_default();
    let project = ctx
        .db
        .and_then(|db| {
            db.execute_op("read_project_by_location", &json!({ "location": location }))
                .ok()
        })
        .unwrap_or_default();
    if let Some((root, omit_repo_dir)) =
        worktree_placement(&saved, &project["worktreeLocation"], location)
    {
        payload["worktreeRoot"] = json!(root);
        payload["worktreeOmitRepoDir"] = json!(omit_repo_dir);
    }
}

/// The worktree root, and whether the project folder already separates it from
/// other projects. `None` leaves the built-in root.
pub(crate) fn worktree_placement(
    settings: &Value,
    project: &Value,
    location: &Value,
) -> Option<(String, bool)> {
    let wsl = location["kind"] == "wsl";
    let mode = project["mode"]
        .as_str()
        .or(settings["worktreeStorageMode"].as_str());
    if mode == Some("project-relative") {
        let base = location[if wsl { "linuxPath" } else { "path" }].as_str()?;
        let separator = if location["kind"] == "windows" {
            "\\"
        } else {
            "/"
        };
        let base = base.trim_end_matches(['/', '\\']);
        let root = [base, ".poracode", "worktrees"].join(separator);
        return Some((root, true));
    }
    let global = if wsl {
        "wslWorktreeBasePath"
    } else {
        "worktreeBasePath"
    };
    [&project["basePath"], &settings[global]]
        .into_iter()
        .filter_map(|value| value.as_str().map(str::trim))
        .find(|path| !path.is_empty())
        .map(|path| (path.to_owned(), false))
}

/// The project at `location` and its place in the order of worktree listings.
fn observe_worktrees(
    ctx: &V3DispatchContext<'_>,
    location: &Value,
) -> Option<(Value, WorktreeObservation)> {
    let db = ctx.db?;
    let project = db
        .execute_op("read_project_by_location", &json!({ "location": location }))
        .ok()?;
    let observation = db.begin_worktree_observation(project["id"].as_str()?);
    Some((location.clone(), observation))
}

/// A worktree that was moved or renamed outside the app keeps its threads. The
/// listing just read from Git is the proof of where it is now.
fn repair_worktree_links(
    ctx: &V3DispatchContext<'_>,
    observation: &WorktreeObservation,
    location: &Value,
    worktrees: &Value,
) {
    let Some(db) = ctx.db.filter(|_| worktrees.is_array()) else {
        return;
    };
    match db.reconcile_worktree_links(observation, location, worktrees) {
        Ok(Value::Array(ids)) if !ids.is_empty() => {
            ctx.events
                .publish(json!({ "type": "remote-threads-changed", "threadIds": ids }));
        }
        Ok(_) => {}
        Err(error) => eprintln!(
            "poracode-hostd: could not repair worktree links: {}",
            error.message
        ),
    }
}

fn sync_thread_pr_snapshots_from_procedure(
    ctx: &V3DispatchContext<'_>,
    location: &Value,
    result: &Value,
) {
    let Some(db) = ctx.db else {
        return;
    };
    let project = match db.execute_op("read_project_by_location", &json!({ "location": location }))
    {
        Ok(project) if !project.is_null() => project,
        _ => return,
    };
    let Some(project_id) = project["id"].as_str().filter(|s| !s.is_empty()) else {
        return;
    };
    let mut snapshots = Vec::new();
    let push_pr = |out: &mut Vec<Value>,
                   pr: &Value,
                   details: Option<&Value>,
                   repository: Option<&str>,
                   head_branch: Option<&str>,
                   additions: Option<i64>,
                   deletions: Option<i64>| {
        let Some(number) = pr["number"].as_u64().filter(|n| *n > 0) else {
            return;
        };
        let mut snap = json!({
            "projectId": project_id,
            "prNumber": number,
        });
        if let Some(repo) = repository
            .or_else(|| pr["source"]["repository"].as_str())
            .filter(|s| !s.is_empty())
        {
            snap["repository"] = json!(repo);
        }
        if let Some(head) = head_branch
            .or_else(|| details.and_then(|d| d["headBranch"].as_str()))
            .filter(|s| !s.is_empty())
        {
            snap["headBranch"] = json!(head);
        }
        for key in [
            "baseBranch",
            "title",
            "state",
            "isDraft",
            "isInMergeQueue",
            "checksStatus",
            "reviewDecision",
            "mergeable",
            "mergeStateStatus",
            "updatedAt",
        ] {
            if let Some(v) = pr.get(key).filter(|v| !v.is_null()) {
                snap[key] = v.clone();
            }
        }
        if matches!(pr["state"].as_str(), Some("merged" | "closed")) {
            snap["isInMergeQueue"] = json!(false);
            snap["mergeQueue"] = Value::Null;
        } else if let Some(mq) = pr.get("mergeQueue").filter(|v| v.is_object()) {
            snap["mergeQueue"] = mq.clone();
        } else if pr["isInMergeQueue"] == false {
            snap["mergeQueue"] = Value::Null;
        }
        if let Some(add) = additions
            .or_else(|| details.and_then(|d| d["additions"].as_i64()))
            .filter(|n| *n >= 0)
        {
            snap["additions"] = json!(add);
        }
        if let Some(del) = deletions
            .or_else(|| details.and_then(|d| d["deletions"].as_i64()))
            .filter(|n| *n >= 0)
        {
            snap["deletions"] = json!(del);
        }
        out.push(snap);
    };
    if let Some(list) = result["pullRequests"].as_array() {
        for item in list.iter().take(200) {
            push_pr(
                &mut snapshots,
                &item["pr"],
                None,
                item["repository"].as_str(),
                item["headBranch"].as_str(),
                item["additions"].as_i64(),
                item["deletions"].as_i64(),
            );
        }
    } else if result["pr"].is_object() {
        push_pr(
            &mut snapshots,
            &result["pr"],
            result.get("details"),
            None,
            None,
            None,
            None,
        );
    }
    if snapshots.is_empty() {
        return;
    }
    if let Ok(res) = db.execute_op(
        "sync_thread_pull_request_snapshots",
        &json!({ "snapshots": snapshots }),
    ) && let Some(ids) = res["threadIds"].as_array()
        && !ids.is_empty()
    {
        ctx.events
            .publish(json!({ "type": "remote-threads-changed", "threadIds": ids }));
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
            | "forgeEnqueuePr"
            | "forgeDequeuePr"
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
        | "listProjectRepositories"
        | "listWorktreeRepositories"
        | "inspectWorktreeRemoval"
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
        | "forgeGetPrStack"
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
        | "updateProjectRepository"
        | "addProjectRepository"
        | "removeProjectRepository"
        | "createProjectFromFolders"
        | "cloneRepo" => Some("projects:manage"),

        // session:operate procedures
        "hexVoice"
        | "createRepositoryWorktree"
        | "addWorktreeRepositories"
        | "moveThreadToRepositoryWorktree"
        | "restoreRepositoryBranch"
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
        | "forgeEnqueuePr"
        | "forgeDequeuePr"
        | "forgeLinkPrStack"
        | "forgeRestackPr"
        | "forgeMergePrStack"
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

fn handle_project_command(
    req: &V3Request<'_>,
    ctx: &V3DispatchContext<'_>,
    session: Option<&AuthenticatedSession>,
) -> V3Response {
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
    let receipt = match CommandReceipt::claim(
        cmd_id.as_deref().map(|id| (db, id)),
        req.path,
        session,
        &body,
    ) {
        Ok(receipt) => receipt,
        Err(resp) => return resp,
    };

    let supervisor = |method: &str, payload: Value| {
        ctx.call_supervisor_opt(method, payload)
            .map(|reply| reply.map_err(V3Response::into_command_error))
    };
    let commands = ProjectCommands::new(db, ctx.events, &supervisor);
    let result = match commands.run(&body) {
        Ok(result) => result,
        Err(error) => {
            if commands.effect_started() {
                receipt.uncertain();
            } else {
                receipt.fail();
            }
            return V3Response::error(error.status, &error.code, &error.message);
        }
    };
    let projects = match publish_projects_changed(db, ctx.events) {
        Ok(projects) => projects,
        Err(message) => return V3Response::error(500, "database_error", &message),
    };
    let mut response = if bounded {
        json!({ "ok": true })
    } else {
        json!({ "projects": projects })
    };
    if let Some(mut project) = result.project {
        sanitize_remote_project(&mut project);
        response["project"] = project;
    }
    if let Some(created) = result.created {
        response["created"] = json!(created);
    }
    receipt.complete(&response);
    V3Response::json(200, response)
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
        if let Err(err) = db.execute_op(
            "set_state",
            &json!({
                "key": format!(
                    "push-reg:{}",
                    body.get("deviceId").and_then(Value::as_str).unwrap_or("default")
                ),
                "value": body.to_string(),
            }),
        ) {
            return V3Response::error(500, "database_error", &err.message);
        }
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
        if let Err(err) = db.execute_op(
            "set_state",
            &json!({ "key": format!("push-reg:{device_id}"), "value": Value::Null }),
        ) {
            return V3Response::error(500, "database_error", &err.message);
        }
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
mod repository_tests;
#[cfg(test)]
mod repository_thread_tests;
#[cfg(test)]
mod tests;
