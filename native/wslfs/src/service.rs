//! Filesystem verb implementations. Every operation resolves through
//! poracode-paths inside the distro namespace; no operation ever validates
//! by canonicalize-and-prefix.

use std::io::{Read as _, Write as _};
use std::path::Path;
use std::time::UNIX_EPOCH;

use poracode_paths::{ContainedRoot, ContainmentError, LinkPolicy, Refusal};
use serde_json::{Value, json};

use crate::protocol::FsRequest;

pub struct WslfsService;

#[derive(Debug)]
pub struct VerbError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

impl VerbError {
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }
}

fn errno_of(err: &ContainmentError) -> Option<i32> {
    match err {
        ContainmentError::Io(io) => io.raw_os_error(),
        ContainmentError::Refused(_) => None,
    }
}

fn map_error(err: ContainmentError) -> VerbError {
    match &err {
        ContainmentError::Refused(refusal) => match refusal {
            Refusal::EscapesRoot | Refusal::NotRelative => {
                VerbError::new(403, "ESCAPE", err.to_string())
            }
            Refusal::ReparsePoint | Refusal::DepthLimit => {
                VerbError::new(403, "ELOOP", err.to_string())
            }
            Refusal::WrongKind => VerbError::new(400, "EKIND", err.to_string()),
            _ => VerbError::new(400, "EINVAL", err.to_string()),
        },
        ContainmentError::Io(io) => match io.raw_os_error() {
            Some(2) => VerbError::new(404, "ENOENT", err.to_string()),
            Some(17) => VerbError::new(409, "EEXIST", err.to_string()),
            Some(20) => VerbError::new(400, "ENOTDIR", err.to_string()),
            Some(21) => VerbError::new(400, "EISDIR", err.to_string()),
            Some(39) => VerbError::new(409, "ENOTEMPTY", err.to_string()),
            Some(40) => VerbError::new(403, "ELOOP", err.to_string()),
            _ => VerbError::new(500, "EIO", err.to_string()),
        },
    }
}

fn open_root(req: &FsRequest) -> Result<ContainedRoot, VerbError> {
    let root = req
        .project_root
        .as_deref()
        .ok_or_else(|| VerbError::new(400, "EINVAL", "missing projectRoot"))?;
    if !root.starts_with('/') {
        return Err(VerbError::new(
            400,
            "EINVAL",
            "projectRoot must be absolute",
        ));
    }
    ContainedRoot::open(Path::new(root))
        .map_err(|e| VerbError::new(400, "EINVAL", format!("cannot open project root: {e}")))
}

fn rel(req: &FsRequest) -> Result<&Path, VerbError> {
    let path = req
        .path
        .as_deref()
        .ok_or_else(|| VerbError::new(400, "EINVAL", "missing path"))?;
    Ok(Path::new(path))
}

fn mtime_ms(metadata: &std::fs::Metadata) -> f64 {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1e6)
        .unwrap_or(0.0)
}

fn decode_content(req: &FsRequest) -> Result<Vec<u8>, VerbError> {
    use base64::Engine as _;
    let b64 = req
        .content_base64
        .as_deref()
        .ok_or_else(|| VerbError::new(400, "EINVAL", "missing contentBase64"))?;
    base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| VerbError::new(400, "EINVAL", format!("invalid base64: {e}")))
}

fn io_err(e: std::io::Error) -> VerbError {
    map_error(ContainmentError::Io(e))
}

impl WslfsService {
    pub fn new() -> Self {
        Self
    }

    pub fn handle(&self, req: &FsRequest) -> Result<Value, VerbError> {
        match req.kind.as_str() {
            "read" => self.read(req),
            "write" => self.write(req),
            "writeNew" => self.write_new(req),
            "mkdir" => self.mkdir(req),
            "rm" => self.rm(req),
            "rename" | "moveNoReplace" => self.rename(req),
            "find" => find(req),
            "stat" => self.stat(req),
            "readdir" => self.readdir(req),
            "home" => self.home(),
            other => Err(VerbError::new(
                400,
                "EUNIMPLEMENTED",
                format!("unsupported verb: {other}"),
            )),
        }
    }

    fn home(&self) -> Result<Value, VerbError> {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
        Ok(json!({ "home": home }))
    }

    fn read(&self, req: &FsRequest) -> Result<Value, VerbError> {
        let root = open_root(req)?;
        let file = root
            .open_file_follow_contained(rel(req)?)
            .map_err(map_error)?;
        let metadata = file.metadata().map_err(io_err)?;
        let size = metadata.len();
        if let Some(max) = req.max_bytes
            && size > max
        {
            return Ok(json!({ "tooLarge": true, "size": size,"mtimeMs":mtime_ms(&metadata) }));
        }
        let mut buf = Vec::new();
        if let Some(max) = req.max_bytes {
            file.take(max.saturating_add(1))
                .read_to_end(&mut buf)
                .map_err(io_err)?;
            if buf.len() as u64 > max {
                return Ok(
                    json!({ "tooLarge": true, "size": buf.len(),"mtimeMs":mtime_ms(&metadata) }),
                );
            }
        } else {
            let mut file = file;
            file.read_to_end(&mut buf).map_err(io_err)?;
        }
        use base64::Engine as _;
        Ok(json!({
            "contentBase64": base64::engine::general_purpose::STANDARD.encode(&buf),
            "size": buf.len(),
            "mtimeMs": mtime_ms(&metadata),
        }))
    }

    fn write(&self, req: &FsRequest) -> Result<Value, VerbError> {
        let root = open_root(req)?;
        let content = decode_content(req)?;
        let mut file = root.open_file_write(rel(req)?).map_err(|err| match err {
            ContainmentError::Refused(Refusal::ReparsePoint) => {
                VerbError::new(403, "ESCAPE", "write follows a symbolic link")
            }
            other => map_error(other),
        })?;
        let before = file.metadata().map_err(io_err)?;
        if before.is_dir() {
            return Err(VerbError::new(400, "EISDIR", "target is a directory"));
        }
        if let Some(expected) = req.expected_mtime_ms {
            let actual = mtime_ms(&before);
            if (actual - expected).abs() > 1.0 {
                return Err(VerbError::new(
                    409,
                    "EMTIME",
                    format!("mtime mismatch: expected {expected}, actual {actual}"),
                ));
            }
        }
        file.write_all(&content).map_err(io_err)?;
        file.set_len(content.len() as u64).map_err(io_err)?;
        let after = file.metadata().map_err(io_err)?;
        Ok(json!({ "mtimeMs": mtime_ms(&after), "size": after.len() }))
    }

    fn write_new(&self, req: &FsRequest) -> Result<Value, VerbError> {
        let root = open_root(req)?;
        let content = decode_content(req)?;
        let mut file = root.create_file_new(rel(req)?).map_err(map_error)?;
        file.write_all(&content).map_err(io_err)?;
        let after = file.metadata().map_err(io_err)?;
        Ok(json!({ "mtimeMs": mtime_ms(&after), "size": after.len() }))
    }

    fn mkdir(&self, req: &FsRequest) -> Result<Value, VerbError> {
        let root = open_root(req)?;
        root.create_dir(rel(req)?, req.recursive.unwrap_or(false))
            .map_err(map_error)?;
        Ok(json!({}))
    }

    fn rm(&self, req: &FsRequest) -> Result<Value, VerbError> {
        let root = open_root(req)?;
        let path = rel(req)?;
        if path.as_os_str().is_empty() {
            return Err(VerbError::new(
                400,
                "EINVAL",
                "refusing to remove the project root",
            ));
        }
        let force = req.force.unwrap_or(false);
        let recursive = req.recursive.unwrap_or(false);
        // Classify the target: a directory opens as a directory; anything
        // else removable is unlinked. Probes go through the reject walk, so
        // a link at the target fails both probes and surfaces its refusal.
        match root.open_dir(path, LinkPolicy::Reject) {
            Ok(_) => {
                if recursive {
                    root.remove_dir_all(path).map_err(map_error)?;
                } else {
                    root.remove_dir(path).map_err(map_error)?;
                }
            }
            Err(_) => match root.remove_file(path) {
                Ok(()) => {}
                Err(file_err) => {
                    if force && errno_of(&file_err) == Some(2) {
                        return Ok(json!({}));
                    }
                    return Err(map_error(file_err));
                }
            },
        }
        Ok(json!({}))
    }

    fn rename(&self, req: &FsRequest) -> Result<Value, VerbError> {
        let root = open_root(req)?;
        let from = req
            .from
            .as_deref()
            .ok_or_else(|| VerbError::new(400, "EINVAL", "missing from"))?;
        let to = req
            .to
            .as_deref()
            .ok_or_else(|| VerbError::new(400, "EINVAL", "missing to"))?;
        if from.is_empty() || to.is_empty() {
            return Err(VerbError::new(
                400,
                "EINVAL",
                "rename endpoints cannot be the root",
            ));
        }
        if req.kind == "moveNoReplace" {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            root.move_no_replace(Path::new(from), Path::new(to))
                .map_err(map_error)?;
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            return Err(VerbError::new(
                400,
                "ENOTSUP",
                "exclusive move requires Linux or macOS",
            ));
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            return Ok(json!({}));
        }
        root.rename(Path::new(from), Path::new(to))
            .map_err(map_error)?;
        Ok(json!({}))
    }

    fn stat(&self, req: &FsRequest) -> Result<Value, VerbError> {
        let root = open_root(req)?;
        let path = rel(req)?;
        if path.as_os_str().is_empty() {
            let md = root
                .root_dir()
                .map_err(map_error)?
                .metadata()
                .map_err(io_err)?;
            return Ok(stat_value(&md, false));
        }
        if req.follow.unwrap_or(true) {
            // Follow contained links: file first, then directory.
            if let Ok(file) = root.open_file_follow_contained(path) {
                let md = file.metadata().map_err(io_err)?;
                return Ok(stat_value(&md, false));
            }
            match root.open_dir(path, LinkPolicy::FollowContained) {
                Ok(dir) => {
                    let md = dir.metadata().map_err(io_err)?;
                    return Ok(stat_value(&md, false));
                }
                Err(err) => {
                    if errno_of(&err) == Some(2) {
                        return Ok(json!({ "exists": false,"code":"ENOENT" }));
                    }
                    if matches!(err, ContainmentError::Refused(Refusal::EscapesRoot)) {
                        return Ok(json!({ "exists": false, "code": "ESCAPE" }));
                    }
                    return Err(map_error(err));
                }
            }
        }
        match root.stat_no_follow(path) {
            Ok(md) => Ok(stat_value(&md, md.file_type().is_symlink())),
            Err(err) => {
                if errno_of(&err) == Some(2) {
                    return Ok(json!({ "exists": false,"code":"ENOENT" }));
                }
                Err(map_error(err))
            }
        }
    }

    fn readdir(&self, req: &FsRequest) -> Result<Value, VerbError> {
        let root = open_root(req)?;
        let path = rel(req)?;
        let dir = if path.as_os_str().is_empty() {
            root.root_dir().map_err(map_error)?
        } else {
            root.open_dir(path, LinkPolicy::FollowContained)
                .map_err(map_error)?
        };
        let include_children = req.include_child_count.unwrap_or(false);
        let mut entries = Vec::new();
        for entry in dir.entries().map_err(io_err)? {
            if entry.name == ".git" {
                continue;
            }
            let kind = match entry.kind {
                poracode_paths::EntryKind::Directory => "directory",
                poracode_paths::EntryKind::File => "file",
                poracode_paths::EntryKind::Symlink => "symlink",
                poracode_paths::EntryKind::Other => "other",
            };
            let mut item = json!({ "name": entry.name, "type": kind });
            // Symlink hints mirror the bridge: the target kind is reported
            // only when the link resolves inside the root — escaping links
            // are listed as links and never traversed.
            let mut resolved_dir = entry.kind == poracode_paths::EntryKind::Directory;
            if entry.kind == poracode_paths::EntryKind::Symlink {
                match dir.open_child_dir(&entry.name, LinkPolicy::FollowContained) {
                    Ok(_) => {
                        item["isDirectoryLink"] = json!(true);
                        resolved_dir = true;
                    }
                    Err(_) => {
                        item["isDirectoryLink"] = json!(false);
                    }
                }
            }
            if include_children && resolved_dir {
                let has = dir
                    .open_child_dir(&entry.name, LinkPolicy::FollowContained)
                    .and_then(|child| child.entries().map_err(ContainmentError::Io))
                    .map(|children| children.iter().any(|c| c.name != ".git"))
                    .unwrap_or(false);
                item["hasChildren"] = json!(has);
            }
            entries.push(item);
        }
        Ok(json!({ "entries": entries }))
    }
}

/// Stop ordinary walks at the entry limit. For newest-first scans only
/// keep the best K matches; ignore symlink children in either mode.
fn find(req: &FsRequest) -> Result<Value, VerbError> {
    use poracode_paths::EntryKind;
    use std::cmp::Reverse;
    use std::collections::{BinaryHeap, HashSet};

    const CAP: usize = 50_000;
    let root = open_root(req)?;
    let base = rel(req)?;
    let limit = req.max_entries.filter(|k| *k > 0).unwrap_or(CAP).min(CAP);
    let newest = req.newest_first.unwrap_or(false);
    let ignore: HashSet<&str> = req.ignore.iter().map(String::as_str).collect();
    let exact = req.file_name.as_deref().filter(|s| !s.is_empty());
    let mut retained = BinaryHeap::new();
    let mut entries = Vec::new();
    let mut matched = 0;
    let mut pending = vec![String::new()];
    while let Some(prefix) = pending.pop() {
        let path = base.join(&prefix);
        let dir = if path.as_os_str().is_empty() {
            root.root_dir()
        } else {
            root.open_dir(&path, LinkPolicy::FollowContained)
        };
        let dir = match dir {
            Ok(dir) => dir,
            Err(e @ ContainmentError::Refused(Refusal::EscapesRoot | Refusal::NotRelative))
                if prefix.is_empty() =>
            {
                return Err(map_error(e));
            }
            Err(_) => continue,
        };
        let Ok(mut items) = dir.entries() else {
            continue;
        };
        items.sort_unstable_by(|a, b| a.name.cmp(&b.name));
        for item in items {
            if ignore.contains(item.name.as_str()) {
                continue;
            }
            let rel = if prefix.is_empty() {
                item.name.clone()
            } else {
                format!("{prefix}/{}", item.name)
            };
            match item.kind {
                EntryKind::Directory => {
                    pending.push(rel.clone());
                    if newest {
                        continue;
                    }
                    entries.push(json!({"path":rel,"name":item.name,"type":"directory"}));
                }
                EntryKind::File if exact.is_none_or(|name| name == item.name) => {
                    if newest {
                        let Ok(file) = root.open_file_follow_contained(&base.join(&rel)) else {
                            continue;
                        };
                        let Ok(time) = file.metadata().and_then(|m| m.modified()) else {
                            continue;
                        };
                        matched += 1;
                        retained.push(Reverse((time, rel, item.name)));
                        if retained.len() > limit {
                            retained.pop();
                        }
                    } else {
                        entries.push(json!({"path":rel,"name":item.name,"type":"file"}));
                    }
                }
                _ => continue,
            }
            if entries.len() == limit {
                return Ok(json!({"entries":entries,"truncated":true}));
            }
        }
    }
    for Reverse((time, path, name)) in retained.into_sorted_vec() {
        let mtime = time
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs_f64()
            * 1000.;
        entries.push(json!({"path":path,"name":name,"type":"file","mtimeMs":mtime}));
    }
    Ok(json!({"entries":entries,"truncated":matched>limit}))
}

fn stat_value(md: &std::fs::Metadata, symlinked: bool) -> Value {
    let kind = if md.is_dir() {
        "directory"
    } else if md.file_type().is_symlink() {
        "symlink"
    } else if md.is_file() {
        "file"
    } else {
        "other"
    };
    json!({
        "exists": true,
        "kind": kind,
        "isSymlink": symlinked,
        "size": md.len(),
        "mtimeMs": mtime_ms(md),
    })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(1);

    fn temp_root(label: &str) -> std::path::PathBuf {
        let id = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "poracode-wslfs-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp root");
        dir
    }

    fn base_req(kind: &str, root: &Path, path: &str) -> FsRequest {
        FsRequest {
            protocol_version: crate::protocol::WSLFS_PROTOCOL_VERSION,
            id: 1,
            kind: kind.to_string(),
            project_root: Some(root.to_string_lossy().into_owned()),
            path: Some(path.to_string()),
            from: None,
            to: None,
            content_base64: None,
            expected_mtime_ms: None,
            max_bytes: None,
            recursive: None,
            force: None,
            follow: None,
            include_child_count: None,
            newest_first: None,
            max_entries: None,
            file_name: None,
            ignore: Vec::new(),
        }
    }

    #[test]
    fn map_error_distinguishes_enotempty_from_eloop() {
        let enotempty = map_error(ContainmentError::Io(std::io::Error::from_raw_os_error(39)));
        assert_eq!(enotempty.status, 409);
        assert_eq!(enotempty.code, "ENOTEMPTY");

        let eloop = map_error(ContainmentError::Io(std::io::Error::from_raw_os_error(40)));
        assert_eq!(eloop.status, 403);
        assert_eq!(eloop.code, "ELOOP");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_nul_byte_in_a_path_cannot_remove_the_project() {
        let root = temp_root("nul");
        std::fs::write(root.join("kept.txt"), "kept").expect("write a file");
        let service = WslfsService::new();
        for path in ["\0", "x\0"] {
            let mut request = base_req("rm", &root, path);
            request.recursive = Some(true);
            request.force = Some(true);
            let error = service.handle(&request).expect_err("a NUL byte is no name");
            assert_eq!((error.status, error.code), (400, "EINVAL"));
            assert!(root.join("kept.txt").is_file(), "the project was removed");
        }
        std::fs::remove_dir_all(&root).expect("remove temp root");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn exclusive_directory_move_and_bounded_scan() -> Result<(), String> {
        let root = temp_root("find");
        let service = WslfsService::new();
        let run = || -> Result<(), String> {
            for name in ["old", "new", "ignored"] {
                std::fs::create_dir(root.join(name)).map_err(|e| e.to_string())?;
                std::fs::write(root.join(name).join("session"), "log")
                    .map_err(|e| e.to_string())?;
            }
            let mut req = base_req("find", &root, "");
            req.max_entries = Some(1);
            req.newest_first = Some(true);
            req.ignore = vec!["ignored".to_owned()];
            req.file_name = Some("session".to_owned());
            let found = service.handle(&req).map_err(|e| e.message)?;
            assert_eq!(found["truncated"], true);
            assert_eq!(found["entries"].as_array().map(Vec::len), Some(1));
            let mut operation = base_req("moveNoReplace", &root, "");
            operation.from = Some("old".to_owned());
            operation.to = Some("new".to_owned());
            assert_eq!(
                service.handle(&operation).err().map(|e| e.code),
                Some("EEXIST")
            );
            operation.to = Some("saved".to_owned());
            service.handle(&operation).map_err(|e| e.message)?;
            assert!(root.join("saved/session").is_file() && !root.join("old").exists());
            Ok(())
        };
        let result = run();
        let _ = std::fs::remove_dir_all(&root);
        result
    }

    #[test]
    fn read_enforces_max_bytes_limit() {
        let root = temp_root("max-bytes");
        let payload = b"0123456789abcdef0123456789abcdef";
        std::fs::write(root.join("sample.bin"), payload).expect("write fixture");

        let service = WslfsService::new();

        let mut too_large_req = base_req("read", &root, "sample.bin");
        too_large_req.max_bytes = Some(16);
        let too_large = service.handle(&too_large_req).expect("read tooLarge");
        assert_eq!(too_large["tooLarge"], json!(true));
        assert_eq!(too_large["size"], json!(payload.len() as u64));
        assert!(too_large.get("contentBase64").is_none());

        let mut exact_req = base_req("read", &root, "sample.bin");
        exact_req.max_bytes = Some(payload.len() as u64);
        let exact = service.handle(&exact_req).expect("read exact");
        assert!(exact.get("tooLarge").is_none());
        assert_eq!(exact["size"], json!(payload.len() as u64));
        let b64 = exact["contentBase64"].as_str().expect("contentBase64");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .expect("decode base64");
        assert_eq!(decoded.as_slice(), payload);

        let _ = std::fs::remove_dir_all(&root);
    }
}
