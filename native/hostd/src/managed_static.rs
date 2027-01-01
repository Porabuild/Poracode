//! Native bundled web client, including ranged and compressed representations.
mod html;
mod representation;
mod stream;
pub(crate) use stream::{http_response, prepare};

use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path};

const WORKER_TOKEN: &[u8] = b"__PORACODE_BUILD_VERSION__";
const SCAN_BYTES: usize = 64 * 1024;

use poracode_hostdb_writer::stdio::HostReply;

/// Where earlier web clients lived. Bookmarks, installed apps and old pairing
/// links still open them; they belong at the root now.
pub(crate) fn is_legacy_client_path(path: &str) -> bool {
    matches!(path, "/app" | "/desktop" | "/mobile.html" | "/pair")
        || path.starts_with("/desktop/")
        || path.starts_with("/app/")
}

/// Only unmatched, admitted reads are eligible. Never send a missing asset,
/// authentication path or reserved API endpoint to the SPA document.
pub fn route(params: &Value, mut reply: Value) -> HostReply {
    let path = params["path"].as_str().unwrap_or_default();
    let method = params["method"].as_str().unwrap_or_default();
    if !matches!(method, "GET" | "HEAD") {
        return HostReply::Ready(reply);
    }
    if is_legacy_client_path(path) {
        reply["redirect"] = json!(method == "GET");
        return HostReply::Ready(reply);
    }
    let relative = if let Some(relative) = allowed_relative_path(path) {
        relative
    } else if params["accept"]
        .as_str()
        .is_some_and(|v| v.contains("text/html"))
        && path != "/ws"
        && extension(path.trim_end_matches('/')).is_empty()
        && !path.trim_end_matches('/').ends_with('.')
        && !matches!(
            path.split('/').nth(1),
            Some(
                "api"
                    | "oauth"
                    | ".well-known"
                    | "forward"
                    | "icons"
                    | "assets"
                    | "poracode-ssh-runtime"
            )
        )
    {
        "index.html".to_owned()
    } else {
        return HostReply::Ready(reply);
    };
    // A private asset request streams the selected representation, keeping file
    // I/O and slow readers out of the database and route decision queues.
    reply["asset"] = json!({"relativePath":relative});
    HostReply::Ready(reply)
}

#[cfg(test)]
fn resolve(params: &Value) -> std::io::Result<Value> {
    let mut request = params.clone();
    request["path"] = params["pathname"].clone();
    let reply = match route(&request, json!({})) {
        HostReply::Ready(value) => value,
        HostReply::Read(job) | HostReply::Join(job) => job().map_err(std::io::Error::other)?,
    };
    let Some(relative) = reply["asset"]["relativePath"].as_str() else {
        return Ok(Value::Null);
    };
    Ok(lookup(
        Path::new(params["webRoot"].as_str().unwrap_or_default()),
        relative,
    )
    .map(|(_, meta)| meta)
    .unwrap_or(Value::Null))
}

fn lookup(root: &Path, relative: &str) -> Option<(File, Value)> {
    let Ok(root_real) = fs::canonicalize(root) else {
        return None;
    };
    if !root_real.is_dir() {
        return None;
    }
    let candidate = root.join(relative);
    let Ok(link_meta) = fs::symlink_metadata(&candidate) else {
        return None;
    };
    if !link_meta.file_type().is_file() {
        return None;
    }
    let Ok(real) = fs::canonicalize(&candidate) else {
        return None;
    };
    if !is_contained(&root_real, &real) {
        return None;
    }
    let mut file = File::open(&real).ok()?;
    let Ok(metadata) = file.metadata() else {
        return None;
    };
    if !metadata.is_file() {
        return None;
    }
    if relative == "service-worker.js" && !worker_is_finalized(&mut file, metadata.len()) {
        return None;
    }
    let content_type = content_type(relative);
    let cache_control = cache_control(relative);
    Some((
        file,
        json!({
            "relativePath": relative,
            "size": metadata.len(),
            "contentType": content_type,
            "cacheControl": cache_control,
            "compressible": is_compressible(relative),
        }),
    ))
}

/// Resolve the canonical pairing-conflict files once when the listener binds.
/// The router uses this snapshot to select generated pairing artifacts when a
/// renderer build is incomplete or its worker remains an unfinalized template.
pub(crate) fn available_pairing_paths(root: &Path) -> Vec<&'static str> {
    [
        "index.html",
        "manifest.webmanifest",
        "app-icon.svg",
        "service-worker.js",
    ]
    .into_iter()
    .filter(|relative| lookup(root, relative).is_some())
    .collect()
}

pub(crate) fn allowed_relative_path(pathname: &str) -> Option<String> {
    let relative = if pathname == "/" || pathname == "/index.html" {
        "index.html"
    } else {
        pathname.strip_prefix('/')?
    };
    if relative.is_empty()
        || relative.contains(['\\', '\0'])
        || relative.split('/').any(unsafe_windows_segment)
    {
        return None;
    }
    let allowed = matches!(
        relative,
        "index.html"
            | "app-icon-nightly.svg"
            | "app-icon.svg"
            | "manifest.webmanifest"
            | "notification.mp3"
            | "robots.txt"
            | "service-worker.js"
    ) || ["assets/", "icons/"]
        .iter()
        .any(|prefix| relative.starts_with(prefix) && relative.len() > prefix.len())
        || matches!(
            relative,
            "poracode-ssh-runtime/manifest.json" | "poracode-ssh-runtime/runtime.bin"
        );
    if !allowed {
        return None;
    }
    let path = Path::new(relative);
    if path
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return None;
    }
    Some(relative.to_owned())
}

fn unsafe_windows_segment(segment: &str) -> bool {
    segment.contains(':') || segment.ends_with('.') || segment.ends_with(' ')
}

fn is_contained(root: &Path, candidate: &Path) -> bool {
    candidate == root || candidate.starts_with(root)
}

fn worker_is_finalized(file: &mut File, size: u64) -> bool {
    let mut buffer = vec![0u8; SCAN_BYTES + WORKER_TOKEN.len() - 1];
    let mut carried = 0usize;
    let mut scanned = 0u64;
    while scanned < size {
        let available = (size - scanned).min(SCAN_BYTES as u64) as usize;
        let Ok(bytes_read) = file.read(&mut buffer[carried..carried + available]) else {
            return false;
        };
        if bytes_read == 0 {
            return false;
        }
        let end = carried + bytes_read;
        if buffer[..end]
            .windows(WORKER_TOKEN.len())
            .any(|window| window == WORKER_TOKEN)
        {
            return false;
        }
        carried = end.min(WORKER_TOKEN.len() - 1);
        buffer.copy_within(end - carried..end, 0);
        scanned += bytes_read as u64;
    }
    true
}

fn extension(relative: &str) -> &str {
    let file = relative.rsplit('/').next().unwrap_or("");
    let Some(dot) = file.rfind('.') else {
        return "";
    };
    if dot == 0 && !file[1..].contains('.') {
        return "";
    }
    &file[dot + 1..]
}

fn content_type(relative: &str) -> &'static str {
    match extension(relative).to_ascii_lowercase().as_str() {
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
        "wasm" => "application/wasm",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn cache_control(relative: &str) -> &'static str {
    if relative.starts_with("assets/") {
        return "public, max-age=31536000, immutable";
    }
    if relative.starts_with("icons/") {
        return "public, max-age=604800";
    }
    if relative == "service-worker.js" {
        return "no-cache, no-store, must-revalidate";
    }
    "no-cache"
}

fn is_compressible(relative: &str) -> bool {
    matches!(
        extension(relative).to_ascii_lowercase().as_str(),
        "js" | "css" | "html" | "json" | "svg" | "txt" | "wasm" | "webmanifest"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_only_allowlisted_files_and_preserves_metadata() -> std::io::Result<()> {
        let temp = tempfile::tempdir()?;
        fs::create_dir_all(temp.path().join("assets"))?;
        fs::write(temp.path().join("index.html"), "index")?;
        fs::write(temp.path().join("assets/app-abc.js"), "console.log(1)")?;
        let result = resolve(
            &json!({"webRoot":temp.path(),"pathname":"/assets/app-abc.js","method":"GET"}),
        )?;
        assert_eq!(result["relativePath"], "assets/app-abc.js");
        assert_eq!(
            result["contentType"],
            "application/javascript; charset=utf-8"
        );
        assert_eq!(
            result["cacheControl"],
            "public, max-age=31536000, immutable"
        );
        assert_eq!(result["compressible"], true);
        assert!(
            resolve(&json!({"webRoot":temp.path(),"pathname":"/private.txt","method":"GET"}))?
                .is_null()
        );
        assert_eq!(
            resolve(&json!({"webRoot":temp.path(),"pathname":"/","method":"HEAD"}))?["relativePath"],
            "index.html"
        );
        assert!(
            resolve(&json!({"webRoot":temp.path(),"pathname":"/assets/a.js","method":"POST"}))?
                .is_null()
        );
        Ok(())
    }

    #[test]
    fn refuses_traversal_symlinks_and_unfinalized_workers() -> std::io::Result<()> {
        let temp = tempfile::tempdir()?;
        let outside = tempfile::tempdir()?;
        fs::create_dir_all(temp.path().join("assets"))?;
        fs::write(outside.path().join("secret.js"), "secret")?;
        fs::write(
            temp.path().join("service-worker.js"),
            "const version='__PORACODE_BUILD_VERSION__';",
        )?;
        assert!(allowed_relative_path("/assets/../secret.js").is_none());
        assert!(allowed_relative_path("/assets/evil.js.").is_none());
        assert!(
            resolve(
                &json!({"webRoot":temp.path(),"pathname":"/service-worker.js","method":"GET"})
            )?
            .is_null()
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                outside.path().join("secret.js"),
                temp.path().join("assets/secret.js"),
            )?;
            assert!(
                resolve(
                    &json!({"webRoot":temp.path(),"pathname":"/assets/secret.js","method":"GET"})
                )?
                .is_null()
            );
        }
        Ok(())
    }
}
