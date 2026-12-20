//! Native SSH runtime bundle staging, verification and deterministic archive output.

use flate2::{Compression, GzBuilder};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fmt::Write as _,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};
use tar::{Builder, EntryType, Header};
use tempfile::NamedTempFile;

const MAX_MANIFEST_BYTES: u64 = 256 * 1024;
const MAX_HOSTD_BYTES: u64 = 128 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_FILES: usize = 4096;
const MAX_DEPTH: usize = 64;
const MAX_RESOURCE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CODE_FILES: usize = 128;
const MAX_CODE_TOTAL: u64 = 16 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_PREASSEMBLED_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BuildRequest {
    cache_dir: PathBuf,
    package_json: String,
    key: String,
    signature: String,
    manifest_digest: String,
    manifest_files: Vec<String>,
    code_files: Vec<CodeFile>,
    #[serde(default)]
    native_hosts: Vec<CodeFile>,
    resources: Vec<Resource>,
    directories: Vec<Directory>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CodeFile {
    source: PathBuf,
    path: String,
    bytes: u64,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Resource {
    kind: String,
    sha256: String,
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Directory {
    source: Option<PathBuf>,
    destination: String,
    required: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArchiveReadRequest {
    archive_dir: PathBuf,
    source_hash: String,
    version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArchiveManifest {
    format_version: u32,
    archive: String,
    hash: String,
    archive_sha256: String,
    source_hash: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BundleManifest {
    key: String,
    signature: String,
    hash: String,
    archive_sha256: Option<String>,
}

#[derive(Clone)]
struct FileEntry {
    path: String,
    source: PathBuf,
}

#[cfg(test)]
fn sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_bytes(digest.as_ref())
}

fn hex_bytes(bytes: &[u8]) -> String {
    let mut output = String::new();
    for byte in bytes.iter() {
        let _ = write!(output, "{byte:02x}");
    }
    output
}

fn hex_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn valid_relative_path(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 1024
        && !value.contains(['\\', '%', '?', '#', ':', '*', '<', '>', '"', '|'])
        && !value.chars().any(char::is_control)
        && Path::new(value)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        && !value
            .split('/')
            .any(|part| part.eq_ignore_ascii_case("node_modules"))
}

fn utf16_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn walk(root: &Path, dir: &Path, depth: usize, files: &mut Vec<FileEntry>) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err("Runtime resource directory exceeds its inventory boundary.".into());
    }
    let metadata = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("Runtime resource directory cannot follow symbolic links.".into());
    }
    let mut entries = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .map(|entry| entry.map_err(|e| e.to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    entries.sort_by(|a, b| {
        utf16_cmp(
            &a.file_name().to_string_lossy(),
            &b.file_name().to_string_lossy(),
        )
    });
    for entry in entries {
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            return Err("Runtime resource inventory cannot follow symbolic links.".into());
        }
        if meta.is_dir() {
            walk(root, &path, depth + 1, files)?;
        } else if meta.is_file() {
            let relative = path.strip_prefix(root).map_err(|e| e.to_string())?;
            let logical = relative
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/");
            files.push(FileEntry {
                path: logical,
                source: path,
            });
            if files.len() > MAX_FILES {
                return Err("Runtime resource inventory exceeds its file limit.".into());
            }
        } else {
            return Err("Runtime resource is not a regular file.".into());
        }
    }
    Ok(())
}

fn inventory(root: &Path) -> Result<Vec<FileEntry>, String> {
    let mut files = Vec::new();
    walk(root, root, 0, &mut files)?;
    files.sort_by(|a, b| utf16_cmp(&a.path, &b.path));
    Ok(files)
}

fn open_source(path: &Path, limit: u64) -> Result<(File, fs::Metadata), String> {
    let before = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !before.is_file() || before.file_type().is_symlink() {
        return Err("Runtime source is not a regular file.".into());
    }
    if before.len() > limit {
        return Err("Runtime source exceeds its byte limit.".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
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
    let file = options.open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() != before.len() {
        return Err("Runtime source changed while opening.".into());
    }
    Ok((file, meta))
}

pub(super) fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let (file, meta) = open_source(path, limit)?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(meta.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 != meta.len() {
        return Err("Runtime source changed while reading.".into());
    }
    Ok(bytes)
}

struct Source<'a> {
    file: File,
    remaining: u64,
    cancellation: &'a super::Cancellation<'a>,
}

impl Read for Source<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        if self.cancellation.is_cancelled() {
            return Err(io::Error::other("SSH operation was cancelled."));
        }
        let len = buffer.len().min((self.remaining + 1) as usize);
        let count = self.file.read(&mut buffer[..len])?;
        if count as u64 > self.remaining || (count == 0 && self.remaining != 0) {
            return Err(io::Error::other("Runtime source changed while streaming."));
        }
        self.remaining -= count as u64;
        Ok(count)
    }
}

fn stream(
    source: &Path,
    limit: u64,
    cancellation: &super::Cancellation,
    mut consume: impl FnMut(&[u8]) -> io::Result<()>,
) -> Result<fs::Metadata, String> {
    let (file, meta) = open_source(source, limit)?;
    let mut reader = Source {
        file,
        remaining: meta.len(),
        cancellation,
    };
    let mut buffer = [0; 64 * 1024];
    loop {
        let n = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        consume(&buffer[..n]).map_err(|e| e.to_string())?;
    }
    Ok(meta)
}

fn source_digest(
    path: &Path,
    limit: u64,
    cancellation: &super::Cancellation,
) -> Result<(u64, String), String> {
    let mut digest = Sha256::new();
    let meta = stream(path, limit, cancellation, |bytes| {
        digest.update(bytes);
        Ok(())
    })?;
    Ok((meta.len(), hex_bytes(&digest.finalize())))
}

pub(super) fn hostd_digest(
    path: &Path,
    target: &str,
    cancellation: &super::Cancellation,
) -> Result<(u64, String), String> {
    let machine = match target {
        "linux-x64" => 62,
        "linux-arm64" => 183,
        _ => return Err("Unsupported SSH host architecture.".into()),
    };
    let mut digest = Sha256::new();
    let mut header = Vec::with_capacity(20);
    let meta = stream(path, MAX_HOSTD_BYTES, cancellation, |bytes| {
        header.extend_from_slice(&bytes[..bytes.len().min(20 - header.len())]);
        digest.update(bytes);
        Ok(())
    })?;
    if meta.len() < 64
        || !header.starts_with(b"\x7fELF\x02\x01\x01")
        || header[18..] != [machine, 0]
    {
        return Err("The native SSH host does not match the selected Linux architecture.".into());
    }
    Ok((meta.len(), hex_bytes(&digest.finalize())))
}

fn native_host(path: &str) -> bool {
    matches!(
        path,
        "hostd/linux-x64/poracode-hostd" | "hostd/linux-arm64/poracode-hostd"
    )
}

fn staged_limit(path: &str) -> u64 {
    if native_host(path) {
        MAX_HOSTD_BYTES
    } else {
        MAX_FILE_BYTES
    }
}

fn resource_digest(root: &Path, cancellation: &super::Cancellation) -> Result<String, String> {
    let files = inventory(root)?;
    let mut total = 0u64;
    let mut digest = Sha256::new();
    for file in files {
        let (size, hash) = source_digest(
            &file.source,
            MAX_FILE_BYTES.min(MAX_RESOURCE_BYTES.saturating_sub(total)),
            cancellation,
        )?;
        total += size;
        let tuple = json!([file.path, size, hash]);

        let encoded = serde_json::to_string(&tuple).map_err(|e| e.to_string())?;
        digest.update(encoded.as_bytes());
        digest.update(b"\n");
        if total > MAX_RESOURCE_BYTES {
            return Err("Runtime resource exceeds its total byte limit.".into());
        }
    }
    let digest = digest.finalize();
    Ok(hex_bytes(digest.as_ref()))
}

fn verify_resources(
    resources: &[Resource],
    cancellation: &super::Cancellation,
) -> Result<(), String> {
    if resources.len() > 4 {
        return Err("Too many runtime resources.".into());
    }
    let mut seen = std::collections::HashSet::new();
    for resource in resources {
        if !matches!(
            resource.kind.as_str(),
            "agent-plugins" | "bundled-plugins" | "pty-job-owner" | "execd"
        ) || !hex_digest(&resource.sha256)
            || !seen.insert(resource.kind.as_str())
        {
            return Err("Invalid runtime resource declaration.".into());
        }
        if resource.kind == "execd" {
            reject_partial_execd_publication(&resource.path)?;
        }
        if resource_digest(&resource.path, cancellation)? != resource.sha256 {
            return Err(format!(
                "Runtime resource declaration differs: {}.",
                resource.kind
            ));
        }
    }
    Ok(())
}

fn reject_partial_execd_publication(root: &Path) -> Result<(), String> {
    for path in [
        "manifest.json.pending",
        "win32-x64/execd-v1.exe.pending.exe",
        "win32-arm64/execd-v1.exe.pending.exe",
        "darwin-x64/execd-v1.pending",
        "darwin-arm64/execd-v1.pending",
        "linux-x64/execd-v1.pending",
        "linux-arm64/execd-v1.pending",
    ] {
        match fs::symlink_metadata(root.join(path)) {
            Ok(_) => {
                return Err("A partial execd publication exists; preserve and inspect it.".into());
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

fn copy_file(
    source: &Path,
    destination: &Path,
    limit: u64,
    expected: Option<(u64, &str)>,
    cancellation: &super::Cancellation,
) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or("Runtime destination has no parent.")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|e| e.to_string())?;
    let mut digest = Sha256::new();
    let metadata = stream(source, limit, cancellation, |bytes| {
        if expected.is_some() {
            digest.update(bytes);
        }
        output.write_all(bytes)
    })?;
    if let Some((size, hash)) = expected
        && (metadata.len() != size || hex_bytes(&digest.finalize()) != hash)
    {
        return Err(format!("Runtime build file changed: {}.", source.display()));
    }
    output.sync_all().map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        output
            .set_permissions(fs::Permissions::from_mode(metadata.mode() & 0o777))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn copy_directory(
    source: Option<&Path>,
    destination: &Path,
    required: bool,
    cancellation: &super::Cancellation,
) -> Result<(), String> {
    cancellation.check()?;
    fs::create_dir_all(destination).map_err(|e| e.to_string())?;
    let Some(source) = source else {
        if required {
            return Err("Required runtime directory is missing.".into());
        }
        return Ok(());
    };
    let metadata = match fs::symlink_metadata(source) {
        Ok(value) => value,
        Err(error) if error.kind() == io::ErrorKind::NotFound && !required => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("Runtime source is not a regular directory.".into());
    }
    for file in inventory(source)? {
        cancellation.check()?;
        let relative = Path::new(&file.path);
        copy_file(
            &file.source,
            &destination.join(relative),
            MAX_FILE_BYTES,
            None,
            cancellation,
        )?;
    }
    Ok(())
}

fn hash_tree(root: &Path, cancellation: &super::Cancellation) -> Result<String, String> {
    let mut digest = Sha256::new();
    // The release packager visits sorted siblings depth-first. Flattening and
    // then sorting puts "nested.json" before "nested/entry".
    let mut files = Vec::new();
    walk(root, root, 0, &mut files)?;
    for file in files {
        cancellation.check()?;
        digest.update(file.path.as_bytes());
        digest.update([0]);
        stream(
            &file.source,
            staged_limit(&file.path),
            cancellation,
            |chunk| {
                digest.update(chunk);
                Ok(())
            },
        )?;
        digest.update([0]);
    }
    Ok(hex_bytes(&digest.finalize()))
}

fn archive_digest(
    path: &Path,
    limit: u64,
    cancellation: &super::Cancellation,
) -> Result<String, String> {
    source_digest(path, limit, cancellation).map(|(_, hash)| hash)
}

fn create_archive(
    stage: &Path,
    path: &Path,
    cancellation: &super::Cancellation,
) -> Result<(), String> {
    cancellation.check()?;
    let temp = NamedTempFile::new_in(path.parent().ok_or("Archive path has no parent.")?)
        .map_err(|e| e.to_string())?;
    let encoder = GzBuilder::new().mtime(0).write(
        temp.reopen().map_err(|e| e.to_string())?,
        Compression::default(),
    );
    let mut archive = Builder::new(encoder);
    let mut files = inventory(stage)?;
    for entry in &files {
        cancellation.check()?;
        let header_path = entry.path.replace('\\', "/");
        let (file, metadata) = open_source(&entry.source, staged_limit(&entry.path))?;
        let source = Source {
            file,
            remaining: metadata.len(),
            cancellation,
        };
        #[cfg(not(unix))]
        let mut source = io::BufReader::new(source);
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Regular);
        header.set_size(metadata.len());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            header.set_mode(metadata.permissions().mode() & 0o777);
        }
        #[cfg(not(unix))]
        header.set_mode(windows_archive_entry_mode(
            io::BufRead::fill_buf(&mut source).map_err(|e| e.to_string())?,
        ));
        header.set_mtime(0);
        header.set_path(header_path).map_err(|e| e.to_string())?;
        header.set_cksum();
        archive.append(&header, source).map_err(|e| e.to_string())?;
    }
    files.clear();
    let encoder = archive.into_inner().map_err(|e| e.to_string())?;
    encoder.finish().map_err(|e| e.to_string())?;
    cancellation.check()?;
    // The encoder wrote through the temp's reopened handle. Close all handles
    // before replacing the content-addressed path.
    temp.persist(path).map_err(|e| e.error.to_string())?;
    Ok(())
}

fn verify_manifest_files(
    files: &[String],
    main_dir: &Path,
    stage: &Path,
    expected_digest: &str,
) -> Result<(), String> {
    let mut digest = Sha256::new();
    for name in files {
        if !valid_relative_path(name) {
            return Err("Invalid runtime manifest path.".into());
        }
        let source = read_bounded(&main_dir.join(name), MAX_MANIFEST_BYTES)?;
        digest.update(name.as_bytes());
        digest.update([0]);
        digest.update(&source);
        digest.update([0]);
        copy_file_from_bytes(stage, name, &source)?;
    }
    let digest = digest.finalize();
    if hex_bytes(digest.as_ref()) != expected_digest {
        return Err("Runtime manifest changed during archive staging.".into());
    }
    Ok(())
}

fn verify_manifest_sources(
    files: &[String],
    main_dir: &Path,
    expected_digest: &str,
) -> Result<(), String> {
    let mut digest = Sha256::new();
    for name in files {
        if !valid_relative_path(name) {
            return Err("Invalid runtime manifest path.".into());
        }
        let source = read_bounded(&main_dir.join(name), MAX_MANIFEST_BYTES)?;
        digest.update(name.as_bytes());
        digest.update([0]);
        digest.update(source);
        digest.update([0]);
    }
    let digest = digest.finalize();
    if hex_bytes(digest.as_ref()) != expected_digest {
        return Err("Runtime manifest changed during archive staging.".into());
    }
    Ok(())
}

fn verify_code_sources(
    files: &[CodeFile],
    cancellation: &super::Cancellation,
) -> Result<(), String> {
    for file in files {
        let (size, hash) = source_digest(&file.source, MAX_FILE_BYTES, cancellation)?;
        if size != file.bytes || hash != file.sha256 {
            return Err(format!(
                "Runtime build file changed: {}.",
                file.source.display()
            ));
        }
    }
    Ok(())
}

fn server_has_electron(path: &Path) -> Result<bool, String> {
    let source = String::from_utf8(read_bounded(path, MAX_FILE_BYTES)?)
        .map_err(|_| "Runtime server bundle is not UTF-8.")?;
    for token in [
        "require(\"electron\")",
        "require('electron')",
        "import(\"electron\")",
        "import('electron')",
    ] {
        if source.contains(token) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn write_manifest(path: &Path, manifest: &Value) -> Result<(), String> {
    let parent = path.parent().ok_or("Bundle manifest has no parent.")?;
    let mut temp = NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut temp, manifest).map_err(|e| e.to_string())?;
    temp.write_all(b"\n").map_err(|e| e.to_string())?;
    temp.persist(path).map_err(|e| e.error.to_string())?;
    Ok(())
}

pub(super) fn build(params: &Value, cancellation: &super::Cancellation) -> Result<Value, String> {
    cancellation.check()?;
    let request: BuildRequest = serde_json::from_value(params.clone())
        .map_err(|e| format!("Invalid runtime bundle request: {e}"))?;
    if request.key.is_empty() || request.key.len() > MAX_MANIFEST_BYTES as usize {
        return Err("Invalid runtime bundle cache key.".into());
    }
    if !hex_digest(&request.signature) || !hex_digest(&request.manifest_digest) {
        return Err("Invalid runtime bundle signature.".into());
    }
    if request.code_files.is_empty() || request.code_files.len() > MAX_CODE_FILES {
        return Err("Invalid runtime code declaration.".into());
    }
    let mut total = 0u64;
    let mut seen = std::collections::HashSet::new();
    for file in &request.code_files {
        if !valid_relative_path(&file.path)
            || !hex_digest(&file.sha256)
            || file.bytes > MAX_FILE_BYTES
            || !seen.insert(file.path.to_lowercase())
        {
            return Err("Invalid runtime code file declaration.".into());
        }
        total += file.bytes;
    }
    if total > MAX_CODE_TOTAL {
        return Err("Runtime code declaration exceeds its byte limit.".into());
    }
    verify_resources(&request.resources, cancellation)?;
    let server_source = request
        .code_files
        .iter()
        .find(|file| file.path == "server.cjs")
        .map(|file| file.source.as_path());
    if let Some(server) = server_source
        && server_has_electron(server)?
    {
        return Err(
            "Poracode Helper cannot include Electron. Check the standalone server import graph."
                .into(),
        );
    }
    verify_code_sources(&request.code_files, cancellation)?;
    for host in &request.native_hosts {
        if !native_host(&host.path)
            || !seen.insert(host.path.clone())
            || host.bytes == 0
            || host.bytes > MAX_HOSTD_BYTES
            || !hex_digest(&host.sha256)
        {
            return Err("Invalid native SSH host declaration.".into());
        }
    }
    let source_main_dir = request
        .code_files
        .first()
        .and_then(|file| file.source.parent())
        .ok_or("Runtime code directory is empty.")?;
    verify_manifest_sources(
        &request.manifest_files,
        source_main_dir,
        &request.manifest_digest,
    )?;
    fs::create_dir_all(&request.cache_dir).map_err(|e| e.to_string())?;
    let manifest_path = request.cache_dir.join("bundle-manifest.json");
    if let Ok(bytes) = read_bounded(&manifest_path, MAX_MANIFEST_BYTES)
        && let Ok(manifest) = serde_json::from_slice::<BundleManifest>(&bytes)
        && manifest.key == request.key
        && manifest.signature == request.signature
        && hex_digest(&manifest.hash)
    {
        let archive = request.cache_dir.join(format!("{}.tar.gz", manifest.hash));
        match fs::symlink_metadata(&archive) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
                return Err("Runtime archive is not a regular file.".into());
            }
            Ok(_) => {
                if let Ok(hash) = archive_digest(&archive, MAX_ARCHIVE_BYTES, cancellation)
                    && manifest.archive_sha256.as_deref() == Some(hash.as_str())
                {
                    return Ok(
                        json!({"archivePath": archive, "hash": manifest.hash, "archiveSha256": hash}),
                    );
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    cancellation.check()?;
    let temp = tempfile::Builder::new()
        .prefix("stage-")
        .tempdir_in(&request.cache_dir)
        .map_err(|e| e.to_string())?;
    let stage = temp.path();
    for file in request.code_files.iter().chain(&request.native_hosts) {
        cancellation.check()?;
        let destination = stage.join(&file.path);
        copy_file(
            &file.source,
            &destination,
            staged_limit(&file.path),
            Some((file.bytes, &file.sha256)),
            cancellation,
        )?;
    }
    for directory in &request.directories {
        cancellation.check()?;
        if !valid_relative_path(&directory.destination) {
            return Err("Invalid runtime directory destination.".into());
        }
        copy_directory(
            directory.source.as_deref(),
            &stage.join(&directory.destination),
            directory.required,
            cancellation,
        )?;
    }
    cancellation.check()?;
    let main_dir = request
        .code_files
        .first()
        .and_then(|file| file.source.parent())
        .ok_or("Runtime code directory is empty.")?;
    verify_manifest_files(
        &request.manifest_files,
        main_dir,
        stage,
        &request.manifest_digest,
    )?;
    copy_file_from_bytes(stage, "package.json", request.package_json.as_bytes())?;
    verify_resources_in_stage(&request.resources, stage, cancellation)?;
    let server = stage.join("server.cjs");
    if server.exists() && server_has_electron(&server)? {
        return Err(
            "Poracode Helper cannot include Electron. Check the standalone server import graph."
                .into(),
        );
    }
    let hash = hash_tree(stage, cancellation)?;
    cancellation.check()?;
    let archive = request.cache_dir.join(format!("{hash}.tar.gz"));
    match fs::symlink_metadata(&archive) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err("Runtime archive is not a regular file.".into());
        }
        Ok(_) => {
            let _ = fs::remove_file(&archive);
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    create_archive(stage, &archive, cancellation)?;
    let archive_sha256 = archive_digest(&archive, MAX_ARCHIVE_BYTES, cancellation)?;
    write_manifest(
        &manifest_path,
        &json!({"key":request.key,"signature":request.signature,"hash":hash,"archiveSha256":archive_sha256}),
    )?;
    Ok(json!({"archivePath": archive, "hash": hash, "archiveSha256": archive_sha256}))
}

fn copy_file_from_bytes(root: &Path, relative: &str, bytes: &[u8]) -> Result<(), String> {
    if !valid_relative_path(relative) || bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("Invalid runtime generated file.".into());
    }
    let path = root.join(relative);
    let parent = path.parent().ok_or("Runtime destination has no parent.")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    Ok(())
}

fn verify_resources_in_stage(
    resources: &[Resource],
    stage: &Path,
    cancellation: &super::Cancellation,
) -> Result<(), String> {
    for resource in resources {
        let name = match resource.kind.as_str() {
            "agent-plugins" => "agent-plugins",
            "bundled-plugins" => "plugins",
            "pty-job-owner" => "pty-job-owner",
            "execd" => "execd",
            _ => return Err("Unknown runtime resource.".into()),
        };
        let digest = resource_digest(&stage.join(name), cancellation)?;
        if digest != resource.sha256 {
            return Err(format!(
                "Staged runtime resource changed: {}.",
                resource.kind
            ));
        }
    }
    Ok(())
}

pub(super) fn read_archive(
    params: &Value,
    cancellation: &super::Cancellation,
) -> Result<Value, String> {
    let request: ArchiveReadRequest =
        serde_json::from_value(params.clone()).map_err(|e| e.to_string())?;
    let manifest_path = request.archive_dir.join("manifest.json");
    let metadata = match fs::symlink_metadata(&manifest_path) {
        Ok(value) => value,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(json!({"bundle": null}));
        }
        Err(error) => return Err(error.to_string()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("Preassembled SSH runtime manifest is not a regular file.".into());
    }
    let bytes = read_bounded(&manifest_path, MAX_MANIFEST_BYTES)?;
    let manifest: ArchiveManifest = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Invalid input: preassembled SSH runtime manifest: {e}"))?;
    if manifest.format_version != 1
        || !safe_archive_name(&manifest.archive)
        || !hex_digest(&manifest.hash)
        || !hex_digest(&manifest.archive_sha256)
        || !hex_digest(&manifest.source_hash)
    {
        return Err("Invalid input: preassembled SSH runtime manifest.".into());
    }
    if manifest.source_hash != request.source_hash {
        return Ok(
            json!({"bundle":null,"staleReason":format!("Preassembled SSH runtime archive was built from {}.",manifest.source_hash)}),
        );
    }
    let archive = request.archive_dir.join(&manifest.archive);
    match fs::symlink_metadata(&archive) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err("Preassembled SSH runtime archive is not a regular file.".into());
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err("Preassembled SSH runtime archive is missing its archive file.".into());
        }
        Err(error) => return Err(error.to_string()),
    }
    let digest = archive_digest(&archive, MAX_PREASSEMBLED_ARCHIVE_BYTES, cancellation)?;
    if digest != manifest.archive_sha256 {
        return Err("Preassembled SSH runtime archive does not match its manifest.".into());
    }
    Ok(
        json!({"bundle":{"archivePath":archive,"hash":manifest.hash,"version":request.version,"archiveSha256":manifest.archive_sha256}}),
    )
}

pub(super) fn verify_cached_identity(
    cache_dir: &Path,
    hash: &str,
    archive_path: &Path,
    archive_sha256: &str,
) -> Result<(), String> {
    let expected_path = cache_dir.join(format!("{hash}.tar.gz"));
    if archive_path != expected_path {
        return Err("SSH runtime archive path does not match its content hash.".into());
    }
    let manifest_path = cache_dir.join("bundle-manifest.json");
    let bytes = read_bounded(&manifest_path, MAX_MANIFEST_BYTES)?;
    let manifest: BundleManifest = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid SSH runtime cache manifest: {error}"))?;
    let expected_archive_hash = manifest
        .archive_sha256
        .as_deref()
        .filter(|value| hex_digest(value))
        .ok_or("SSH runtime cache manifest has no archive hash.")?;
    if manifest.hash != hash || archive_sha256 != expected_archive_hash {
        return Err("SSH runtime archive failed its content integrity check.".into());
    }
    Ok(())
}

pub(super) fn verified_upload_copy(
    source: &Path,
    expected: &str,
    cancellation: &super::Cancellation,
) -> Result<NamedTempFile, String> {
    if !hex_digest(expected) {
        return Err("Invalid SSH runtime archive checksum.".into());
    }
    let mut copy = NamedTempFile::new().map_err(|error| error.to_string())?;
    let mut digest = Sha256::new();
    stream(source, MAX_ARCHIVE_BYTES, cancellation, |bytes| {
        copy.write_all(bytes)?;
        digest.update(bytes);
        Ok(())
    })?;
    if hex_bytes(&digest.finalize()) != expected {
        return Err("SSH runtime archive failed its content integrity check.".into());
    }
    copy.as_file_mut().sync_all().map_err(|e| e.to_string())?;
    cancellation.check()?;
    Ok(copy)
}

#[cfg(any(not(unix), test))]
fn windows_archive_entry_mode(bytes: &[u8]) -> u32 {
    if bytes.starts_with(b"\x7fELF")
        || bytes.starts_with(b"#!")
        || bytes.starts_with(&[0xcf, 0xfa, 0xed, 0xfe])
        || bytes.starts_with(&[0xfe, 0xed, 0xfa, 0xcf])
        || bytes.starts_with(&[0xca, 0xfe, 0xba, 0xbe])
    {
        0o755
    } else {
        0o644
    }
}

fn safe_archive_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_interrupts_checksums_and_upload_checks_the_staged_bytes()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::sync::atomic::{AtomicBool, Ordering};
        let root = tempfile::tempdir()?;
        let source = root.path().join("archive");
        let bytes = vec![7u8; 130 * 1024];
        fs::write(&source, &bytes)?;
        let flag = AtomicBool::new(false);
        let token = super::super::Cancellation::with_flag(&flag);
        let mut consumed = 0;
        let result = stream(&source, MAX_ARCHIVE_BYTES, &token, |chunk| {
            consumed += chunk.len();
            flag.store(true, Ordering::Release);
            Ok(())
        });
        assert!(result.is_err() && consumed > 0 && consumed < bytes.len());
        assert!(archive_digest(&source, MAX_ARCHIVE_BYTES, &token).is_err());
        assert!(verified_upload_copy(&source, &sha256(&bytes), &token).is_err());
        flag.store(false, Ordering::Release);
        assert!(verified_upload_copy(&source, &sha256(b"foreign"), &token).is_err());
        let copy = verified_upload_copy(&source, &sha256(&bytes), &token)?;
        fs::write(&source, b"changed")?;
        assert_eq!(fs::read(copy.path())?, bytes);
        Ok(())
    }
    #[test]
    fn tree_hash_matches_release_packager_depth_first_order()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        fs::create_dir(root.join("nested"))?;
        fs::write(root.join("nested/entry"), b"entry")?;
        fs::write(root.join("nested.json"), b"{}")?;
        let expected = sha256(b"nested/entry\0entry\0nested.json\0{}\0");
        assert_eq!(
            hash_tree(root, &super::super::Cancellation::live())?,
            expected
        );
        Ok(())
    }

    #[test]
    fn large_native_host_is_pinned_and_only_allowed_in_target_slot()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let host = dir.path().join("poracode-hostd");
        let mut file = File::create(&host)?;
        let mut header = [0u8; 64];
        header[..7].copy_from_slice(b"\x7fELF\x02\x01\x01");
        header[18] = 62;
        file.write_all(&header)?;
        file.set_len(MAX_FILE_BYTES + 1)?;
        drop(file);
        let cancel = super::super::Cancellation::live();
        assert!(source_digest(&host, MAX_FILE_BYTES, &cancel).is_err());
        assert!(hostd_digest(&host, "linux-arm64", &cancel).is_err());
        let (size, digest) = hostd_digest(&host, "linux-x64", &cancel)?;
        let server = dir.path().join("server.cjs");
        fs::write(&server, b"server")?;
        let mut request = json!({
            "cacheDir":dir.path().join("cache"),"packageJson":"{}","key":"native",
            "signature":sha256(b"native"),"manifestDigest":sha256(b""),"manifestFiles":[],
            "codeFiles":[{"source":server,"path":"server.cjs","bytes":6,"sha256":sha256(b"server")}],
            "resources":[],"directories":[],
            "nativeHosts":[{"source":host,"path":"hostd/linux-x64/poracode-hostd","bytes":size,"sha256":digest}]
        });
        let result = build(&request, &cancel)?;
        let path = result["archivePath"].as_str().ok_or("Missing archive")?;
        let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(File::open(path)?));
        let mut found = false;
        for entry in archive.entries()? {
            let mut entry = entry?;
            if entry.path()?.as_ref() == Path::new("hostd/linux-x64/poracode-hostd") {
                assert_eq!(entry.size(), size);
                let mut actual = Sha256::new();
                let mut buf = [0u8; 8192];
                loop {
                    let n = entry.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    actual.update(&buf[..n]);
                }
                assert_eq!(hex_bytes(&actual.finalize()), digest);
                found = true;
            }
        }
        assert!(found);
        request["nativeHosts"][0]["path"] = json!("skills/large");
        assert!(build(&request, &cancel).is_err());
        request["nativeHosts"][0]["path"] = json!("hostd/linux-x64/poracode-hostd");
        request["key"] = json!("changed");
        request["nativeHosts"][0]["sha256"] = json!(sha256(b"other"));
        assert!(build(&request, &cancel).is_err());
        Ok(())
    }

    #[test]
    fn windows_archive_entry_mode_preserves_executable_bits_for_elf_and_scripts() {
        assert_eq!(windows_archive_entry_mode(b"\x7fELF\x02\x01\x01"), 0o755);
        assert_eq!(windows_archive_entry_mode(b"#!/bin/sh\necho ok\n"), 0o755);
        assert_eq!(
            windows_archive_entry_mode(b"{\"name\":\"poracode\"}"),
            0o644
        );
    }

    #[cfg(unix)]
    #[test]
    fn cancelled_archive_creation_does_not_publish_tarball() -> std::io::Result<()> {
        use std::sync::atomic::AtomicBool;

        static CANCELLED: AtomicBool = AtomicBool::new(true);
        let dir = tempfile::tempdir()?;
        let stage = dir.path().join("stage");
        fs::create_dir_all(&stage)?;
        fs::write(stage.join("file.txt"), b"hello")?;
        let archive = dir.path().join("out.tar.gz");

        let result = create_archive(&stage, &archive, &super::super::Cancellation(&CANCELLED));
        assert!(matches!(&result, Err(error) if error.contains("cancelled")));
        assert!(!archive.exists());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn rejects_fifo_runtime_inputs_without_opening_or_blocking() -> Result<(), String> {
        use std::process::Command;
        use std::sync::atomic::AtomicBool;

        static LIVE: AtomicBool = AtomicBool::new(false);
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let main_dir = dir.path().join("main");
        let cache_dir = dir.path().join("cache");
        let archive_dir = dir.path().join("archive");
        fs::create_dir_all(&main_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&archive_dir).map_err(|e| e.to_string())?;

        let make_fifo = |path: &Path| -> Result<(), String> {
            let status = Command::new("mkfifo")
                .arg(path)
                .status()
                .map_err(|e| e.to_string())?;
            if !status.success() {
                return Err(format!("mkfifo failed for {}: {status}", path.display()));
            }
            Ok(())
        };

        // 1. FIFO in place of server.cjs is rejected by symlink_metadata before opening.
        let server_fifo = main_dir.join("server.cjs");
        make_fifo(&server_fifo)?;
        let empty_digest = sha256(b"");
        let build_err = build(
            &json!({
                "cacheDir": cache_dir,
                "packageJson": "{\"version\":\"1.0.0\"}",
                "key": "k1",
                "signature": empty_digest,
                "manifestDigest": empty_digest,
                "manifestFiles": [],
                "codeFiles": [{
                    "source": server_fifo,
                    "path": "server.cjs",
                    "bytes": 0,
                    "sha256": empty_digest,
                }],
                "resources": [],
                "directories": [],
            }),
            &super::super::Cancellation(&LIVE),
        );
        assert!(
            matches!(&build_err, Err(err) if err.contains("regular file")),
            "expected regular-file rejection for server FIFO, got {build_err:?}"
        );

        // 2. FIFO in place of cached archive is rejected by symlink_metadata before hashing.
        let server_regular = main_dir.join("server-regular.cjs");
        let manifest_file = main_dir.join("server-regular.ssh-runtime-manifest.json");
        fs::write(&server_regular, b"module.exports = {};\n").map_err(|e| e.to_string())?;
        fs::write(&manifest_file, b"{}\n").map_err(|e| e.to_string())?;
        let manifest_bytes = fs::read(&manifest_file).map_err(|e| e.to_string())?;
        let server_bytes = fs::read(&server_regular).map_err(|e| e.to_string())?;
        let cached_hash = "a".repeat(64);
        fs::write(
            cache_dir.join("bundle-manifest.json"),
            serde_json::to_vec(&json!({
                "key": "k2",
                "signature": empty_digest,
                "hash": cached_hash,
                "archiveSha256": empty_digest,
            }))
            .map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        let cached_fifo = cache_dir.join(format!("{cached_hash}.tar.gz"));
        make_fifo(&cached_fifo)?;
        let mut manifest_hasher = Sha256::new();
        manifest_hasher.update(b"server-regular.ssh-runtime-manifest.json\0");
        manifest_hasher.update(&manifest_bytes);
        manifest_hasher.update(b"\0");
        let manifest_digest = hex_bytes(manifest_hasher.finalize().as_ref());
        let cached_err = build(
            &json!({
                "cacheDir": cache_dir,
                "packageJson": "{\"version\":\"1.0.0\"}",
                "key": "k2",
                "signature": empty_digest,
                "manifestDigest": manifest_digest,
                "manifestFiles": ["server-regular.ssh-runtime-manifest.json"],
                "codeFiles": [{
                    "source": server_regular,
                    "path": "server.cjs",
                    "bytes": server_bytes.len(),
                    "sha256": sha256(&server_bytes),
                }],
                "resources": [],
                "directories": [],
            }),
            &super::super::Cancellation(&LIVE),
        );
        assert!(
            matches!(&cached_err, Err(err) if err.contains("regular file")),
            "expected regular-file rejection for cached archive FIFO, got {cached_err:?}"
        );

        // 3. FIFO in place of preassembled manifest.json is rejected immediately.
        let preassembled_fifo = archive_dir.join("manifest.json");
        make_fifo(&preassembled_fifo)?;
        let read_err = read_archive(
            &json!({
                "archiveDir": archive_dir,
                "sourceHash": empty_digest,
                "version": "1.0.0",
            }),
            &super::super::Cancellation(&LIVE),
        );
        assert!(
            matches!(&read_err, Err(err) if err.contains("regular file")),
            "expected regular-file rejection for preassembled manifest FIFO, got {read_err:?}"
        );

        // 4. FIFO in place of cache_dir/bundle-manifest.json is safely ignored and replaced with a regular file.
        let marker_cache = dir.path().join("marker-cache");
        fs::create_dir_all(&marker_cache).map_err(|e| e.to_string())?;
        let marker_manifest = marker_cache.join("bundle-manifest.json");
        make_fifo(&marker_manifest)?;
        let rebuilt = build(
            &json!({
                "cacheDir": marker_cache,
                "packageJson": "{\"version\":\"1.0.0\"}",
                "key": "k3",
                "signature": empty_digest,
                "manifestDigest": manifest_digest,
                "manifestFiles": ["server-regular.ssh-runtime-manifest.json"],
                "codeFiles": [{
                    "source": server_regular,
                    "path": "server.cjs",
                    "bytes": server_bytes.len(),
                    "sha256": sha256(&server_bytes),
                }],
                "resources": [],
                "directories": [],
            }),
            &super::super::Cancellation(&LIVE),
        )
        .map_err(|e| format!("rebuild over FIFO manifest failed: {e}"))?;
        assert!(rebuilt.get("hash").and_then(Value::as_str).is_some());
        let meta = fs::symlink_metadata(&marker_manifest).map_err(|e| e.to_string())?;
        assert!(meta.is_file() && !meta.file_type().is_symlink());
        Ok(())
    }
}
