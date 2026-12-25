//! Images an ACP agent names by path instead of sending. A file is inlined only
//! from the folders the session may read through the host.

use std::io::Read as _;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

use super::acp_paths::{AcpAccess, AcpWorkspace};

const MAX_BYTES: u64 = 5 * 1024 * 1024;

/// Raster formats only: an SVG is a document that can run script.
fn mime(path: &str) -> Option<&'static str> {
    let (_, extension) = path.rsplit_once('.')?;
    match extension.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// The path in a `file://` URI of this machine, or an absolute path as given.
fn local_path(source: &str) -> Option<String> {
    let source = source.trim();
    if source.contains("://") {
        let url = url::Url::parse(source).ok()?;
        if url.scheme() != "file" || url.host_str().is_some_and(|host| host != "localhost") {
            return None;
        }
        let path = crate::http::percent_decode(url.path(), false)?;
        let drive =
            matches!(path.as_bytes(), [b'/', letter, b':', ..] if letter.is_ascii_alphabetic());
        return Some(if drive { path[1..].to_owned() } else { path });
    }
    let bytes = source.as_bytes();
    let absolute = source.starts_with('/')
        || source.starts_with(r"\\")
        || matches!(bytes, [letter, b':', b'\\' | b'/', ..] if letter.is_ascii_alphabetic());
    absolute.then(|| source.to_owned())
}

/// The `data:` URL of the image `source` names, when the session may read it.
pub(super) fn data_url(workspace: &AcpWorkspace<'_>, source: &str) -> Option<String> {
    let path = local_path(source)?;
    let mime = mime(&path)?;
    let path = workspace.authorize(&path, AcpAccess::Read).ok()?;
    // Checked before opening: opening a pipe would wait for a writer.
    let metadata = std::fs::metadata(&path.host).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&path.host)
        .ok()?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (!bytes.is_empty() && bytes.len() as u64 <= MAX_BYTES)
        .then(|| format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use super::*;

    #[test]
    fn only_images_inside_the_readable_folders_are_inlined() {
        let dir = tempfile::tempdir().expect("temp dir");
        let project = dir.path().join("project");
        std::fs::create_dir(&project).expect("project");
        std::fs::write(project.join("a b.PNG"), b"png").expect("image");
        std::fs::write(project.join("notes.svg"), b"<svg/>").expect("svg");
        std::fs::write(dir.path().join("secret.png"), b"no").expect("outside");
        let root = project.to_string_lossy().into_owned();
        let workspace = AcpWorkspace {
            root: &root,
            wsl: None,
            agent_dirs: &[],
        };
        let inline = |source: &str| data_url(&workspace, source);
        let expected = Some("data:image/png;base64,cG5n".to_owned());
        let path = project.join("a b.PNG");
        assert_eq!(inline(&path.to_string_lossy()), expected);
        let uri = url::Url::from_file_path(&path).expect("file url");
        assert_eq!(inline(uri.as_str()), expected);

        for refused in [
            project.join("notes.svg"),
            project.join("missing.png"),
            project.join("..").join("secret.png"),
            dir.path().join("secret.png"),
        ] {
            assert_eq!(inline(&refused.to_string_lossy()), None, "{refused:?}");
        }
        assert_eq!(inline("https://example.invalid/a.png"), None);
        assert_eq!(inline("file://server/share/a.png"), None);
        assert_eq!(inline("a b.PNG"), None);
    }
}
