//! Static web/PWA serving for `poracode-hostd` (`--web-root <dir>`).
//!
//! Serves the app document (`/` / `/index.html`), the allowlisted root files
//! (`manifest.webmanifest`, `service-worker.js`, `app-icon.svg`), and
//! anything under `assets/` / `icons/`, with canonicalized path-traversal
//! protection. Unmatched non-API extension-less routes fall back to
//! `index.html` (SPA deep links); reserved namespaces (`/api/*`, `/oauth/*`,
//! `/ws`, `/healthz`, `/metrics`) never fall back so API errors stay truthful.

use std::path::{Component, Path, PathBuf};

/// Root files the PWA shell loads directly.
const ROOT_FILES: [&str; 3] = ["manifest.webmanifest", "service-worker.js", "app-icon.svg"];
/// Asset directories served verbatim.
const ASSET_DIRS: [&str; 2] = ["assets", "icons"];

/// Outcome of one static lookup.
pub enum StaticOutcome {
    /// A file to send (`body` is empty for HEAD). `content_length` is the
    /// on-disk size for HEAD and the actually-read body length for GET.
    Found {
        content_type: String,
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
    pub fn serve(&self, method: &str, path: &str) -> StaticOutcome {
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
        let head_only = method == "HEAD";
        if segments.is_empty() {
            return self.serve_relative("index.html", head_only);
        }
        let relative = segments.join("/");
        if relative == "index.html" || ROOT_FILES.contains(&relative.as_str()) {
            return self.serve_relative(&relative, head_only);
        }
        if ASSET_DIRS.contains(&segments[0]) && segments.len() > 1 {
            return self.serve_relative(&relative, head_only);
        }
        // SPA fallback: extension-less navigation paths get the app shell.
        let last = segments.last().copied().unwrap_or("");
        if !last.contains('.') {
            return self.serve_relative("index.html", head_only);
        }
        StaticOutcome::NotFound
    }

    fn serve_relative(&self, relative: &str, head_only: bool) -> StaticOutcome {
        let mut candidate = self.root.clone();
        for segment in relative.split('/').filter(|s| !s.is_empty()) {
            if matches!(segment, "." | "..") {
                return StaticOutcome::Forbidden;
            }
            candidate.push(segment);
        }
        let metadata = match std::fs::metadata(&candidate) {
            Ok(metadata) if metadata.is_file() => metadata,
            _ => return StaticOutcome::NotFound,
        };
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
        let body = if head_only {
            Vec::new()
        } else {
            match std::fs::read(&canonical) {
                Ok(bytes) => bytes,
                Err(_) => return StaticOutcome::NotFound,
            }
        };
        let content_length = if head_only {
            usize::try_from(metadata.len()).unwrap_or(usize::MAX)
        } else {
            // GET advertises the length of the bytes actually read, so a
            // replacement between metadata and read cannot desync the header.
            body.len()
        };
        StaticOutcome::Found {
            content_type: content_type_for(relative).to_owned(),
            body,
            content_length,
        }
    }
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

fn content_type_for(relative: &str) -> &'static str {
    let ext = relative
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "avif" => "image/avif",
        "bin" => "application/octet-stream",
        "css" => "text/css; charset=utf-8",
        "gif" => "image/gif",
        "html" => "text/html; charset=utf-8",
        "ico" => "image/x-icon",
        "jpeg" | "jpg" => "image/jpeg",
        "js" => "application/javascript; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "mp3" => "audio/mpeg",
        "png" => "image/png",
        "svg" => "image/svg+xml; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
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
        assert!(matches!(web.serve("GET", "/"), StaticOutcome::Found { .. }));
        for path in [
            "/ws/",
            "/healthz/",
            "/metrics/",
            "/.well-known/poracode/environment",
        ] {
            assert!(
                matches!(web.serve("GET", path), StaticOutcome::NotFound),
                "{path} must not fall back to the app shell"
            );
        }
    }

    #[test]
    fn get_content_length_matches_the_read_body() {
        let dir = web_root("app-shell");
        let web = StaticWeb::new(dir.path()).expect("web root");
        match web.serve("GET", "/index.html") {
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
        match web.serve("HEAD", "/index.html") {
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
