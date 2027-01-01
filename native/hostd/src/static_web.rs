//! Static web/PWA serving for `poracode-hostd` (`--web-root <dir>`).
//!
//! Serves the bundled web client's allowlisted files (the same list as
//! [`crate::managed_static`]) with canonicalized path-traversal protection.
//! A browser navigation to an unmatched non-API extension-less route falls
//! back to `index.html` (SPA deep links); reserved namespaces (`/api/*`,
//! `/oauth/*`, `/ws`, `/healthz`, `/metrics`) never fall back so API errors
//! stay truthful.
//! The bytes and headers of each file come from [`crate::managed_static`].

use std::io::Read as _;
use std::path::{Component, Path, PathBuf};

use serde_json::{Value, json};

/// Outcome of one static lookup.
pub enum StaticOutcome {
    /// A file to send (`body` is empty for HEAD). `content_length` is the
    /// representation size for HEAD and the body length for GET.
    Found {
        status: u16,
        content_type: String,
        cache_control: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
        content_length: usize,
    },
    /// The path tried to escape the web root.
    Forbidden,
    /// Nothing servable at this path.
    NotFound,
}

/// A validated `--web-root` directory.
pub struct StaticWeb {
    root: PathBuf,
}

impl StaticWeb {
    /// Canonicalize `root` and require it to be a directory.
    pub fn new(root: &Path) -> Result<Self, String> {
        let canonical = std::fs::canonicalize(root)
            .map_err(|e| format!("web root {} is not usable: {e}", root.display()))?;
        if !canonical.is_dir() {
            return Err(format!("web root {} is not a directory", root.display()));
        }
        Ok(StaticWeb { root: canonical })
    }

    /// The canonical web root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolve `path` (already percent-decoded, leading `/`) for `method`
    /// (`GET`/`HEAD`). Reserved namespaces return [`StaticOutcome::NotFound`]
    /// so the caller can answer a JSON 404 instead of the app shell.
    pub fn serve(
        &self,
        method: &str,
        path: &str,
        range: Option<&str>,
        accept_encoding: Option<&str>,
        accept: Option<&str>,
    ) -> StaticOutcome {
        if is_reserved(path) {
            return StaticOutcome::NotFound;
        }
        if path.contains('\\') || path.contains('\0') {
            return StaticOutcome::NotFound;
        }
        let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        if segments.contains(&"..") {
            return StaticOutcome::Forbidden;
        }
        if segments.iter().any(|s| s.contains(':')) {
            return StaticOutcome::NotFound;
        }
        let serve_relative =
            |relative: &str| self.serve_relative(relative, method, range, accept_encoding);
        if segments.is_empty() {
            return serve_relative("index.html");
        }
        let relative = segments.join("/");
        if crate::managed_static::allowed_relative_path(&format!("/{relative}")).is_some() {
            return serve_relative(&relative);
        }
        // SPA fallback: only a browser navigating to an extension-less route
        // gets the app shell; anything else is told the path does not exist.
        let navigation = accept.is_some_and(|accept| accept.contains("text/html"));
        let last = segments.last().copied().unwrap_or("");
        if navigation && !last.contains('.') {
            return serve_relative("index.html");
        }
        StaticOutcome::NotFound
    }

    fn serve_relative(
        &self,
        relative: &str,
        method: &str,
        range: Option<&str>,
        accept_encoding: Option<&str>,
    ) -> StaticOutcome {
        let mut candidate = self.root.clone();
        for segment in relative.split('/').filter(|s| !s.is_empty()) {
            if matches!(segment, "." | "..") {
                return StaticOutcome::Forbidden;
            }
            candidate.push(segment);
        }
        if !candidate.is_file() {
            return StaticOutcome::NotFound;
        }
        let canonical = match std::fs::canonicalize(&candidate) {
            Ok(path) => path,
            Err(_) => return StaticOutcome::NotFound,
        };
        if !is_contained(&self.root, &canonical) {
            return StaticOutcome::Forbidden;
        }
        // Refuse symlink components that leave the root (canonical check
        // above already covers the final target; directories are joined
        // from validated segments only).
        if candidate
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return StaticOutcome::Forbidden;
        }
        representation(json!({
            "webRoot": self.root.to_str(),
            "method": method,
            "relativePath": relative,
            "range": range,
            "acceptEncoding": accept_encoding,
        }))
        .unwrap_or(StaticOutcome::NotFound)
    }
}

fn representation(request: Value) -> Option<StaticOutcome> {
    let (head, mut reader) = crate::managed_static::prepare(request).ok()?;
    let status = u16::try_from(head["status"].as_u64()?).ok()?;
    let mut body = Vec::new();
    reader.read_to_end(&mut body).ok()?;
    let mut content_type = String::new();
    let mut cache_control = String::new();
    let mut content_length = None;
    let mut headers = Vec::new();
    for (name, value) in head["headers"].as_object()? {
        let value = value.as_str()?.to_owned();
        match name.as_str() {
            "content-type" => content_type = value,
            "cache-control" => cache_control = value,
            "content-length" => content_length = value.parse().ok(),
            _ => headers.push((name.clone(), value)),
        }
    }
    Some(StaticOutcome::Found {
        status,
        content_type,
        cache_control,
        headers,
        content_length: content_length.unwrap_or(body.len()),
        body,
    })
}

fn is_contained(root: &Path, candidate: &Path) -> bool {
    candidate == root || candidate.starts_with(root)
}

/// Route-matching form of a path: trailing slashes are stripped (so `/ws/`
/// and `/ws` name the same reserved namespace), while the root stays `/`.
pub fn normalized_path(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() { "/" } else { trimmed }
}

/// Namespaces the SPA fallback must never answer for.
pub fn is_reserved(path: &str) -> bool {
    let path = normalized_path(path);
    path == "/ws"
        || path == "/healthz"
        || path == "/metrics"
        || path == "/api"
        || path.starts_with("/api/")
        || path == "/oauth"
        || path.starts_with("/oauth/")
        || path == "/.well-known"
        || path.starts_with("/.well-known/")
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn web_root(index: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("index.html"), index).expect("index");
        dir
    }

    #[test]
    fn reserved_namespaces_with_trailing_slashes_never_fall_back() {
        let dir = web_root("app-shell");
        let web = StaticWeb::new(dir.path()).expect("web root");
        assert!(matches!(
            web.serve("GET", "/", None, None, None),
            StaticOutcome::Found { .. }
        ));
        for path in [
            "/ws/",
            "/healthz/",
            "/metrics/",
            "/.well-known/poracode/environment",
        ] {
            assert!(
                matches!(
                    web.serve("GET", path, None, None, None),
                    StaticOutcome::NotFound
                ),
                "{path} must not fall back to the app shell"
            );
        }
    }

    #[test]
    fn every_bundled_root_file_is_served_and_only_navigations_get_the_shell() {
        let dir = web_root("app-shell");
        std::fs::create_dir(dir.path().join("poracode-ssh-runtime")).expect("runtime dir");
        let bundled = [
            "app-icon-nightly.svg",
            "notification.mp3",
            "robots.txt",
            "poracode-ssh-runtime/manifest.json",
            "poracode-ssh-runtime/runtime.bin",
        ];
        for name in bundled {
            std::fs::write(dir.path().join(name), "bundled").expect("file");
        }
        let web = StaticWeb::new(dir.path()).expect("web root");
        let get = |path: &str, accept| web.serve("GET", path, None, None, accept);
        for name in bundled {
            assert!(
                matches!(get(&format!("/{name}"), None), StaticOutcome::Found { .. }),
                "{name}"
            );
        }
        let browser = Some("text/html,application/xhtml+xml,*/*;q=0.8");
        assert!(matches!(
            get("/thread/abc", browser),
            StaticOutcome::Found { .. }
        ));
        for accept in [None, Some("application/json"), Some("*/*")] {
            assert!(
                matches!(get("/thread/abc", accept), StaticOutcome::NotFound),
                "{accept:?} is not a navigation"
            );
        }
    }

    #[test]
    fn wasm_negotiates_brotli_and_preserves_identity_ranges() -> std::io::Result<()> {
        let dir = web_root("app-shell");
        std::fs::create_dir(dir.path().join("assets"))?;
        let bytes = b"\0asm".repeat(1024);
        std::fs::write(dir.path().join("assets/app.wasm"), &bytes)?;
        let web = StaticWeb::new(dir.path()).expect("web root");
        for (encoding, range, expected) in [
            ("gzip, br", None, Some("br")),
            ("br;q=0, gzip", None, Some("gzip")),
            ("br;q=0", None, None),
            ("br", Some("bytes=0-3"), None),
        ] {
            let StaticOutcome::Found {
                content_type,
                headers,
                body,
                ..
            } = web.serve("GET", "/assets/app.wasm", range, Some(encoding), None)
            else {
                panic!("missing wasm")
            };
            assert_eq!(content_type, "application/wasm");
            let header = |key| {
                headers
                    .iter()
                    .find(|(k, _)| k == key)
                    .map(|(_, v)| v.as_str())
            };
            assert_eq!(header("vary"), Some("Accept-Encoding"));
            assert_eq!(header("content-encoding"), expected);
            let mut decoded = Vec::new();
            match expected {
                Some("br") => {
                    brotli::Decompressor::new(body.as_slice(), 4096).read_to_end(&mut decoded)?;
                }
                Some(_) => {
                    flate2::read::GzDecoder::new(body.as_slice()).read_to_end(&mut decoded)?;
                }
                None => decoded = body,
            }
            assert_eq!(
                decoded,
                if range.is_some() {
                    &bytes[..4]
                } else {
                    &bytes[..]
                }
            );
        }
        Ok(())
    }

    #[test]
    fn get_content_length_matches_the_read_body() {
        let dir = web_root("app-shell");
        let web = StaticWeb::new(dir.path()).expect("web root");
        match web.serve("GET", "/index.html", None, None, None) {
            StaticOutcome::Found {
                body,
                content_length,
                ..
            } => {
                assert_eq!(body, b"app-shell");
                assert_eq!(content_length, body.len());
            }
            _ => panic!("GET must find the index"),
        }
        match web.serve("HEAD", "/index.html", None, None, None) {
            StaticOutcome::Found {
                body,
                content_length,
                ..
            } => {
                assert!(body.is_empty(), "HEAD carries no body");
                assert_eq!(content_length, "app-shell".len());
            }
            _ => panic!("HEAD must find the index"),
        }
    }
}
