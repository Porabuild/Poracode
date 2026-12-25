//! Project icons found on this host, cached as `data:` URLs that project
//! records carry to every client. The cache is derived and disposable; its
//! reader, and the key tying an entry to a folder and icon choice, live with
//! the database.

use std::fs;
use std::io::Cursor;
use std::path::Path;
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use poracode_hostdb_writer::reader::project_icon_cache_key;
use serde_json::{Map, Value, json};

use crate::db::EmbeddedDb;
use crate::events::EventBus;
use crate::local_image_thumb::decode_still;

mod discover;

const CACHE_KEY: &str = "project-icon-cache:v1";
const DISCOVERY_VERSION: u64 = 1;
const MAX_DATA_URL_BYTES: usize = 64 * 1024;
const MAX_SVG_BYTES: u64 = 64 * 1024;
const MAX_RASTER_BYTES: u64 = 8 * 1024 * 1024;
const MAX_RASTER_SIDE: u32 = 4096;
const DEBOUNCE: Duration = Duration::from_millis(120);

/// Refreshes the cache at startup and after every catalog change.
pub(crate) fn watch(db: &EmbeddedDb, events: &EventBus, stopping: &dyn Fn() -> bool) {
    while !stopping() {
        // Lets a burst of catalog writes settle into one scan.
        std::thread::sleep(DEBOUNCE);
        let seen = db.project_revision();
        let published = refresh(db, stopping).and_then(|changed| {
            if changed {
                crate::project_commands::publish_projects_changed(db, events)?;
            }
            Ok(())
        });
        if let Err(error) = published {
            eprintln!("project icons not refreshed: {error}");
        }
        db.wait_for_projects(seen, stopping);
    }
}

/// Probes every project whose entry is missing or out of date, and drops the
/// entries of removed ones. Returns whether any project's icon changed.
fn refresh(db: &EmbeddedDb, stopping: &dyn Fn() -> bool) -> Result<bool, String> {
    let read = |op: &str, params: Value| db.execute_op(op, &params).map_err(|error| error.message);
    let projects = read("read_projects", json!({}))?;
    let stored = read("get_state", json!({ "key": CACHE_KEY }))?;
    let existing = stored["value"]
        .as_str()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(|cache| cache["version"] == 1)
        .and_then(|cache| cache["entries"].as_object().cloned())
        .unwrap_or_default();

    let mut next = Map::new();
    let mut stale = false;
    let mut changed = false;
    for project in projects.as_array().into_iter().flatten() {
        if stopping() {
            return Ok(false);
        }
        let Some(id) = project["id"].as_str() else {
            continue;
        };
        let Some(key) = cache_key(id, project) else {
            continue;
        };
        let previous = existing.get(id);
        let fresh = previous.filter(|entry| {
            entry["key"] == key.as_str()
                && entry["discoveryVersion"].as_u64() >= Some(DISCOVERY_VERSION)
        });
        if let Some(entry) = fresh {
            next.insert(id.to_owned(), entry.clone());
            continue;
        }
        let (data_url, complete) = resolve(&key);
        // An incomplete scan (an offline drive) keeps what was found before.
        let kept = previous.filter(|entry| {
            data_url.is_none()
                && !complete
                && entry["key"] == key.as_str()
                && entry["dataUrl"].is_string()
        });
        let entry = kept.cloned().unwrap_or_else(
            || json!({ "key": key, "dataUrl": data_url, "discoveryVersion": DISCOVERY_VERSION }),
        );
        stale |= previous != Some(&entry);
        // A remembered miss is stored too, but clients see nothing new.
        let shown = previous.filter(|entry| entry["key"] == key.as_str());
        changed |= shown.and_then(|entry| entry["dataUrl"].as_str()) != entry["dataUrl"].as_str();
        next.insert(id.to_owned(), entry);
    }
    stale |= existing.keys().any(|id| !next.contains_key(id));
    if !stale || stopping() {
        return Ok(false);
    }
    let payload = json!({ "version": 1, "entries": next }).to_string();
    read("set_state", json!({ "key": CACHE_KEY, "value": payload }))?;
    Ok(changed)
}

/// `None` for a project whose icon is not a file on this host.
fn cache_key(id: &str, project: &Value) -> Option<String> {
    let location = &project["location"];
    // A mirrored project's folder is on another machine.
    if !project["remoteServerId"].is_null() || !location["remoteServerId"].is_null() {
        return None;
    }
    project_icon_cache_key(
        id,
        project["icon"].as_str(),
        location["kind"].as_str()?,
        location["path"].as_str(),
        location["linuxPath"].as_str(),
        location["uncPath"].as_str(),
    )
}

/// The icon for a cache key, and whether the folder was read completely.
fn resolve(key: &str) -> (Option<String>, bool) {
    if let Some((root, relative)) = key.split_once("|file:") {
        let root = Path::new(root);
        let url = discover::contained(root, &root.join(relative)).and_then(|file| encode(&file));
        return (url, true);
    }
    let Some(root) = key.strip_suffix("|auto") else {
        return (None, true);
    };
    let Some(scan) = discover::scan(Path::new(root)) else {
        return (None, false);
    };
    let url = scan.files().find_map(|file| encode(&file));
    (url, scan.complete)
}

fn data_url(mime: &str, bytes: &[u8]) -> Option<String> {
    let url = format!("data:{mime};base64,{}", STANDARD.encode(bytes));
    (url.len() <= MAX_DATA_URL_BYTES).then_some(url)
}

fn encode(file: &Path) -> Option<String> {
    let extension = file.extension()?.to_str()?.to_ascii_lowercase();
    let (mime, limit) = match extension.as_str() {
        "svg" => ("image/svg+xml", MAX_SVG_BYTES),
        "ico" => ("image/x-icon", MAX_SVG_BYTES),
        "png" | "icns" => ("image/png", MAX_RASTER_BYTES),
        "jpg" | "jpeg" => ("image/jpeg", MAX_RASTER_BYTES),
        "webp" => ("image/webp", MAX_RASTER_BYTES),
        _ => return None,
    };
    let metadata = fs::metadata(file).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > limit {
        return None;
    }
    let bytes = fs::read(file).ok()?;
    if extension == "icns" {
        return fit(mime, &icns_png(&bytes)?);
    }
    fit(mime, &bytes)
}

/// The bytes as they are when they fit, otherwise a smaller PNG or JPEG.
fn fit(mime: &str, bytes: &[u8]) -> Option<String> {
    if let Some(url) = data_url(mime, bytes) {
        return Some(url);
    }
    // The decoder refuses other formats and oversized images.
    if !matches!(mime, "image/png" | "image/jpeg")
        || (mime == "image/png" && png_size(bytes).is_none_or(|(w, h)| w.max(h) > MAX_RASTER_SIDE))
    {
        return None;
    }
    let image = decode_still(bytes).ok()?;
    let jpeg = mime == "image/jpeg";
    // PNG keeps transparency, so it shrinks further before giving up.
    let sides: &[u32] = if jpeg {
        &[128, 96, 64]
    } else {
        &[128, 96, 64, 48]
    };
    sides.iter().find_map(|&side| {
        let scaled = if image.width().max(image.height()) > side {
            image.thumbnail(side, side)
        } else {
            image.clone()
        };
        let mut output = Cursor::new(Vec::new());
        if jpeg {
            scaled
                .to_rgb8()
                .write_with_encoder(JpegEncoder::new_with_quality(&mut output, 85))
                .ok()?;
        } else {
            let encoder = PngEncoder::new_with_quality(
                &mut output,
                CompressionType::Best,
                FilterType::Adaptive,
            );
            scaled.write_with_encoder(encoder).ok()?;
        }
        data_url(mime, output.get_ref())
    })
}

fn big_endian(bytes: &[u8], at: usize) -> Option<u32> {
    let field = bytes.get(at..at.checked_add(4)?)?;
    Some(u32::from_be_bytes(field.try_into().ok()?))
}

fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.get(12..16) != Some(b"IHDR") {
        return None;
    }
    let size = (big_endian(bytes, 16)?, big_endian(bytes, 20)?);
    (size.0 > 0 && size.1 > 0).then_some(size)
}

/// The best PNG inside a macOS `.icns` container.
fn icns_png(bytes: &[u8]) -> Option<Vec<u8>> {
    const PREFERRED: [&[u8]; 8] = [
        b"ic07", b"ic13", b"ic08", b"ic12", b"ic14", b"ic09", b"ic11", b"ic10",
    ];
    if !bytes.starts_with(b"icns") {
        return None;
    }
    let end = bytes.len().min(big_endian(bytes, 4)? as usize);
    let mut chunks: Vec<(&[u8], &[u8])> = Vec::new();
    let mut offset = 8;
    while offset + 8 <= end {
        let length = big_endian(bytes, offset + 4)? as usize;
        if length < 8 || length > end - offset {
            break;
        }
        let kind = &bytes[offset..offset + 4];
        let payload = &bytes[offset + 8..offset + length];
        if png_size(payload).is_some_and(|(w, h)| w.max(h) <= MAX_RASTER_SIDE)
            && !chunks.iter().any(|(seen, _)| *seen == kind)
        {
            chunks.push((kind, payload));
        }
        offset += length;
    }
    let max_raw = (MAX_DATA_URL_BYTES - "data:image/png;base64,".len()) * 3 / 4;
    let ordered: Vec<&[u8]> = PREFERRED
        .iter()
        .filter_map(|wanted| chunks.iter().find(|(kind, _)| kind == wanted))
        .map(|(_, payload)| *payload)
        .collect();
    ordered
        .iter()
        .find(|payload| payload.len() <= max_raw)
        .or_else(|| ordered.first())
        .copied()
        .or_else(|| chunks.first().map(|(_, payload)| *payload))
        .map(<[u8]>::to_vec)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests;
