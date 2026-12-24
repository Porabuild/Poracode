//! Bounded, profile-scoped staging for attachment uploads.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use poracode_hostdb_writer::stdio::HostReply;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const MAX_CHUNK_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const MAX_UPLOAD_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ACTIVE_UPLOADS: usize = 16;
pub(crate) const MAX_PARALLEL_CHUNKS: usize = 4;
const DEFAULT_CHUNK_BYTES: usize = MAX_CHUNK_BYTES;
const DEFAULT_IDLE_TTL_MS: u64 = 15 * 60 * 1000;

#[cfg(test)]
type WriteHook = Arc<dyn Fn(&str, u64) -> io::Result<()> + Send + Sync>;

#[derive(Default)]
pub struct Uploads {
    shared: Arc<UploadsShared>,
}

#[derive(Default)]
struct UploadsShared {
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    sessions: HashMap<(String, String), Session>,
    retiring: HashMap<(String, String), RetiringSession>,
    pending_creates: HashMap<String, usize>,
    #[cfg(test)]
    write_hook: Option<WriteHook>,
}

struct Session {
    attachments_root: PathBuf,
    thread_dir: PathBuf,
    part_path: PathBuf,
    size: u64,
    chunk_bytes: usize,
    chunk_count: usize,
    max_parallel_chunks: usize,
    received: u64,
    received_chunks: HashSet<usize>,
    in_flight_chunks: HashSet<usize>,
    file: Option<Arc<File>>,
    name: String,
    last_activity_ms: u64,
    finalizing: bool,
    retiring: bool,
}

struct RetiringSession {
    attachments_root: PathBuf,
    thread_dir: PathBuf,
    part_path: PathBuf,
    file: Option<Arc<File>>,
    in_flight_chunks: HashSet<usize>,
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
            match save_attachment(&attachments, &thread_id, &name, &[]) {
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
        let key_scope = scope;
        let shared = Arc::clone(&self.shared);
        let expired = sweep_scope(&shared, &key_scope, now, ttl);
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
        let Ok(chunk_count) = usize::try_from(size.div_ceil(chunk_bytes as u64)) else {
            return Ok(expired_reply(
                expired,
                failure("attachment_too_large", 413, "The attachment is too large."),
            ));
        };
        let max_parallel_chunks = params["maxParallelChunks"]
            .as_u64()
            .unwrap_or(MAX_PARALLEL_CHUNKS as u64)
            .clamp(1, MAX_PARALLEL_CHUNKS as u64) as usize;
        let allowed = {
            let mut state = lock(&shared.state);
            let active = state
                .sessions
                .keys()
                .filter(|(s, _)| s == &key_scope)
                .count()
                + state
                    .retiring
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
            let expired_ids: Vec<String> = expired.iter().map(|(id, _)| id.clone()).collect();
            cleanup_expired(expired);

            let result = (|| -> io::Result<(String, PathBuf, PathBuf, File)> {
                let (root_real, thread_real) = ensure_thread_dir(&attachments, &thread_id)?;
                remove_stale_parts(&thread_real, now, ttl, &shared.state)?;
                let upload_id = uuid::Uuid::new_v4().to_string();
                let part_path = thread_real.join(format!(".upload-{upload_id}.part"));
                let file = create_part_file(&part_path)?;
                Ok((upload_id, part_path, root_real, file))
            })();

            let mut state = lock(&shared.state);
            decrement(&mut state.pending_creates, &key_scope);
            match result {
                Ok((upload_id, part_path, attachments_root, file)) => {
                    let thread_dir = part_path.parent().unwrap_or(&attachments).to_owned();
                    state.sessions.insert(
                        (key_scope.clone(), upload_id.clone()),
                        Session {
                            attachments_root,
                            thread_dir,
                            part_path,
                            size,
                            chunk_bytes,
                            chunk_count,
                            max_parallel_chunks,
                            received: 0,
                            received_chunks: HashSet::new(),
                            in_flight_chunks: HashSet::new(),
                            file: Some(Arc::new(file)),
                            name,
                            last_activity_ms: now,
                            finalizing: false,
                            retiring: false,
                        },
                    );
                    Ok(with_expired(
                        json!({
                            "uploadId": upload_id,
                            "chunkBytes": chunk_bytes,
                            "maxParallelChunks": max_parallel_chunks,
                        }),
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
        let shared = Arc::clone(&self.shared);
        let expired = sweep_scope(&shared, &scope, now, ttl);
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
        let key_scope = scope;
        Ok(HostReply::Read(Box::new(move || {
            let expired_ids: Vec<String> = expired.iter().map(|(id, _)| id.clone()).collect();
            cleanup_expired(expired);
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
            #[cfg(test)]
            let write_hook: Option<WriteHook>;
            let (attachments_root, path, thread_dir, file, index) = {
                let mut state = lock(&shared.state);
                #[cfg(test)]
                {
                    write_hook = state.write_hook.clone();
                }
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
                if session.retiring {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_not_found",
                            404,
                            "The attachment upload was not found.",
                        ),
                        expired_ids,
                    ));
                }
                if data.len() > session.chunk_bytes {
                    return Ok(with_expired(
                        failure("attachment_too_large", 413, "The attachment is too large."),
                        expired_ids,
                    ));
                }
                if offset % (session.chunk_bytes as u64) != 0 || offset >= session.size {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_offset_mismatch",
                            409,
                            "The attachment chunk offset is not a chunk boundary inside the declared size.",
                        ),
                        expired_ids,
                    ));
                }
                let Ok(index) = usize::try_from(offset / (session.chunk_bytes as u64)) else {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_offset_mismatch",
                            409,
                            "The attachment chunk offset is not a chunk boundary inside the declared size.",
                        ),
                        expired_ids,
                    ));
                };
                if index >= session.chunk_count {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_offset_mismatch",
                            409,
                            "The attachment chunk offset is not a chunk boundary inside the declared size.",
                        ),
                        expired_ids,
                    ));
                }
                let expected = (session.chunk_bytes as u64).min(session.size - offset) as usize;
                if data.len() > expected {
                    return Ok(with_expired(
                        failure(
                            "attachment_too_large",
                            413,
                            "The attachment chunk exceeds the declared size.",
                        ),
                        expired_ids,
                    ));
                }
                if data.len() < expected {
                    return Ok(with_expired(
                        failure(
                            "invalid_attachment",
                            400,
                            "The attachment chunk is shorter than its position requires.",
                        ),
                        expired_ids,
                    ));
                }
                session.last_activity_ms = now;
                if session.received_chunks.contains(&index) {
                    return Ok(with_expired(
                        json!({"received": session.received}),
                        expired_ids,
                    ));
                }
                if session.finalizing {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_offset_mismatch",
                            409,
                            "The attachment upload is being finalized.",
                        ),
                        expired_ids,
                    ));
                }
                if session.in_flight_chunks.contains(&index) {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_offset_mismatch",
                            409,
                            "An attachment chunk is already in progress.",
                        ),
                        expired_ids,
                    ));
                }
                if session.in_flight_chunks.len() >= session.max_parallel_chunks {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_busy",
                            429,
                            "Too many attachment chunks are being written for this upload.",
                        ),
                        expired_ids,
                    ));
                }
                let Some(file) = session.file.clone() else {
                    return Ok(with_expired(
                        failure(
                            "attachment_upload_not_found",
                            404,
                            "The attachment upload was not found.",
                        ),
                        expired_ids,
                    ));
                };
                session.in_flight_chunks.insert(index);
                (
                    session.attachments_root.clone(),
                    session.part_path.clone(),
                    session.thread_dir.clone(),
                    file,
                    index,
                )
            };

            let write_result = {
                #[cfg(test)]
                let hooked = match write_hook {
                    Some(hook) => hook(&upload_id, offset),
                    None => Ok(()),
                };
                #[cfg(not(test))]
                let hooked: io::Result<()> = Ok(());
                hooked.and_then(|()| {
                    validate_open_part_file(&attachments_root, &thread_dir, &path, &file)?;
                    write_chunk_at(&file, offset, &data)
                })
            };
            drop(file);

            let mut state = lock(&shared.state);
            if let Some(retiring) = state.retiring.get_mut(&key) {
                retiring.in_flight_chunks.remove(&index);
                if retiring.in_flight_chunks.is_empty()
                    && let Some(mut finished) = state.retiring.remove(&key)
                {
                    drop(finished.file.take());
                    shared.changed.notify_all();
                    drop(state);
                    let _ = remove_contained_file(
                        &finished.attachments_root,
                        &finished.thread_dir,
                        &finished.part_path,
                    );
                } else {
                    shared.changed.notify_all();
                }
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
                shared.changed.notify_all();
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
            };
            session.in_flight_chunks.remove(&index);

            if write_result.is_err() {
                shared.changed.notify_all();
                return Ok(with_expired(
                    failure(
                        "attachment_storage_error",
                        500,
                        "Unable to write the attachment chunk.",
                    ),
                    expired_ids,
                ));
            }

            session.last_activity_ms = now;
            session.received_chunks.insert(index);
            session.received += data.len() as u64;
            if session.received_chunks.len() < session.chunk_count
                || !session.in_flight_chunks.is_empty()
            {
                shared.changed.notify_all();
                return Ok(with_expired(
                    json!({"received": session.received}),
                    expired_ids,
                ));
            }
            if session.retiring {
                let mut removed = state.sessions.remove(&key);
                drop(removed.as_mut().and_then(|s| s.file.take()));
                shared.changed.notify_all();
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

            session.finalizing = true;
            let last_file = session.file.take();
            let name = session.name.clone();
            let expected = session.received;
            let size = session.size;
            let path_copy = session.part_path.clone();
            let thread_copy = session.thread_dir.clone();
            let root_copy = session.attachments_root.clone();
            drop(state);

            let finalized = (|| -> io::Result<PathBuf> {
                if let Some(handle) = last_file {
                    handle.set_len(size)?;
                    drop(handle);
                }
                claim_name(&root_copy, &thread_copy, &path_copy, &name)
            })();

            let mut state = lock(&shared.state);
            state.sessions.remove(&key);
            shared.changed.notify_all();
            drop(state);

            match finalized {
                Ok(final_path) => Ok(with_expired(
                    json!({"received": expected, "path": final_path.to_string_lossy()}),
                    expired_ids,
                )),
                Err(_error) => {
                    let _ = remove_contained_file(&root_copy, &thread_copy, &path_copy);
                    Ok(with_expired(
                        failure(
                            "attachment_storage_error",
                            500,
                            "Unable to finalize the attachment upload.",
                        ),
                        expired_ids,
                    ))
                }
            }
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
        let shared = Arc::clone(&self.shared);
        Ok(HostReply::Read(Box::new(move || {
            enum CancelAction {
                Done(Value),
                Remove(Box<Session>),
            }
            let action = {
                let mut state = lock(&shared.state);
                let Some(session) = state.sessions.get(&key) else {
                    return Ok(failure(
                        "attachment_upload_not_found",
                        404,
                        "The attachment upload was not found.",
                    ));
                };
                if session.finalizing {
                    return Ok(failure(
                        "attachment_upload_offset_mismatch",
                        409,
                        "The attachment upload is being finalized.",
                    ));
                }
                let Some(mut session) = state.sessions.remove(&key) else {
                    return Ok(failure(
                        "attachment_upload_not_found",
                        404,
                        "The attachment upload was not found.",
                    ));
                };
                if session.in_flight_chunks.is_empty() {
                    drop(session.file.take());
                    shared.changed.notify_all();
                    CancelAction::Remove(Box::new(session))
                } else {
                    state.retiring.insert(
                        key,
                        RetiringSession {
                            attachments_root: session.attachments_root,
                            thread_dir: session.thread_dir,
                            part_path: session.part_path,
                            file: session.file.take(),
                            in_flight_chunks: session.in_flight_chunks,
                        },
                    );
                    shared.changed.notify_all();
                    CancelAction::Done(json!({"cancelled": true, "retiring": true}))
                }
            };
            match action {
                CancelAction::Done(value) => Ok(value),
                CancelAction::Remove(session) => {
                    remove_contained_file(
                        &session.attachments_root,
                        &session.thread_dir,
                        &session.part_path,
                    )
                    .map_err(|error| error.to_string())?;
                    Ok(json!({"cancelled": true}))
                }
            }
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
        let shared = Arc::clone(&self.shared);
        Ok(HostReply::Read(Box::new(move || {
            let immediate = {
                let mut state = lock(&shared.state);
                let keys: Vec<_> = state
                    .sessions
                    .iter()
                    .filter(|((s, id), _)| {
                        s == &scope && selected.as_ref().is_none_or(|ids| ids.contains(id))
                    })
                    .map(|(key, _)| key.clone())
                    .collect();
                let mut immediate = Vec::new();
                for key in keys {
                    let (finalizing, has_in_flight) =
                        state.sessions.get(&key).map_or((false, false), |s| {
                            (s.finalizing, !s.in_flight_chunks.is_empty())
                        });
                    if finalizing {
                        continue;
                    }
                    if has_in_flight {
                        if let Some(mut session) = state.sessions.remove(&key) {
                            state.retiring.insert(
                                key,
                                RetiringSession {
                                    attachments_root: session.attachments_root,
                                    thread_dir: session.thread_dir,
                                    part_path: session.part_path,
                                    file: session.file.take(),
                                    in_flight_chunks: session.in_flight_chunks,
                                },
                            );
                        }
                    } else if let Some(mut session) = state.sessions.remove(&key) {
                        drop(session.file.take());
                        immediate.push(session);
                    }
                }
                shared.changed.notify_all();
                immediate
            };

            let mut cleanup_error: Option<String> = None;
            for session in immediate {
                if let Err(error) = remove_contained_file(
                    &session.attachments_root,
                    &session.thread_dir,
                    &session.part_path,
                ) && cleanup_error.is_none()
                {
                    cleanup_error = Some(error.to_string());
                }
            }

            let mut state = lock(&shared.state);
            while state
                .retiring
                .keys()
                .any(|(s, id)| s == &scope && selected.as_ref().is_none_or(|ids| ids.contains(id)))
                || state.sessions.iter().any(|((s, id), session)| {
                    s == &scope
                        && session.finalizing
                        && selected.as_ref().is_none_or(|ids| ids.contains(id))
                })
            {
                state = shared
                    .changed
                    .wait(state)
                    .unwrap_or_else(|error| error.into_inner());
            }
            drop(state);

            if let Some(error) = cleanup_error {
                return Err(error);
            }
            Ok(json!({"disposed": true}))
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

fn expired_reply(mut expired: Vec<(String, Session)>, value: Value) -> HostReply {
    HostReply::Read(Box::new(move || {
        let ids: Vec<String> = expired.iter().map(|(id, _)| id.clone()).collect();
        for (_, session) in &mut expired {
            drop(session.file.take());
        }
        cleanup_expired(expired);
        Ok(with_expired(value, ids))
    }))
}

fn cleanup_expired(mut expired: Vec<(String, Session)>) {
    for (_, mut session) in expired.drain(..) {
        drop(session.file.take());
        let _ = remove_contained_file(
            &session.attachments_root,
            &session.thread_dir,
            &session.part_path,
        );
    }
}

fn sweep_scope(
    shared: &Arc<UploadsShared>,
    scope: &str,
    now: u64,
    ttl: u64,
) -> Vec<(String, Session)> {
    let mut state = lock(&shared.state);
    let expired: Vec<_> = state
        .sessions
        .iter()
        .filter(|((candidate, _), session)| {
            candidate == scope
                && session.in_flight_chunks.is_empty()
                && !session.finalizing
                && now.saturating_sub(session.last_activity_ms) > ttl
        })
        .map(|(key, _)| key.clone())
        .collect();
    expired
        .into_iter()
        .filter_map(|key| {
            state.sessions.remove(&key).map(|mut session| {
                drop(session.file.take());
                (key.1, session)
            })
        })
        .collect()
}

fn lock(state: &Mutex<State>) -> std::sync::MutexGuard<'_, State> {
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

pub(crate) fn save_attachment(
    attachments: &Path,
    thread_id: &str,
    name: &str,
    bytes: &[u8],
) -> io::Result<PathBuf> {
    let (root, thread_dir) = ensure_thread_dir(attachments, thread_id)?;
    let part = thread_dir.join(format!(".upload-{}.part", uuid::Uuid::new_v4()));
    let mut file = create_part_file(&part)?;
    let written = file.write_all(bytes);
    drop(file);
    let result = written.and_then(|()| claim_name(&root, &thread_dir, &part, name));
    if result.is_err() {
        let _ = remove_contained_file(&root, &thread_dir, &part);
    }
    result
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
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

pub(crate) fn thread_dir_name(thread_id: &str) -> String {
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

fn write_chunk_at(file: &File, offset: u64, data: &[u8]) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.write_all_at(data, offset)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        let mut written = 0usize;
        while written < data.len() {
            let count = file.seek_write(&data[written..], offset + written as u64)?;
            if count == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "Attachment chunk write made no progress",
                ));
            }
            written += count;
        }
        Ok(())
    }
}

fn validate_open_part_file(
    root: &Path,
    thread_dir: &Path,
    path: &Path,
    file: &File,
) -> io::Result<()> {
    validate_contained_file(root, thread_dir, path)?;
    let opened = file.metadata()?;
    let current_meta = fs::symlink_metadata(path)?;
    if !opened.is_file() || current_meta.file_type().is_symlink() || !current_meta.is_file() {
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
                "Attachment upload part changed after open",
            ));
        }
    }
    #[cfg(windows)]
    {
        if crate::windows_file::from_file(file)? != crate::windows_file::at_path(path)? {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Invalid attachment upload reparse point",
            ));
        }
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
    state: &Mutex<State>,
) -> io::Result<()> {
    let active: HashSet<PathBuf> = {
        let state = lock(state);
        state
            .sessions
            .values()
            .map(|session| session.part_path.clone())
            .chain(
                state
                    .retiring
                    .values()
                    .map(|session| session.part_path.clone()),
            )
            .collect()
    };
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

fn client_attachment_path(path: PathBuf) -> PathBuf {
    // Windows canonicalization adds a device prefix that local-image reads reject.
    #[cfg(windows)]
    if matches!(
        path.components().next(),
        Some(std::path::Component::Prefix(prefix))
            if matches!(prefix.kind(), std::path::Prefix::VerbatimDisk(_))
    ) && let Some(local) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\"))
    {
        return PathBuf::from(local);
    }
    path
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
                return Ok(client_attachment_path(target));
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
                        return Ok(client_attachment_path(target));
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

    fn run_dispatch(
        uploads: &mut Uploads,
        root: &Path,
        op: &str,
        params: Value,
    ) -> Result<Value, Box<dyn std::error::Error>> {
        let reply = uploads
            .dispatch(root, op, &params)
            .map_err(io::Error::other)?;
        read_reply(reply)
            .map_err(|err| Box::new(io::Error::other(err)) as Box<dyn std::error::Error>)
    }

    #[test]
    fn parallel_chunks_finalize_out_of_order_and_handle_duplicates_and_busy()
    -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let attachments = root.join("attachments");
        let attachments_str = attachments.to_string_lossy().to_string();
        let scope = uuid::Uuid::new_v4().to_string();
        let mut uploads = Uploads::default();

        // Install a write barrier so chunks at offsets 0, 4, 8, 12 overlap concurrently.
        let gate_state = Arc::new((Mutex::new((HashSet::<u64>::new(), false)), Condvar::new()));
        let gate_for_hook = Arc::clone(&gate_state);
        {
            let mut state = lock(&uploads.shared.state);
            state.write_hook = Some(Arc::new(move |_id, offset| {
                let (mtx, cv) = &*gate_for_hook;
                let mut guard = mtx.lock().unwrap_or_else(|e| e.into_inner());
                guard.0.insert(offset);
                cv.notify_all();
                while !guard.1 {
                    guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
                Ok(())
            }));
        }

        let created = run_dispatch(
            &mut uploads,
            root,
            "host.upload.create",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "threadId": "thread-par",
                "name": "par.bin",
                "size": 10,
                "maxBytes": 64,
                "chunkBytes": 4,
                "maxParallelChunks": 2,
                "nowMs": 1000
            }),
        )?;
        assert_eq!(created["maxParallelChunks"], 2);
        let upload_id = created["uploadId"]
            .as_str()
            .ok_or("missing uploadId")?
            .to_owned();

        // Capture a Weak handle to verify the single open File handle stays singular and drops before finalize.
        let weak_file = {
            let state = lock(&uploads.shared.state);
            let session = state
                .sessions
                .get(&(scope.clone(), upload_id.clone()))
                .ok_or("missing session")?;
            let arc = session.file.as_ref().ok_or("missing file")?;
            assert_eq!(Arc::strong_count(arc), 1);
            Arc::downgrade(arc)
        };

        // Launch two concurrent writes (offsets 8 and 0) up to maxParallelChunks = 2.
        let r_a = uploads
            .dispatch(
                root,
                "host.upload.append",
                &json!({
                    "scopeKey": scope,
                    "attachmentsDir": attachments_str,
                    "uploadId": upload_id,
                    "offset": 8,
                    "dataBase64": STANDARD.encode([8u8, 9]),
                    "chunkBytes": 4,
                    "nowMs": 1001
                }),
            )
            .map_err(io::Error::other)?;
        let r_b = uploads
            .dispatch(
                root,
                "host.upload.append",
                &json!({
                    "scopeKey": scope,
                    "attachmentsDir": attachments_str,
                    "uploadId": upload_id,
                    "offset": 0,
                    "dataBase64": STANDARD.encode([0u8, 1, 2, 3]),
                    "chunkBytes": 4,
                    "nowMs": 1001
                }),
            )
            .map_err(io::Error::other)?;

        let t_a = std::thread::spawn(move || read_reply(r_a));
        let t_b = std::thread::spawn(move || read_reply(r_b));

        {
            let (mtx, cv) = &*gate_state;
            let mut guard = mtx.lock().unwrap_or_else(|e| e.into_inner());
            while guard.0.len() < 2 {
                guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
            }
        }

        // Duplicate of an in-flight chunk -> 409 attachment_upload_offset_mismatch.
        let dup_in_flight = run_dispatch(
            &mut uploads,
            root,
            "host.upload.append",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "uploadId": upload_id,
                "offset": 0,
                "dataBase64": STANDARD.encode([99u8, 99, 99, 99]),
                "chunkBytes": 4,
                "nowMs": 1002
            }),
        )?;
        assert_eq!(dup_in_flight["error"]["status"], 409);
        assert_eq!(
            dup_in_flight["error"]["code"],
            "attachment_upload_offset_mismatch"
        );

        // Third distinct chunk beyond maxParallelChunks = 2 -> 429 attachment_upload_busy.
        let busy = run_dispatch(
            &mut uploads,
            root,
            "host.upload.append",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "uploadId": upload_id,
                "offset": 4,
                "dataBase64": STANDARD.encode([4u8, 5, 6, 7]),
                "chunkBytes": 4,
                "nowMs": 1002
            }),
        )?;
        assert_eq!(busy["error"]["status"], 429);
        assert_eq!(busy["error"]["code"], "attachment_upload_busy");

        // Release barrier so chunks 8 and 0 finish.
        {
            let (mtx, cv) = &*gate_state;
            let mut guard = mtx.lock().unwrap_or_else(|e| e.into_inner());
            guard.1 = true;
            cv.notify_all();
        }
        let res_a = t_a
            .join()
            .map_err(|_| io::Error::other("join a"))?
            .map_err(io::Error::other)?;
        let res_b = t_b
            .join()
            .map_err(|_| io::Error::other("join b"))?
            .map_err(io::Error::other)?;
        assert!(res_a.get("path").is_none());
        assert!(res_b.get("path").is_none());
        let received = (res_a["received"].as_u64(), res_b["received"].as_u64());
        assert!(
            matches!(received, (Some(2), Some(6)) | (Some(6), Some(4))),
            "unexpected concurrent received totals: {received:?}"
        );

        // Idempotent duplicate of already-stored chunk 0 returns running total without rewriting.
        let dup_stored = run_dispatch(
            &mut uploads,
            root,
            "host.upload.append",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "uploadId": upload_id,
                "offset": 0,
                "dataBase64": STANDARD.encode([42u8, 42, 42, 42]),
                "chunkBytes": 4,
                "nowMs": 1003
            }),
        )?;
        assert_eq!(dup_stored["received"], 6);
        assert!(dup_stored.get("path").is_none());

        // Last chunk (offset 4) completes and finalizes; weak handle drops completely.
        let finished = run_dispatch(
            &mut uploads,
            root,
            "host.upload.append",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "uploadId": upload_id,
                "offset": 4,
                "dataBase64": STANDARD.encode([4u8, 5, 6, 7]),
                "chunkBytes": 4,
                "nowMs": 1004
            }),
        )?;
        assert_eq!(finished["received"], 10);
        let final_path = finished["path"].as_str().ok_or("missing path")?;
        assert!(
            weak_file.upgrade().is_none(),
            "single File handle must close on finalize"
        );
        assert_eq!(fs::read(final_path)?, vec![0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        Ok(())
    }

    #[test]
    fn cancel_while_writing_counts_against_cap_closes_handle_and_cleans_part()
    -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let attachments = root.join("attachments");
        let attachments_str = attachments.to_string_lossy().to_string();
        let scope = uuid::Uuid::new_v4().to_string();
        let mut uploads = Uploads::default();

        let gate_state = Arc::new((Mutex::new((false, false)), Condvar::new()));
        let gate_for_hook = Arc::clone(&gate_state);
        {
            let mut state = lock(&uploads.shared.state);
            state.write_hook = Some(Arc::new(move |_id, _offset| {
                let (mtx, cv) = &*gate_for_hook;
                let mut guard = mtx.lock().unwrap_or_else(|e| e.into_inner());
                guard.0 = true;
                cv.notify_all();
                while !guard.1 {
                    guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
                Ok(())
            }));
        }

        let created = run_dispatch(
            &mut uploads,
            root,
            "host.upload.create",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "threadId": "thread-cancel",
                "name": "cancel.bin",
                "size": 8,
                "maxBytes": 64,
                "chunkBytes": 4,
                "nowMs": 1000
            }),
        )?;
        let upload_id = created["uploadId"]
            .as_str()
            .ok_or("missing uploadId")?
            .to_owned();
        let part_path = attachments
            .join(thread_dir_name("thread-cancel"))
            .join(format!(".upload-{upload_id}.part"));

        let weak_file = {
            let state = lock(&uploads.shared.state);
            let session = state
                .sessions
                .get(&(scope.clone(), upload_id.clone()))
                .ok_or("missing session")?;
            Arc::downgrade(session.file.as_ref().ok_or("missing file")?)
        };

        let append_reply = uploads
            .dispatch(
                root,
                "host.upload.append",
                &json!({
                    "scopeKey": scope,
                    "attachmentsDir": attachments_str,
                    "uploadId": upload_id,
                    "offset": 0,
                    "dataBase64": STANDARD.encode([1u8, 2, 3, 4]),
                    "chunkBytes": 4,
                    "nowMs": 1001
                }),
            )
            .map_err(io::Error::other)?;
        let writer = std::thread::spawn(move || read_reply(append_reply));

        {
            let (mtx, cv) = &*gate_state;
            let mut guard = mtx.lock().unwrap_or_else(|e| e.into_inner());
            while !guard.0 {
                guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
            }
        }

        let cancelled = run_dispatch(
            &mut uploads,
            root,
            "host.upload.cancel",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "uploadId": upload_id
            }),
        )?;
        assert_eq!(cancelled["cancelled"], true);
        assert_eq!(cancelled["retiring"], true);
        assert!(part_path.exists());

        // Subsequent append & cancel return 404 immediately, while retiring counts against MAX_ACTIVE_UPLOADS.
        let after = run_dispatch(
            &mut uploads,
            root,
            "host.upload.append",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "uploadId": upload_id,
                "offset": 4,
                "dataBase64": STANDARD.encode([5u8, 6, 7, 8]),
                "chunkBytes": 4,
                "nowMs": 1002
            }),
        )?;
        assert_eq!(after["error"]["status"], 404);

        for idx in 0..(MAX_ACTIVE_UPLOADS - 1) {
            let extra = run_dispatch(
                &mut uploads,
                root,
                "host.upload.create",
                json!({
                    "scopeKey": scope,
                    "attachmentsDir": attachments_str,
                    "threadId": "thread-cancel",
                    "name": format!("f-{idx}.bin"),
                    "size": 4,
                    "maxBytes": 64,
                    "chunkBytes": 4,
                    "nowMs": 1003
                }),
            )?;
            assert!(extra["uploadId"].as_str().is_some());
        }
        let overflow = run_dispatch(
            &mut uploads,
            root,
            "host.upload.create",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "threadId": "thread-cancel",
                "name": "overflow.bin",
                "size": 4,
                "maxBytes": 64,
                "chunkBytes": 4,
                "nowMs": 1004
            }),
        )?;
        assert_eq!(overflow["error"]["status"], 429);
        assert_eq!(overflow["error"]["code"], "attachment_upload_limit");

        // Release in-flight write: writer receives 404, File handle drops, and .part is removed.
        {
            let (mtx, cv) = &*gate_state;
            let mut guard = mtx.lock().unwrap_or_else(|e| e.into_inner());
            guard.1 = true;
            cv.notify_all();
        }
        let in_flight_res = writer
            .join()
            .map_err(|_| io::Error::other("join writer"))?
            .map_err(io::Error::other)?;
        assert_eq!(in_flight_res["error"]["status"], 404);
        assert!(
            weak_file.upgrade().is_none(),
            "File handle must drop once retiring write ends"
        );
        assert!(!part_path.exists());

        // Slot freed so creating another upload now succeeds.
        let freed = run_dispatch(
            &mut uploads,
            root,
            "host.upload.create",
            json!({
                "scopeKey": scope,
                "attachmentsDir": attachments_str,
                "threadId": "thread-cancel",
                "name": "freed.bin",
                "size": 4,
                "maxBytes": 64,
                "chunkBytes": 4,
                "nowMs": 1005
            }),
        )?;
        assert!(freed["uploadId"].as_str().is_some());
        Ok(())
    }
}
