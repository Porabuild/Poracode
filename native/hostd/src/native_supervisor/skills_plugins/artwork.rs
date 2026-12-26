//! Third-party plugin artwork: a small PNG data URL from a picture the package
//! or marketplace names, or a safe public vendor icon, read from the package or
//! fetched over HTTPS with bounded disk caching.
//!
//! Only decoded and re-encoded pixels leave this module. SVG is never passed on
//! as markup; it is skipped until a rasterizer is bundled.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use base64::Engine as _;
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use super::read_package_manifest;

/// Cache layout version for `plugin-catalogs/artwork-cache/<version>`.
/// Bump when resizing, re-encoding, or cache key semantics change.
pub(super) const ARTWORK_CACHE_VERSION: &str = "v1";

const MAX_ARTWORK_BYTES: u64 = 256 * 1024;
const MAX_ENCODED_BYTES: usize = 24_000;
const MAX_DECLARATIONS: usize = 3;
const ARTWORK_PX: u32 = 64;
const REMOTE_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_REDIRECTS: usize = 2;
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

/// Bounded on-disk cache limits for remote plugin/vendor artwork.
const DISK_CACHE_MAX_FILES: usize = 512;
const DISK_CACHE_MAX_BYTES: u64 = 16 * 1024 * 1024;
const DISK_CACHE_HIT_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const DISK_CACHE_MISS_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Non-vendor host names whose site favicon would represent a code host or
/// package index rather than the plugin's own brand.
const GENERIC_HOMEPAGE_HOSTS: &[&str] = &[
    "github.com",
    "www.github.com",
    "gist.github.com",
    "raw.githubusercontent.com",
    "gitlab.com",
    "www.gitlab.com",
    "bitbucket.org",
    "www.bitbucket.org",
    "npmjs.com",
    "www.npmjs.com",
    "pypi.org",
    "crates.io",
    "hub.docker.com",
];

#[derive(Debug, PartialEq, Eq)]
enum DownloadOutcome {
    Found(Vec<u8>),
    PermanentMiss,
    TransientError,
}

/// The first picture the package's manifest names that is a PNG or JPEG, in the
/// package or at a public HTTPS address, as a small PNG.
#[cfg(test)]
pub(super) fn package_artwork(root: &Path) -> Option<String> {
    package_artwork_cached(root, None, true)
}

/// Same as [`package_artwork`], using `cache_dir` to cache remote HTTPS artwork
/// on disk so subsequent reads avoid network latency. When `allow_remote` is
/// `false`, only local package files inside `root` are read.
pub(super) fn package_artwork_cached(
    root: &Path,
    cache_dir: Option<&Path>,
    allow_remote: bool,
) -> Option<String> {
    let canonical_root = root.canonicalize().ok()?;
    let manifest = read_package_manifest(&canonical_root)?;
    resolve_declared_artwork(
        Some(&canonical_root),
        &[
            &manifest["extensions"]["com.poracode.client"]["icon"],
            &manifest["interface"]["logo"],
            &manifest["interface"]["composerIcon"],
            &manifest["icon"],
        ],
        cache_dir,
        allow_remote,
    )
}

/// Resolves an icon declared directly on a `marketplace.json` entry, either as
/// a relative file inside `catalog_root` or as a public HTTPS URL.
pub(super) fn marketplace_entry_artwork(
    catalog_root: Option<&Path>,
    raw_entry: &Value,
    cache_dir: Option<&Path>,
) -> Option<String> {
    let canonical_root = catalog_root.and_then(|root| root.canonicalize().ok());
    resolve_declared_artwork(
        canonical_root.as_deref(),
        &[
            &raw_entry["icon"],
            &raw_entry["logo"],
            &raw_entry["interface"]["logo"],
            &raw_entry["interface"]["composerIcon"],
        ],
        cache_dir,
        true,
    )
}

fn resolve_declared_artwork(
    canonical_root: Option<&Path>,
    declarations: &[&Value],
    cache_dir: Option<&Path>,
    allow_remote: bool,
) -> Option<String> {
    declarations
        .iter()
        .copied()
        .filter_map(Value::as_str)
        .filter(|declared| !declared.is_empty() && declared.len() <= 2048)
        .take(MAX_DECLARATIONS)
        .find_map(|declared| {
            if is_https_declaration(declared) {
                allow_remote
                    .then(|| fetch_remote_artwork_cached(declared, cache_dir))
                    .flatten()
            } else {
                let root = canonical_root?;
                let bytes = read_package_file(root, declared)?;
                scaled_png_data_url(&bytes)
            }
        })
}

/// Fetches a safe public vendor icon (site touch icon or GitHub organization
/// avatar) for a catalog entry that declares no explicit icon of its own.
/// `catalog_git_url` lets us skip the marketplace repository's own GitHub
/// owner so multi-vendor monorepo entries are not stamped with the host repo's
/// avatar.
pub(super) fn vendor_fallback_artwork(
    homepage: Option<&str>,
    git_url: Option<&str>,
    catalog_git_url: Option<&str>,
    cache_dir: Option<&Path>,
) -> Option<String> {
    let candidates = vendor_icon_candidates(homepage, git_url, catalog_git_url);
    if candidates.is_empty() {
        return None;
    }
    let cache_key = format!("vendor:{}", candidates.join("|"));
    cached_remote_png(cache_dir, &cache_key, || {
        let mut saw_transient = false;
        for url in &candidates {
            match download_artwork(url) {
                DownloadOutcome::Found(bytes) => {
                    if let Some(png) = scaled_png_bytes(&bytes) {
                        return DownloadOutcome::Found(png);
                    }
                }
                DownloadOutcome::PermanentMiss => {}
                DownloadOutcome::TransientError => saw_transient = true,
            }
        }
        if saw_transient {
            DownloadOutcome::TransientError
        } else {
            DownloadOutcome::PermanentMiss
        }
    })
}

/// Removes negative-cache `.miss` markers so an explicit catalog refresh can
/// retry remote artwork that previously returned a permanent miss.
pub(super) fn clear_disk_cache_misses(cache_dir: &Path) {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("miss")
            && fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file())
        {
            let _ = fs::remove_file(&path);
        }
    }
}

fn vendor_icon_candidates(
    homepage: Option<&str>,
    git_url: Option<&str>,
    catalog_git_url: Option<&str>,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut push_unique = |url: String| {
        if !out.contains(&url) {
            out.push(url);
        }
    };
    let catalog_owner = catalog_git_url
        .and_then(github_repo_owner)
        .map(|owner| owner.to_ascii_lowercase());

    // Prefer a GitHub vendor org avatar when the plugin ships from a vendor's
    // own GitHub repository: it is a clean square brand mark at 64x64 PNG.
    for candidate_url in [git_url, homepage].into_iter().flatten() {
        if let Some(owner) = github_repo_owner(candidate_url) {
            let lower = owner.to_ascii_lowercase();
            if catalog_owner.as_deref() == Some(lower.as_str())
                || lower == "modelcontextprotocol"
                || lower == "porabuild"
            {
                continue;
            }
            push_unique(format!("https://github.com/{owner}.png?size={ARTWORK_PX}"));
        }
    }

    // Fall back to the plugin homepage's standard Apple touch icon PNG.
    if let Some(hp) = homepage
        && let Ok(parsed) = Url::parse(hp)
        && parsed.scheme() == "https"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.port().is_none()
        && let Some(url::Host::Domain(host)) = parsed.host()
    {
        let host_lower = host.to_ascii_lowercase();
        if !GENERIC_HOMEPAGE_HOSTS
            .iter()
            .any(|generic| *generic == host_lower)
        {
            push_unique(format!("https://{host_lower}/apple-touch-icon.png"));
        }
    }

    out.truncate(2);
    out
}

fn github_repo_owner(raw_url: &str) -> Option<String> {
    let parsed = Url::parse(raw_url).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?;
    if !host.eq_ignore_ascii_case("github.com") && !host.eq_ignore_ascii_case("www.github.com") {
        return None;
    }
    let owner = parsed.path_segments()?.next()?.trim();
    if owner.is_empty()
        || owner.len() > 64
        || !owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    Some(owner.to_owned())
}

fn is_https_declaration(declared: &str) -> bool {
    declared
        .get(..6)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https:"))
}

fn fetch_remote_artwork_cached(url: &str, cache_dir: Option<&Path>) -> Option<String> {
    if !artwork_url_allowed(url) {
        return None;
    }
    let cache_key = format!("url:{url}");
    cached_remote_png(cache_dir, &cache_key, || match download_artwork(url) {
        DownloadOutcome::Found(bytes) => {
            scaled_png_bytes(&bytes).map_or(DownloadOutcome::PermanentMiss, DownloadOutcome::Found)
        }
        DownloadOutcome::PermanentMiss => DownloadOutcome::PermanentMiss,
        DownloadOutcome::TransientError => DownloadOutcome::TransientError,
    })
}

/// Checks `cache_dir` for a cached PNG or permanent-miss marker, otherwise runs
/// `fetch_png` and persists only definitive results (never transient failures).
fn cached_remote_png(
    cache_dir: Option<&Path>,
    cache_key: &str,
    fetch_png: impl FnOnce() -> DownloadOutcome,
) -> Option<String> {
    if let Some(dir) = cache_dir
        && let Some(cached) = read_disk_cache(dir, cache_key)
    {
        return cached;
    }
    match fetch_png() {
        DownloadOutcome::Found(png) => {
            if let Some(dir) = cache_dir {
                write_disk_cache(dir, cache_key, Some(&png));
            }
            Some(png_bytes_to_data_url(png))
        }
        DownloadOutcome::PermanentMiss => {
            if let Some(dir) = cache_dir {
                write_disk_cache(dir, cache_key, None);
            }
            None
        }
        DownloadOutcome::TransientError => None,
    }
}

fn read_package_file(root: &Path, declared: &str) -> Option<Vec<u8>> {
    let file = root.join(declared).canonicalize().ok()?;
    if !file.starts_with(root) || !file.is_file() {
        return None;
    }
    read_limited(fs::File::open(&file).ok()?)
}

/// The whole stream, or `None` past the size limit.
fn read_limited(reader: impl Read) -> Option<Vec<u8>> {
    match read_limited_outcome(reader) {
        DownloadOutcome::Found(bytes) => Some(bytes),
        DownloadOutcome::PermanentMiss | DownloadOutcome::TransientError => None,
    }
}

fn read_limited_outcome(reader: impl Read) -> DownloadOutcome {
    let mut bytes = Vec::new();
    if reader
        .take(MAX_ARTWORK_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return DownloadOutcome::TransientError;
    }
    if bytes.len() as u64 > MAX_ARTWORK_BYTES {
        return DownloadOutcome::PermanentMiss;
    }
    DownloadOutcome::Found(bytes)
}

fn scaled_png_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut image = crate::local_image_thumb::decode_still(bytes).ok()?;
    if image.width() > ARTWORK_PX || image.height() > ARTWORK_PX {
        image = image.thumbnail(ARTWORK_PX, ARTWORK_PX);
    }
    let mut png = std::io::Cursor::new(Vec::new());
    image.write_to(&mut png, image::ImageFormat::Png).ok()?;
    let png = png.into_inner();
    (png.len() <= MAX_ENCODED_BYTES).then_some(png)
}

fn png_bytes_to_data_url(png: Vec<u8>) -> String {
    format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    )
}

fn scaled_png_data_url(bytes: &[u8]) -> Option<String> {
    scaled_png_bytes(bytes).map(png_bytes_to_data_url)
}

/// A plain `https://host/path` address: no credentials, port, fragment or IP
/// literal, so the host name is resolved and checked for public addresses.
fn artwork_url_allowed(value: &str) -> bool {
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none()
        && matches!(url.host(), Some(url::Host::Domain(_)))
}

/// Resolves a redirect `Location` header against `current` and verifies that
/// the destination still satisfies [`artwork_url_allowed`].
fn validated_redirect_url(current: &str, location: &str) -> Option<String> {
    let base = Url::parse(current).ok()?;
    let next = base.join(location.trim()).ok()?;
    let next_str = next.as_str();
    artwork_url_allowed(next_str).then(|| next_str.to_owned())
}

/// One request with no cookies or proxy, connecting only to public addresses,
/// following at most `MAX_REDIRECTS` validated HTTPS redirects, and stopping at
/// the size limit.
fn download_artwork(value: &str) -> DownloadOutcome {
    if !artwork_url_allowed(value) {
        return DownloadOutcome::PermanentMiss;
    }
    let agent = crate::web_push::build_public_http_agent(REMOTE_TIMEOUT);
    let mut current = value.to_owned();
    for _ in 0..=MAX_REDIRECTS {
        let Ok(response) = agent.get(&current).header("User-Agent", "Poracode").call() else {
            return DownloadOutcome::TransientError;
        };
        let status = response.status().as_u16();
        if status == 200 {
            return read_limited_outcome(response.into_body().into_reader());
        }
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(location) = response
                .headers()
                .get("location")
                .and_then(|value| value.to_str().ok())
            else {
                return DownloadOutcome::PermanentMiss;
            };
            let Some(next) = validated_redirect_url(&current, location) else {
                return DownloadOutcome::PermanentMiss;
            };
            current = next;
            continue;
        }
        if matches!(status, 408 | 429 | 500..=599) {
            return DownloadOutcome::TransientError;
        }
        return DownloadOutcome::PermanentMiss;
    }
    DownloadOutcome::PermanentMiss
}

fn disk_cache_stem(key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(ARTWORK_CACHE_VERSION.as_bytes());
    hasher.update(b":");
    hasher.update(ARTWORK_PX.to_le_bytes());
    hasher.update(b":");
    hasher.update(key.as_bytes());
    hasher
        .finalize()
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Returns `Some(Some(data_url))` on a fresh cached PNG, `Some(None)` on a
/// fresh negative-cache marker, and `None` when the cache has no valid entry.
fn read_disk_cache(cache_dir: &Path, key: &str) -> Option<Option<String>> {
    let stem = disk_cache_stem(key);
    let png_path = cache_dir.join(format!("{stem}.png"));
    if let Ok(meta) = fs::symlink_metadata(&png_path)
        && meta.file_type().is_file()
        && meta.len() as usize <= MAX_ENCODED_BYTES
        && meta
            .modified()
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .is_some_and(|age| age < DISK_CACHE_HIT_TTL)
        && let Ok(bytes) = fs::read(&png_path)
        && bytes.starts_with(PNG_SIGNATURE)
        && bytes.len() <= MAX_ENCODED_BYTES
    {
        return Some(Some(png_bytes_to_data_url(bytes)));
    }
    let miss_path = cache_dir.join(format!("{stem}.miss"));
    if let Ok(meta) = fs::symlink_metadata(&miss_path)
        && meta.file_type().is_file()
        && meta
            .modified()
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .is_some_and(|age| age < DISK_CACHE_MISS_TTL)
    {
        return Some(None);
    }
    None
}

fn write_atomic_cache_file(cache_dir: &Path, target: &Path, bytes: &[u8]) {
    let temp = cache_dir.join(format!(".tmp-{}", Uuid::new_v4()));
    if fs::write(&temp, bytes).is_err() {
        let _ = fs::remove_file(&temp);
        return;
    }
    if crate::private_file::rename(&temp, target).is_err() {
        let _ = fs::remove_file(&temp);
    }
}

fn write_disk_cache(cache_dir: &Path, key: &str, png: Option<&[u8]>) {
    if fs::create_dir_all(cache_dir).is_err() {
        return;
    }
    prune_disk_cache(cache_dir);
    let stem = disk_cache_stem(key);
    let png_path = cache_dir.join(format!("{stem}.png"));
    let miss_path = cache_dir.join(format!("{stem}.miss"));
    match png {
        Some(bytes) if bytes.len() <= MAX_ENCODED_BYTES && bytes.starts_with(PNG_SIGNATURE) => {
            let _ = fs::remove_file(&miss_path);
            write_atomic_cache_file(cache_dir, &png_path, bytes);
        }
        _ => {
            let _ = fs::remove_file(&png_path);
            write_atomic_cache_file(cache_dir, &miss_path, b"");
        }
    }
}

fn prune_disk_cache(cache_dir: &Path) {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, SystemTime, u64)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with(".tmp-"))
            {
                return None;
            }
            let meta = fs::symlink_metadata(&path).ok()?;
            if !meta.file_type().is_file() {
                return None;
            }
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            Some((path, modified, meta.len()))
        })
        .collect();
    let mut total_bytes: u64 = files.iter().map(|(_, _, len)| *len).sum();
    if files.len() < DISK_CACHE_MAX_FILES && total_bytes < DISK_CACHE_MAX_BYTES {
        return;
    }
    files.sort_by_key(|(_, modified, _)| *modified);
    let mut remaining = files.len();
    for (path, _, len) in files {
        if remaining < DISK_CACHE_MAX_FILES && total_bytes < DISK_CACHE_MAX_BYTES {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            remaining = remaining.saturating_sub(1);
            total_bytes = total_bytes.saturating_sub(len);
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn sample_png_bytes() -> Vec<u8> {
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::new(4, 4)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        png.into_inner()
    }

    #[test]
    fn only_plain_https_host_names_are_fetched() {
        assert!(artwork_url_allowed("https://example.com/logo.png"));
        for refused in [
            "http://example.com/logo.png",
            "https://user:pw@example.com/logo.png",
            "https://example.com:8443/logo.png",
            "https://example.com/logo.png#frag",
            "https://127.0.0.1/logo.png",
            "https://[::1]/logo.png",
            "https://10.0.0.5/logo.png",
            "ftp://example.com/logo.png",
            "not a url",
        ] {
            assert!(!artwork_url_allowed(refused), "{refused}");
        }
    }

    #[test]
    fn redirect_targets_are_validated_against_artwork_url_rules() {
        assert_eq!(
            validated_redirect_url(
                "https://github.com/adobe.png?size=64",
                "https://avatars.githubusercontent.com/u/476009?v=4&s=64"
            ),
            Some("https://avatars.githubusercontent.com/u/476009?v=4&s=64".to_owned())
        );
        assert_eq!(
            validated_redirect_url(
                "https://example.com/icon.png",
                "http://example.com/icon.png"
            ),
            None
        );
        assert_eq!(
            validated_redirect_url("https://example.com/icon.png", "https://127.0.0.1/icon.png"),
            None
        );
        assert_eq!(
            validated_redirect_url("https://example.com/icon.png", "/assets/logo.png"),
            Some("https://example.com/assets/logo.png".to_owned())
        );
    }

    #[test]
    fn vendor_icon_candidates_skip_catalog_owner_and_generic_hosts() {
        let catalog_repo = Some("https://github.com/marketplace-org/plugins.git");
        assert_eq!(
            vendor_icon_candidates(
                Some("https://42crunch.com"),
                Some("https://github.com/42Crunch-AI/claude-plugins.git"),
                catalog_repo,
            ),
            vec![
                "https://github.com/42Crunch-AI.png?size=64".to_owned(),
                "https://42crunch.com/apple-touch-icon.png".to_owned(),
            ]
        );
        assert!(
            vendor_icon_candidates(
                Some("https://github.com/marketplace-org/plugins"),
                Some("https://github.com/marketplace-org/plugins.git"),
                catalog_repo,
            )
            .is_empty()
        );
        assert_eq!(
            vendor_icon_candidates(Some("https://www.airtable.com"), None, catalog_repo),
            vec!["https://www.airtable.com/apple-touch-icon.png".to_owned()]
        );
    }

    #[test]
    fn disk_cache_roundtrips_hits_and_misses() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = sample_png_bytes();
        write_disk_cache(dir.path(), "url:https://example.com/a.png", Some(&bytes));
        let hit = read_disk_cache(dir.path(), "url:https://example.com/a.png");
        assert!(matches!(hit, Some(Some(ref url)) if url.starts_with("data:image/png;base64,")));

        write_disk_cache(dir.path(), "url:https://example.com/missing.png", None);
        assert_eq!(
            read_disk_cache(dir.path(), "url:https://example.com/missing.png"),
            Some(None)
        );
    }

    #[test]
    fn corrupt_cached_png_is_ignored_on_read() {
        let dir = tempfile::tempdir().unwrap();
        let key = "url:https://example.com/corrupt.png";
        let stem = disk_cache_stem(key);
        fs::write(dir.path().join(format!("{stem}.png")), b"not-a-png").unwrap();
        assert_eq!(read_disk_cache(dir.path(), key), None);
    }

    #[test]
    fn clear_disk_cache_misses_removes_only_miss_markers() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = sample_png_bytes();
        let hit_key = "url:https://example.com/hit.png";
        let miss_key = "url:https://example.com/miss.png";
        write_disk_cache(dir.path(), hit_key, Some(&bytes));
        write_disk_cache(dir.path(), miss_key, None);

        clear_disk_cache_misses(dir.path());

        assert!(matches!(
            read_disk_cache(dir.path(), hit_key),
            Some(Some(_))
        ));
        assert_eq!(read_disk_cache(dir.path(), miss_key), None);
    }

    #[test]
    fn transient_download_errors_do_not_persist_negative_cache() {
        let dir = tempfile::tempdir().unwrap();
        let transient_key = "url:https://example.com/flaky.png";
        assert_eq!(
            cached_remote_png(Some(dir.path()), transient_key, || {
                DownloadOutcome::TransientError
            }),
            None
        );
        assert_eq!(read_disk_cache(dir.path(), transient_key), None);

        let permanent_key = "url:https://example.com/gone.png";
        assert_eq!(
            cached_remote_png(Some(dir.path()), permanent_key, || {
                DownloadOutcome::PermanentMiss
            }),
            None
        );
        assert_eq!(read_disk_cache(dir.path(), permanent_key), Some(None));
    }

    #[test]
    fn a_host_that_resolves_to_a_private_address_is_never_contacted() {
        // `localhost` passes the URL checks and resolves to loopback.
        assert_ne!(
            download_artwork("https://localhost/logo.png"),
            DownloadOutcome::Found(Vec::new())
        );
        assert!(!matches!(
            download_artwork("https://localhost/logo.png"),
            DownloadOutcome::Found(_)
        ));
    }

    #[test]
    fn oversized_pictures_are_refused() {
        let big = vec![0_u8; MAX_ARTWORK_BYTES as usize + 1];
        assert_eq!(read_limited(big.as_slice()), None);
        let fits = vec![0_u8; MAX_ARTWORK_BYTES as usize];
        assert_eq!(
            read_limited(fits.as_slice()).map(|b| b.len()),
            Some(fits.len())
        );
    }

    #[test]
    fn svg_is_never_served_as_markup() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><script>x</script></svg>"#;
        assert_eq!(scaled_png_data_url(svg), None);
    }

    #[test]
    fn a_remote_declaration_is_not_read_as_a_package_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        image::RgbImage::new(8, 8).save(root.join("https:")).ok();
        let url_val = serde_json::json!("https://localhost/x.png");
        assert_eq!(
            resolve_declared_artwork(Some(&root), &[&url_val], None, true),
            None
        );
    }

    #[test]
    fn marketplace_entry_artwork_reads_relative_png_inside_catalog_root() {
        let dir = tempfile::tempdir().unwrap();
        let assets = dir.path().join("assets");
        fs::create_dir_all(&assets).unwrap();
        image::RgbImage::new(16, 16)
            .save(assets.join("icon.png"))
            .unwrap();
        let entry = serde_json::json!({ "name": "demo", "icon": "./assets/icon.png" });
        let url = marketplace_entry_artwork(Some(dir.path()), &entry, None);
        assert!(
            url.as_deref()
                .is_some_and(|u| u.starts_with("data:image/png;base64,"))
        );
    }
}
