//! Attachments and file mentions as ACP content blocks.

use std::io::Read;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use poracode_supervisor::{ContentBlock, PromptCapabilities, ResourceContents};
use serde_json::{Value, json};

use super::super::wsl_launch::WslTarget;

/// Most file bytes one prompt carries inline. Anything past it is linked.
const INLINE_MAX_BYTES: u64 = 20 * 1024 * 1024;

/// The files a message refers to, followed by its text.
pub(super) fn prompt_blocks(
    prompt: &str,
    segments: Option<&Value>,
    cwd: &str,
    wsl: Option<&WslTarget>,
    capabilities: &PromptCapabilities,
) -> Vec<ContentBlock> {
    let mut budget = INLINE_MAX_BYTES;
    let mut blocks: Vec<_> = segments
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|segment| file_block(segment, cwd, wsl, capabilities, &mut budget))
        .collect();
    blocks.push(ContentBlock::text(prompt));
    blocks
}

/// How an image or a resource link in an agent's reply shows in the chat.
pub(super) fn reply_attachment(block: &ContentBlock) -> Option<Value> {
    match block {
        ContentBlock::Image {
            data, mime_type, ..
        } => Some(json!({
            "kind": "image",
            "mimeType": mime_type,
            "dataUrl": format!("data:{mime_type};base64,{data}"),
        })),
        ContentBlock::ResourceLink {
            uri,
            name,
            mime_type,
            ..
        } => {
            // The player takes a video's URL; a file chip takes a path.
            let video = mime_type
                .as_deref()
                .is_some_and(|mime| mime.starts_with("video/"))
                || [".mp4", ".webm", ".mov", ".m4v", ".ogv"]
                    .iter()
                    .any(|end| uri.to_ascii_lowercase().ends_with(end));
            let path = match uri.strip_prefix("file://") {
                Some(path) if !video => path,
                _ => uri,
            };
            let mut file = json!({ "kind": "file", "path": path, "name": name });
            if let Some(mime) = mime_type {
                file["mimeType"] = json!(mime);
            }
            Some(file)
        }
        _ => None,
    }
}

fn file_block(
    segment: &Value,
    cwd: &str,
    wsl: Option<&WslTarget>,
    capabilities: &PromptCapabilities,
    budget: &mut u64,
) -> Option<ContentBlock> {
    let kind = segment["kind"].as_str()?;
    if !matches!(kind, "attachment" | "file") {
        return None;
    }
    let path = segment["path"].as_str().filter(|path| !path.is_empty())?;
    let absolute = if path.starts_with('/') || is_windows_absolute(path) {
        path.to_owned()
    } else {
        format!("{}/{path}", cwd.trim_end_matches(['/', '\\']))
    };
    let mime = segment["mimeType"]
        .as_str()
        .filter(|mime| !mime.is_empty() && *mime != "application/octet-stream")
        .unwrap_or_else(|| mime_for(path));
    let uri = file_uri(&absolute);
    // SVG is XML text, not a raster image.
    let image = mime.starts_with("image/") && mime != "image/svg+xml";
    let audio = mime.starts_with("audio/");
    let inline = if image {
        capabilities.image
    } else if audio {
        capabilities.audio
    } else {
        capabilities.embedded_context
    };
    // A WSL agent's paths are read on the host under another name.
    let on_host = |path: &str| {
        wsl.and_then(|target| target.host_path(path).ok())
            .unwrap_or_else(|| path.to_owned())
    };
    let host = on_host(&absolute);
    // The user picked attachments; a file mention stays inside the project.
    let readable = kind == "attachment" || is_within(&on_host(cwd), &host);
    if inline
        && readable
        && let Some(bytes) = read_within_budget(Path::new(&host), budget)
    {
        let mime_type = mime.to_owned();
        return Some(if image {
            ContentBlock::Image {
                data: BASE64.encode(bytes),
                mime_type,
                uri: None,
            }
        } else if audio {
            ContentBlock::Audio {
                data: BASE64.encode(bytes),
                mime_type,
            }
        } else {
            let (text, blob) = match String::from_utf8(bytes) {
                Ok(text) => (Some(text), None),
                Err(binary) => (None, Some(BASE64.encode(binary.into_bytes()))),
            };
            ContentBlock::Resource {
                resource: ResourceContents {
                    uri,
                    mime_type: Some(mime_type),
                    text,
                    blob,
                },
            }
        });
    }
    Some(ContentBlock::ResourceLink {
        uri,
        name: path.rsplit(['/', '\\']).next().unwrap_or(path).to_owned(),
        title: None,
        description: None,
        mime_type: Some(mime.to_owned()),
        size: None,
    })
}

fn read_within_budget(path: &Path, budget: &mut u64) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(*budget + 1).read_to_end(&mut bytes).ok()?;
    *budget = budget.checked_sub(bytes.len() as u64)?;
    Some(bytes)
}

fn is_within(root: &str, path: &str) -> bool {
    match (std::fs::canonicalize(root), std::fs::canonicalize(path)) {
        (Ok(root), Ok(path)) => path.starts_with(root),
        _ => false,
    }
}

pub(super) fn is_windows_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with("\\\\")
        || (bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

/// Windows paths use the two-slash `file://C:/` form: some agents strip
/// exactly `file://` and would read `/C:/...` as drive-relative.
pub(super) fn file_uri(path: &str) -> String {
    let Ok(mut url) = url::Url::parse("file:///") else {
        return path.to_owned();
    };
    url.set_path(&path.replace('\\', "/"));
    let uri = String::from(url);
    if is_windows_absolute(path) {
        uri.replacen("file:///", "file://", 1)
    } else {
        uri
    }
}

pub(super) fn mime_for(path: &str) -> &'static str {
    let extension = path
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase());
    match extension.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("svg") => "image/svg+xml",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("m4a") => "audio/mp4",
        Some("flac") => "audio/flac",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("md") => "text/markdown",
        Some("txt" | "log") => "text/plain",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::panic)]

    use super::*;
    use serde_json::json;

    fn capabilities(all: bool) -> PromptCapabilities {
        PromptCapabilities {
            image: all,
            audio: all,
            embedded_context: all,
        }
    }

    fn wire(blocks: &[ContentBlock]) -> Value {
        serde_json::to_value(blocks).unwrap()
    }

    #[test]
    fn files_travel_as_content_blocks_ahead_of_the_text() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("shot.png"), [1, 2, 3]).unwrap();
        std::fs::write(dir.path().join("notes.md"), "hello").unwrap();
        let cwd = dir.path().to_str().unwrap();
        let segments = json!([
            {"kind":"text", "content":"look "},
            {"kind":"attachment", "path":"shot.png"},
            {"kind":"file", "path":"notes.md"},
        ]);

        let sent = wire(&prompt_blocks(
            "look",
            Some(&segments),
            cwd,
            None,
            &capabilities(true),
        ));
        assert_eq!(
            sent[0],
            json!({"type":"image", "data":"AQID", "mimeType":"image/png"})
        );
        assert_eq!(sent[1]["type"], "resource");
        assert_eq!(sent[1]["resource"]["text"], "hello");
        assert_eq!(sent[2], json!({"type":"text", "text":"look"}));

        let linked = wire(&prompt_blocks(
            "look",
            Some(&segments),
            cwd,
            None,
            &capabilities(false),
        ));
        assert_eq!(linked[0]["type"], "resource_link");
        assert_eq!(linked[0]["name"], "shot.png");
        assert_eq!(linked[1]["type"], "resource_link");
    }

    #[test]
    fn a_file_mention_outside_the_project_is_only_linked() {
        let project = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let secret = elsewhere.path().join("secret.txt");
        std::fs::write(&secret, "private").unwrap();
        let segments = json!([{"kind":"file", "path":secret.to_str().unwrap()}]);

        let sent = wire(&prompt_blocks(
            "read",
            Some(&segments),
            project.path().to_str().unwrap(),
            None,
            &capabilities(true),
        ));
        assert_eq!(sent[0]["type"], "resource_link");
        assert!(!sent.to_string().contains("private"));
    }

    #[cfg(windows)]
    #[test]
    fn a_wsl_agent_gets_linux_uris_for_files_the_host_reads() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("notes.md"), "hello").unwrap();
        let target = WslTarget {
            distro: "Ubuntu".to_owned(),
            cwd: String::new(),
        };
        let cwd = target.linux_path(dir.path().to_str().unwrap()).unwrap();
        let target = WslTarget {
            cwd: cwd.clone(),
            ..target
        };
        let segments = json!([{"kind":"file", "path":"notes.md"}]);

        let sent = wire(&prompt_blocks(
            "read",
            Some(&segments),
            &cwd,
            Some(&target),
            &capabilities(true),
        ));
        assert_eq!(sent[0]["resource"]["text"], "hello");
        let uri = sent[0]["resource"]["uri"].as_str().unwrap();
        assert!(uri.starts_with("file:///mnt/"), "{uri}");
    }

    #[test]
    fn links_use_the_uri_form_agents_can_read() {
        assert_eq!(file_uri("C:\\a b\\c.txt"), "file://C:/a%20b/c.txt");
        assert_eq!(file_uri("/home/a b/c.txt"), "file:///home/a%20b/c.txt");
    }
}
