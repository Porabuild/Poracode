//! Bounded, profile-scoped staging for chunked attachment uploads.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use poracode_hostdb_writer::stdio::HostReply;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_CHUNK_BYTES: usize = 4 * 1024 * 1024;
const MAX_UPLOAD_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ACTIVE_UPLOADS: usize = 16;
const DEFAULT_CHUNK_BYTES: usize = MAX_CHUNK_BYTES;
const DEFAULT_IDLE_TTL_MS: u64 = 15 * 60 * 1000;

#[derive(Default)]
pub struct Uploads {
    state: Arc<Mutex<State>>,
}

#[derive(Default)]
struct State {
    sessions: HashMap<(String, String), Session>,
    pending_creates: HashMap<String, usize>,
}

struct Session {
    attachments_root: PathBuf,
    thread_dir: PathBuf,
    part_path: PathBuf,
    size: u64,
    received: u64,
    name: String,
    last_activity_ms: u64,
    writing: bool,
    cancel_after_write: bool,
}

impl Uploads {
    pub fn dispatch(&mut self, root: &Path, op: &str, params: &Value) -> Result<HostReply, String> {
        let scope = match params["scopeKey"].as_str() {
            Some(value) if !value.is_empty() && value.len() <= 1024 => value.to_owned(),
            _ => {
                return Ok(HostReply::Ready(failure(
                    "invalid_attachment",
                    400,
                    "An upload scope is required.",
                )));
            }
        };
        let attachments = root.join("attachments");
        let expected_attachments = attachments.to_string_lossy();
        if params["attachmentsDir"].as_str() != Some(expected_attachments.as_ref()) {
            return Ok(HostReply::Ready(failure(
                "invalid_attachment",
                400,
                "Invalid attachment storage root.",
            )));
        }
        let now = params["nowMs"].as_u64().unwrap_or_else(now_ms);
        let ttl = params["idleTtlMs"].as_u64().unwrap_or(DEFAULT_IDLE_TTL_MS);
        match op {
            "host.upload.create" => self.create(scope, attachments, params, now, ttl),
            "host.upload.append" => self.append(scope, params, now, ttl),
            "host.upload.cancel" => self.cancel(scope, params),
            "host.upload.dispose" => self.dispose(scope, params),
            "host.attachment.saveEmpty" => self.save_empty(attachments, params),
            _ => Err(format!("unsupported attachment upload operation: {op}")),
        }
    }

    fn save_empty(&mut self, attachments: PathBuf, params: &Value) -> Result<HostReply, String> {
        let Some(thread_id) = params["threadId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 1024)
        else {
            return Ok(HostReply::Ready(failure(
                "invalid_attachment",
                400,
                "An attachment thread id and file name are required.",
            )));
        };
        let Some(name) = params["name"]
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 255)
        else {
            return Ok(HostReply::Ready(failure(
                "invalid_attachment",
                400,
                "An attachment thread id and file name are required.",
            )));
        };
        let thread_id = thread_id.to_owned();
        let name = name.to_owned();
        Ok(HostReply::Read(Box::new(move || {
            let result = (|| -> io::Result<PathBuf> {
                let (attachments_root, thread_dir) = ensure_thread_dir(&attachments, &thread_id)?;
                let part_path = thread_dir.join(format!(".upload-{}.part", uuid::Uuid::new_v4()));
                create_part_file(&part_path)?;
                match claim_name(&attachments_root, &thread_dir, &part_path, &name) {
                    Ok(path) => Ok(path),
                    Err(error) => {
                        let _ = remove_contained_file(&attachments_root, &thread_dir, &part_path);
                        Err(error)
                    }
                }
            })();
            match result {
                Ok(path) => Ok(json!({"path":path.to_string_lossy()})),
                Err(_) => Ok(failure(
                    "attachment_storage_error",
                    500,
                    "Unable to save the attachment.",
                )),
            }
        })))
    }

    fn create(
        &mut self,
        scope: String,
        attachments: PathBuf,
        params: &Value,
        now: u64,
        ttl: u64,
    ) -> Result<HostReply, String> {
        let key_scope = scope.clone();
        let state = self.state.clone();
        let expired = sweep_scope(&state, &key_scope, now, ttl);
        let Some(thread_id) = params["threadId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 1024)
        else {
            return Ok(expired_reply(
                expired,
                failure(
                    "invalid_attachment",
                    400,
                    "An attachment thread id, file name, and size are required.",
                ),
            ));
        };
        let Some(name) = params["name"]
            .as_str()
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 255)
        else {
            return Ok(expired_reply(
                expired,
                failure(
                    "invalid_attachment",
                    400,
                    "An attachment thread id, file name, and size are required.",
                ),
            ));
        };
        let Some(size) = params["size"].as_u64().filter(|size| *size > 0) else {
            return Ok(expired_reply(
                expired,
                failure(
                    "invalid_attachment",
                    400,
                    "An attachment thread id, file name, and size are required.",
                ),
            ));
        };
        let max_bytes = params["maxBytes"]
            .as_u64()
            .unwrap_or(MAX_UPLOAD_BYTES)
            .min(MAX_UPLOAD_BYTES);
        if size > max_bytes {
            return Ok(expired_reply(
                expired,
                failure("attachment_too_large", 413, "The attachment is too large."),
            ));
        }
        let chunk_bytes = params["chunkBytes"]
            .as_u64()
            .unwrap_or(DEFAULT_CHUNK_BYTES as u64)
            .min(MAX_CHUNK_BYTES as u64) as usize;
        if chunk_bytes == 0 || chunk_bytes > MAX_CHUNK_BYTES {
            return Ok(expired_reply(
                expired,
                failure("invalid_attachment", 400, "Invalid attachment chunk size."),
            ));
        }
        let allowed = {
            let mut state = lock(&state);
            let active = state
                .sessions
                .keys()
                .filter(|(s, _)| s == &key_scope)
                .count()
                + state.pending_creates.get(&key_scope).copied().unwrap_or(0);
            let allowed = active < MAX_ACTIVE_UPLOADS;
            if allowed {
                *state.pending_creates.entry(key_scope.clone()).or_default() += 1;
            }
            allowed
        };
        if !allowed {
            return Ok(expired_reply(
                expired,
                failure(
                    "attachment_upload_limit",
                    429,
                    "Too many attachment uploads are in progress.",
                ),
            ));
        }
        let thread_id = thread_id.to_owned();
        let name = name.to_owned();
        Ok(HostReply::Read(Box::new(move || {
            cleanup_expired(&expired);
            let expired_ids = expired.into_iter().map(|(id, _)| id).collect::<Vec<_>>();

            let result = (|| -> io::Result<(String, PathBuf, PathBuf)> {
                let (root_real, thread_real) = ensure_thread_dir(&attachments, &thread_id)?;
                remove_stale_parts(&thread_real, now, ttl, &state)?;
                let upload_id = uuid::Uuid::new_v4().to_string();
                let part_path = thread_real.join(format!(".upload-{upload_id}.part"));
                create_part_file(&part_path)?;
                Ok((upload_id, part_path, root_real))
            })();

            let mut state = lock(&state);
            decrement(&mut state.pending_creates, &key_scope);
            match result {
                Ok((upload_id, part_path, attachments_root)) => {
                    let thread_dir = part_path.parent().unwrap_or(&attachments).to_owned();
                    state.sessions.insert(
                        (key_scope.clone(), upload_id.clone()),
                        Session {
                            attachments_root,
                            thread_dir,
                            part_path,
                            size,
                            received: 0,
                            name,
                            last_activity_ms: now,
                            writing: false,
                            cancel_after_write: false,
                        },
                    );
                    Ok(with_expired(
                        json!({"uploadId":upload_id,"chunkBytes":chunk_bytes}),
                        expired_ids,
                    ))
                }
                Err(_error) => {
                    drop(state);
                    Ok(with_expired(
                        failure(
                            "attachment_storage_error",
                            500,
                            "Unable to stage the attachment upload.",
                        ),
                        expired_ids,
                    ))
                }
            }
        })))
    }

    fn append(
        &mut self,
        scope: String,
        params: &Value,
        now: u64,
        ttl: u64,
    ) -> Result<HostReply, String> {
        let shared_state = self.state.clone();
        let expired = sweep_scope(&shared_state, &scope, now, ttl);
        let Some(upload_id) = params["uploadId"]
            .as_str()
            .filter(|s| uuid::Uuid::parse_str(s).is_ok())
        else {
            return Ok(expired_reply(
                expired,
                failure(
                    "attachment_upload_not_found",
                    404,
                    "The attachment upload was not found.",
                ),
            ));
        };
        let Some(offset) = params["offset"].as_u64() else {
            return Ok(expired_reply(
                expired,
                failure(
                    "attachment_upload_offset_mismatch",
                    409,
                    "The attachment chunk offset is invalid.",
                ),
            ));
        };
        let encoded = params["dataBase64"].as_str().unwrap_or_default().to_owned();
        let chunk_bytes = params["chunkBytes"]
            .as_u64()
            .unwrap_or(DEFAULT_CHUNK_BYTES as u64)
            .min(MAX_CHUNK_BYTES as u64) as usize;
        if chunk_bytes == 0 || encoded.len() > chunk_bytes.div_ceil(3) * 4 {
            return Ok(expired_reply(
                expired,
                failure(
                    "attachment_too_large",
                    413,
                    "The attachment chunk exceeds its limit.",
                ),
            ));
        }
        let upload_id = upload_id.to_owned();
        let key_scope = scope.clone();
        Ok(HostReply::Read(Box::new(move || {
            cleanup_expired(&expired);
            let expired_ids = expired.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>();
            let Some(data) = STANDARD.decode(&encoded).ok() else {
                return Ok(with_expired(
                    failure(
                        "invalid_attachment",
                        400,
                        "The attachment chunk is invalid.",
                    ),
                    expired_ids,
                ));
            };
            if data.is_empty() {
                return Ok(with_expired(
                    failure("invalid_attachment", 400, "The attachment chunk is empty."),
                    expired_ids,
                ));
            }
            if data.len() > chunk_bytes || data.len() > MAX_CHUNK_BYTES {
                return Ok(with_expired(
                    failure(
                        "attachment_too_large",
                        413,
                        "The attachment chunk exceeds its limit.",
                    ),
                    expired_ids,
                ));
            }
            let key = (key_scope.clone(), upload_id.clone());
            let (attachments_root, path, size, received, thread_dir) = {
                let mut state = lock(&shared_state);
                let Some(session) = state.sessions.get_mut(&key) else {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_not_found",
                            404,
                            "The attachment upload was not found.",
                        ),
                        expired_ids,
                    ));
                };
                if session.writing {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_offset_mismatch",
                            409,
                            "An attachment chunk is already in progress.",
                        ),
                        expired_ids,
                    ));
                }
                if offset != session.received {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_offset_mismatch",
                            409,
                            "The attachment chunk offset does not match the bytes already received.",
                        ),
                        expired_ids,
                    ));
                }
                if offset
                    .checked_add(data.len() as u64)
                    .is_none_or(|end| end > session.size)
                {
                    return Ok(with_expired(
                        failure(
                            "attachment_too_large",
                            413,
                            "The attachment chunk exceeds the declared size.",
                        ),
                        expired_ids,
                    ));
                }
                session.writing = true;
                session.last_activity_ms = now;
                (
                    session.attachments_root.clone(),
                    session.part_path.clone(),
                    session.size,
                    session.received,
                    session.thread_dir.clone(),
                )
            };

            let written = write_chunk(&attachments_root, &thread_dir, &path, received, &data);
            let mut state = lock(&shared_state);
            if state
                .sessions
                .get(&key)
                .is_some_and(|session| session.cancel_after_write)
            {
                state.sessions.remove(&key);
                drop(state);
                let _ = remove_contained_file(&attachments_root, &thread_dir, &path);
                return Ok(with_expired(
                    failure(
                        "attachment_upload_not_found",
                        404,
                        "The attachment upload was not found.",
                    ),
                    expired_ids,
                ));
            }
            let Some(session) = state.sessions.get_mut(&key) else {
                let _ = remove_contained_file(&attachments_root, &thread_dir, &path);
                return Ok(with_expired(
                    failure(
                        "attachment_upload_not_found",
                        404,
                        "The attachment upload was not found.",
                    ),
                    expired_ids,
                ));
            };
            if let Err(_error) = written {
                session.writing = false;
                return Ok(with_expired(
                    failure(
                        "attachment_storage_error",
                        500,
                        "Unable to write the attachment chunk.",
                    ),
                    expired_ids,
                ));
            }
            session.received = received + data.len() as u64;
            session.last_activity_ms = now;
            if session.received < size {
                session.writing = false;
                return Ok(with_expired(
                    json!({"received":session.received}),
                    expired_ids,
                ));
            }
            let name = session.name.clone();
            let expected = session.received;
            let path_copy = path.clone();
            let thread_copy = thread_dir.clone();
            drop(state);
            let final_path = match claim_name(&attachments_root, &thread_copy, &path_copy, &name) {
                Ok(path) => path,
                Err(_error) => {
                    let mut state = lock(&shared_state);
                    state.sessions.remove(&key);
                    drop(state);
                    let _ = remove_contained_file(&attachments_root, &thread_copy, &path_copy);
                    return Ok(with_expired(
                        failure(
                            "attachment_storage_error",
                            500,
                            "Unable to finalize the attachment upload.",
                        ),
                        expired_ids,
                    ));
                }
            };
            let mut state = lock(&shared_state);
            let cancelled = state
                .sessions
                .get(&key)
                .is_some_and(|session| session.cancel_after_write);
            state.sessions.remove(&key);
            drop(state);
            if cancelled {
                let _ = remove_contained_file(&attachments_root, &thread_copy, &final_path);
                return Ok(with_expired(
                    failure(
                        "attachment_upload_not_found",
                        404,
                        "The attachment upload was not found.",
                    ),
                    expired_ids,
                ));
            }
            Ok(with_expired(
                json!({"received":expected,"path":final_path.to_string_lossy()}),
                expired_ids,
            ))
        })))
    }

    fn cancel(&mut self, scope: String, params: &Value) -> Result<HostReply, String> {
        let Some(upload_id) = params["uploadId"]
            .as_str()
            .filter(|s| uuid::Uuid::parse_str(s).is_ok())
        else {
            return Ok(HostReply::Ready(failure(
                "attachment_upload_not_found",
                404,
                "The attachment upload was not found.",
            )));
        };
        let key = (scope, upload_id.to_owned());
        let state = self.state.clone();
        Ok(HostReply::Read(Box::new(move || {
            let session = {
                let mut state = lock(&state);
                let Some(session) = state.sessions.get(&key) else {
                    return Ok(failure(
                        "attachment_upload_not_found",
                        404,
                        "The attachment upload was not found.",
                    ));
                };
                if session.writing {
                    return Ok(failure(
                        "attachment_upload_offset_mismatch",
                        409,
                        "An attachment chunk is already in progress.",
                    ));
                }
                let Some(session) = state.sessions.remove(&key) else {
                    return Ok(failure(
                        "attachment_upload_not_found",
                        404,
                        "The attachment upload was not found.",
                    ));
                };
                session
            };
            remove_contained_file(
                &session.attachments_root,
                &session.thread_dir,
                &session.part_path,
            )
            .map_err(|error| error.to_string())?;
            Ok(json!({"cancelled":true}))
        })))
    }

    fn dispose(&mut self, scope: String, params: &Value) -> Result<HostReply, String> {
        let selected: Option<HashSet<String>> = params["uploadIds"].as_array().map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
        let state = self.state.clone();
        Ok(HostReply::Read(Box::new(move || {
            let sessions = {
                let mut state = lock(&state);
                let keys: Vec<_> = state
                    .sessions
                    .iter()
                    .filter(|((s, id), _)| {
                        s == &scope && selected.as_ref().is_none_or(|ids| ids.contains(id))
                    })
                    .map(|(key, _)| key.clone())
                    .collect();
                let mut sessions = Vec::new();
                for key in keys {
                    let writing = state
                        .sessions
                        .get(&key)
                        .is_some_and(|session| session.writing);
                    if writing {
                        if let Some(session) = state.sessions.get_mut(&key) {
                            session.cancel_after_write = true;
                        }
                    } else if let Some(session) = state.sessions.remove(&key) {
                        sessions.push(session);
                    }
                }
                sessions
            };
            for session in sessions {
                remove_contained_file(
                    &session.attachments_root,
                    &session.thread_dir,
                    &session.part_path,
                )
                .map_err(|error| error.to_string())?;
            }
            Ok(json!({"disposed":true}))
        })))
    }
}

fn failure(code: &str, status: u16, message: &str) -> Value {
    json!({"error":{"code":code,"status":status,"message":message}})
}

fn with_expired(mut value: Value, expired: Vec<String>) -> Value {
    if let Some(object) = value.as_object_mut() {
        object.insert("expiredUploadIds".to_owned(), json!(expired));
    }
    value
}

fn expired_reply(expired: Vec<(String, Session)>, value: Value) -> HostReply {
    HostReply::Read(Box::new(move || {
        cleanup_expired(&expired);
        Ok(with_expired(
            value,
            expired.into_iter().map(|(id, _)| id).collect(),
        ))
    }))
}

fn cleanup_expired(expired: &[(String, Session)]) {
    for (_, session) in expired {
        let _ = remove_contained_file(
            &session.attachments_root,
            &session.thread_dir,
            &session.part_path,
        );
    }
}

fn sweep_scope(
    state: &Arc<Mutex<State>>,
    scope: &str,
    now: u64,
    ttl: u64,
) -> Vec<(String, Session)> {
    let mut state = lock(state);
    let expired: Vec<_> = state
        .sessions
        .iter()
        .filter(|((candidate, _), session)| {
            candidate == scope
                && !session.writing
                && now.saturating_sub(session.last_activity_ms) > ttl
        })
        .map(|(key, _)| key.clone())
        .collect();
    expired
        .into_iter()
        .filter_map(|key| state.sessions.remove(&key).map(|session| (key.1, session)))
        .collect()
}

fn lock(state: &Arc<Mutex<State>>) -> std::sync::MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|error| error.into_inner())
}

fn decrement(map: &mut HashMap<String, usize>, key: &str) {
    if let Some(count) = map.get_mut(key) {
        *count = count.saturating_sub(1);
        if *count == 0 {
            map.remove(key);
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

fn ensure_thread_dir(attachments: &Path, thread_id: &str) -> io::Result<(PathBuf, PathBuf)> {
    if fs::symlink_metadata(attachments).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Attachment root must not be a symlink",
        ));
    }
    fs::create_dir_all(attachments)?;
    let root_meta = fs::symlink_metadata(attachments)?;
    let root_real = fs::canonicalize(attachments)?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Attachment root is not a safe directory",
        ));
    }
    let thread_dir = attachments.join(thread_dir_name(thread_id));
    fs::create_dir_all(&thread_dir)?;
    let link_meta = fs::symlink_metadata(&thread_dir)?;
    let thread_real = fs::canonicalize(&thread_dir)?;
    if link_meta.file_type().is_symlink()
        || !link_meta.is_dir()
        || !thread_real.starts_with(&root_real)
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Attachment directory escapes storage root",
        ));
    }
    Ok((root_real, thread_real))
}

fn create_part_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn thread_dir_name(thread_id: &str) -> String {
    let sanitized = thread_id
        .chars()
        .map(|c| if "<>:\"/\\|?*".contains(c) { '-' } else { c })
        .collect::<String>();
    let safe = String::from_utf16_lossy(&sanitized.encode_utf16().take(12).collect::<Vec<_>>());
    if safe.is_empty() || safe == "." || safe == ".." {
        "--".to_owned()
    } else {
        safe
    }
}

fn sanitized_name(input: &str) -> (String, String, String) {
    let cleaned: String = input
        .chars()
        .map(|c| {
            if "<>:\"/\\|?*".contains(c) || (c as u32) < 32 {
                '-'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_end_matches(['.', ' ']);
    let mut name = String::from_utf16_lossy(&trimmed.encode_utf16().take(160).collect::<Vec<_>>());
    if name.is_empty() {
        name = "attachment".to_owned();
    }
    let extension_index = name
        .rfind('.')
        .filter(|index| *index > 0 && name[..*index].chars().any(|c| c != '.'));
    let (stem, extension) = match extension_index {
        Some(index) => (name[..index].to_owned(), name[index..].to_owned()),
        None => (name.clone(), String::new()),
    };
    let stem = if stem.is_empty() {
        "attachment".to_owned()
    } else {
        stem
    };
    (name, stem, extension)
}

fn write_chunk(
    root: &Path,
    thread_dir: &Path,
    path: &Path,
    offset: u64,
    data: &[u8],
) -> io::Result<()> {
    let mut file = open_part_for_write(root, thread_dir, path)?;
    if file.metadata()?.len() != offset {
        return Err(io::Error::other("Attachment upload part length changed"));
    }
    file.seek(SeekFrom::Start(offset))?;
    if let Err(error) = file.write_all(data) {
        let _ = file.set_len(offset);
        return Err(error);
    }
    Ok(())
}

fn open_part_for_write(root: &Path, thread_dir: &Path, path: &Path) -> io::Result<File> {
    let root_real = fs::canonicalize(root)?;
    if root_real != root {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Attachment root changed after upload creation",
        ));
    }
    let dir_meta = fs::symlink_metadata(thread_dir)?;
    let dir_real = fs::canonicalize(thread_dir)?;
    let link_meta = fs::symlink_metadata(path)?;
    let link_real = fs::canonicalize(path)?;
    if dir_meta.file_type().is_symlink()
        || !dir_meta.is_dir()
        || dir_real != thread_dir
        || !dir_real.starts_with(&root_real)
        || link_meta.file_type().is_symlink()
        || !link_meta.is_file()
        || !link_real.starts_with(&dir_real)
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Attachment upload path escapes storage root",
        ));
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    let opened = file.metadata()?;
    let current_meta = fs::symlink_metadata(path)?;
    let current_root = fs::canonicalize(root)?;
    let current_dir = fs::canonicalize(thread_dir)?;
    let current_real = fs::canonicalize(path)?;
    if current_root != root
        || current_dir != dir_real
        || !opened.is_file()
        || current_meta.file_type().is_symlink()
        || !current_meta.is_file()
        || !current_real.starts_with(&dir_real)
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Invalid attachment upload part",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.dev() != current_meta.dev()
            || opened.ino() != current_meta.ino()
            || opened.nlink() != 1
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Attachment upload part changed during open",
            ));
        }
    }
    #[cfg(windows)]
    {
        if crate::windows_file::from_file(&file)? != crate::windows_file::at_path(path)? {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Invalid attachment upload reparse point",
            ));
        }
    }
    Ok(file)
}

fn validate_contained_file(root: &Path, thread_dir: &Path, path: &Path) -> io::Result<()> {
    let root_real = fs::canonicalize(root)?;
    if root_real != root {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Attachment root changed after upload creation",
        ));
    }
    let dir_meta = fs::symlink_metadata(thread_dir)?;
    let dir_real = fs::canonicalize(thread_dir)?;
    let file_meta = fs::symlink_metadata(path)?;
    let file_real = fs::canonicalize(path)?;
    if dir_meta.file_type().is_symlink()
        || !dir_meta.is_dir()
        || dir_real != thread_dir
        || !dir_real.starts_with(root_real)
        || file_meta.file_type().is_symlink()
        || !file_meta.is_file()
        || !file_real.starts_with(dir_real)
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Attachment upload path escapes storage root",
        ));
    }
    Ok(())
}

fn remove_contained_file(root: &Path, thread_dir: &Path, path: &Path) -> io::Result<()> {
    validate_contained_file(root, thread_dir, path)?;
    fs::remove_file(path)
}

fn remove_stale_parts(
    thread_dir: &Path,
    now: u64,
    ttl: u64,
    state: &Arc<Mutex<State>>,
) -> io::Result<()> {
    let active: HashSet<PathBuf> = lock(state)
        .sessions
        .values()
        .map(|session| session.part_path.clone())
        .collect();
    for entry in fs::read_dir(thread_dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(".upload-") || !name.ends_with(".part") {
            continue;
        }
        let path = entry.path();
        if active.contains(&path) {
            continue;
        }
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            continue;
        }
        let modified = metadata
            .modified()
            .unwrap_or(UNIX_EPOCH)
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u64::MAX as u128) as u64;
        if now.saturating_sub(modified) > ttl {
            fs::remove_file(path)?;
        }
    }
    Ok(())
}

fn claim_name(root: &Path, thread_dir: &Path, part: &Path, input: &str) -> io::Result<PathBuf> {
    validate_contained_file(root, thread_dir, part)?;
    let (name, stem, extension) = sanitized_name(input);
    for suffix in std::iter::successors(Some(1u64), |n| n.checked_add(1)) {
        let candidate = if suffix == 1 {
            name.clone()
        } else {
            format!("{stem} ({suffix}){extension}")
        };
        let target = thread_dir.join(candidate);
        match fs::hard_link(part, &target) {
            Ok(()) => {
                let _ = fs::remove_file(part);
                return Ok(target);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => {
                let mut source = open_part_for_write(root, thread_dir, part)?;
                let mut options = OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                match options.open(&target) {
                    Ok(mut destination) => {
                        if let Err(error) = io::copy(&mut source, &mut destination) {
                            let _ = fs::remove_file(&target);
                            return Err(error);
                        }
                        destination.flush()?;
                        let _ = fs::remove_file(part);
                        return Ok(target);
                    }
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(error) => return Err(error),
                }
            }
        }
    }
    Err(io::Error::other("Attachment name suffix limit reached"))
}

#[cfg(test)]
#[allow(clippy::panic)]
mod tests {
    use super::*;

    fn read_reply(reply: HostReply) -> Result<Value, String> {
        match reply {
            HostReply::Ready(value) => Ok(value),
            HostReply::Read(job) | HostReply::Join(job) => job(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_upload_parts_never_truncate_or_remove_foreign_files()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let attachments = root.join("attachments");
        let scope = uuid::Uuid::new_v4().to_string();
        let mut uploads = Uploads::default();
        let created = read_reply(
            uploads
                .dispatch(
                    root,
                    "host.upload.create",
                    &json!({
                        "scopeKey": scope.clone(),
                        "attachmentsDir": attachments.to_string_lossy(),
                        "threadId": "thread-a",
                        "name": "report.txt",
                        "size": 3,
                        "maxBytes": 1024,
                        "chunkBytes": 4,
                        "idleTtlMs": 900000,
                        "nowMs": 1000
                    }),
                )
                .map_err(io::Error::other)?,
        )
        .map_err(io::Error::other)?;
        let upload_id = created["uploadId"]
            .as_str()
            .ok_or("missing upload id")?
            .to_owned();
        let part = attachments
            .join("thread-a")
            .join(format!(".upload-{upload_id}.part"));
        let foreign = temp.path().join("outside.txt");
        fs::write(&foreign, b"keep this file intact")?;
        fs::remove_file(&part)?;
        symlink(&foreign, &part)?;

        let appended = read_reply(
            uploads
                .dispatch(
                    root,
                    "host.upload.append",
                    &json!({
                        "scopeKey": scope.clone(),
                        "attachmentsDir": attachments.to_string_lossy(),
                        "uploadId": upload_id.clone(),
                        "offset": 0,
                        "dataBase64": "YWJj",
                        "chunkBytes": 4,
                        "idleTtlMs": 900000,
                        "nowMs": 1001
                    }),
                )
                .map_err(io::Error::other)?,
        )
        .map_err(io::Error::other)?;
        assert_eq!(appended["error"]["status"], 500);
        assert_eq!(fs::read(&foreign)?, b"keep this file intact");

        let cancelled = uploads
            .dispatch(
                root,
                "host.upload.cancel",
                &json!({
                    "scopeKey": scope,
                    "attachmentsDir": attachments.to_string_lossy(),
                    "uploadId": upload_id
                }),
            )
            .and_then(read_reply);
        assert!(cancelled.is_err());
        assert!(fs::symlink_metadata(&part)?.file_type().is_symlink());
        assert_eq!(fs::read(&foreign)?, b"keep this file intact");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn attachment_root_symlink_is_refused_before_creating_thread_files()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let outside = temp.path().join("outside");
        fs::create_dir(&outside)?;
        let attachments = root.join("attachments");
        symlink(&outside, &attachments)?;
        let scope = uuid::Uuid::new_v4().to_string();
        let mut uploads = Uploads::default();
        let reply = uploads
            .dispatch(
                root,
                "host.upload.create",
                &json!({
                    "scopeKey": scope,
                    "attachmentsDir": attachments.to_string_lossy(),
                    "threadId": "thread-a",
                    "name": "report.txt",
                    "size": 1,
                    "maxBytes": 1024,
                    "chunkBytes": 4
                }),
            )
            .map_err(io::Error::other)?;
        let result = read_reply(reply).map_err(io::Error::other)?;
        assert_eq!(result["error"]["status"], 500);
        assert_eq!(fs::read_dir(&outside)?.count(), 0);
        Ok(())
    }
}
