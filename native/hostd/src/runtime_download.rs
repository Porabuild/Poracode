//! Bounded HTTPS downloads for runtime and provider artifacts.
//!
//! The helper accepts one request, streams to a unique sibling tempfile, and
//! publishes only a complete non-empty download whose optional digest matches.
//! It emits progress as JSONL and never includes URLs or filesystem paths in
//! error events. The caller supplies the sibling temp path so it can remove
//! abandoned downloads after forcefully terminating this helper.

use aws_lc_rs::digest::{Context, SHA256};
use serde::Deserialize;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MAX_DOWNLOAD_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const PROGRESS_INTERVAL: u64 = 256 * 1024;
const IO_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    url: String,
    dest_path: PathBuf,
    temp_path: PathBuf,
    max_bytes: u64,
    #[serde(default)]
    sha256: Option<String>,
    /// Ask for JSON from an address that also serves a page.
    #[serde(default)]
    json: bool,
}

/// Serve one bounded download request from stdin and emit JSONL events to
/// stdout. Cancellation is process-scoped: terminating this helper closes the
/// network and file handles and removes its unpublished sibling tempfile.
pub fn serve() -> Result<(), String> {
    let mut input = Vec::with_capacity(1024);
    io::stdin()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .map_err(|_| "unable to read runtime download request".to_owned())?;
    let request = if input.len() > MAX_REQUEST_BYTES {
        Err("request-too-large")
    } else {
        serde_json::from_slice::<Request>(&input).map_err(|_| "invalid-request")
    };
    match request {
        Ok(request) => match download(request) {
            Ok((bytes_received, sha256)) => emit(&serde_json::json!({
                "kind":"done", "bytesReceived":bytes_received, "sha256":sha256
            })),
            Err(error) => emit(&serde_json::json!({
                "kind":"error", "code":error.code,
                "status":error.status, "actualSha256":error.actual_sha256
            })),
        },
        Err(code) => emit(&serde_json::json!({"kind":"error", "code":code})),
    }
    .map_err(|_| "unable to write runtime download event".to_owned())
}

struct DownloadError {
    code: &'static str,
    status: Option<u16>,
    actual_sha256: Option<String>,
}

impl DownloadError {
    fn new(code: &'static str) -> Self {
        Self {
            code,
            status: None,
            actual_sha256: None,
        }
    }
}

pub(crate) fn download_verified(
    url: &str,
    dest_path: &Path,
    sha256: Option<&str>,
    max_bytes: u64,
    mut on_progress: impl FnMut(u64, u64),
    cancel: Option<&AtomicBool>,
) -> Result<(u64, String), String> {
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "destination-unavailable".to_owned())?;
    let temp_path = parent.join(format!(".poracode-download-{}.tmp", Uuid::new_v4()));
    let request = Request {
        url: url.to_owned(),
        dest_path: dest_path.to_path_buf(),
        temp_path,
        max_bytes: max_bytes.min(MAX_DOWNLOAD_BYTES),
        sha256: sha256.map(str::to_owned),
        json: false,
    };
    download_with_hooks(request, cancel, &mut |ev| {
        if ev.get("kind").and_then(serde_json::Value::as_str) == Some("progress") {
            let rx = ev["bytesReceived"].as_u64().unwrap_or(0);
            let total = ev["bytesTotal"].as_u64().unwrap_or(0);
            on_progress(rx, total);
        }
        Ok(())
    })
    .map_err(|err| match err.status {
        Some(status) => format!("{}:{status}", err.code),
        None => err.code.to_owned(),
    })
}

fn download(request: Request) -> Result<(u64, String), DownloadError> {
    download_with_hooks(request, None, &mut |value| {
        emit(&value).map_err(|_| DownloadError::new("output-failed"))
    })
}

fn download_with_hooks(
    request: Request,
    cancel: Option<&AtomicBool>,
    on_event: &mut dyn FnMut(serde_json::Value) -> Result<(), DownloadError>,
) -> Result<(u64, String), DownloadError> {
    validate_request(&request)?;
    let mut current = Url::parse(&request.url).map_err(|_| DownloadError::new("invalid-url"))?;
    let deadline = Instant::now() + REQUEST_TIMEOUT;
    let proxy_enabled = std::env::var("NODE_USE_ENV_PROXY").is_ok_and(|value| value == "1");
    let proxy_url = proxy_enabled
        .then(|| {
            std::env::var("HTTPS_PROXY")
                .ok()
                .or_else(|| std::env::var("https_proxy").ok())
        })
        .flatten();
    let no_proxy = proxy_enabled
        .then(|| {
            std::env::var("NO_PROXY")
                .ok()
                .or_else(|| std::env::var("no_proxy").ok())
        })
        .flatten();
    let mut output = TempFile::create(&request.dest_path, &request.temp_path)
        .map_err(|_| DownloadError::new("destination-unavailable"))?;
    let mut last_progress = 0u64;
    for redirects in 0..=MAX_REDIRECTS {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            return Err(DownloadError::new("cancelled"));
        }
        validate_url(&current)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(DownloadError::new("timeout"));
        }
        let proxy =
            poracode_forge_http::proxy_for(&current, proxy_url.as_deref(), no_proxy.as_deref())
                .map_err(|_| DownloadError::new("proxy-config"))?;
        let agent = build_agent(&current, proxy, remaining)?;
        let response = agent
            .get(current.as_str())
            .header("Accept-Encoding", "identity")
            .header(
                "Accept",
                if request.json {
                    "application/json"
                } else {
                    "*/*"
                },
            )
            .call()
            .map_err(|_| DownloadError::new("download-failed"))?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let location = response
                .headers()
                .get("location")
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| DownloadError::new("invalid-redirect"))?;
            if redirects == MAX_REDIRECTS {
                return Err(DownloadError::new("too-many-redirects"));
            }
            current = current
                .join(location)
                .map_err(|_| DownloadError::new("invalid-redirect"))?;
            validate_url(&current)?;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(DownloadError {
                code: "http-error",
                status: Some(status),
                actual_sha256: None,
            });
        }
        let bytes_total = response
            .headers()
            .get("content-length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        if bytes_total > request.max_bytes {
            return Err(DownloadError::new("too-large"));
        }
        let mut reader = response.into_body().into_reader();
        let mut buffer = vec![0u8; IO_CHUNK_BYTES];
        let mut bytes_received = 0u64;
        let mut hash = Context::new(&SHA256);
        loop {
            if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Err(DownloadError::new("cancelled"));
            }
            let count = reader
                .read(&mut buffer)
                .map_err(|_| DownloadError::new("download-failed"))?;
            if count == 0 {
                break;
            }
            bytes_received = bytes_received
                .checked_add(count as u64)
                .filter(|total| *total <= request.max_bytes)
                .ok_or_else(|| DownloadError::new("too-large"))?;
            output
                .write_chunk(&buffer[..count])
                .map_err(|_| DownloadError::new("destination-unavailable"))?;
            hash.update(&buffer[..count]);
            if bytes_received.saturating_sub(last_progress) >= PROGRESS_INTERVAL {
                on_event(serde_json::json!({
                    "kind":"progress", "bytesReceived":bytes_received,
                    "bytesTotal":bytes_total
                }))?;
                last_progress = bytes_received;
            }
        }
        if bytes_received == 0 {
            return Err(DownloadError::new("empty-body"));
        }
        on_event(serde_json::json!({"kind":"verify-start"}))?;
        let digest = hex_digest(hash.finish().as_ref());
        if request
            .sha256
            .as_deref()
            .is_some_and(|expected| !digest.eq_ignore_ascii_case(expected))
        {
            let mut error = DownloadError::new("sha256-mismatch");
            error.actual_sha256 = Some(digest);
            return Err(error);
        }
        output
            .commit(&request.dest_path)
            .map_err(|_| DownloadError::new("destination-unavailable"))?;
        on_event(serde_json::json!({
            "kind":"progress", "bytesReceived":bytes_received,
            "bytesTotal":if bytes_total == 0 { bytes_received } else { bytes_total }
        }))?;
        return Ok((bytes_received, digest));
    }
    Err(DownloadError::new("too-many-redirects"))
}

fn validate_request(request: &Request) -> Result<(), DownloadError> {
    if request.url.len() > 16 * 1024
        || request.dest_path.as_os_str().is_empty()
        || request.dest_path.as_os_str().len() > 32 * 1024
        || request.temp_path.as_os_str().is_empty()
        || request.temp_path.as_os_str().len() > 32 * 1024
        || request.max_bytes == 0
        || request.max_bytes > MAX_DOWNLOAD_BYTES
        || request
            .sha256
            .as_deref()
            .is_some_and(|value| !valid_sha256(value))
    {
        return Err(DownloadError::new("invalid-request"));
    }
    let destination = &request.dest_path;
    if !destination.is_absolute()
        || !request.temp_path.is_absolute()
        || destination.parent() != request.temp_path.parent()
        || destination == &request.temp_path
        || !request
            .temp_path
            .file_name()
            .and_then(std::ffi::OsStr::to_str)
            .is_some_and(|name| name.starts_with(".poracode-download-") && name.ends_with(".tmp"))
    {
        return Err(DownloadError::new("invalid-request"));
    }
    if std::fs::symlink_metadata(destination)
        .is_ok_and(|metadata| metadata.file_type().is_symlink() || !metadata.is_file())
    {
        return Err(DownloadError::new("invalid-destination"));
    }
    Ok(())
}

fn validate_url(url: &Url) -> Result<(), DownloadError> {
    let host = url
        .host_str()
        .ok_or_else(|| DownloadError::new("invalid-url"))?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some_and(|port| port != 443)
        || url.fragment().is_some()
        || host.parse::<std::net::IpAddr>().is_ok()
        || host.eq_ignore_ascii_case("localhost")
        || host.ends_with(".localhost")
        || host.ends_with(".local")
    {
        return Err(DownloadError::new("invalid-url"));
    }
    Ok(())
}

fn is_non_public_address(address: std::net::IpAddr) -> bool {
    match address {
        std::net::IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_broadcast()
                || ip.is_multicast()
                || a == 0
                || (a == 100 && (64..=127).contains(&b))
                || (a == 192 && (b == 0 || b == 168))
                || (a == 198 && (b == 18 || b == 19 || b == 51 && c == 100))
                || (a == 203 && b == 0 && c == 113)
        }
        std::net::IpAddr::V6(ip) => {
            let segments = ip.segments();
            let first = segments[0];
            ip.is_unspecified()
                || ip.is_loopback()
                || ip.is_multicast()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || (segments[0] == 0x2001 && segments[1] == 0x0db8)
                || ip
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| is_non_public_address(std::net::IpAddr::V4(mapped)))
        }
    }
}

fn build_agent(
    url: &Url,
    proxy: Option<ureq::Proxy>,
    timeout: Duration,
) -> Result<ureq::Agent, DownloadError> {
    use ureq::unversioned::resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver};
    use ureq::unversioned::transport::{DefaultConnector, NextTimeout};

    #[derive(Debug)]
    struct ValidatedResolver {
        target_host: String,
    }

    impl Resolver for ValidatedResolver {
        fn resolve(
            &self,
            uri: &hyper::Uri,
            config: &ureq::config::Config,
            timeout: NextTimeout,
        ) -> Result<ResolvedSocketAddrs, ureq::Error> {
            let resolved = DefaultResolver::default().resolve(uri, config, timeout)?;
            let mut checked = self.empty();
            let is_target = uri
                .host()
                .is_some_and(|host| host.eq_ignore_ascii_case(&self.target_host));
            for address in resolved.iter().copied() {
                if is_target && is_non_public_address(address.ip()) {
                    return Err(ureq::Error::HostNotFound);
                }
                checked.push(address);
            }
            if checked.is_empty() {
                Err(ureq::Error::HostNotFound)
            } else {
                Ok(checked)
            }
        }
    }

    let target_host = url
        .host_str()
        .ok_or_else(|| DownloadError::new("invalid-url"))?
        .to_owned();
    let config = ureq::config::Config::builder()
        .proxy(proxy)
        .http_status_as_error(false)
        .max_redirects(0)
        .max_idle_connections(0)
        .user_agent("Poracode-Runtime-Download/1.0")
        .accept("application/octet-stream, */*")
        .tls_config(
            poracode_forge_http::tls_config().map_err(|_| DownloadError::new("tls-unavailable"))?,
        )
        .timeout_global(Some(timeout))
        .build();
    Ok(ureq::Agent::with_parts(
        config,
        DefaultConnector::default(),
        ValidatedResolver { target_host },
    ))
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn hex_digest(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(output, "{byte:02x}");
    }
    output
}

fn emit(value: &serde_json::Value) -> io::Result<()> {
    let stdout = io::stdout();
    let mut output = stdout.lock();
    serde_json::to_writer(&mut output, value)?;
    output.write_all(b"\n")?;
    output.flush()
}

struct TempFile {
    path: PathBuf,
    file: Option<std::fs::File>,
    committed: bool,
}

impl TempFile {
    fn create(destination: &Path, path: &Path) -> io::Result<Self> {
        use std::fs::OpenOptions;
        let parent = destination
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing parent"))?;
        if path.parent() != Some(parent) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "temp path is not a sibling",
            ));
        }
        std::fs::create_dir_all(parent)?;
        let mut options = OpenOptions::new();
        options.write(true).read(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(path)?;
        Ok(Self {
            path: path.to_path_buf(),
            file: Some(file),
            committed: false,
        })
    }

    fn write_chunk(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.file
            .as_mut()
            .ok_or_else(|| io::Error::other("temp file is closed"))?
            .write_all(bytes)
    }

    fn commit(mut self, destination: &Path) -> io::Result<()> {
        let file = self
            .file
            .take()
            .ok_or_else(|| io::Error::other("temp file is closed"))?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&self.path, destination)?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::IpAddr;

    #[test]
    fn resolver_policy_blocks_special_addresses_but_allows_public_addresses()
    -> Result<(), Box<dyn std::error::Error>> {
        for address in [
            "127.0.0.1",
            "10.1.2.3",
            "169.254.1.2",
            "192.168.1.2",
            "100.64.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
        ] {
            assert!(
                is_non_public_address(address.parse::<IpAddr>()?),
                "{address}"
            );
        }
        for address in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
            assert!(
                !is_non_public_address(address.parse::<IpAddr>()?),
                "{address}"
            );
        }
        Ok(())
    }

    #[test]
    fn download_urls_require_https_without_credentials_or_local_hosts()
    -> Result<(), Box<dyn std::error::Error>> {
        assert!(validate_url(&Url::parse("https://cdn.example.org/runtime.tar.xz")?).is_ok());
        assert!(validate_url(&Url::parse("http://cdn.example.org/runtime.tar.xz")?).is_err());
        assert!(
            validate_url(&Url::parse(
                "https://user:pass@cdn.example.org/runtime.tar.xz"
            )?)
            .is_err()
        );
        assert!(validate_url(&Url::parse("https://localhost/runtime.tar.xz")?).is_err());
        Ok(())
    }

    #[test]
    fn dropping_staged_download_cleans_temp_and_preserves_existing_destination()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let destination = directory.path().join("runtime.tar.xz");
        let temporary = directory.path().join(".poracode-download-abort.tmp");
        std::fs::write(&destination, b"previous release")?;
        {
            let mut staged = TempFile::create(&destination, &temporary)?;
            staged.write_chunk(b"partial replacement")?;
        }
        assert!(!temporary.exists());
        assert_eq!(std::fs::read(destination)?, b"previous release");
        Ok(())
    }

    #[test]
    fn malformed_temp_path_is_rejected_before_creating_any_file()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let destination = directory.path().join("runtime.tar.xz");
        let request = Request {
            url: "https://cdn.example.org/runtime.tar.xz".to_owned(),
            dest_path: destination.clone(),
            temp_path: directory.path().join("runtime.tmp"),
            max_bytes: 1024,
            sha256: None,
            json: false,
        };
        assert!(validate_request(&request).is_err());
        let outside_sibling = Request {
            temp_path: directory
                .path()
                .join("nested/.poracode-download-unsafe.tmp"),
            ..request.clone()
        };
        let same_as_destination = Request {
            temp_path: destination,
            ..request
        };
        assert!(validate_request(&outside_sibling).is_err());
        assert!(validate_request(&same_as_destination).is_err());
        Ok(())
    }

    #[test]
    fn verified_temp_replaces_existing_destination_atomically()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let destination = directory.path().join("runtime.tar.xz");
        let temporary = directory.path().join(".poracode-download-complete.tmp");
        std::fs::write(&destination, b"previous release")?;
        let mut staged = TempFile::create(&destination, &temporary)?;
        staged.write_chunk(b"new verified release")?;
        staged.commit(&destination)?;
        assert_eq!(std::fs::read(&destination)?, b"new verified release");
        assert!(!temporary.exists());
        Ok(())
    }

    #[test]
    fn failed_publish_cleans_temp_without_replacing_destination()
    -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let destination = directory.path().join("runtime.tar.xz");
        let temporary = directory.path().join(".poracode-download-failed.tmp");
        std::fs::create_dir(&destination)?;
        let mut staged = TempFile::create(&destination, &temporary)?;
        staged.write_chunk(b"verified bytes")?;
        assert!(staged.commit(&destination).is_err());
        assert!(destination.is_dir());
        assert!(!temporary.exists());
        Ok(())
    }
}
