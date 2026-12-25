//! Reading and editing project files.

use super::*;

pub(crate) fn is_media_or_pdf_path(path: &str) -> bool {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    matches!(
        ext.as_deref(),
        Some(
            "pdf"
                | "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "bmp"
                | "ico"
                | "avif"
                | "mp3"
                | "wav"
                | "m4a"
                | "ogg"
                | "oga"
                | "flac"
                | "aac"
                | "opus"
                | "mp4"
                | "webm"
                | "mov"
                | "ogv"
                | "mkv"
        )
    )
}

/// A missing entry, by its project-relative path. Clients recognize `ENOENT`.
fn not_found(rel: &str) -> String {
    format!("ENOENT: No such file or directory: {rel}")
}

/// A project folder that is itself gone is another failure, not a missing entry.
fn missing_entry(error: ResolveError, location: &ProjectLocation, rel: &str) -> String {
    match error {
        ResolveError::Missing(_) if Path::new(&location.fs_path()).is_dir() => not_found(rel),
        other => other.into(),
    }
}

pub(super) fn metadata_mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub(super) fn build_editor_write_bytes(
    existing: &[u8],
    next_content: &str,
) -> Result<Vec<u8>, String> {
    let has_bom = existing.starts_with(UTF8_BOM);
    let content_bytes = if has_bom {
        &existing[UTF8_BOM.len()..]
    } else {
        existing
    };
    let existing_text = std::str::from_utf8(content_bytes)
        .map_err(|_| "This file uses an unsupported encoding.".to_owned())?;
    let use_crlf = existing_text.contains("\r\n");
    let lf = next_content.replace("\r\n", "\n").replace('\r', "\n");
    let formatted = if use_crlf {
        lf.replace('\n', "\r\n")
    } else {
        lf
    };
    let mut out = Vec::with_capacity(formatted.len() + if has_bom { UTF8_BOM.len() } else { 0 });
    if has_bom {
        out.extend_from_slice(UTF8_BOM);
    }
    out.extend_from_slice(formatted.as_bytes());
    Ok(out)
}

pub(super) fn read_text_file_payload(
    full_path: &Path,
    display_path: Option<&str>,
    include_line_ending: bool,
) -> Result<Value, String> {
    let meta = fs::metadata(full_path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            "ENOENT".to_owned()
        } else {
            format!("Failed to stat {}: {err}", full_path.display())
        }
    })?;
    if !meta.is_file() {
        return Err("Only files can be opened in the editor.".to_owned());
    }
    let modified_at_ms = metadata_mtime_ms(&meta);
    let size_bytes = meta.len();

    if let Some(dp) = display_path
        && is_media_or_pdf_path(dp)
    {
        return Ok(json!({
            "path": dp,
            "status": "binary",
            "modifiedAtMs": modified_at_ms,
            "sizeBytes": size_bytes,
        }));
    }

    if size_bytes > MAX_EDITABLE_FILE_SIZE as u64 {
        let mut obj = Map::new();
        if let Some(dp) = display_path {
            obj.insert("path".to_owned(), json!(dp));
        }
        obj.insert("status".to_owned(), json!("too_large"));
        obj.insert("modifiedAtMs".to_owned(), json!(modified_at_ms));
        obj.insert("sizeBytes".to_owned(), json!(size_bytes));
        return Ok(Value::Object(obj));
    }

    let bytes = fs::read(full_path)
        .map_err(|err| format!("Failed to read {}: {err}", full_path.display()))?;
    if bytes.contains(&0) {
        let mut obj = Map::new();
        if let Some(dp) = display_path {
            obj.insert("path".to_owned(), json!(dp));
        }
        obj.insert("status".to_owned(), json!("binary"));
        obj.insert("modifiedAtMs".to_owned(), json!(modified_at_ms));
        obj.insert("sizeBytes".to_owned(), json!(bytes.len()));
        return Ok(Value::Object(obj));
    }

    let has_bom = bytes.starts_with(UTF8_BOM);
    let content_bytes = if has_bom {
        &bytes[UTF8_BOM.len()..]
    } else {
        &bytes
    };
    let Ok(content) = std::str::from_utf8(content_bytes) else {
        let mut obj = Map::new();
        if let Some(dp) = display_path {
            obj.insert("path".to_owned(), json!(dp));
        }
        obj.insert("status".to_owned(), json!("unsupported"));
        obj.insert("modifiedAtMs".to_owned(), json!(modified_at_ms));
        return Ok(Value::Object(obj));
    };

    let mut obj = Map::new();
    if let Some(dp) = display_path {
        obj.insert("path".to_owned(), json!(dp));
    }
    obj.insert("status".to_owned(), json!("ready"));
    obj.insert("modifiedAtMs".to_owned(), json!(modified_at_ms));
    obj.insert("content".to_owned(), json!(content));
    if include_line_ending {
        let line_ending = if content.contains("\r\n") {
            "crlf"
        } else {
            "lf"
        };
        obj.insert("lineEnding".to_owned(), json!(line_ending));
        obj.insert("hasBom".to_owned(), json!(has_bom));
    }
    Ok(Value::Object(obj))
}

pub(super) fn editor_file_lock(identity: (u64, u64)) -> Arc<Mutex<()>> {
    // All project and external editors in this host share the same write queue.
    static LOCKS: std::sync::LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
        std::sync::LazyLock::new(Mutex::default);
    acquire_keyed_lock(&LOCKS, format!("{}:{}", identity.0, identity.1))
}

impl GitWorkspaceService {
    pub(super) fn write_editor_file_native(
        &self,
        full_path: &Path,
        content: &str,
        base_modified_at_ms: f64,
        invalidate_loc: Option<&ProjectLocation>,
    ) -> Result<Value, String> {
        use crate::managed_listener::file_media::identity;

        let stat_error = |err| format!("Failed to stat {}: {err}", full_path.display());
        let write_error = |err| format!("Failed to write {}: {err}", full_path.display());
        if !fs::metadata(full_path).map_err(stat_error)?.is_file() {
            return Err("Only files can be saved from the editor.".to_owned());
        }
        let original = fs::File::open(full_path).map_err(stat_error)?;
        let expected =
            identity(&original, &original.metadata().map_err(stat_error)?).map_err(stat_error)?;
        let lock = editor_file_lock(expected);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        {
            let mut file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(full_path)
                .map_err(write_error)?;
            let meta = file.metadata().map_err(stat_error)?;
            if !meta.is_file() || identity(&file, &meta).map_err(stat_error)? != expected {
                return Err(FILE_SAVE_CONFLICT_MESSAGE.to_owned());
            }
            drop(original);
            let current_mtime = metadata_mtime_ms(&meta);
            if (current_mtime - base_modified_at_ms).abs() > 1.0 {
                return Err(FILE_SAVE_CONFLICT_MESSAGE.to_owned());
            }
            if meta.len() > MAX_EDITABLE_FILE_SIZE as u64 {
                return Err("This file is too large to save from the editor.".to_owned());
            }
            let mut existing = Vec::with_capacity(meta.len() as usize);
            (&mut file)
                .take(MAX_EDITABLE_FILE_SIZE as u64 + 1)
                .read_to_end(&mut existing)
                .map_err(|err| format!("Failed to read {}: {err}", full_path.display()))?;
            if existing.len() > MAX_EDITABLE_FILE_SIZE {
                return Err("This file is too large to save from the editor.".to_owned());
            }
            if existing.contains(&0) {
                return Err("Binary files cannot be saved from the editor.".to_owned());
            }
            let next_bytes = build_editor_write_bytes(&existing, content)?;
            file.rewind().map_err(write_error)?;
            file.write_all(&next_bytes).map_err(write_error)?;
            file.set_len(next_bytes.len() as u64).map_err(write_error)?;
        }
        if let Some(loc) = invalidate_loc {
            self.invalidate_caches_for_location(loc);
        }
        let after_meta = fs::metadata(full_path).map_err(stat_error)?;
        Ok(json!({ "modifiedAtMs": metadata_mtime_ms(&after_meta) }))
    }

    pub(super) fn handle_list_project_tree(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_dir = payload
            .get("directoryPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let directory_path = normalize_project_relative_path(raw_dir)?;

        if !location.is_wsl()
            && let Some(resp) = self.helper.query(
                &self.base_dir,
                json!({
                    "kind": "listTree",
                    "rootPath": location.fs_path(),
                    "directoryPath": directory_path,
                    "timeoutMs": GIT_DEFAULT_TIMEOUT.as_millis() as u64,
                }),
            )
            && let Some(entries_val) = resp.get("treeEntries")
            && let Ok(mut entries) =
                serde_json::from_value::<Vec<ProjectTreeEntry>>(entries_val.clone())
        {
            sort_project_tree_entries(&mut entries);
            return Ok(json!({
                "directoryPath": directory_path,
                "entries": entries,
            }));
        }

        let (canonical_root, target_dir, dirents, links) = if location.is_wsl() {
            let listed = self
                .list_distro_directory(&location, &directory_path)
                .map_err(|error| missing_entry(error, &location, &directory_path))?;
            // Links come from the distribution, so no root is compared here.
            (None, listed.path, listed.entries, listed.links)
        } else {
            let root_path = PathBuf::from(location.fs_path());
            let canonical_root = fs::canonicalize(&root_path)
                .map_err(|err| format!("Failed to resolve project root: {err}"))?;
            let (_, target_dir) = self
                .resolve_project_entry(&location, &directory_path)
                .map_err(|error| missing_entry(error, &location, &directory_path))?;
            let dirents = fs::read_dir(&target_dir)
                .and_then(Iterator::collect::<std::io::Result<Vec<_>>>)
                .map_err(|err| {
                    format!("Failed to read directory {}: {err}", target_dir.display())
                })?;
            (Some(canonical_root), target_dir, dirents, HashMap::new())
        };

        let mut entries = Vec::new();
        for dirent in dirents {
            let name = dirent.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                continue;
            }
            let child_path = target_dir.join(dirent.file_name());
            // The folder to look into, when this entry is one.
            let directory = match links.get(&name) {
                Some(real) => real.clone(),
                None => fs::symlink_metadata(&child_path)
                    .ok()
                    .filter(|meta| match &canonical_root {
                        Some(root) if meta.file_type().is_symlink() => {
                            fs::canonicalize(&child_path)
                                .ok()
                                .is_some_and(|canon| canon.starts_with(root) && canon.is_dir())
                        }
                        Some(_) => meta.is_dir(),
                        // A link the distribution did not confirm stays a file.
                        None => meta.is_dir() && !self.distro.is_link(&child_path, meta),
                    })
                    .map(|_| child_path.clone()),
            };
            let rel_path = if directory_path.is_empty() {
                name.clone()
            } else {
                format!("{directory_path}/{name}")
            };
            if let Some(directory) = directory {
                let has_children = fs::read_dir(&directory).ok().is_some_and(|rd| {
                    rd.filter_map(Result::ok)
                        .any(|c| c.file_name().to_string_lossy() != ".git")
                });
                entries.push(ProjectTreeEntry {
                    path: rel_path,
                    name,
                    entry_type: "directory".to_owned(),
                    has_children: Some(has_children),
                });
            } else {
                entries.push(ProjectTreeEntry {
                    path: rel_path,
                    name,
                    entry_type: "file".to_owned(),
                    has_children: None,
                });
            }
        }

        sort_project_tree_entries(&mut entries);
        Ok(json!({
            "directoryPath": directory_path,
            "entries": entries,
        }))
    }

    pub(super) fn handle_browse_host_directory(&self, payload: &Value) -> Result<Value, String> {
        let home = home_directory();
        let home_str = home.to_string_lossy().into_owned();
        let requested = payload
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let target = if requested == "::drives::" {
            "::drives::".to_owned()
        } else if requested.is_empty() {
            home_str.clone()
        } else {
            let p = Path::new(requested);
            if !p.is_absolute() {
                return Err("Host directory path must be absolute.".to_owned());
            }
            let normalized = lexical_normalize(requested);
            if cfg!(windows) {
                normalized.replace('/', "\\")
            } else {
                normalized
            }
        };

        if target == "::drives::" {
            let entries: Vec<HostDirectoryEntry> = if cfg!(windows) {
                (b'A'..=b'Z')
                    .map(|letter| format!("{}:\\", char::from(letter)))
                    .filter(|root| Path::new(root).is_dir())
                    .map(|root| HostDirectoryEntry {
                        name: root.clone(),
                        path: root,
                        entry_type: "directory".to_owned(),
                    })
                    .collect()
            } else {
                Vec::new()
            };
            return Ok(json!({
                "path": target,
                "parentPath": Value::Null,
                "homePath": home_str,
                "entries": entries,
                "truncated": false,
            }));
        }

        let target_path = Path::new(&target);
        if !target_path.is_dir() {
            return Err(format!("Not a directory: {target}"));
        }

        let mut entries = Vec::new();
        let mut truncated = false;
        for dirent in fs::read_dir(target_path)
            .map_err(|err| format!("Failed to read directory {target}: {err}"))?
        {
            if entries.len() >= MAX_HOST_DIRECTORY_ENTRIES {
                truncated = true;
                break;
            }
            let dirent = dirent.map_err(|err| err.to_string())?;
            let name = dirent.file_name().to_string_lossy().into_owned();
            let entry_path = dirent.path();
            let is_dir = fs::metadata(&entry_path).is_ok_and(|m| m.is_dir());
            entries.push(HostDirectoryEntry {
                name,
                path: entry_path.to_string_lossy().into_owned(),
                entry_type: if is_dir { "directory" } else { "file" }.to_owned(),
            });
        }
        sort_host_directory_entries(&mut entries);

        let parent_path = match target_path.parent() {
            Some(p) if p != target_path => Some(p.to_string_lossy().into_owned()),
            _ => {
                if cfg!(windows) {
                    Some("::drives::".to_owned())
                } else {
                    None
                }
            }
        };

        Ok(json!({
            "path": target,
            "parentPath": parent_path,
            "homePath": home_str,
            "entries": entries,
            "truncated": truncated,
        }))
    }
}

impl GitWorkspaceService {
    pub(super) fn handle_read_project_file(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let rel = normalize_project_relative_path(raw_path)?;
        let (_, full) = self
            .resolve_project_entry(&location, &rel)
            .map_err(|error| missing_entry(error, &location, &rel))?;
        read_text_file_payload(&full, Some(&rel), true)
    }

    pub(super) fn handle_read_absolute_file(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "absolutePath")?;
        let resolved = if location.is_wsl() && raw_path.starts_with('/') {
            self.resolve_absolute(&location, raw_path)
        } else {
            let absolute = location.host_path(raw_path);
            if absolute.is_absolute() {
                Ok(absolute)
            } else {
                self.resolve_project_entry(&location, &normalize_project_relative_path(raw_path)?)
                    .map(|(_, path)| path)
            }
        };
        let full = match resolved {
            Ok(full) => full,
            Err(ResolveError::Missing(_)) => return Ok(json!({ "status": "missing" })),
            Err(err) => return Err(err.into()),
        };
        match read_text_file_payload(&full, None, false) {
            Ok(v) => Ok(v),
            Err(err) if err == "ENOENT" => Ok(json!({ "status": "missing" })),
            Err(err) => Err(err),
        }
    }

    pub(super) fn handle_read_external_file(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "absolutePath")?;
        if !Path::new(raw_path).is_absolute() && !raw_path.starts_with('/') {
            return Err("Path must be absolute.".to_owned());
        }
        let read = match self.resolve_absolute(&location, raw_path) {
            Ok(full) => read_text_file_payload(&full, Some(raw_path), true),
            Err(ResolveError::Missing(_)) => Err("ENOENT".to_owned()),
            Err(err) => Err(err.into()),
        };
        match read {
            Ok(v) => Ok(v),
            Err(err) if err == "ENOENT" => Ok(json!({
                "path": raw_path,
                "status": "missing",
                "modifiedAtMs": 0.0,
            })),
            Err(err) => Err(err),
        }
    }

    pub(super) fn handle_write_project_file(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let content = payload
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| "content is required".to_owned())?;
        let base_modified_at_ms = payload
            .get("baseModifiedAtMs")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .ok_or_else(|| "baseModifiedAtMs is required".to_owned())?;

        let rel = normalize_project_relative_path(raw_path)?;
        let (_, full) = self
            .resolve_project_entry(&location, &rel)
            .map_err(|error| missing_entry(error, &location, &rel))?;
        self.write_editor_file_native(&full, content, base_modified_at_ms, Some(&location))
    }

    pub(super) fn handle_write_external_file(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "absolutePath")?;
        if !Path::new(raw_path).is_absolute() && !raw_path.starts_with('/') {
            return Err("Path must be absolute.".to_owned());
        }
        let content = payload
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| "content is required".to_owned())?;
        let base_modified_at_ms = payload
            .get("baseModifiedAtMs")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .ok_or_else(|| "baseModifiedAtMs is required".to_owned())?;

        self.write_editor_file_native(
            &self.resolve_absolute(&location, raw_path)?,
            content,
            base_modified_at_ms,
            None,
        )
    }

    fn mutation_path(
        &self,
        root: &ContainedRoot,
        rel: &str,
        include_target: bool,
    ) -> Result<PathBuf, String> {
        assert_safe_mutation_path(&root.host, rel, include_target, |path, meta| {
            if root.is_wsl() {
                self.distro.is_link(path, meta)
            } else {
                meta.file_type().is_symlink()
            }
        })
    }

    pub(super) fn handle_create_project_entry(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let entry_type = required_str(payload, "type")?;
        if entry_type != "file" && entry_type != "directory" {
            return Err(format!("Invalid entry type: {entry_type}"));
        }
        let rel = normalize_project_relative_path(raw_path)?;
        if rel.is_empty() {
            return Err("A new entry must have a path.".to_owned());
        }
        let full_path = self.mutation_path(&self.contained_root(&location)?, &rel, false)?;
        if let Some(parent) = full_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to create parent directories: {err}"))?;
        }
        let created = if entry_type == "directory" {
            fs::create_dir(&full_path)
        } else {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&full_path)
                .map(drop)
        };
        created.map_err(|err| {
            if err.kind() == std::io::ErrorKind::AlreadyExists {
                format!("An entry already exists at {rel}.")
            } else {
                format!("Failed to create {entry_type} {rel}: {err}")
            }
        })?;
        self.invalidate_caches_for_location(&location);
        Ok(Value::Null)
    }

    pub(super) fn assert_entry_missing(path: &Path, rel: &str) -> Result<(), String> {
        match fs::symlink_metadata(path) {
            Ok(_) => Err(format!("An entry already exists at {rel}.")),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("Failed to inspect destination {rel}: {err}")),
        }
    }

    pub(super) fn move_entry_no_replace(src: &Path, dst: &Path) -> Result<(), String> {
        Self::assert_entry_missing(dst, &dst.to_string_lossy())?;
        if fs::rename(src, dst).is_ok() {
            return Ok(());
        }
        // The source goes only after everything in it, links included, was copied.
        copy_dir_recursive_no_overwrite(src, dst)?;
        let meta = fs::symlink_metadata(src)
            .map_err(|err| format!("Failed to inspect source {}: {err}", src.display()))?;
        if meta.is_dir() {
            fs::remove_dir_all(src)
                .map_err(|err| format!("Failed to remove source {}: {err}", src.display()))?;
        } else {
            fs::remove_file(src)
                .map_err(|err| format!("Failed to remove source {}: {err}", src.display()))?;
        }
        Ok(())
    }

    pub(super) fn handle_rename_project_entry(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let next_name = validate_entry_name(required_str(payload, "nextName")?)?;
        let rel = normalize_project_relative_path(raw_path)?;
        if rel.is_empty() {
            return Err("The project root cannot be renamed.".to_owned());
        }
        let parent_rel = rel.rsplit_once('/').map_or("", |(p, _)| p);
        let next_rel = if parent_rel.is_empty() {
            next_name
        } else {
            format!("{parent_rel}/{next_name}")
        };
        if next_rel == rel {
            return Ok(Value::Null);
        }

        let root = self.contained_root(&location)?;
        let src_path = self.mutation_path(&root, &rel, true)?;
        let dst_path = self.mutation_path(&root, &next_rel, false)?;
        Self::assert_entry_missing(&dst_path, &next_rel)?;
        if fs::symlink_metadata(&src_path)
            .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
        {
            return Err(not_found(&rel));
        }
        Self::move_entry_no_replace(&src_path, &dst_path)?;
        self.invalidate_caches_for_location(&location);
        Ok(Value::Null)
    }

    pub(super) fn handle_move_project_entry(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let raw_parent = payload
            .get("nextParentPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let rel = normalize_project_relative_path(raw_path)?;
        if rel.is_empty() {
            return Err("The project root cannot be moved.".to_owned());
        }
        let next_parent = normalize_project_relative_path(raw_parent)?;
        let current_name = rel
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Invalid path.".to_owned())?;
        let next_rel = if next_parent.is_empty() {
            current_name.to_owned()
        } else {
            format!("{next_parent}/{current_name}")
        };
        if next_rel == rel {
            return Ok(Value::Null);
        }

        let root = self.contained_root(&location)?;
        let src_path = self.mutation_path(&root, &rel, true)?;
        let dst_path = self.mutation_path(&root, &next_rel, false)?;
        Self::assert_entry_missing(&dst_path, &next_rel)?;

        let meta = fs::metadata(&src_path).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                not_found(&rel)
            } else {
                format!("Failed to inspect {rel}: {err}")
            }
        })?;
        if meta.is_dir() && (next_parent == rel || next_parent.starts_with(&format!("{rel}/"))) {
            return Err("Folders cannot be moved into themselves.".to_owned());
        }

        Self::move_entry_no_replace(&src_path, &dst_path)?;
        self.invalidate_caches_for_location(&location);
        Ok(Value::Null)
    }

    pub(super) fn handle_delete_project_entry(&self, payload: &Value) -> Result<Value, String> {
        let location: ProjectLocation = parse_field(payload, "projectLocation")?;
        let raw_path = required_str(payload, "path")?;
        let rel = normalize_project_relative_path(raw_path)?;
        if rel.is_empty() {
            return Err("The project root cannot be deleted.".to_owned());
        }
        let full_path = self.mutation_path(&self.contained_root(&location)?, &rel, true)?;
        let meta = fs::symlink_metadata(&full_path).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                not_found(&rel)
            } else {
                format!("Failed to inspect {rel}: {err}")
            }
        })?;
        if meta.is_dir() {
            fs::remove_dir_all(&full_path)
                .map_err(|err| format!("Failed to delete directory {rel}: {err}"))?;
        } else {
            fs::remove_file(&full_path)
                .map_err(|err| format!("Failed to delete file {rel}: {err}"))?;
        }
        self.invalidate_caches_for_location(&location);
        Ok(Value::Null)
    }
}
