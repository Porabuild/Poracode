//! Native WSL distro validation, path translation, atomic helper staging,
//! host-access resolution, and `wsl.exe` command builders for `poracode-hostd`.
//!
//! Replaces the retired `src/supervisor/wsl/` TypeScript tree. Provides both the
//! in-process Rust supervisor API and the newline-delimited JSON `--wsl-staging-v1`
//! stdio server (`serve_wsl_staging`).

use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Maximum byte length of a single `--wsl-staging-v1` JSONL request line.
const MAX_STAGING_REQUEST_BYTES: usize = 1024 * 1024;
/// Maximum size of a WSL `resolv.conf` read during UNC fallback.
#[cfg(windows)]
const MAX_RESOLV_CONF_BYTES: u64 = 64 * 1024;
/// Maximum byte length of a WSL distro name.
const MAX_DISTRO_NAME_BYTES: usize = 256;
/// Buffer size for streaming file reads during hashing and atomic staging.
const COPY_BUF_BYTES: usize = 64 * 1024;

static NEXT_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Distro-local execution custody helper binary name.
pub const WSLEXEC_BINARY_NAME: &str = "poracode-wslexec";
/// Distro-local filesystem daemon helper binary name.
pub const WSLFS_BINARY_NAME: &str = "poracode-wslfs";
/// Distro-local CLI hook forwarder binary name.
pub const WSL_HOOK_BINARY_NAME: &str = "poracode-hook";
/// Distro-local MCP stdio/socket relay binary name.
pub const WSL_MCP_RELAY_BINARY_NAME: &str = "poracode-mcp-relay";
/// Distro-local git helper binary name.
pub const WSL_GIT_HELPER_BINARY_NAME: &str = "poracode-git-helper";
/// Distro-local session usage scanner binary name.
pub const WSL_USAGE_SCANNER_BINARY_NAME: &str = "poracode-usage-scanner";

/// Complete set of static Rust Linux helper binaries staged for WSL distros.
pub const WSL_STATIC_HELPER_NAMES: [&str; 6] = [
    WSLEXEC_BINARY_NAME,
    WSLFS_BINARY_NAME,
    WSL_HOOK_BINARY_NAME,
    WSL_MCP_RELAY_BINARY_NAME,
    WSL_GIT_HELPER_BINARY_NAME,
    WSL_USAGE_SCANNER_BINARY_NAME,
];

/// Validate a WSL distribution name as a safe single path/argument segment.
///
/// Spaces and non-ASCII Unicode characters (such as `"Ubuntu 24.04"` or
/// `"Pōrā código"`) are permitted. Empty/whitespace-only names, NUL bytes,
/// control characters, path separators (`/` and `\`), `..` traversal, leading
/// `-` flags, and Windows reserved filename characters are rejected.
pub fn validate_distro_name(distro: &str) -> Result<&str, String> {
    if distro.trim().is_empty() {
        return Err("WSL distro name must not be empty or whitespace-only".to_owned());
    }
    if distro.len() > MAX_DISTRO_NAME_BYTES {
        return Err(format!(
            "WSL distro name exceeds {MAX_DISTRO_NAME_BYTES} bytes"
        ));
    }
    if distro.starts_with('-') {
        return Err("WSL distro name must not start with '-'".to_owned());
    }
    if distro == "." || distro.contains("..") {
        return Err("WSL distro name must not contain path traversal segments".to_owned());
    }
    if distro.chars().any(|ch| {
        ch == '\0'
            || ch.is_control()
            || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err("WSL distro name contains invalid characters".to_owned());
    }
    Ok(distro)
}

/// Return whether `distro` is a valid WSL distribution name.
pub fn is_valid_distro_name(distro: &str) -> bool {
    validate_distro_name(distro).is_ok()
}

/// Construct a `\\wsl.localhost\<distro>\<linuxPath>` UNC path.
pub fn to_wsl_unc_path(distro: &str, linux_path: &str) -> Result<String, String> {
    let distro = validate_distro_name(distro)?;
    if linux_path.contains('\0') {
        return Err("Linux path must not contain NUL bytes".to_owned());
    }
    let normalized = linux_path.trim_start_matches('/').replace('/', "\\");
    Ok(format!(r"\\wsl.localhost\{distro}\{normalized}"))
}

/// Parse a `\\wsl.localhost\<distro>\<rest>` or `\\wsl$\<distro>\<rest>` UNC path.
pub fn parse_wsl_unc_path(unc_path: &str) -> Option<(String, String)> {
    if unc_path.contains('\0') {
        return None;
    }
    let bytes = unc_path.as_bytes();
    if !bytes.starts_with(b"\\\\") {
        return None;
    }
    let after_prefix = if bytes
        .get(2..16)
        .is_some_and(|slice| slice.eq_ignore_ascii_case(b"wsl.localhost\\"))
    {
        &unc_path[16..]
    } else if bytes
        .get(2..7)
        .is_some_and(|slice| slice.eq_ignore_ascii_case(b"wsl$\\"))
    {
        &unc_path[7..]
    } else {
        return None;
    };

    let (distro, rest) = match after_prefix.split_once('\\') {
        Some((distro, rest)) => (distro, rest),
        None => (after_prefix, ""),
    };
    validate_distro_name(distro).ok()?;
    let trimmed = rest.replace('\\', "/");
    let trimmed = trimmed.trim_start_matches('/');
    let linux_path = if trimmed.is_empty() {
        "/".to_owned()
    } else {
        format!("/{trimmed}")
    };
    Some((distro.to_owned(), linux_path))
}

/// Translate a WSL DrvFs automount path (`/mnt/<drive>/...`) to a native
/// Windows path (`<DRIVE>:\...`), or return `None` when not under `/mnt/<letter>`.
pub fn wsl_drvf_to_windows_path(linux_path: &str) -> Option<String> {
    let rest = linux_path.strip_prefix("/mnt/")?;
    let mut chars = rest.chars();
    let drive = chars.next()?;
    if !drive.is_ascii_lowercase() {
        return None;
    }
    let remainder = match chars.next() {
        None => "",
        Some('/') => chars.as_str(),
        Some(_) => return None,
    };
    let windows_rest = remainder
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>()
        .join("\\");
    Some(format!("{}:\\{}", drive.to_ascii_uppercase(), windows_rest))
}

/// Translate a Windows drive path (`C:\Users\me` or `C:/Users/me`) to its
/// WSL DrvFs automount path (`/mnt/c/Users/me`).
pub fn windows_path_to_wsl_mnt(windows_path: &str) -> Option<String> {
    if windows_path.contains('\0') {
        return None;
    }
    let bytes = windows_path.as_bytes();
    if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return None;
    }
    if bytes.len() > 2 && bytes[2] != b'\\' && bytes[2] != b'/' {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    let rest = &windows_path[2..];
    let segments: Vec<&str> = rest
        .split(['\\', '/'])
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.is_empty() {
        Some(format!("/mnt/{drive}"))
    } else {
        Some(format!("/mnt/{drive}/{}", segments.join("/")))
    }
}

/// Resolved WSL project location derived from a Windows or UNC path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLocationTranslation {
    pub kind: &'static str,
    pub distro: String,
    pub linux_path: String,
    pub unc_path: String,
    pub host_fs_path: String,
}

/// Translate a Windows drive path or WSL UNC path into a normalized WSL project location.
pub fn translate_project_location(
    distro: &str,
    windows_path: &str,
) -> Result<ProjectLocationTranslation, String> {
    let distro = validate_distro_name(distro)?;
    if windows_path.trim().is_empty() {
        return Err("windowsPath must not be empty".to_owned());
    }
    if windows_path.contains('\0') {
        return Err("windowsPath must not contain NUL bytes".to_owned());
    }

    let linux_path = if let Some((unc_distro, parsed_linux)) = parse_wsl_unc_path(windows_path) {
        if unc_distro != distro {
            return Err(format!(
                "UNC path distro '{unc_distro}' does not match target distro '{distro}'"
            ));
        }
        parsed_linux
    } else if let Some(mnt_path) = windows_path_to_wsl_mnt(windows_path) {
        mnt_path
    } else {
        return Err(format!(
            "unsupported Windows path for WSL translation: {windows_path}"
        ));
    };

    let unc_path = to_wsl_unc_path(distro, &linux_path)?;
    let host_fs_path = wsl_drvf_to_windows_path(&linux_path).unwrap_or_else(|| unc_path.clone());
    Ok(ProjectLocationTranslation {
        kind: "wsl",
        distro: distro.to_owned(),
        linux_path,
        unc_path,
        host_fs_path,
    })
}

/// Input specification for staging one helper artifact.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagingArtifactInput {
    pub name: String,
    pub source_path: PathBuf,
}

/// Output description for one staged helper artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedArtifactOutput {
    pub name: String,
    pub staged_path: String,
}

/// Result of content-keyed atomic staging into `<stagingRoot>/<contentKey>/<name>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagingResult {
    pub content_key: String,
    pub generation_dir: String,
    pub reused: bool,
    pub staged_paths: BTreeMap<String, String>,
    pub artifacts: Vec<StagedArtifactOutput>,
}

/// Result of bounded generation pruning in `staging_root`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneResult {
    pub kept: Vec<String>,
    pub removed: Vec<String>,
    pub removed_count: usize,
}

fn validate_artifact_name(name: &str) -> Result<&str, String> {
    if name.trim().is_empty() {
        return Err("artifact name must not be empty".to_owned());
    }
    if name == "." || name == ".." || name.contains("..") {
        return Err(format!("artifact name contains invalid traversal: {name}"));
    }
    if name.chars().any(|ch| {
        ch == '\0'
            || ch.is_control()
            || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err(format!("artifact name contains invalid characters: {name}"));
    }
    Ok(name)
}

#[cfg(windows)]
fn shared_file_hash(mut file: File, path: &Path) -> Result<(u64, String), String> {
    use std::collections::HashMap;
    use std::os::windows::io::AsRawHandle;
    use std::sync::{Arc, Condvar, Mutex, OnceLock};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle},
    };

    type HashResult = Result<(u64, String), String>;
    type Flight = (Mutex<Option<HashResult>>, Condvar);
    type Identity = (std::path::PathBuf, u32, u32, u32);
    static FLIGHTS: OnceLock<Mutex<HashMap<Identity, Arc<Flight>>>> = OnceLock::new();

    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the file handle and output buffer remain valid for the call.
    if unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.is_err()
        || (info.nFileIndexHigh == 0 && info.nFileIndexLow == 0)
    {
        return hash_open_file(&mut file, path);
    }
    let identity = (
        path.to_path_buf(),
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    );
    let flights = FLIGHTS.get_or_init(Mutex::default);
    let (flight, leader) = {
        let mut active = flights.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(flight) = active.get(&identity) {
            (Arc::clone(flight), false)
        } else if active.len() < 64 {
            let flight = Arc::new((Mutex::new(None), Condvar::new()));
            active.insert(identity.clone(), Arc::clone(&flight));
            (flight, true)
        } else {
            drop(active);
            return hash_open_file(&mut file, path);
        }
    };
    if leader {
        let result = hash_open_file(&mut file, path);
        let mut active = flights.lock().unwrap_or_else(|p| p.into_inner());
        *flight.0.lock().unwrap_or_else(|p| p.into_inner()) = Some(result.clone());
        active.remove(&identity);
        flight.1.notify_all();
        result
    } else {
        // Keep the read-sharing handle open while waiting, preventing writes
        // or replacement until the shared hash has finished.
        let mut result = flight.0.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            if let Some(result) = result.as_ref() {
                return result.clone();
            }
            result = flight.1.wait(result).unwrap_or_else(|p| p.into_inner());
        }
    }
}

pub(super) fn sha256_file_hex(path: &Path) -> Result<(u64, String), String> {
    let meta = fs::metadata(path).map_err(|error| format!("stat '{}': {error}", path.display()))?;
    if !meta.is_file() {
        return Err(format!(
            "source path '{}' is not a regular file",
            path.display()
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // A shared hash is valid only while writers and replacement are denied.
        if let Ok(file) = fs::OpenOptions::new().read(true).share_mode(1).open(path) {
            return shared_file_hash(file, path);
        }
    }
    let mut file =
        File::open(path).map_err(|error| format!("open '{}': {error}", path.display()))?;
    hash_open_file(&mut file, path)
}

fn hash_open_file(file: &mut File, path: &Path) -> Result<(u64, String), String> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; COPY_BUF_BYTES];
    let mut total = 0u64;
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|error| format!("read '{}': {error}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
        total += read as u64;
    }
    Ok((total, encode_hex_lower(&hasher.finalize())))
}

fn encode_hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn compute_staging_content_key(artifacts: &[StagingArtifactInput]) -> Result<String, String> {
    let mut ordered: Vec<&StagingArtifactInput> = artifacts.iter().collect();
    ordered.sort_by(|left, right| left.name.cmp(&right.name));
    let mut digest = Sha256::new();
    let mut buf = [0u8; COPY_BUF_BYTES];
    for artifact in ordered {
        let meta = fs::metadata(&artifact.source_path).map_err(|error| {
            format!("stat source '{}': {error}", artifact.source_path.display())
        })?;
        if !meta.is_file() {
            return Err(format!(
                "source path '{}' is not a regular file",
                artifact.source_path.display()
            ));
        }
        let mut file = File::open(&artifact.source_path).map_err(|error| {
            format!("open source '{}': {error}", artifact.source_path.display())
        })?;
        digest.update(artifact.name.as_bytes());
        digest.update(b"\0");
        loop {
            let read = file.read(&mut buf).map_err(|error| {
                format!("read source '{}': {error}", artifact.source_path.display())
            })?;
            if read == 0 {
                break;
            }
            digest.update(&buf[..read]);
        }
        digest.update(b"\0");
    }
    Ok(encode_hex_lower(&digest.finalize()))
}

fn copy_file_atomic(src: &Path, dest: &Path) -> Result<(), String> {
    let parent = dest
        .parent()
        .ok_or_else(|| format!("destination '{}' has no parent directory", dest.display()))?;
    let file_name = dest
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("destination '{}' has invalid file name", dest.display()))?;
    let seq = NEXT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = parent.join(format!(".{file_name}.{}.{seq}.tmp", std::process::id()));

    let result = (|| -> Result<(), String> {
        let mut reader =
            File::open(src).map_err(|error| format!("open '{}': {error}", src.display()))?;
        let mut writer = File::create(&temp)
            .map_err(|error| format!("create temp '{}': {error}", temp.display()))?;
        let mut buf = [0u8; COPY_BUF_BYTES];
        loop {
            let read = reader
                .read(&mut buf)
                .map_err(|error| format!("read '{}': {error}", src.display()))?;
            if read == 0 {
                break;
            }
            writer
                .write_all(&buf[..read])
                .map_err(|error| format!("write temp '{}': {error}", temp.display()))?;
        }
        writer
            .flush()
            .map_err(|error| format!("flush temp '{}': {error}", temp.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perms = fs::Permissions::from_mode(0o755);
            fs::set_permissions(&temp, perms)
                .map_err(|error| format!("chmod temp '{}': {error}", temp.display()))?;
        }
        drop(writer);
        fs::rename(&temp, dest).map_err(|error| {
            format!(
                "rename '{}' -> '{}': {error}",
                temp.display(),
                dest.display()
            )
        })?;
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Stage helper artifacts atomically into `<staging_root>/<content_key>/<name>`.
///
/// Identical byte sets share the same content key and are reused without
/// rewriting; missing or mismatched files are copied through a sibling temp
/// file and atomically renamed into place.
pub fn stage_helpers(
    staging_root: &Path,
    artifacts: &[StagingArtifactInput],
) -> Result<StagingResult, String> {
    if artifacts.is_empty() {
        return Err("at least one artifact is required for staging".to_owned());
    }
    let mut seen_names = HashSet::with_capacity(artifacts.len());
    for artifact in artifacts {
        let name = validate_artifact_name(&artifact.name)?;
        if !seen_names.insert(name) {
            return Err(format!("duplicate artifact name '{name}'"));
        }
    }

    let content_key = compute_staging_content_key(artifacts)?;
    fs::create_dir_all(staging_root)
        .map_err(|error| format!("create staging root '{}': {error}", staging_root.display()))?;
    let generation_dir = staging_root.join(&content_key);

    let mut source_hashes = BTreeMap::new();
    for artifact in artifacts {
        let (size, hash) = sha256_file_hex(&artifact.source_path)?;
        source_hashes.insert(artifact.name.as_str(), (size, hash));
    }

    let mut all_present_and_fresh = generation_dir.is_dir();
    if all_present_and_fresh {
        for artifact in artifacts {
            let dest = generation_dir.join(&artifact.name);
            let Some((expected_size, expected_hash)) = source_hashes.get(artifact.name.as_str())
            else {
                all_present_and_fresh = false;
                break;
            };
            match sha256_file_hex(&dest) {
                Ok((actual_size, actual_hash))
                    if actual_size == *expected_size && actual_hash == *expected_hash => {}
                _ => {
                    all_present_and_fresh = false;
                    break;
                }
            }
        }
    }

    let reused = all_present_and_fresh;
    if !reused {
        fs::create_dir_all(&generation_dir).map_err(|error| {
            format!(
                "create generation directory '{}': {error}",
                generation_dir.display()
            )
        })?;
        for artifact in artifacts {
            let dest = generation_dir.join(&artifact.name);
            let is_already_fresh = source_hashes.get(artifact.name.as_str()).is_some_and(
                |(expected_size, expected_hash)| {
                    matches!(
                        sha256_file_hex(&dest),
                        Ok((actual_size, actual_hash))
                            if actual_size == *expected_size && actual_hash == *expected_hash
                    )
                },
            );
            if !is_already_fresh {
                copy_file_atomic(&artifact.source_path, &dest)?;
            }
        }
    }

    let mut staged_paths = BTreeMap::new();
    let mut outputs = Vec::with_capacity(artifacts.len());
    for artifact in artifacts {
        let staged = generation_dir
            .join(&artifact.name)
            .to_string_lossy()
            .into_owned();
        staged_paths.insert(artifact.name.clone(), staged.clone());
        outputs.push(StagedArtifactOutput {
            name: artifact.name.clone(),
            staged_path: staged,
        });
    }

    Ok(StagingResult {
        content_key,
        generation_dir: generation_dir.to_string_lossy().into_owned(),
        reused,
        staged_paths,
        artifacts: outputs,
    })
}

fn generation_recency(dir: &Path) -> SystemTime {
    let mut latest = fs::metadata(dir)
        .and_then(|meta| meta.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH);
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata()
                && let Ok(modified) = meta.modified()
                && modified > latest
            {
                latest = modified;
            }
        }
    }
    latest
}

/// Prune older staged generation directories under `staging_root`, keeping the
/// most recent `keep_count` generations.
pub fn prune_staged_generations(
    staging_root: &Path,
    keep_count: usize,
) -> Result<PruneResult, String> {
    if !staging_root.exists() {
        return Ok(PruneResult {
            kept: Vec::new(),
            removed: Vec::new(),
            removed_count: 0,
        });
    }
    let entries = fs::read_dir(staging_root)
        .map_err(|error| format!("read staging root '{}': {error}", staging_root.display()))?;
    let mut generations: Vec<(SystemTime, String, PathBuf)> = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| format!("read staging entry: {error}"))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let recency = generation_recency(&path);
        generations.push((recency, name, path));
    }

    generations.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));

    let mut kept = Vec::new();
    let mut removed = Vec::new();
    for (index, (_recency, name, path)) in generations.into_iter().enumerate() {
        if index < keep_count {
            kept.push(name);
        } else {
            fs::remove_dir_all(&path)
                .map_err(|error| format!("remove old generation '{}': {error}", path.display()))?;
            removed.push(name);
        }
    }
    let removed_count = removed.len();
    Ok(PruneResult {
        kept,
        removed,
        removed_count,
    })
}

/// Supported distro-local Rust helper binaries launched via `wsl.exe --exec`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WslHelperTool {
    Wslexec,
    Wslfs,
}

impl WslHelperTool {
    /// Parse a tool selector (`"wslexec"`, `"poracode-wslexec"`, `"wslfs"`, or `"poracode-wslfs"`).
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "wslexec" | WSLEXEC_BINARY_NAME => Ok(Self::Wslexec),
            "wslfs" | WSLFS_BINARY_NAME => Ok(Self::Wslfs),
            other => Err(format!("unsupported WSL helper tool: {other}")),
        }
    }

    /// Return the static Linux helper binary name (`poracode-wslexec` or `poracode-wslfs`).
    pub const fn binary_name(self) -> &'static str {
        match self {
            Self::Wslexec => WSLEXEC_BINARY_NAME,
            Self::Wslfs => WSLFS_BINARY_NAME,
        }
    }
}

/// Serialized `wsl.exe` invocation specification (`wsl.exe -d <distro> --exec ...`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslCommandSpec {
    pub program: String,
    pub args: Vec<String>,
}

pub(super) const WSL_PROVIDER_PATH: &str = r#"PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.npm-global/bin:$HOME/.pnpm:$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:$HOME/.fnm/aliases/default/bin:$HOME/.kimi-code/bin:$HOME/.grok/bin:$HOME/.opencode2/node_modules/@opencode/cli/bin:/usr/local/bin:/usr/bin:/bin"
for d in "$HOME/.nvm/versions/node/"*/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done
export PATH
"#;

/// Build a direct, pipe-safe Codex launch in the selected WSL distribution.
/// Profile homes and locale settings may cross into the distro. Host credentials
/// and MCP grants are never forwarded.
pub fn build_codex_wsl_launch(
    distro: &str,
    cwd: &str,
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
) -> Result<WslCommandSpec, String> {
    let distro = validate_distro_name(distro)?;
    if !cwd.starts_with('/')
        || cwd.chars().any(|ch| ch.is_control())
        || cwd.split('/').any(|part| part == "..")
    {
        return Err("WSL working directory must be an absolute Linux path".to_owned());
    }
    if command.is_empty()
        || command.starts_with('-')
        || command
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '\\' | '=' | ':'))
        || command.split('/').any(|part| part == "..")
        || (!command.starts_with('/')
            && !command
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '+' | '-')))
        || [".exe", ".cmd", ".bat"]
            .iter()
            .any(|suffix| command.to_ascii_lowercase().ends_with(suffix))
        || command == "/mnt"
        || command.starts_with("/mnt/")
        || (command.starts_with('/')
            && command
                .split('/')
                .skip(1)
                .any(|part| matches!(part, "" | ".")))
    {
        return Err("Codex command must be a Linux executable path or name".to_owned());
    }
    if args.iter().any(|arg| arg.contains('\0')) {
        return Err("Codex arguments must not contain NUL bytes".to_owned());
    }
    let mut launch_args = vec![
        "-d".to_owned(),
        distro.to_owned(),
        "--cd".to_owned(),
        cwd.to_owned(),
        "--exec".to_owned(),
        "/usr/bin/env".to_owned(),
        "--".to_owned(),
    ];
    if let Some(home) = env.get("CODEX_HOME") {
        let mounted_drive = home
            .strip_prefix("/mnt/")
            .and_then(|rest| rest.split('/').next())
            .is_some_and(|part| part.len() == 1 && part.as_bytes()[0].is_ascii_alphabetic());
        if !home.starts_with('/')
            || home == "/"
            || home
                .chars()
                .any(|ch| ch.is_control() || matches!(ch, '\\' | ':'))
            || home
                .split('/')
                .skip(1)
                .any(|part| matches!(part, "" | "." | ".."))
            || mounted_drive
        {
            return Err(
                "Codex profile home must be an absolute distro-native Linux path".to_owned(),
            );
        }
        launch_args.push(format!("CODEX_HOME={home}"));
        for key in ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"] {
            launch_args.push(format!("{key}="));
        }
        if env.contains_key("CODEX_OAUTH_TOKEN") {
            launch_args.push("CODEX_OAUTH_TOKEN=".to_owned());
        }
    }
    for key in ["LANG", "LC_ALL", "TERM"] {
        if let Some(value) = env.get(key) {
            if value.len() > 128
                || !value
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '@'))
            {
                return Err("Invalid WSL locale or terminal setting".to_owned());
            }
            launch_args.push(format!("{key}={value}"));
        }
    }
    let script = format!(
        "{WSL_PROVIDER_PATH}{}",
        r#"case "$1" in /*) d=${1%/*}; [ -n "$d" ] || d=/; PATH="$d:$PATH"; export PATH ;; esac
exec "$@""#
    );
    launch_args.extend([
        "/bin/sh".to_owned(),
        "-c".to_owned(),
        script,
        "poracode-codex".to_owned(),
        command.to_owned(),
    ]);
    launch_args.extend_from_slice(args);
    Ok(WslCommandSpec {
        program: "wsl.exe".to_owned(),
        args: launch_args,
    })
}

fn resolve_staged_helper_linux_path(
    staged_path: &str,
    binary_name: &str,
) -> Result<String, String> {
    if staged_path.trim().is_empty() {
        return Err("stagedPath must not be empty".to_owned());
    }
    if staged_path.contains('\0') {
        return Err("stagedPath must not contain NUL bytes".to_owned());
    }
    if !staged_path.starts_with('/') {
        return Err(format!(
            "stagedPath must be an absolute Linux path inside the distro: {staged_path}"
        ));
    }
    if staged_path.split('/').any(|segment| segment == "..") {
        return Err("stagedPath must not contain '..' segments".to_owned());
    }
    if staged_path.rsplit('/').next() == Some(binary_name) {
        return Ok(staged_path.to_owned());
    }
    let base = staged_path.trim_end_matches('/');
    if base.is_empty() {
        Ok(format!("/{binary_name}"))
    } else {
        Ok(format!("{base}/{binary_name}"))
    }
}

/// Build a `wsl.exe -d <distro> --exec <staged_helper_path> ...` command spec
/// for a distro-local helper (`poracode-wslexec` or `poracode-wslfs`).
pub fn build_wsl_helper_command(
    distro: &str,
    tool: WslHelperTool,
    staged_path: &str,
    extra_args: &[String],
) -> Result<WslCommandSpec, String> {
    let distro = validate_distro_name(distro)?;
    let helper_path = resolve_staged_helper_linux_path(staged_path, tool.binary_name())?;
    for arg in extra_args {
        if arg.contains('\0') {
            return Err("WSL command argument must not contain NUL bytes".to_owned());
        }
    }
    let mut args = Vec::with_capacity(4 + extra_args.len());
    args.push("-d".to_owned());
    args.push(distro.to_owned());
    args.push("--exec".to_owned());
    args.push(helper_path);
    args.extend(extra_args.iter().cloned());
    Ok(WslCommandSpec {
        program: "wsl.exe".to_owned(),
        args,
    })
}

/// Build the `wsl.exe` command specification to launch `poracode-wslexec` inside `distro`.
pub fn build_wslexec_command(
    distro: &str,
    staged_path: &str,
    extra_args: &[String],
) -> Result<WslCommandSpec, String> {
    let helper_path = resolve_staged_helper_linux_path(staged_path, WSLEXEC_BINARY_NAME)?;
    build_wsl_helper_command(distro, WslHelperTool::Wslexec, &helper_path, extra_args)
}

/// Build the `wsl.exe` command specification to launch `poracode-wslfs` inside `distro`.
pub fn build_wslfs_command(
    distro: &str,
    staged_path: &str,
    extra_args: &[String],
) -> Result<WslCommandSpec, String> {
    let helper_path = resolve_staged_helper_linux_path(staged_path, WSLFS_BINARY_NAME)?;
    build_wsl_helper_command(distro, WslHelperTool::Wslfs, &helper_path, extra_args)
}

/// Construct a `std::process::Command` from a validated [`WslCommandSpec`].
pub fn command_from_wsl_spec(spec: &WslCommandSpec) -> Command {
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let program = if spec.program.eq_ignore_ascii_case("wsl.exe") {
            let system_root = std::env::var_os("SystemRoot")
                .or_else(|| std::env::var_os("windir"))
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
            let candidate = system_root.join(r"System32\wsl.exe");
            if candidate.is_file() {
                candidate
            } else {
                PathBuf::from(&spec.program)
            }
        } else {
            PathBuf::from(&spec.program)
        };
        let mut command = Command::new(program);
        command.creation_flags(0x0800_0000);
        command
    };
    #[cfg(not(windows))]
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args);
    cmd
}

/// Prepare a `std::process::Command` launching `poracode-wslexec` in `distro` via `wsl.exe`.
pub fn wslexec_process_command(
    distro: &str,
    staged_path: &str,
    extra_args: &[String],
) -> Result<Command, String> {
    let spec = build_wslexec_command(distro, staged_path, extra_args)?;
    Ok(command_from_wsl_spec(&spec))
}

/// Prepare a `std::process::Command` launching `poracode-wslfs` in `distro` via `wsl.exe`.
pub fn wslfs_process_command(
    distro: &str,
    staged_path: &str,
    extra_args: &[String],
) -> Result<Command, String> {
    let spec = build_wslfs_command(distro, staged_path, extra_args)?;
    Ok(command_from_wsl_spec(&spec))
}

/// One candidate endpoint for reaching a host-bound service from inside a WSL distro.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostAccessCandidate {
    pub kind: &'static str,
    pub ip: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// Host-access resolution output for a WSL distro.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostAccessResult {
    pub distro: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    pub kind: &'static str,
    pub ip: Option<String>,
    pub nameservers: Vec<String>,
    pub candidates: Vec<HostAccessCandidate>,
}

/// Parse non-loopback, non-DNS-tunneling nameserver IP addresses from `/etc/resolv.conf`.
pub fn parse_resolv_conf_nameservers(contents: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for line in contents.lines() {
        let stripped = line.split('#').next().unwrap_or("");
        let mut fields = stripped.split_whitespace();
        let (Some("nameserver"), Some(address), None) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if matches!(address, "127.0.0.1" | "::1" | "10.255.255.254") {
            continue;
        }
        if address.parse::<IpAddr>().is_err() {
            continue;
        }
        if seen.insert(address.to_owned()) {
            result.push(address.to_owned());
        }
    }
    result
}

fn format_candidate_url(ip: &str, port: Option<u16>) -> Option<String> {
    let port = port.filter(|value| *value > 0)?;
    if ip.contains(':') {
        Some(format!("http://[{ip}]:{port}"))
    } else {
        Some(format!("http://{ip}:{port}"))
    }
}

fn host_access_from_resolv_conf(
    distro: &str,
    port: Option<u16>,
    contents: &str,
) -> HostAccessResult {
    let nameservers = parse_resolv_conf_nameservers(contents);
    let primary_ip = nameservers.first().cloned();
    let candidates = nameservers
        .iter()
        .map(|ip| HostAccessCandidate {
            kind: "gateway",
            ip: ip.clone(),
            url: format_candidate_url(ip, port),
        })
        .collect();
    HostAccessResult {
        distro: distro.to_owned(),
        port,
        kind: if primary_ip.is_some() {
            "gateway"
        } else {
            "none"
        },
        ip: primary_ip,
        nameservers,
        candidates,
    }
}

#[cfg(windows)]
fn parse_live_probe_output(
    distro: &str,
    port: Option<u16>,
    output: &str,
) -> Option<HostAccessResult> {
    let first_line = output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_ascii_lowercase);
    if first_line.as_deref() == Some("mirrored") {
        let ip = "127.0.0.1".to_owned();
        return Some(HostAccessResult {
            distro: distro.to_owned(),
            port,
            kind: "loopback",
            ip: Some(ip.clone()),
            nameservers: Vec::new(),
            candidates: vec![HostAccessCandidate {
                kind: "loopback",
                url: format_candidate_url(&ip, port),
                ip,
            }],
        });
    }
    for line in output.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        for window in fields.windows(3) {
            if window[0] == "default" && window[1] == "via" && window[2].parse::<Ipv4Addr>().is_ok()
            {
                let ip = window[2].to_owned();
                return Some(HostAccessResult {
                    distro: distro.to_owned(),
                    port,
                    kind: "gateway",
                    ip: Some(ip.clone()),
                    nameservers: Vec::new(),
                    candidates: vec![HostAccessCandidate {
                        kind: "gateway",
                        url: format_candidate_url(&ip, port),
                        ip,
                    }],
                });
            }
        }
    }
    None
}

#[cfg(windows)]
fn probe_live_host_access(distro: &str, port: Option<u16>) -> HostAccessResult {
    use std::os::windows::process::CommandExt;

    const SCRIPT: &str = "if command -v wslinfo >/dev/null 2>&1; then wslinfo --networking-mode; else echo unknown; fi; ip route show default";
    let system_root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("windir"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let wsl = system_root.join(r"System32\wsl.exe");
    let mut command = Command::new(wsl);
    command
        .args(["-d", distro, "--", "sh", "-c", SCRIPT])
        .creation_flags(0x0800_0000);
    if let Ok(output) = command.output()
        && output.status.success()
        && let Some(resolved) =
            parse_live_probe_output(distro, port, &String::from_utf8_lossy(&output.stdout))
    {
        return resolved;
    }

    let unc_resolv = format!(r"\\wsl.localhost\{distro}\etc\resolv.conf");
    if let Ok(file) = File::open(unc_resolv) {
        let mut bytes = Vec::new();
        if file
            .take(MAX_RESOLV_CONF_BYTES + 1)
            .read_to_end(&mut bytes)
            .is_ok()
            && bytes.len() as u64 <= MAX_RESOLV_CONF_BYTES
        {
            return host_access_from_resolv_conf(distro, port, &String::from_utf8_lossy(&bytes));
        }
    }

    HostAccessResult {
        distro: distro.to_owned(),
        port,
        kind: "none",
        ip: None,
        nameservers: Vec::new(),
        candidates: Vec::new(),
    }
}

/// Resolve how an in-distro process can reach a host-bound port.
///
/// When `resolv_conf_text` is provided, parses nameserver candidates directly.
/// Otherwise, on Windows probes the live distro (`wslinfo --networking-mode` +
/// `ip route show default`) with UNC `/etc/resolv.conf` fallback.
pub fn resolve_host_access(
    distro: &str,
    port: Option<u16>,
    resolv_conf_text: Option<&str>,
) -> Result<HostAccessResult, String> {
    let distro = validate_distro_name(distro)?;
    if let Some(text) = resolv_conf_text {
        return Ok(host_access_from_resolv_conf(distro, port, text));
    }
    #[cfg(windows)]
    {
        Ok(probe_live_host_access(distro, port))
    }
    #[cfg(not(windows))]
    {
        let _ = Ipv4Addr::LOCALHOST;
        Ok(HostAccessResult {
            distro: distro.to_owned(),
            port,
            kind: "none",
            ip: None,
            nameservers: Vec::new(),
            candidates: Vec::new(),
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum WslStagingRequest {
    Ping,
    UncPath {
        distro: String,
        #[serde(rename = "linuxPath")]
        linux_path: String,
    },
    ProjectLocation {
        distro: String,
        #[serde(rename = "windowsPath")]
        windows_path: String,
    },
    Stage {
        #[serde(rename = "stagingRoot")]
        staging_root: PathBuf,
        artifacts: Vec<StagingArtifactInput>,
    },
    Prune {
        #[serde(rename = "stagingRoot")]
        staging_root: PathBuf,
        #[serde(rename = "keepCount")]
        keep_count: usize,
    },
    WslCommandSpec {
        distro: String,
        tool: String,
        #[serde(rename = "stagedPath")]
        staged_path: String,
        #[serde(default)]
        args: Vec<String>,
    },
    HostAccess {
        distro: String,
        #[serde(default)]
        port: Option<u16>,
        #[serde(default, rename = "resolvConfText")]
        resolv_conf_text: Option<String>,
    },
}

fn dispatch_staging_request(raw: &Value) -> Result<Value, String> {
    let request: WslStagingRequest =
        serde_json::from_value(raw.clone()).map_err(|error| format!("invalid request: {error}"))?;
    match request {
        WslStagingRequest::Ping => Ok(json!({ "ok": true })),
        WslStagingRequest::UncPath { distro, linux_path } => {
            let unc_path = to_wsl_unc_path(&distro, &linux_path)?;
            Ok(json!({
                "ok": true,
                "distro": distro,
                "linuxPath": linux_path,
                "uncPath": unc_path,
            }))
        }
        WslStagingRequest::ProjectLocation {
            distro,
            windows_path,
        } => {
            let location = translate_project_location(&distro, &windows_path)?;
            serde_json::to_value(location)
                .map(|mut val| {
                    if let Some(map) = val.as_object_mut() {
                        map.insert("ok".to_owned(), json!(true));
                    }
                    val
                })
                .map_err(|error| error.to_string())
        }
        WslStagingRequest::Stage {
            staging_root,
            artifacts,
        } => {
            let result = stage_helpers(&staging_root, &artifacts)?;
            serde_json::to_value(result)
                .map(|mut val| {
                    if let Some(map) = val.as_object_mut() {
                        map.insert("ok".to_owned(), json!(true));
                    }
                    val
                })
                .map_err(|error| error.to_string())
        }
        WslStagingRequest::Prune {
            staging_root,
            keep_count,
        } => {
            let result = prune_staged_generations(&staging_root, keep_count)?;
            serde_json::to_value(result)
                .map(|mut val| {
                    if let Some(map) = val.as_object_mut() {
                        map.insert("ok".to_owned(), json!(true));
                    }
                    val
                })
                .map_err(|error| error.to_string())
        }
        WslStagingRequest::WslCommandSpec {
            distro,
            tool,
            staged_path,
            args,
        } => {
            let parsed_tool = WslHelperTool::parse(&tool)?;
            let spec = build_wsl_helper_command(&distro, parsed_tool, &staged_path, &args)?;
            Ok(json!({
                "ok": true,
                "program": spec.program,
                "args": spec.args,
            }))
        }
        WslStagingRequest::HostAccess {
            distro,
            port,
            resolv_conf_text,
        } => {
            let result = resolve_host_access(&distro, port, resolv_conf_text.as_deref())?;
            serde_json::to_value(result)
                .map(|mut val| {
                    if let Some(map) = val.as_object_mut() {
                        map.insert("ok".to_owned(), json!(true));
                    }
                    val
                })
                .map_err(|error| error.to_string())
        }
    }
}

fn handle_staging_line(line: &[u8]) -> Value {
    let raw: Value = match serde_json::from_slice(line) {
        Ok(value) => value,
        Err(error) => {
            return json!({
                "ok": false,
                "error": format!("invalid JSON request: {error}"),
            });
        }
    };
    let id = raw.get("id").cloned();
    let mut response = match dispatch_staging_request(&raw) {
        Ok(payload) => payload,
        Err(error) => json!({
            "ok": false,
            "error": error,
        }),
    };
    if let (Some(req_id), Some(map)) = (id, response.as_object_mut()) {
        map.insert("id".to_owned(), req_id);
    }
    response
}

/// Serve `--wsl-staging-v1` newline-delimited JSON requests over the given streams.
pub fn serve_wsl_staging_io<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: W,
) -> Result<(), String> {
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader
            .by_ref()
            .take((MAX_STAGING_REQUEST_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)
            .map_err(|error| format!("read wsl-staging request: {error}"))?;
        if read == 0 {
            return Ok(());
        }
        let reply = if line.len() > MAX_STAGING_REQUEST_BYTES {
            // Drain any remaining bytes on the oversized line before replying.
            if !line.ends_with(b"\n") {
                let mut discard = Vec::new();
                let _ = reader.read_until(b'\n', &mut discard);
            }
            json!({
                "ok": false,
                "error": format!("request exceeded {MAX_STAGING_REQUEST_BYTES} byte limit"),
            })
        } else {
            let trimmed = line.iter().copied().all(|byte| byte.is_ascii_whitespace());
            if trimmed {
                continue;
            }
            handle_staging_line(&line)
        };
        serde_json::to_writer(&mut writer, &reply)
            .map_err(|error| format!("serialize wsl-staging reply: {error}"))?;
        writer
            .write_all(b"\n")
            .and_then(|()| writer.flush())
            .map_err(|error| format!("write wsl-staging reply: {error}"))?;
    }
}

/// Serve `--wsl-staging-v1` newline-delimited JSON requests on stdin/stdout.
pub fn serve_wsl_staging() -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    serve_wsl_staging_io(
        BufReader::new(stdin.lock()),
        io::BufWriter::new(stdout.lock()),
    )
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::thread;
    use std::time::Duration;

    #[cfg(windows)]
    #[test]
    fn concurrent_hashes_do_not_cache_replaced_content() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("helper");
        fs::write(&path, vec![7u8; 1024 * 1024]).expect("write helper");
        let expected = sha256_file_hex(&path).expect("hash helper");
        let barrier = std::sync::Barrier::new(8);
        thread::scope(|scope| {
            let workers: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        sha256_file_hex(&path).expect("hash helper")
                    })
                })
                .collect();
            for worker in workers {
                assert_eq!(worker.join().expect("join"), expected);
            }
        });
        fs::write(&path, b"changed").expect("replace contents");
        assert_ne!(
            sha256_file_hex(&path).expect("hash changed helper"),
            expected
        );
    }

    #[test]
    fn distro_validation_accepts_ascii_spaces_and_unicode_and_rejects_unsafe() {
        for valid in [
            "Ubuntu",
            "Ubuntu-24.04",
            "Ubuntu 24.04",
            "Pōrā código",
            "日本語ディストロ 1",
        ] {
            assert!(
                validate_distro_name(valid).is_ok(),
                "expected valid distro: {valid:?}"
            );
            assert!(is_valid_distro_name(valid));
        }

        for invalid in [
            "",
            "   ",
            "\t\n",
            "bad\0name",
            "bad\nname",
            "a/b",
            "a\\b",
            ".",
            "..",
            "foo..bar",
            "-flag",
            "a:b",
            "a*b",
            "a?b",
            "a\"b",
            "a<b",
            "a>b",
            "a|b",
        ] {
            assert!(
                validate_distro_name(invalid).is_err(),
                "expected invalid distro: {invalid:?}"
            );
            assert!(!is_valid_distro_name(invalid));
        }
        assert!(validate_distro_name(&"x".repeat(257)).is_err());
    }

    #[test]
    fn unc_and_drvfs_project_location_translation_round_trips() {
        assert_eq!(
            to_wsl_unc_path("Ubuntu 24.04", "/home/user/repo").expect("unc"),
            r"\\wsl.localhost\Ubuntu 24.04\home\user\repo"
        );
        assert_eq!(
            to_wsl_unc_path("Pōrā código", "/").expect("root unc"),
            r"\\wsl.localhost\Pōrā código\"
        );
        assert!(to_wsl_unc_path("bad/distro", "/tmp").is_err());

        assert_eq!(
            parse_wsl_unc_path(r"\\wsl.localhost\Ubuntu 24.04\home\user\repo"),
            Some(("Ubuntu 24.04".to_owned(), "/home/user/repo".to_owned()))
        );
        assert_eq!(
            parse_wsl_unc_path(r"\\WSL$\Pōrā código"),
            Some(("Pōrā código".to_owned(), "/".to_owned()))
        );
        assert_eq!(parse_wsl_unc_path(r"\\wsl.localhost\..\etc"), None);

        assert_eq!(
            wsl_drvf_to_windows_path("/mnt/c/Users/me/project"),
            Some(r"C:\Users\me\project".to_owned())
        );
        assert_eq!(wsl_drvf_to_windows_path("/mnt/d"), Some(r"D:\".to_owned()));
        assert_eq!(wsl_drvf_to_windows_path("/mnt/C/Users"), None);
        assert_eq!(wsl_drvf_to_windows_path("/mnt/cc/Users"), None);
        assert_eq!(wsl_drvf_to_windows_path("/home/user"), None);

        assert_eq!(
            windows_path_to_wsl_mnt(r"C:\Users\me\repo"),
            Some("/mnt/c/Users/me/repo".to_owned())
        );
        assert_eq!(
            windows_path_to_wsl_mnt("D:/work/"),
            Some("/mnt/d/work".to_owned())
        );
        assert_eq!(windows_path_to_wsl_mnt("E:"), Some("/mnt/e".to_owned()));

        let translated = translate_project_location("Pōrā código", r"C:\Users\me\repo")
            .expect("translate drive path");
        assert_eq!(translated.kind, "wsl");
        assert_eq!(translated.distro, "Pōrā código");
        assert_eq!(translated.linux_path, "/mnt/c/Users/me/repo");
        assert_eq!(
            translated.unc_path,
            r"\\wsl.localhost\Pōrā código\mnt\c\Users\me\repo"
        );
        assert_eq!(translated.host_fs_path, r"C:\Users\me\repo");

        let from_unc =
            translate_project_location("Ubuntu 24.04", r"\\wsl.localhost\Ubuntu 24.04\home\me\app")
                .expect("translate unc path");
        assert_eq!(from_unc.linux_path, "/home/me/app");
        assert_eq!(
            from_unc.host_fs_path,
            r"\\wsl.localhost\Ubuntu 24.04\home\me\app"
        );
        assert!(translate_project_location("Other", r"\\wsl.localhost\Ubuntu\home\me").is_err());
    }

    #[test]
    fn atomic_staging_deduplicates_reuses_and_prunes_bounded_generations() {
        let dir = tempfile::tempdir().expect("tempdir");
        let src_dir = dir.path().join("src");
        let staging_root = dir.path().join("staging");
        fs::create_dir_all(&src_dir).expect("mkdir src");

        let exec_v1 = src_dir.join("wslexec-v1");
        let wslfs_v1 = src_dir.join("wslfs-v1");
        fs::write(&exec_v1, b"wslexec-binary-v1").expect("write exec v1");
        fs::write(&wslfs_v1, b"wslfs-binary-v1").expect("write wslfs v1");

        let artifacts_v1 = vec![
            StagingArtifactInput {
                name: WSLEXEC_BINARY_NAME.to_owned(),
                source_path: exec_v1.clone(),
            },
            StagingArtifactInput {
                name: WSLFS_BINARY_NAME.to_owned(),
                source_path: wslfs_v1.clone(),
            },
        ];

        let first = stage_helpers(&staging_root, &artifacts_v1).expect("stage v1");
        assert!(!first.reused);
        assert_eq!(first.content_key.len(), 64);
        assert_eq!(
            fs::read(
                first
                    .staged_paths
                    .get(WSLEXEC_BINARY_NAME)
                    .expect("wslexec")
            )
            .expect("read"),
            b"wslexec-binary-v1"
        );

        let second = stage_helpers(&staging_root, &artifacts_v1).expect("reuse v1");
        assert!(second.reused);
        assert_eq!(second.content_key, first.content_key);

        // Ensure distinct mtimes across generations before staging v2 & v3.
        thread::sleep(Duration::from_millis(20));
        let exec_v2 = src_dir.join("wslexec-v2");
        fs::write(&exec_v2, b"wslexec-binary-v2").expect("write exec v2");
        let v2 = stage_helpers(
            &staging_root,
            &[StagingArtifactInput {
                name: WSLEXEC_BINARY_NAME.to_owned(),
                source_path: exec_v2,
            }],
        )
        .expect("stage v2");
        assert!(!v2.reused);
        assert_ne!(v2.content_key, first.content_key);

        thread::sleep(Duration::from_millis(20));
        let exec_v3 = src_dir.join("wslexec-v3");
        fs::write(&exec_v3, b"wslexec-binary-v3").expect("write exec v3");
        let v3 = stage_helpers(
            &staging_root,
            &[StagingArtifactInput {
                name: WSLEXEC_BINARY_NAME.to_owned(),
                source_path: exec_v3,
            }],
        )
        .expect("stage v3");
        assert!(!v3.reused);

        let pruned = prune_staged_generations(&staging_root, 2).expect("prune");
        assert_eq!(
            pruned.kept,
            vec![v3.content_key.clone(), v2.content_key.clone()]
        );
        assert_eq!(pruned.removed, vec![first.content_key.clone()]);
        assert_eq!(pruned.removed_count, 1);
        assert!(!Path::new(&first.generation_dir).exists());
        assert!(Path::new(&v2.generation_dir).exists());
        assert!(Path::new(&v3.generation_dir).exists());
    }

    #[test]
    fn host_access_parses_resolv_conf_and_skips_loopback_and_dns_tunneling() {
        let resolv = "\
# Generated by WSL
nameserver 10.255.255.254
nameserver 127.0.0.1
nameserver ::1
nameserver 172.24.160.1 # comment
nameserver 172.24.160.1
nameserver 192.168.50.1
";
        let resolved =
            resolve_host_access("Ubuntu 24.04", Some(4242), Some(resolv)).expect("host access");
        assert_eq!(resolved.kind, "gateway");
        assert_eq!(resolved.ip.as_deref(), Some("172.24.160.1"));
        assert_eq!(
            resolved.nameservers,
            vec!["172.24.160.1".to_owned(), "192.168.50.1".to_owned()]
        );
        assert_eq!(resolved.candidates.len(), 2);
        assert_eq!(
            resolved.candidates[0].url.as_deref(),
            Some("http://172.24.160.1:4242")
        );

        let none = resolve_host_access(
            "Ubuntu",
            Some(4242),
            Some("nameserver 10.255.255.254\nnameserver ::1\n"),
        )
        .expect("none host access");
        assert_eq!(none.kind, "none");
        assert_eq!(none.ip, None);
        assert!(none.candidates.is_empty());
    }

    #[test]
    fn codex_wsl_launch_keeps_credentials_and_shell_syntax_out_of_arguments() {
        let env = BTreeMap::from([
            ("LANG".to_owned(), "en_US.UTF-8".to_owned()),
            ("OPENAI_API_KEY".to_owned(), "private-key".to_owned()),
            (
                "PORACODE_BROWSER_TOKEN".to_owned(),
                "private-grant".to_owned(),
            ),
            ("WSLENV".to_owned(), "OPENAI_API_KEY".to_owned()),
        ]);
        let args = vec![
            "-c".to_owned(),
            "features.goals=true".to_owned(),
            "app-server".to_owned(),
        ];
        let spec = build_codex_wsl_launch(
            "Ubuntu 24.04",
            "/home/me/a b",
            "/home/me/bin/codex",
            &args,
            &env,
        )
        .expect("build WSL launch");
        assert_eq!(spec.program, "wsl.exe");
        assert_eq!(
            &spec.args[..10],
            [
                "-d",
                "Ubuntu 24.04",
                "--cd",
                "/home/me/a b",
                "--exec",
                "/usr/bin/env",
                "--",
                "LANG=en_US.UTF-8",
                "/bin/sh",
                "-c",
            ]
        );
        assert!(spec.args[10].starts_with(WSL_PROVIDER_PATH));
        assert_eq!(
            &spec.args[11..],
            [
                "poracode-codex",
                "/home/me/bin/codex",
                "-c",
                "features.goals=true",
                "app-server"
            ]
        );
        let literal = vec!["$(touch /tmp/nope)".to_owned(), "a'b".to_owned()];
        let spec = build_codex_wsl_launch("Ubuntu", "/tmp", "codex", &literal, &BTreeMap::new())
            .expect("build literal arguments");
        assert_eq!(&spec.args[12..], literal);
        assert!(spec.args[9].ends_with("exec \"$@\""));
    }

    #[test]
    fn codex_wsl_profile_home_is_native_and_credentials_are_shadowed() {
        let env = BTreeMap::from([
            ("CODEX_HOME".to_owned(), "/home/me/.codex work".to_owned()),
            ("OPENAI_API_KEY".to_owned(), "private-key".to_owned()),
            ("CODEX_OAUTH_TOKEN".to_owned(), "private-token".to_owned()),
        ]);
        let spec = build_codex_wsl_launch("Ubuntu", "/tmp", "codex", &[], &env)
            .expect("build profile launch");
        assert_eq!(
            &spec.args[7..12],
            [
                "CODEX_HOME=/home/me/.codex work",
                "OPENAI_API_KEY=",
                "CODEX_API_KEY=",
                "CODEX_ACCESS_TOKEN=",
                "CODEX_OAUTH_TOKEN=",
            ]
        );
        assert_eq!(spec.args.last().map(String::as_str), Some("codex"));
        for home in [
            "",
            "~/profile",
            "C:\\Users\\me\\profile",
            "/mnt/c/profile",
            "/mnt/C/profile",
            "/mnt//c/profile",
            "//server/share",
            "/home/../profile",
            "/home/me/\0profile",
        ] {
            let env = BTreeMap::from([("CODEX_HOME".to_owned(), home.to_owned())]);
            assert!(build_codex_wsl_launch("Ubuntu", "/tmp", "codex", &[], &env).is_err());
        }
    }

    #[test]
    fn codex_wsl_launch_rejects_non_linux_paths_and_invalid_values() {
        let env = BTreeMap::new();
        for command in [
            r"C:\\Users\\me\\codex.exe",
            "/mnt/c/bin/codex",
            "codex.exe",
            "../codex",
            "-flag",
            "A=B",
        ] {
            assert!(build_codex_wsl_launch("Ubuntu", "/tmp", command, &[], &env).is_err());
        }
        for cwd in ["relative", "/home/../tmp", "C:/tmp", "/tmp\0bad"] {
            assert!(build_codex_wsl_launch("Ubuntu", cwd, "codex", &[], &env).is_err());
        }
        assert!(build_codex_wsl_launch("../bad", "/tmp", "codex", &[], &env).is_err());
        assert!(
            build_codex_wsl_launch("Ubuntu", "/tmp", "codex", &["bad\0arg".to_owned()], &env)
                .is_err()
        );
        let invalid = BTreeMap::from([("LANG".to_owned(), "en_US;echo bad".to_owned())]);
        assert!(build_codex_wsl_launch("Ubuntu", "/tmp", "codex", &[], &invalid).is_err());
    }

    #[test]
    fn wsl_command_specs_launch_wslexec_and_wslfs() {
        let wslexec_spec = build_wslexec_command(
            "Pōrā código",
            "/root/.poracode/wsl-helpers/abc123",
            &["--mode".to_owned(), "commands".to_owned()],
        )
        .expect("wslexec spec");
        assert_eq!(wslexec_spec.program, "wsl.exe");
        assert_eq!(
            wslexec_spec.args,
            vec![
                "-d",
                "Pōrā código",
                "--exec",
                "/root/.poracode/wsl-helpers/abc123/poracode-wslexec",
                "--mode",
                "commands",
            ]
        );

        let wslfs_spec = build_wslfs_command(
            "Ubuntu 24.04",
            "/root/.poracode/wsl-helpers/abc123/poracode-wslfs",
            &["--stdio".to_owned()],
        )
        .expect("wslfs spec");
        assert_eq!(wslfs_spec.program, "wsl.exe");
        assert_eq!(
            wslfs_spec.args,
            vec![
                "-d",
                "Ubuntu 24.04",
                "--exec",
                "/root/.poracode/wsl-helpers/abc123/poracode-wslfs",
                "--stdio",
            ]
        );

        assert!(wslexec_process_command("Ubuntu", "/root/.poracode/bin", &[]).is_ok());
        assert!(wslfs_process_command("Ubuntu", "/root/.poracode/bin", &[]).is_ok());
        assert!(build_wslexec_command("bad/name", "/root/.poracode/bin", &[]).is_err());
        assert!(build_wslfs_command("Ubuntu", "relative/path", &[]).is_err());
    }

    #[test]
    fn serve_wsl_staging_handles_all_ndjson_operations() {
        let dir = tempfile::tempdir().expect("tempdir");
        let src_bin = dir.path().join("poracode-hook");
        fs::write(&src_bin, b"hook-bytes").expect("write hook");
        let staging_root = dir.path().join("helpers");

        let requests = [
            json!({ "id": "1", "op": "ping" }),
            json!({ "id": "2", "op": "uncPath", "distro": "Ubuntu 24.04", "linuxPath": "/home/me/app" }),
            json!({ "id": "3", "op": "projectLocation", "distro": "Pōrā código", "windowsPath": r"C:\Work\Proj" }),
            json!({
                "id": "4",
                "op": "stage",
                "stagingRoot": staging_root,
                "artifacts": [{ "name": "poracode-hook", "sourcePath": src_bin }]
            }),
            json!({
                "id": "5",
                "op": "prune",
                "stagingRoot": staging_root,
                "keepCount": 1
            }),
            json!({
                "id": "6",
                "op": "wslCommandSpec",
                "distro": "Ubuntu 24.04",
                "tool": "wslexec",
                "stagedPath": "/root/.poracode/wsl-helpers/k1",
                "args": ["--hello"]
            }),
            json!({
                "id": "7",
                "op": "hostAccess",
                "distro": "Ubuntu 24.04",
                "port": 8080,
                "resolvConfText": "nameserver 172.20.144.1\n"
            }),
            json!({ "id": "8", "op": "uncPath", "distro": "../bad", "linuxPath": "/tmp" }),
        ];

        let input = requests
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let mut output = Vec::new();
        serve_wsl_staging_io(Cursor::new(input.as_bytes()), &mut output).expect("serve");

        let lines: Vec<Value> = String::from_utf8(output)
            .expect("utf8")
            .lines()
            .map(|line| serde_json::from_str(line).expect("json reply"))
            .collect();
        assert_eq!(lines.len(), 8);
        assert_eq!(lines[0], json!({ "id": "1", "ok": true }));
        assert_eq!(lines[1]["ok"], true);
        assert_eq!(
            lines[1]["uncPath"],
            r"\\wsl.localhost\Ubuntu 24.04\home\me\app"
        );
        assert_eq!(lines[2]["linuxPath"], "/mnt/c/Work/Proj");
        assert_eq!(lines[3]["ok"], true);
        assert_eq!(lines[3]["reused"], false);
        assert_eq!(lines[4]["removedCount"], 0);
        assert_eq!(lines[5]["program"], "wsl.exe");
        assert_eq!(
            lines[5]["args"],
            json!([
                "-d",
                "Ubuntu 24.04",
                "--exec",
                "/root/.poracode/wsl-helpers/k1/poracode-wslexec",
                "--hello"
            ])
        );
        assert_eq!(lines[6]["kind"], "gateway");
        assert_eq!(lines[6]["ip"], "172.20.144.1");
        assert_eq!(lines[7]["ok"], false);
        assert_eq!(lines[7]["id"], "8");
    }
}
