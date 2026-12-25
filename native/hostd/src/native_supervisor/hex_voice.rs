//! Managed `hex` (v3.4.0) speech-to-text engine installer and loopback API v2
//! daemon client (`hex service --embedded`) for `DetectionUsageService`.
//!
//! Replaces the previous `"0.2.0"` / empty-catalog stub with real platform
//! asset resolution, pinned SHA-256 download via [`crate::runtime_download`],
//! ELF/PE/ZIP header & startup verification, SSE model preparation, and async
//! 16 kHz mono PCM WAV transcription.

use std::collections::HashMap;
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use url::Url;
use uuid::Uuid;

pub(super) mod lifecycle;

use self::lifecycle::{DaemonSlot, Preload};
use super::binary_exec;
use super::detection::binary::{invalidate_binary_caches, resolve_binary};
use super::detection_usage::{
    HEX_MAX_AUDIO_BYTES, HexVoiceJob, is_valid_wav_16khz, now_ms, prune_hex_jobs,
};

pub(super) const HEX_ENGINE_VERSION: &str = "3.4.0";
const HEX_RELEASE_PREFIX: &str = "https://github.com/anomalyco/hex/releases/download/v3.4.0/";
const HEX_ENV_EXECUTABLE: &str = "PORACODE_HEX_EXECUTABLE";
const INSTALL_MAX_BYTES: u64 = 128 * 1024 * 1024;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
const HTTP_TIMEOUT: Duration = Duration::from_secs(60);
const INFERENCE_TIMEOUT: Duration = Duration::from_secs(3 * 60);
/// Preparing a model downloads it first.
const PREPARATION_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const MAX_HANDSHAKE_BYTES: usize = 16 * 1024;
const MAX_SSE_LINE_BYTES: usize = 64 * 1024;
const SIGNATURE_TIMEOUT: Duration = Duration::from_secs(30);
/// A host started from PowerShell 7 passes its PSModulePath to Windows
/// PowerShell, which then cannot autoload `Get-AuthenticodeSignature`.
const AUTHENTICODE_SCRIPT: &str = "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security'); $s = Get-AuthenticodeSignature -LiteralPath $env:PORACODE_HEX_VERIFY_PATH; if ($s.Status -ne 'Valid') { exit 1 }";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct HexEngineAsset {
    pub platform: &'static str,
    pub arch: &'static str,
    pub filename: &'static str,
    pub download_bytes: u64,
    pub sha256: &'static str,
    pub archive: bool,
}

pub(super) const HEX_ENGINE_ASSETS: &[HexEngineAsset] = &[
    HexEngineAsset {
        platform: "linux",
        arch: "x64",
        filename: "hex-3.4.0-linux-x64",
        download_bytes: 90_638_008,
        sha256: "7f8132a2202338c1b52c36113d23d7403cf91f220bcdbd9eec82bc726f5f8029",
        archive: false,
    },
    HexEngineAsset {
        platform: "linux",
        arch: "arm64",
        filename: "hex-3.4.0-linux-arm64",
        download_bytes: 81_168_104,
        sha256: "bd549e896874c417b841cd8e1e724bbaca59046978e0ad2b7e72921de4101e0c",
        archive: false,
    },
    HexEngineAsset {
        platform: "win32",
        arch: "x64",
        filename: "hex-3.4.0-windows-x64.exe",
        download_bytes: 87_241_648,
        sha256: "90bf9543dee8c3c799de95cbb4ccd1c05bcb29863c7212c1bd641979e287af9e",
        archive: false,
    },
    HexEngineAsset {
        platform: "win32",
        arch: "arm64",
        filename: "hex-3.4.0-windows-arm64.exe",
        download_bytes: 67_292_592,
        sha256: "9f31a38ced09e23d87d5a2e4977db3024de988275593f750f26ba6d8882b7a24",
        archive: false,
    },
    HexEngineAsset {
        platform: "darwin",
        arch: "arm64",
        filename: "hex-3.4.0-macos-arm64.zip",
        download_bytes: 35_098_476,
        sha256: "1ab0242dc3bb011c88568903cbf1e9d30310867a46f5168309853d6f8b4ca650",
        archive: true,
    },
];

const HEX_MIT_NOTICE: &str = "MIT License\n\nCopyright (c) 2026 Christopher Langton\n\n\
Permission is hereby granted, free of charge, to any person obtaining a copy\n\
of this software and associated documentation files (the \"Software\"), to deal\n\
in the Software without restriction, including without limitation the rights\n\
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell\n\
copies of the Software, and to permit persons to whom the Software is\n\
furnished to do so, subject to the following conditions:\n\n\
The above copyright notice and this permission notice shall be included in all\n\
copies or substantial portions of the Software.\n\n\
THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\n\
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\n\
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\n\
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\n\
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\n\
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\n\
SOFTWARE.\n";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActiveInstall {
    schema_version: u32,
    release: String,
    version: String,
    platform: String,
    arch: String,
}

fn asset_for_platform(platform: &str, arch: &str) -> Option<&'static HexEngineAsset> {
    HEX_ENGINE_ASSETS
        .iter()
        .find(|a| a.platform == platform && a.arch == arch)
}

fn executable_relative_path(platform: &str) -> PathBuf {
    if platform == "win32" {
        PathBuf::from("hex.exe")
    } else if platform == "darwin" {
        PathBuf::from("Hex.app")
            .join("Contents")
            .join("MacOS")
            .join("hex")
    } else {
        PathBuf::from("hex")
    }
}

fn verify_linux_elf(path: &Path, arch: &str) -> Result<(), &'static str> {
    let mut file = File::open(path).map_err(|_| "integrity")?;
    let mut hdr = [0u8; 20];
    let n = file.read(&mut hdr).map_err(|_| "integrity")?;
    if n < 20
        || hdr[0] != 0x7f
        || hdr[1] != b'E'
        || hdr[2] != b'L'
        || hdr[3] != b'F'
        || hdr[4] != 2
        || hdr[5] != 1
    {
        return Err("integrity");
    }
    let machine = u16::from_le_bytes([hdr[18], hdr[19]]);
    let expected = match arch {
        "x64" => 62,
        "arm64" => 183,
        _ => return Err("unsupported"),
    };
    if machine != expected {
        return Err("integrity");
    }
    Ok(())
}

fn verify_windows_pe(path: &Path, arch: &str) -> Result<(), &'static str> {
    let mut file = File::open(path).map_err(|_| "integrity")?;
    let size = file.metadata().map_err(|_| "integrity")?.len();
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos).map_err(|_| "integrity")?;
    if dos[0] != b'M' || dos[1] != b'Z' {
        return Err("integrity");
    }
    let pe_offset = u32::from_le_bytes([dos[0x3c], dos[0x3d], dos[0x3e], dos[0x3f]]) as u64;
    if pe_offset > 1024 * 1024 || pe_offset + 6 > size {
        return Err("integrity");
    }
    let mut pe = [0u8; 6];
    use std::io::{Seek, SeekFrom};
    file.seek(SeekFrom::Start(pe_offset))
        .map_err(|_| "integrity")?;
    file.read_exact(&mut pe).map_err(|_| "integrity")?;
    if pe[0] != b'P' || pe[1] != b'E' || pe[2] != 0 || pe[3] != 0 {
        return Err("integrity");
    }
    let machine = u16::from_le_bytes([pe[4], pe[5]]);
    let expected = match arch {
        "x64" => 0x8664,
        "arm64" => 0xaa64,
        _ => return Err("unsupported"),
    };
    if machine != expected {
        return Err("integrity");
    }
    Ok(())
}

fn verify_zip_header(path: &Path) -> Result<(), &'static str> {
    let mut file = File::open(path).map_err(|_| "integrity")?;
    let mut hdr = [0u8; 4];
    file.read_exact(&mut hdr).map_err(|_| "integrity")?;
    if hdr != [0x50, 0x4b, 0x03, 0x04] {
        return Err("integrity");
    }
    Ok(())
}

/// Checks the publisher's signature before the engine is ever run: the pinned
/// SHA-256 only proves the release page still serves what was pinned. Linux
/// releases are unsigned. `accepts` runs one verification tool.
fn verify_publisher(
    platform: &str,
    stage_dir: &Path,
    executable: &Path,
    accepts: &mut dyn FnMut(Command) -> bool,
) -> Result<(), &'static str> {
    let mut check = |command: Command, refusal: &'static str| {
        if accepts(command) {
            Ok(())
        } else {
            Err(refusal)
        }
    };
    if platform == "win32" {
        let mut command = binary_exec::hidden_command("powershell.exe");
        command
            .args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg(AUTHENTICODE_SCRIPT)
            .env("PORACODE_HEX_VERIFY_PATH", executable);
        check(command, "integrity")?;
    } else if platform == "darwin" {
        let app = stage_dir.join("Hex.app");
        let mut codesign = Command::new("codesign");
        codesign.args(["--verify", "--deep", "--strict"]).arg(&app);
        check(codesign, "integrity")?;
        let mut gatekeeper = Command::new("spctl");
        gatekeeper.args(["--assess", "--type", "execute"]).arg(&app);
        check(gatekeeper, "permission_denied")?;
        let mut lipo = Command::new("/usr/bin/lipo");
        lipo.args(["-verify_arch", "arm64"]).arg(executable);
        check(lipo, "integrity")?;
    }
    Ok(())
}

fn tool_accepts(command: Command) -> bool {
    binary_exec::run_command_with_timeout(command, SIGNATURE_TIMEOUT)
        .is_ok_and(|output| output.status.success())
}

fn install_io_code(error: std::io::Error) -> &'static str {
    use std::io::ErrorKind::{PermissionDenied, ReadOnlyFilesystem};
    if matches!(error.kind(), PermissionDenied | ReadOnlyFilesystem) {
        "permission_denied"
    } else {
        "unavailable"
    }
}

/// An install record names a release this build or an older one made.
fn is_supported_install(install: &ActiveInstall) -> bool {
    let newest = parse_version_tuple(HEX_ENGINE_VERSION);
    let version = &install.version;
    let readable = version.split('.').count() == 3 && parse_version_tuple(version).is_some();
    let id = install
        .release
        .strip_prefix(version.as_str())
        .and_then(|rest| rest.strip_prefix('-'));
    install.schema_version == 1
        && readable
        && parse_version_tuple(version) <= newest
        && id.is_some_and(|id| {
            id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
        })
}

fn parse_version_tuple(raw: &str) -> Option<(u32, u32, u32)> {
    let mut parts = raw.trim().split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().unwrap_or("0").parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

fn detect_linux_glibc_version() -> Option<String> {
    if cfg!(not(target_os = "linux")) {
        return None;
    }
    let out = Command::new("ldd").arg("--version").output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let first_line = text.lines().next()?;
    let last_token = first_line.split_whitespace().last()?;
    if parse_version_tuple(last_token).is_some() {
        Some(last_token.to_owned())
    } else {
        None
    }
}

fn platform_compatibility(
    platform: &str,
    arch: &str,
) -> (Option<&'static HexEngineAsset>, Option<&'static str>) {
    let Some(asset) = asset_for_platform(platform, arch) else {
        return (None, Some("unsupported"));
    };
    if platform == "linux" {
        match detect_linux_glibc_version()
            .as_deref()
            .and_then(parse_version_tuple)
        {
            Some(ver) if ver < (2, 36, 0) => return (Some(asset), Some("incompatible")),
            Some(_) => {}
            None => return (Some(asset), Some("unsupported")),
        }
    }
    (Some(asset), None)
}

#[derive(Default)]
struct InstallerState {
    installing: bool,
    progress: Option<u8>,
    last_error: Option<&'static str>,
    cancel_flag: Option<Arc<AtomicBool>>,
    worker: Option<JoinHandle<()>>,
}

struct HexEngineInstaller {
    managed_dir: PathBuf,
    platform: &'static str,
    arch: &'static str,
    state: Arc<Mutex<InstallerState>>,
}

impl HexEngineInstaller {
    fn new(managed_dir: PathBuf) -> Self {
        Self {
            managed_dir,
            platform: crate::platform_name(),
            arch: crate::arch_name(),
            state: Arc::new(Mutex::new(InstallerState::default())),
        }
    }

    fn read_active_install(&self) -> Option<ActiveInstall> {
        let raw = fs::read_to_string(self.managed_dir.join("active.json")).ok()?;
        let parsed: ActiveInstall = serde_json::from_str(&raw).ok()?;
        is_supported_install(&parsed).then_some(parsed)
    }

    fn managed_executable(&self) -> Option<PathBuf> {
        let active = self.read_active_install()?;
        if active.platform != self.platform || active.arch != self.arch {
            return None;
        }
        let exe = self
            .managed_dir
            .join("releases")
            .join(&active.release)
            .join(executable_relative_path(self.platform));
        if !exe.is_file() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&exe).ok()?.permissions().mode();
            if mode & 0o111 == 0 {
                return None;
            }
        }
        Some(exe)
    }

    /// The engine whoever runs the host chose for it.
    fn explicit_executable() -> Option<PathBuf> {
        let candidate = PathBuf::from(env::var(HEX_ENV_EXECUTABLE).ok()?.trim());
        (candidate.is_absolute() && candidate.is_file()).then_some(candidate)
    }

    fn path_executable(search_path_override: Option<&[PathBuf]>) -> Option<PathBuf> {
        if let Some(dirs) = search_path_override {
            super::detection::binary::resolve_binary_with_search("hex", Some(dirs))
        } else {
            resolve_binary("hex")
        }
    }

    fn active_executable(&self, search_path_override: Option<&[PathBuf]>) -> Option<PathBuf> {
        Self::explicit_executable()
            .or_else(|| self.managed_executable())
            .or_else(|| Self::path_executable(search_path_override))
    }

    fn snapshot(&self, search_path_override: Option<&[PathBuf]>) -> Value {
        let (asset, compat_err) = platform_compatibility(self.platform, self.arch);
        let download_bytes = asset.map(|a| a.download_bytes);
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.installing {
            let mut obj = Map::new();
            obj.insert("state".into(), json!("installing"));
            obj.insert("source".into(), json!("managed"));
            obj.insert("version".into(), Value::Null);
            obj.insert("availableVersion".into(), json!(HEX_ENGINE_VERSION));
            obj.insert("downloadBytes".into(), json!(download_bytes));
            if let Some(p) = state.progress {
                obj.insert("progress".into(), json!(p));
            }
            return Value::Object(obj);
        }
        let managed = self.managed_executable();
        if Self::explicit_executable().is_some()
            || (managed.is_none() && Self::path_executable(search_path_override).is_some())
        {
            return json!({
                "state": "installed",
                "source": "external",
                "version": Value::Null,
                "availableVersion": HEX_ENGINE_VERSION,
                "downloadBytes": download_bytes,
            });
        }
        let active_path = self.managed_dir.join("active.json");
        let active = self.read_active_install();
        if active.is_none() && active_path.exists() {
            return json!({
                "state": "error",
                "source": "managed",
                "version": Value::Null,
                "availableVersion": HEX_ENGINE_VERSION,
                "downloadBytes": download_bytes,
                "error": "incompatible",
            });
        }
        if let (Some(inst), Some(_), Some(err)) = (&active, &managed, compat_err) {
            let engine_state = if inst.version == HEX_ENGINE_VERSION {
                "unsupported"
            } else {
                "installed"
            };
            return json!({
                "state": engine_state,
                "source": "managed",
                "version": inst.version,
                "availableVersion": HEX_ENGINE_VERSION,
                "downloadBytes": download_bytes,
                "error": state.last_error.unwrap_or(err),
            });
        }
        if let Some(err) = compat_err {
            return json!({
                "state": "unsupported",
                "source": Value::Null,
                "version": Value::Null,
                "availableVersion": HEX_ENGINE_VERSION,
                "downloadBytes": download_bytes,
                "error": err,
            });
        }
        if let (Some(inst), Some(_)) = (&active, &managed) {
            let mut obj = Map::new();
            obj.insert("state".into(), json!("installed"));
            obj.insert("source".into(), json!("managed"));
            obj.insert("version".into(), json!(inst.version));
            obj.insert("availableVersion".into(), json!(HEX_ENGINE_VERSION));
            obj.insert("downloadBytes".into(), json!(download_bytes));
            if let Some(err) = state.last_error {
                obj.insert("error".into(), json!(err));
            }
            return Value::Object(obj);
        }
        if let Some(inst) = active {
            return json!({
                "state": "error",
                "source": "managed",
                "version": inst.version,
                "availableVersion": HEX_ENGINE_VERSION,
                "downloadBytes": download_bytes,
                "error": "integrity",
            });
        }
        if let Some(err) = state.last_error {
            return json!({
                "state": "error",
                "source": Value::Null,
                "version": Value::Null,
                "availableVersion": HEX_ENGINE_VERSION,
                "downloadBytes": download_bytes,
                "error": err,
            });
        }
        json!({
            "state": "missing",
            "source": Value::Null,
            "version": Value::Null,
            "availableVersion": HEX_ENGINE_VERSION,
            "downloadBytes": download_bytes,
        })
    }

    fn start_install(&self) -> Result<(), &'static str> {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.installing {
            return Err("busy");
        }
        let active_path = self.managed_dir.join("active.json");
        if active_path.exists() && self.read_active_install().is_none() {
            return Err("incompatible");
        }
        let (asset_opt, compat_err) = platform_compatibility(self.platform, self.arch);
        if let Some(err) = compat_err {
            return Err(err);
        }
        let asset = asset_opt.ok_or("unsupported")?;

        if let Some(prev) = guard.worker.take() {
            let _ = prev.join();
        }
        let cancel_flag = Arc::new(AtomicBool::new(false));
        guard.installing = true;
        guard.progress = Some(0);
        guard.last_error = None;
        guard.cancel_flag = Some(Arc::clone(&cancel_flag));

        let managed_dir = self.managed_dir.clone();
        let state_arc = Arc::clone(&self.state);
        let platform = self.platform;
        let arch = self.arch;

        let worker = thread::Builder::new()
            .name("poracode-hex-install".to_owned())
            .spawn(move || {
                let res = run_hex_install(
                    &managed_dir,
                    asset,
                    platform,
                    arch,
                    &cancel_flag,
                    &state_arc,
                );
                let mut st = state_arc.lock().unwrap_or_else(|p| p.into_inner());
                st.installing = false;
                st.cancel_flag = None;
                match res {
                    Ok(()) => {
                        st.progress = None;
                        st.last_error = None;
                    }
                    Err(code) => {
                        st.progress = None;
                        if code != "cancelled" {
                            st.last_error = Some(code);
                        }
                    }
                }
            });

        match worker {
            Ok(handle) => {
                guard.worker = Some(handle);
                Ok(())
            }
            Err(_) => {
                guard.installing = false;
                guard.progress = None;
                guard.cancel_flag = None;
                Err("download_failed")
            }
        }
    }

    fn installing(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .installing
    }

    fn cancel_install(&self) {
        let handle = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(flag) = &guard.cancel_flag {
                flag.store(true, Ordering::Release);
            }
            guard.worker.take()
        };
        if let Some(h) = handle {
            let _ = h.join();
        }
    }

    fn remove_managed(&self) -> Result<(), &'static str> {
        {
            let guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if guard.installing {
                return Err("busy");
            }
        }
        if self.managed_dir.exists() {
            fs::remove_dir_all(&self.managed_dir).map_err(|_| "unavailable")?;
        }
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        guard.last_error = None;
        Ok(())
    }
}

/// A new engine that cannot answer is the wrong engine, unless it was only slow
/// or refused by the system.
fn probe_code(code: &'static str) -> &'static str {
    match code {
        "timeout" | "permission_denied" => code,
        _ => "incompatible",
    }
}

fn run_hex_install(
    managed_dir: &Path,
    asset: &'static HexEngineAsset,
    platform: &str,
    arch: &str,
    cancel: &AtomicBool,
    state_arc: &Arc<Mutex<InstallerState>>,
) -> Result<(), &'static str> {
    if cancel.load(Ordering::Acquire) {
        return Err("cancelled");
    }
    fs::create_dir_all(managed_dir).map_err(install_io_code)?;
    let releases_dir = managed_dir.join("releases");
    fs::create_dir_all(&releases_dir).map_err(install_io_code)?;

    let stage_dir = managed_dir.join(format!(".staging-{}", Uuid::new_v4()));
    fs::create_dir_all(&stage_dir).map_err(install_io_code)?;

    let outcome = (|| -> Result<(), &'static str> {
        let archive_path = stage_dir.join(asset.filename);
        let url = format!("{HEX_RELEASE_PREFIX}{}", asset.filename);
        let (bytes, _) = crate::runtime_download::download_verified(
            &url,
            &archive_path,
            Some(asset.sha256),
            INSTALL_MAX_BYTES,
            |rx, total| {
                let denom = if total > 0 {
                    total
                } else {
                    asset.download_bytes
                };
                if let Some(q) = rx.saturating_mul(99).checked_div(denom) {
                    let pct = q.min(99) as u8;
                    if let Ok(mut st) = state_arc.lock() {
                        st.progress = Some(pct);
                    }
                }
            },
            Some(cancel),
        )
        .map_err(|err| {
            if err == "cancelled" {
                "cancelled"
            } else if err.starts_with("sha256") || err == "empty-body" || err == "too-large" {
                "integrity"
            } else {
                "download_failed"
            }
        })?;
        if bytes != asset.download_bytes {
            return Err("integrity");
        }
        if cancel.load(Ordering::Acquire) {
            return Err("cancelled");
        }

        let target_exe = stage_dir.join(executable_relative_path(platform));
        if asset.archive {
            verify_zip_header(&archive_path)?;
            if platform == "darwin" {
                let mut cmd = Command::new("ditto");
                cmd.args([
                    "-x",
                    "-k",
                    &archive_path.to_string_lossy(),
                    &stage_dir.to_string_lossy(),
                ]);
                let output = binary_exec::run_command_with_timeout(cmd, Duration::from_secs(60))
                    .map_err(|_| "integrity")?;
                if !output.status.success() {
                    return Err("integrity");
                }
            } else {
                return Err("unsupported");
            }
            let _ = fs::remove_file(&archive_path);
        } else {
            if platform == "linux" {
                verify_linux_elf(&archive_path, arch)?;
            } else if platform == "win32" {
                verify_windows_pe(&archive_path, arch)?;
            }
            if archive_path != target_exe {
                fs::rename(&archive_path, &target_exe).map_err(install_io_code)?;
            }
        }

        if !target_exe.is_file() {
            return Err("integrity");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&target_exe)
                .map_err(install_io_code)?
                .permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&target_exe, perms).map_err(install_io_code)?;
        }
        verify_publisher(platform, &stage_dir, &target_exe, &mut tool_accepts)?;
        if cancel.load(Ordering::Acquire) {
            return Err("cancelled");
        }
        let _ = fs::write(stage_dir.join("LICENSE-MIT.txt"), HEX_MIT_NOTICE);

        // Probe the newly unpacked binary by starting `hex service --embedded` + `GET /models`.
        let client = HexDaemonClient::spawn(&target_exe).map_err(probe_code)?;
        let probe_res = client.list_models(Some("en"));
        client.shutdown();
        probe_res.map_err(probe_code)?;

        let release_id = format!("{HEX_ENGINE_VERSION}-{}", Uuid::new_v4());
        let promoted = releases_dir.join(&release_id);
        fs::rename(&stage_dir, &promoted).map_err(install_io_code)?;

        let active = ActiveInstall {
            schema_version: 1,
            release: release_id.clone(),
            version: HEX_ENGINE_VERSION.to_owned(),
            platform: platform.to_owned(),
            arch: arch.to_owned(),
        };
        let encoded = serde_json::to_string_pretty(&active).map_err(|_| "unavailable")?;
        let active_tmp = managed_dir.join(format!(".active-{}.tmp", Uuid::new_v4()));
        fs::write(&active_tmp, encoded).map_err(install_io_code)?;
        crate::private_file::rename(&active_tmp, &managed_dir.join("active.json")).map_err(
            |_| {
                let _ = fs::remove_dir_all(&promoted);
                "unavailable"
            },
        )?;

        if let Ok(entries) = fs::read_dir(&releases_dir) {
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy() != release_id {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
        invalidate_binary_caches();
        Ok(())
    })();

    if stage_dir.exists() {
        let _ = fs::remove_dir_all(&stage_dir);
    }
    outcome
}

// ── Loopback Hex Daemon Client (`hex service --embedded`, API v2) ─────────

/// A request that failed says why in a code the client can show.
fn request_code(error: &ureq::Error) -> &'static str {
    match error {
        ureq::Error::Timeout(_) => "timeout",
        ureq::Error::Io(error) => read_code(error),
        _ => "failed",
    }
}

fn read_code(error: &std::io::Error) -> &'static str {
    let timed_out = error.kind() == std::io::ErrorKind::TimedOut
        || matches!(
            error.get_ref().and_then(|inner| inner.downcast_ref()),
            Some(ureq::Error::Timeout(_))
        );
    if timed_out { "timeout" } else { "failed" }
}

pub(super) struct HexDaemonClient {
    executable: PathBuf,
    base_url: String,
    token: String,
    http_agent: ureq::Agent,
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    closed: AtomicBool,
}

impl HexDaemonClient {
    pub(super) fn spawn(executable: &Path) -> Result<Self, &'static str> {
        let mut cmd = command_for_hex(executable, &["service".to_owned(), "--embedded".to_owned()]);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = cmd.spawn().map_err(install_io_code)?;
        let stdin = child.stdin.take();
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("unavailable");
        };

        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            let res = reader
                .by_ref()
                .take(MAX_HANDSHAKE_BYTES as u64)
                .read_line(&mut line)
                .map_err(|e| e.to_string())
                .map(|_| line);
            let _ = tx.send(res);
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
        });

        let line = match rx.recv_timeout(STARTUP_TIMEOUT) {
            Ok(Ok(l)) => l,
            Ok(Err(_)) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("unavailable");
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("timeout");
            }
        };

        let endpoint = match parse_handshake_line(line.trim(), Some(child.id())) {
            Ok(endpoint) => endpoint,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("incompatible");
            }
        };
        let http_agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .proxy(None)
            .max_idle_connections(0)
            .timeout_global(Some(HTTP_TIMEOUT))
            .build()
            .into();

        Ok(Self {
            executable: executable.to_path_buf(),
            base_url: endpoint.0,
            token: endpoint.1,
            http_agent,
            child: Mutex::new(Some(child)),
            stdin: Mutex::new(stdin),
            closed: AtomicBool::new(false),
        })
    }

    #[cfg(test)]
    fn from_mock_endpoint(url: String, token: String) -> Self {
        Self::from_mock_endpoint_bounded(url, token, HTTP_TIMEOUT)
    }

    #[cfg(test)]
    fn from_mock_endpoint_bounded(url: String, token: String, bound: Duration) -> Self {
        let http_agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .proxy(None)
            .max_idle_connections(0)
            .timeout_global(Some(bound))
            .build()
            .into();
        Self {
            executable: PathBuf::from("mock-hex"),
            base_url: url,
            token,
            http_agent,
            child: Mutex::new(None),
            stdin: Mutex::new(None),
            closed: AtomicBool::new(false),
        }
    }

    pub(super) fn list_models(&self, language: Option<&str>) -> Result<Vec<Value>, &'static str> {
        let path = match language.filter(|s| !s.is_empty()) {
            Some(lang) => {
                let enc: String = form_urlencoded::byte_serialize(lang.as_bytes()).collect();
                format!("/models?language={enc}")
            }
            None => "/models".to_owned(),
        };
        let url = format!("{}{path}", self.base_url.trim_end_matches('/'));
        let resp = self
            .http_agent
            .get(&url)
            .header("Authorization", &format!("Bearer {}", self.token))
            .header("Accept", "application/json")
            .call()
            .map_err(|e| request_code(&e))?;
        let status = resp.status().as_u16();
        let mut raw = Vec::new();
        resp.into_body()
            .as_reader()
            .take(4 * 1024 * 1024)
            .read_to_end(&mut raw)
            .map_err(|e| read_code(&e))?;
        if status >= 400 {
            return Err("failed");
        }
        let parsed: Value = serde_json::from_slice(&raw).map_err(|_| "failed")?;
        let arr = parsed.as_array().ok_or("failed")?;
        Ok(arr
            .iter()
            .filter(|m| {
                m["id"].as_str().is_some()
                    && m["name"].as_str().is_some()
                    && m["installed"].is_boolean()
            })
            .cloned()
            .collect())
    }

    pub(super) fn prepare_model(
        &self,
        model_id: &str,
        language: Option<&str>,
        mut on_progress: impl FnMut(u8),
        cancel: Option<&AtomicBool>,
    ) -> Result<(), &'static str> {
        let enc_id: String = form_urlencoded::byte_serialize(model_id.as_bytes()).collect();
        let path = match language.filter(|s| !s.is_empty()) {
            Some(lang) => {
                let enc_lang: String = form_urlencoded::byte_serialize(lang.as_bytes()).collect();
                format!("/models/{enc_id}/prepare?language={enc_lang}")
            }
            None => format!("/models/{enc_id}/prepare"),
        };
        let url = format!("{}{path}", self.base_url.trim_end_matches('/'));
        let resp = self
            .http_agent
            .post(&url)
            .config()
            .timeout_global(Some(PREPARATION_TIMEOUT))
            .build()
            .header("Authorization", &format!("Bearer {}", self.token))
            .header("Accept", "text/event-stream")
            .send(&[] as &[u8])
            .map_err(|e| request_code(&e))?;
        let status = resp.status().as_u16();
        if status >= 400 {
            return Err("failed");
        }

        let mut reader = BufReader::new(resp.into_body().into_reader());
        let mut line = String::new();
        let mut data_buf: Vec<String> = Vec::new();
        let mut completed = false;
        loop {
            if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Err("cancelled");
            }
            line.clear();
            let n = reader
                .by_ref()
                .take(MAX_SSE_LINE_BYTES as u64)
                .read_line(&mut line)
                .map_err(|e| read_code(&e))?;
            if n == 0 {
                if !data_buf.is_empty() {
                    let payload = data_buf.join("\n");
                    if parse_prepare_sse_data(&payload, &mut on_progress).map_err(|_| "failed")? {
                        completed = true;
                    }
                }
                break;
            }
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                if !data_buf.is_empty() {
                    let payload = data_buf.join("\n");
                    data_buf.clear();
                    if parse_prepare_sse_data(&payload, &mut on_progress).map_err(|_| "failed")? {
                        completed = true;
                        break;
                    }
                }
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("data:") {
                data_buf.push(rest.trim_start().to_owned());
            }
        }
        if !completed {
            return Err("failed");
        }
        on_progress(100);
        Ok(())
    }

    pub(super) fn transcribe(
        &self,
        model_id: &str,
        language: Option<&str>,
        wav_bytes: &[u8],
    ) -> Result<String, &'static str> {
        let mut query = form_urlencoded::Serializer::new(String::new());
        query.append_pair("model", model_id);
        if let Some(lang) = language.filter(|s| !s.is_empty()) {
            query.append_pair("language", lang);
        }
        let url = format!(
            "{}/transcriptions?{}",
            self.base_url.trim_end_matches('/'),
            query.finish()
        );
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .proxy(None)
            .max_idle_connections(0)
            .timeout_global(Some(INFERENCE_TIMEOUT))
            .build()
            .into();
        let resp = agent
            .post(&url)
            .header("Authorization", &format!("Bearer {}", self.token))
            .header("Content-Type", "audio/wav")
            .header("Accept", "application/json")
            .send(wav_bytes)
            .map_err(|e| request_code(&e))?;
        let status = resp.status().as_u16();
        let mut raw = Vec::new();
        resp.into_body()
            .as_reader()
            .take(4 * 1024 * 1024)
            .read_to_end(&mut raw)
            .map_err(|e| read_code(&e))?;
        if status >= 400 {
            return Err("failed");
        }
        let parsed: Value = serde_json::from_slice(&raw).map_err(|_| "failed")?;
        let transcript = parsed["transcript"].as_str().ok_or("failed")?;
        Ok(transcript.to_owned())
    }

    /// Neither closed by us nor gone on its own.
    pub(super) fn alive(&self) -> bool {
        !self.closed.load(Ordering::Acquire)
            && self.child.lock().is_ok_and(|mut child| {
                child
                    .as_mut()
                    .is_none_or(|child| matches!(child.try_wait(), Ok(None)))
            })
    }

    pub(super) fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        drop(self.stdin.lock().ok().and_then(|mut s| s.take()));
        if let Ok(mut guard) = self.child.lock()
            && let Some(mut child) = guard.take()
        {
            let _ =
                binary_exec::wait_child_with_timeout(&mut child, Duration::from_millis(800), false);
        }
    }
}

impl Drop for HexDaemonClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(windows)]
fn command_for_hex(executable: &Path, args: &[String]) -> Command {
    use std::os::windows::process::CommandExt;
    let mut cmd = binary_exec::command_for_binary(executable, args);
    cmd.creation_flags(binary_exec::CREATE_NO_WINDOW);
    cmd
}

#[cfg(not(windows))]
fn command_for_hex(executable: &Path, args: &[String]) -> Command {
    binary_exec::command_for_binary(executable, args)
}

fn parse_handshake_line(line: &str, expected_pid: Option<u32>) -> Result<(String, String), String> {
    let val: Value =
        serde_json::from_str(line).map_err(|e| format!("Invalid HEX handshake JSON: {e}"))?;
    if val["apiVersion"].as_str() != Some("2") || val["type"].as_str() != Some("ready") {
        return Err("Incompatible HEX API version or invalid ready handshake".to_owned());
    }
    let url = val["url"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing HEX url in handshake".to_owned())?;
    let token = val["token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing HEX token in handshake".to_owned())?;
    let pid = val["pid"]
        .as_u64()
        .ok_or_else(|| "Missing HEX pid in handshake".to_owned())?;
    if let Some(exp) = expected_pid
        && pid != u64::from(exp)
    {
        return Err("HEX handshake reported mismatched pid".to_owned());
    }
    let parsed = Url::parse(url).map_err(|_| "Invalid HEX URL".to_owned())?;
    if parsed.scheme() != "http"
        || parsed.host_str() != Some("127.0.0.1")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("HEX service URL is not a loopback endpoint".to_owned());
    }
    Ok((url.to_owned(), token.to_owned()))
}

fn parse_prepare_sse_data(payload: &str, on_progress: &mut dyn FnMut(u8)) -> Result<bool, String> {
    let val: Value =
        serde_json::from_str(payload).map_err(|e| format!("Invalid HEX SSE JSON: {e}"))?;
    match val["type"].as_str() {
        Some("downloading") => {
            let rx = val["downloadedBytes"].as_f64().unwrap_or(0.0);
            let total = val["totalBytes"].as_f64().unwrap_or(0.0);
            if total > 0.0 {
                let pct = ((rx / total) * 100.0).clamp(0.0, 99.0) as u8;
                on_progress(pct);
            }
            Ok(false)
        }
        Some("verifying") => {
            on_progress(99);
            Ok(false)
        }
        Some("loading") => {
            on_progress(100);
            Ok(false)
        }
        Some("ok") => Ok(true),
        Some("error") => Err(val["error"]["message"]
            .as_str()
            .unwrap_or("HEX model prepare failed")
            .to_owned()),
        _ => Err("Unknown HEX SSE progress event".to_owned()),
    }
}

/// Settings names the machine that hears the recordings.
fn host_name() -> String {
    #[cfg(unix)]
    {
        let mut name = [0u8; 256];
        // SAFETY: the buffer is writable for exactly the supplied size.
        if unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len()) } == 0
            && let Some(name) = std::ffi::CStr::from_bytes_until_nul(&name)
                .ok()
                .and_then(|name| name.to_str().ok())
                .filter(|name| !name.is_empty())
        {
            return name.to_owned();
        }
    }
    env::var("COMPUTERNAME")
        .ok()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "localhost".to_owned())
}

// ── Runtime Coordinator owned by DetectionUsageService ────────────────────

pub(super) struct HexVoiceRuntime {
    installer: HexEngineInstaller,
    daemon: Arc<Mutex<DaemonSlot>>,
    job_cv: Arc<Condvar>,
    cancellations: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// The model load a recording started, for its transcription to join.
    preload: Mutex<Option<Preload>>,
    /// The latest preparation's job id.
    preparation: Mutex<Option<String>>,
    listing: AtomicUsize,
    #[cfg(test)]
    mock_daemon: Mutex<Option<String>>,
}

struct CancellationRegistration {
    id: String,
    flag: Arc<AtomicBool>,
    registrations: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl Drop for CancellationRegistration {
    fn drop(&mut self) {
        let mut registrations = self.registrations.lock().unwrap_or_else(|p| p.into_inner());
        if registrations
            .get(&self.id)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.flag))
        {
            registrations.remove(&self.id);
        }
    }
}

impl HexVoiceRuntime {
    fn register_cancellation(&self, id: &str) -> Option<CancellationRegistration> {
        let mut registrations = self.cancellations.lock().unwrap_or_else(|p| p.into_inner());
        if registrations.contains_key(id) {
            return None;
        }
        let flag = Arc::new(AtomicBool::new(false));
        registrations.insert(id.to_owned(), Arc::clone(&flag));
        Some(CancellationRegistration {
            id: id.to_owned(),
            flag,
            registrations: Arc::clone(&self.cancellations),
        })
    }

    pub(super) fn new(base_dir: &Path) -> Self {
        Self {
            installer: HexEngineInstaller::new(base_dir.join("hex-voice")),
            daemon: Arc::default(),
            job_cv: Arc::new(Condvar::new()),
            cancellations: Arc::new(Mutex::new(HashMap::new())),
            preload: Mutex::new(None),
            preparation: Mutex::new(None),
            listing: AtomicUsize::new(0),
            #[cfg(test)]
            mock_daemon: Mutex::new(None),
        }
    }

    pub(super) fn clean_shutdown(&self) {
        self.installer.cancel_install();
        self.close_daemon();
    }

    #[cfg(test)]
    pub(super) fn use_mock_daemon(&self, url: &str) {
        *self.mock_daemon.lock().unwrap_or_else(|p| p.into_inner()) = Some(url.to_owned());
    }

    fn ensure_daemon(
        &self,
        search_path_override: Option<&[PathBuf]>,
    ) -> Result<Arc<HexDaemonClient>, &'static str> {
        #[cfg(test)]
        let mock = self
            .mock_daemon
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        #[cfg(test)]
        let exe = match &mock {
            Some(_) => PathBuf::from("mock-hex"),
            None => self
                .installer
                .active_executable(search_path_override)
                .ok_or("unavailable")?,
        };
        #[cfg(not(test))]
        let exe = self
            .installer
            .active_executable(search_path_override)
            .ok_or("unavailable")?;
        let mut slot = self.daemon.lock().unwrap_or_else(|p| p.into_inner());
        Self::touch(&mut slot);
        if let Some(existing) = slot.client.as_ref()
            && existing.executable == exe
            && existing.alive()
        {
            return Ok(Arc::clone(existing));
        }
        if let Some(old) = slot.client.take() {
            old.shutdown();
        }
        #[cfg(test)]
        if let Some(url) = mock {
            let client = Arc::new(HexDaemonClient::from_mock_endpoint(url, "token".to_owned()));
            slot.client = Some(Arc::clone(&client));
            return Ok(client);
        }
        let client = Arc::new(HexDaemonClient::spawn(&exe)?);
        slot.client = Some(Arc::clone(&client));
        Ok(client)
    }

    pub(super) fn handle(
        &self,
        params: &Value,
        jobs: &Arc<Mutex<HashMap<String, HexVoiceJob>>>,
        search_path_override: Option<&[PathBuf]>,
    ) -> Result<Value, String> {
        self.expire_stale_uploads(jobs);
        let response = self.dispatch(params, jobs, search_path_override);
        lifecycle::watch(&self.daemon, jobs);
        response
    }

    fn dispatch(
        &self,
        params: &Value,
        jobs: &Arc<Mutex<HashMap<String, HexVoiceJob>>>,
        search_path_override: Option<&[PathBuf]>,
    ) -> Result<Value, String> {
        let busy = || self.busy(&jobs.lock().unwrap_or_else(|p| p.into_inner()));
        let Some(action) = params["action"].as_str() else {
            return Ok(json!({ "kind": "error", "code": "invalid_request" }));
        };
        match action {
            "setup" => Ok(json!({
                "kind": "setup",
                "setup": {
                    "hostName": host_name(),
                    "platform": crate::platform_name(),
                    "arch": crate::arch_name(),
                    "engine": self.installer.snapshot(search_path_override),
                    "preparation": self.preparation_json(jobs),
                }
            })),
            "install" | "remove_engine" | "list" if busy() => {
                Ok(json!({ "kind": "error", "code": "busy" }))
            }
            "install" => match self.installer.start_install() {
                Ok(()) => self.dispatch(&json!({ "action": "setup" }), jobs, search_path_override),
                Err(code) => Ok(json!({ "kind": "error", "code": code })),
            },
            "cancel_install" => {
                self.installer.cancel_install();
                self.dispatch(&json!({ "action": "setup" }), jobs, search_path_override)
            }
            "remove_engine" => {
                self.close_daemon();
                match self.installer.remove_managed() {
                    Ok(()) => {
                        self.dispatch(&json!({ "action": "setup" }), jobs, search_path_override)
                    }
                    Err(code) => Ok(json!({ "kind": "error", "code": code })),
                }
            }
            "list" => {
                let lang = params["language"].as_str().unwrap_or("en");
                self.listing.fetch_add(1, Ordering::AcqRel);
                let listed = self
                    .ensure_daemon(search_path_override)
                    .map(|daemon| daemon.list_models(Some(lang)));
                self.listing.fetch_sub(1, Ordering::AcqRel);
                match listed {
                    Err(code) => Ok(json!({ "kind": "error", "code": code })),
                    Ok(Ok(models)) => Ok(json!({ "kind": "catalog", "models": models })),
                    Ok(Err(code)) => {
                        self.close_daemon();
                        let code = if code == "failed" {
                            "unavailable"
                        } else {
                            code
                        };
                        Ok(json!({ "kind": "error", "code": code }))
                    }
                }
            }
            "prepare" => {
                let id = params["id"].as_str().unwrap_or("");
                let model = params["model"].as_str().unwrap_or(id);
                let lang = params["language"].as_str().unwrap_or("en");
                if model.trim().is_empty() {
                    return Ok(json!({ "kind": "error", "code": "invalid_request" }));
                }
                Ok(self.prepare(jobs, id, model, lang, search_path_override))
            }
            "begin" => {
                let id = params["id"]
                    .as_str()
                    .ok_or_else(|| "id is required".to_owned())?;
                let model = params["model"].as_str().unwrap_or("default");
                let language = params["language"].as_str().unwrap_or("en");
                Ok(self.begin(jobs, id, model, language, search_path_override))
            }
            "append" => {
                let id = params["id"].as_str().unwrap_or("");
                let offset = params["offset"].as_u64().unwrap_or(0) as usize;
                let b64 = params["audioBase64"].as_str().unwrap_or("");
                let Ok(chunk) = base64::engine::general_purpose::STANDARD.decode(b64) else {
                    return Ok(json!({ "kind": "error", "code": "invalid_request" }));
                };
                let mut map = jobs.lock().unwrap_or_else(|p| p.into_inner());
                let Some(job) = map.get_mut(id) else {
                    return Ok(json!({ "kind": "error", "code": "invalid_request" }));
                };
                if job.cancelled
                    || job.phase != "uploading"
                    || offset != job.audio_bytes.len()
                    || job.audio_bytes.len() + chunk.len() > HEX_MAX_AUDIO_BYTES
                {
                    return Ok(json!({ "kind": "error", "code": "invalid_request" }));
                }
                job.audio_bytes.extend_from_slice(&chunk);
                job.updated_at_ms = now_ms();
                Ok(json!({
                    "kind": "job",
                    "job": { "id": id, "phase": "uploading", "supportsWait": true }
                }))
            }
            "finish" => {
                let id = params["id"].as_str().unwrap_or("");
                let now = now_ms();
                let mut should_trim = false;
                let mut refusal = "unavailable";
                type AsyncFinishWork = (String, String, String, Vec<u8>, Arc<HexDaemonClient>);
                let async_work: Option<AsyncFinishWork> = {
                    let mut map = jobs.lock().unwrap_or_else(|p| p.into_inner());
                    let Some(job) = map.get_mut(id) else {
                        return Ok(json!({ "kind": "error", "code": "invalid_request" }));
                    };
                    if job.cancelled {
                        should_trim = job.release_audio_bytes();
                        job.updated_at_ms = now;
                        prune_hex_jobs(&mut map, now);
                        drop(map);
                        if should_trim {
                            crate::allocator::trim_memory();
                        }
                        return Ok(json!({ "kind": "cancelled" }));
                    }
                    if job.phase != "uploading" {
                        return Ok(json!({ "kind": "error", "code": "invalid_request" }));
                    }
                    if !is_valid_wav_16khz(&job.audio_bytes) {
                        job.phase = "error".to_owned();
                        job.error = Some("invalid_request".to_owned());
                        job.updated_at_ms = now;
                        should_trim = job.release_audio_bytes();
                        prune_hex_jobs(&mut map, now);
                        drop(map);
                        if should_trim {
                            crate::allocator::trim_memory();
                        }
                        return Ok(json!({ "kind": "error", "code": "invalid_request" }));
                    }
                    match self.ensure_daemon(search_path_override) {
                        Ok(daemon) => {
                            let wav_owned = std::mem::take(&mut job.audio_bytes);
                            job.audio_bytes.shrink_to_fit();
                            job.phase = "loading".to_owned();
                            job.progress = Some(0);
                            job.updated_at_ms = now;
                            Some((
                                job.id.clone(),
                                job.model.clone(),
                                job.language.clone(),
                                wav_owned,
                                daemon,
                            ))
                        }
                        Err(code) => {
                            refusal = code;
                            job.phase = "error".to_owned();
                            job.error = Some(code.to_owned());
                            job.updated_at_ms = now;
                            should_trim = job.release_audio_bytes();
                            prune_hex_jobs(&mut map, now);
                            None
                        }
                    }
                };
                if should_trim {
                    crate::allocator::trim_memory();
                }
                let Some((job_id, model, language, wav_bytes, daemon)) = async_work else {
                    return Ok(json!({ "kind": "error", "code": refusal }));
                };

                let (preload, cancellation) = match self.take_preload(&job_id) {
                    // A helper replaced since then has nothing loaded.
                    Some(preload) => (
                        Arc::ptr_eq(&preload.daemon, &daemon).then_some(preload.loaded),
                        Some(preload.cancellation),
                    ),
                    None => (None, self.register_cancellation(&job_id)),
                };
                let Some(cancellation) = cancellation else {
                    let mut map = jobs.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(job) = map.get_mut(&job_id)
                        && !job.cancelled
                    {
                        job.phase = "error".to_owned();
                        job.error = Some("busy".to_owned());
                        job.updated_at_ms = now_ms();
                    }
                    self.job_cv.notify_all();
                    return Ok(json!({ "kind": "error", "code": "busy" }));
                };
                // Cancellation can arrive between releasing the jobs lock and registration.
                if jobs
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get(&job_id)
                    .is_none_or(|job| job.cancelled)
                {
                    cancellation.flag.store(true, Ordering::Release);
                }
                let jobs_arc = Arc::clone(jobs);
                let cv_arc = Arc::clone(&self.job_cv);
                let spawned = thread::Builder::new()
                    .name(format!("poracode-hex-job-{job_id}"))
                    .spawn(move || {
                        run_transcription_job(
                            jobs_arc,
                            cv_arc,
                            Transcription {
                                model,
                                language,
                                wav_bytes,
                                daemon,
                                preload,
                                cancellation,
                            },
                        );
                    });
                if spawned.is_err() {
                    let mut map = jobs.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(job) = map.get_mut(&job_id)
                        && !job.cancelled
                    {
                        job.phase = "error".to_owned();
                        job.error = Some("unavailable".to_owned());
                        job.updated_at_ms = now_ms();
                    }
                    self.job_cv.notify_all();
                    return Ok(json!({ "kind": "error", "code": "unavailable" }));
                }

                Ok(json!({
                    "kind": "job",
                    "job": {
                        "id": job_id,
                        "phase": "loading",
                        "progress": 0,
                        "supportsWait": true,
                    }
                }))
            }
            "status" => self.job_status_json(params["id"].as_str().unwrap_or(""), jobs),
            "wait" => {
                let id = params["id"].as_str().unwrap_or("");
                let map = jobs.lock().unwrap_or_else(|p| p.into_inner());
                let (map, _) = self
                    .job_cv
                    .wait_timeout_while(map, Duration::from_secs(1), |map| {
                        map.get(id)
                            .is_some_and(|job| job.phase != "uploading" && !job.is_terminal())
                    })
                    .unwrap_or_else(|p| p.into_inner());
                match map.get(id) {
                    Some(job) => Ok(format_job_response(job)),
                    None => Ok(json!({ "kind": "error", "code": "invalid_request" })),
                }
            }

            "cancel" => {
                let id = params["id"].as_str().unwrap_or("");
                if let Some(flag) = self
                    .cancellations
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get(id)
                {
                    flag.store(true, Ordering::Release);
                }
                let now = now_ms();
                let mut running = false;
                let should_trim = if let Ok(mut map) = jobs.lock() {
                    let freed = if let Some(job) = map.get_mut(id) {
                        running = !job.is_terminal();
                        job.cancelled = true;
                        job.phase = "cancelled".to_owned();
                        job.updated_at_ms = now;
                        job.release_audio_bytes()
                    } else {
                        false
                    };
                    prune_hex_jobs(&mut map, now);
                    freed
                } else {
                    false
                };
                // Also unblocks a worker waiting on the helper.
                if running {
                    self.close_daemon();
                }
                self.job_cv.notify_all();
                if should_trim {
                    crate::allocator::trim_memory();
                }
                Ok(json!({ "kind": "cancelled" }))
            }
            _ => Ok(json!({ "kind": "error", "code": "invalid_request" })),
        }
    }

    fn job_status_json(
        &self,
        id: &str,
        jobs: &Mutex<HashMap<String, HexVoiceJob>>,
    ) -> Result<Value, String> {
        let map = jobs.lock().unwrap_or_else(|p| p.into_inner());
        let Some(job) = map.get(id) else {
            return Ok(json!({ "kind": "error", "code": "invalid_request" }));
        };
        Ok(format_job_response(job))
    }
}

fn format_job_response(job: &HexVoiceJob) -> Value {
    if job.cancelled {
        return json!({ "kind": "cancelled" });
    }
    // The wire job has no failed phase.
    if let Some(code) = &job.error {
        return json!({ "kind": "error", "code": code });
    }
    let mut obj = Map::new();
    obj.insert("id".into(), json!(job.id));
    obj.insert("phase".into(), json!(job.phase));
    if let Some(p) = job.progress {
        obj.insert("progress".into(), json!(p));
    }
    if let Some(ref t) = job.transcript {
        obj.insert("transcript".into(), json!(t));
    }
    obj.insert("supportsWait".into(), json!(true));
    json!({ "kind": "job", "job": Value::Object(obj) })
}

/// One finished recording and what is needed to transcribe it.
struct Transcription {
    model: String,
    language: String,
    wav_bytes: Vec<u8>,
    daemon: Arc<HexDaemonClient>,
    /// The load the recording started, if this helper is still doing it.
    preload: Option<Receiver<Result<(), &'static str>>>,
    cancellation: CancellationRegistration,
}

fn run_transcription_job(
    jobs: Arc<Mutex<HashMap<String, HexVoiceJob>>>,
    cv_arc: Arc<Condvar>,
    transcription: Transcription,
) {
    let Transcription {
        model,
        language,
        wav_bytes,
        daemon,
        preload,
        cancellation,
    } = transcription;
    let job_id = cancellation.id.as_str();
    let prepare = || {
        daemon.prepare_model(
            &model,
            Some(&language),
            |pct| {
                if let Ok(mut map) = jobs.lock()
                    && let Some(job) = map.get_mut(job_id)
                    && !job.cancelled
                {
                    job.progress = Some(pct);
                    job.updated_at_ms = now_ms();
                }
            },
            Some(&cancellation.flag),
        )
    };
    let prep_res = match preload {
        Some(loaded) => match loaded.recv_timeout(INFERENCE_TIMEOUT) {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => Err("timeout"),
            Err(RecvTimeoutError::Disconnected) => Err("failed"),
        },
        None => prepare(),
    };
    if let Err(code) = prep_res {
        drop(wav_bytes);
        crate::allocator::trim_memory();
        daemon.shutdown();
        if let Ok(mut map) = jobs.lock()
            && let Some(job) = map.get_mut(job_id)
            && !job.cancelled
        {
            job.phase = "error".to_owned();
            job.error = Some(code.to_owned());
            job.updated_at_ms = now_ms();
        }
        cv_arc.notify_all();
        return;
    }

    let should_transcribe = {
        let mut map = jobs.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(job) = map.get_mut(job_id)
            && !job.cancelled
            && !cancellation.flag.load(Ordering::Acquire)
        {
            job.phase = "transcribing".to_owned();
            job.progress = None;
            job.updated_at_ms = now_ms();
            true
        } else {
            false
        }
    };
    if !should_transcribe || cancellation.flag.load(Ordering::Acquire) {
        drop(wav_bytes);
        crate::allocator::trim_memory();
        cv_arc.notify_all();
        return;
    }

    let trans_res = daemon.transcribe(&model, Some(&language), &wav_bytes);
    drop(wav_bytes);
    crate::allocator::trim_memory();
    if trans_res.is_err() {
        daemon.shutdown();
    }

    if let Ok(mut map) = jobs.lock()
        && let Some(job) = map.get_mut(job_id)
        && !job.cancelled
    {
        match trans_res {
            Ok(transcript) => {
                job.phase = "done".to_owned();
                job.progress = Some(100);
                job.transcript = Some(transcript);
            }
            Err(code) => {
                job.phase = "error".to_owned();
                job.error = Some(code.to_owned());
            }
        }
        job.updated_at_ms = now_ms();
    }
    cv_arc.notify_all();
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::net::TcpListener;

    #[test]
    fn validates_handshake_elf_pe_zip_and_assets() {
        assert_eq!(HEX_ENGINE_ASSETS.len(), 5);
        assert!(asset_for_platform("win32", "x64").is_some());
        assert!(asset_for_platform("darwin", "arm64").is_some());
        assert!(asset_for_platform("linux", "arm64").is_some());

        let (url, token) = parse_handshake_line(
            r#"{"type":"ready","apiVersion":"2","url":"http://127.0.0.1:45555","token":"tok-1","pid":1234}"#,
            Some(1234),
        )
        .unwrap();
        assert_eq!(url, "http://127.0.0.1:45555");
        assert_eq!(token, "tok-1");
        assert!(parse_handshake_line(r#"{"type":"ready","apiVersion":"1"}"#, None).is_err());

        let dir = tempfile::tempdir().unwrap();
        let elf = dir.path().join("bin.elf");
        let mut elf_bytes = [0u8; 20];
        elf_bytes[0..4].copy_from_slice(b"\x7fELF");
        elf_bytes[4] = 2;
        elf_bytes[5] = 1;
        elf_bytes[18..20].copy_from_slice(&62u16.to_le_bytes());
        fs::write(&elf, elf_bytes).unwrap();
        assert!(verify_linux_elf(&elf, "x64").is_ok());
        assert!(verify_linux_elf(&elf, "arm64").is_err());

        let zip = dir.path().join("hex.zip");
        fs::write(&zip, [0x50, 0x4b, 0x03, 0x04, 0x00]).unwrap();
        assert!(verify_zip_header(&zip).is_ok());

        let pe = dir.path().join("hex.exe");
        let mut pe_bytes = vec![0u8; 128];
        pe_bytes[0] = b'M';
        pe_bytes[1] = b'Z';
        pe_bytes[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        pe_bytes[64..68].copy_from_slice(b"PE\0\0");
        pe_bytes[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
        fs::write(&pe, pe_bytes).unwrap();
        assert!(verify_windows_pe(&pe, "x64").is_ok());
        assert!(verify_windows_pe(&pe, "arm64").is_err());
    }

    #[test]
    fn an_install_record_this_build_cannot_read_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let installer = HexEngineInstaller::new(dir.path().to_path_buf());
        let record = |schema: u32, version: &str| {
            let release = format!("{version}-{}", Uuid::new_v4());
            json!({
                "schemaVersion": schema, "release": release, "version": version,
                "platform": "linux", "arch": "x64",
            })
            .to_string()
        };
        let path = dir.path().join("active.json");
        for older in ["3.4.0", "3.3.9"] {
            fs::write(&path, record(1, older)).unwrap();
            assert!(installer.read_active_install().is_some(), "{older}");
        }
        for unknown in [record(1, "3.5.0"), record(2, "3.4.0"), "{".to_owned()] {
            fs::write(&path, &unknown).unwrap();
            // Checked first: a readable record would start a real download.
            assert!(installer.read_active_install().is_none(), "{unknown}");
            assert_eq!(installer.start_install(), Err("incompatible"));
            assert_eq!(fs::read_to_string(&path).unwrap(), unknown);
        }
    }

    #[test]
    fn a_mac_engine_must_pass_every_signature_check() {
        let stage = Path::new("stage");
        let verify = |refused: &str| {
            let mut ran = Vec::new();
            let result = verify_publisher("darwin", stage, &stage.join("hex"), &mut |command| {
                let program = command.get_program().to_string_lossy().into_owned();
                let accepted = program != refused;
                ran.push(program);
                accepted
            });
            (result, ran)
        };
        let all = ["codesign", "spctl", "/usr/bin/lipo"].map(str::to_owned);
        assert_eq!(verify(""), (Ok(()), all.to_vec()));
        assert_eq!(verify("codesign"), (Err("integrity"), all[..1].to_vec()));
        assert_eq!(
            verify("spctl"),
            (Err("permission_denied"), all[..2].to_vec())
        );
        assert_eq!(verify("/usr/bin/lipo").0, Err("integrity"));
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_engine_without_a_valid_signature_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let unsigned = dir.path().join("hex.exe");
        fs::write(&unsigned, b"MZ unsigned fixture").unwrap();
        let system = env::var("SystemRoot").unwrap();
        let signed = Path::new(&system).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let verify = |path: &Path| verify_publisher("win32", dir.path(), path, &mut tool_accepts);

        assert_eq!(verify(&unsigned), Err("integrity"));
        assert_eq!(verify(&signed), Ok(()));
    }

    #[test]
    fn a_model_download_outlives_the_bound_on_ordinary_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0u8; 2048]);
            thread::sleep(Duration::from_millis(600));
            let body = "data: {\"type\":\"ok\"}\n\n";
            let _ = stream.write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            );
        });
        let daemon = HexDaemonClient::from_mock_endpoint_bounded(
            format!("http://{addr}"),
            "token".to_owned(),
            Duration::from_millis(100),
        );
        let prepared = daemon.prepare_model("base", Some("en"), |_| {}, None);
        server.join().unwrap();
        assert_eq!(prepared, Ok(()));
    }

    #[test]
    fn cancelled_preparation_never_starts_transcription() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (requested_tx, requested_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap();
            assert!(String::from_utf8_lossy(&buf[..n]).contains("/models/base/prepare"));
            requested_tx.send(()).unwrap();
            resume_rx.recv().unwrap();
            let body = "data: {\"type\":\"ok\"}\n\n";
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
            let (mut probe, _) = listener.accept().unwrap();
            let mut first = [0; 1];
            let submitted = probe.read(&mut first).unwrap() != 0;
            if submitted {
                let _ = probe.write_all(
                    b"HTTP/1.1 500 Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
            }
            submitted
        });
        let runtime = HexVoiceRuntime::new(Path::new("unused"));
        let cancellation = runtime.register_cancellation("job").unwrap();
        let jobs = Arc::new(Mutex::new(HashMap::new()));
        jobs.lock().unwrap().insert(
            "job".to_owned(),
            HexVoiceJob {
                id: "job".to_owned(),
                model: "base".to_owned(),
                language: "en".to_owned(),
                phase: "loading".to_owned(),
                progress: None,
                error: None,
                audio_bytes: Vec::new(),
                transcript: None,
                cancelled: false,
                updated_at_ms: now_ms(),
            },
        );
        let daemon = Arc::new(HexDaemonClient::from_mock_endpoint(
            format!("http://{addr}"),
            "token".to_owned(),
        ));
        let worker_jobs = Arc::clone(&jobs);
        let cv = Arc::clone(&runtime.job_cv);
        let worker = thread::spawn(move || {
            run_transcription_job(
                worker_jobs,
                cv,
                Transcription {
                    model: "base".to_owned(),
                    language: "en".to_owned(),
                    wav_bytes: b"RIFFdemo".to_vec(),
                    daemon,
                    preload: None,
                    cancellation,
                },
            );
        });
        requested_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let result = runtime
            .handle(&json!({"action": "cancel", "id": "job"}), &jobs, None)
            .unwrap();
        assert_eq!(result["kind"], "cancelled");
        resume_tx.send(()).unwrap();
        worker.join().unwrap();
        // An empty connection wakes the listener after a correctly cancelled job.
        let _ = std::net::TcpStream::connect(addr);
        assert!(
            !server.join().unwrap(),
            "transcription started after cancellation"
        );

        assert_eq!(jobs.lock().unwrap().get("job").unwrap().phase, "cancelled");
        assert!(runtime.cancellations.lock().unwrap().is_empty());
    }

    #[test]
    fn hex_daemon_client_list_prepare_sse_and_transcribe() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            // 1. GET /models
            {
                let (mut s, _) = listener.accept().unwrap();
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                assert!(req.contains("GET /models?language=en"));
                assert!(req.contains("Bearer sec-tok"));
                let body = r#"[{"id":"base","name":"Base","installed":true,"verified":true,"managed":true,"downloadBytes":140000000,"languages":["en"],"supportsLanguageDetection":false}]"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                s.write_all(resp.as_bytes()).unwrap();
            }
            // 2. POST /models/base/prepare (SSE)
            {
                let (mut s, _) = listener.accept().unwrap();
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).unwrap();
                let sse = concat!(
                    "data: {\"type\":\"downloading\",\"downloadedBytes\":50,\"totalBytes\":100}\n\n",
                    "data: {\"type\":\"verifying\"}\n\n",
                    "data: {\"type\":\"ok\"}\n\n"
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                    sse.len()
                );
                s.write_all(resp.as_bytes()).unwrap();
            }
            // 3. POST /transcriptions
            {
                let (mut s, _) = listener.accept().unwrap();
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_len = 0usize;
                loop {
                    let n = s.read(&mut tmp).unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none()
                        && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        let end = pos + 4;
                        header_end = Some(end);
                        for line in String::from_utf8_lossy(&buf[..end]).lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.eq_ignore_ascii_case("content-length")
                            {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    if let Some(end) = header_end
                        && buf.len() >= end + content_len
                    {
                        break;
                    }
                }
                let head = String::from_utf8_lossy(&buf[..header_end.unwrap()]);
                assert!(head.contains("POST /transcriptions?model=base&language=en"));
                let body = r#"{"transcript":"hello from hex","durationMs":120}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                s.write_all(resp.as_bytes()).unwrap();
            }
        });

        let client =
            HexDaemonClient::from_mock_endpoint(format!("http://{addr}"), "sec-tok".to_owned());
        let models = client.list_models(Some("en")).unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["id"], "base");

        let mut progress_seen = Vec::new();
        client
            .prepare_model("base", Some("en"), |p| progress_seen.push(p), None)
            .unwrap();
        assert!(progress_seen.contains(&50));
        assert!(progress_seen.contains(&99));
        assert_eq!(progress_seen.last().copied(), Some(100));

        let text = client.transcribe("base", Some("en"), b"RIFFdemo").unwrap();
        assert_eq!(text, "hello from hex");

        srv.join().unwrap();
    }

    #[cfg(unix)]
    fn script(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn an_engine_the_user_installed_wins_over_a_hex_on_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let path_dir = dir.path().join("bin");
        script(&path_dir.join("hex"), "exit 1");
        let search = [path_dir.clone()];
        let installer = HexEngineInstaller::new(dir.path().join("hex-voice"));
        let external = installer.snapshot(Some(&search));
        assert_eq!(external["source"], "external");
        assert!(external["version"].is_null(), "its version is not known");

        let release = format!("{HEX_ENGINE_VERSION}-{}", Uuid::new_v4());
        let managed = installer
            .managed_dir
            .join("releases")
            .join(&release)
            .join(executable_relative_path(installer.platform));
        script(&managed, "exit 1");
        let record = json!({
            "schemaVersion": 1, "release": release, "version": HEX_ENGINE_VERSION,
            "platform": installer.platform, "arch": installer.arch,
        });
        fs::write(
            installer.managed_dir.join("active.json"),
            record.to_string(),
        )
        .unwrap();
        assert_eq!(installer.active_executable(Some(&search)), Some(managed));
        assert_eq!(installer.snapshot(Some(&search))["source"], "managed");
    }

    #[test]
    fn setup_names_the_host_that_processes_recordings() {
        let runtime = HexVoiceRuntime::new(Path::new("unused"));
        let setup = runtime
            .handle(&json!({ "action": "setup" }), &Arc::default(), Some(&[]))
            .unwrap();
        let name = setup["setup"]["hostName"].as_str().unwrap();
        assert!(!name.is_empty());
        #[cfg(unix)]
        {
            let reported = Command::new("uname").arg("-n").output().unwrap().stdout;
            assert_eq!(name, String::from_utf8_lossy(&reported).trim());
        }
    }

    #[test]
    fn listing_models_without_an_engine_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = HexVoiceRuntime::new(dir.path());
        let listed = runtime
            .handle(
                &json!({ "action": "list", "language": "en" }),
                &Arc::default(),
                Some(&[]),
            )
            .unwrap();
        assert_eq!(listed, json!({ "kind": "error", "code": "unavailable" }));
    }

    #[cfg(unix)]
    #[test]
    fn an_engine_that_does_not_start_is_told_apart_from_a_missing_one() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        script(
            &bin.join("hex"),
            "echo '{\"apiVersion\":\"1\",\"type\":\"ready\"}'",
        );
        let runtime = HexVoiceRuntime::new(dir.path());
        let listed = runtime
            .handle(
                &json!({ "action": "list", "language": "en" }),
                &Arc::default(),
                Some(&[bin]),
            )
            .unwrap();
        assert_eq!(listed["code"], "incompatible", "{listed}");
    }

    #[test]
    fn a_silent_helper_is_a_timeout_not_a_missing_engine() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = HexDaemonClient::from_mock_endpoint_bounded(
            format!("http://{}", listener.local_addr().unwrap()),
            "token".to_owned(),
            Duration::from_millis(50),
        );
        assert_eq!(client.list_models(Some("en")), Err("timeout"));
    }
}
