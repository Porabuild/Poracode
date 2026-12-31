//! Rehydrate only references authorized by the selected item in this snapshot.

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use crate::migrations::transforms::{
    is_persisted_stub, parse_stored_path, read_at_path, read_item_refs, reconstruct_inline_image,
    set_at_path,
};
use crate::writer::{OpResult, failed, sql_failed};

/// None signals an over-budget read. Charge each placement, even
/// when many references share a blob. Avoid loading oversized blobs into Rust.
pub(crate) fn rehydrate(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    payload: &mut Value,
    budget: &mut i64,
) -> OpResult<Option<i64>> {
    let mut delta = 0i64;
    for Verified { path, hash, stub } in verified(conn, thread_id, item_id, payload)? {
        let mut query = conn
            .prepare_cached(
                "SELECT encoding, header, CASE WHEN length(raw_bytes) <= ? THEN raw_bytes END
             FROM runtime_inline_image_blobs WHERE blob_hash = ?",
            )
            .map_err(sql_failed)?;
        let blob = query
            .query_row(params![*budget, hash], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<Vec<u8>>>(2)?,
                ))
            })
            .optional()
            .map_err(sql_failed)?;
        let Some((encoding, header, bytes)) = blob else {
            continue;
        };
        let Some(bytes) = bytes else {
            return Ok(None);
        };
        let inline = reconstruct_inline_image(&encoding, &header, &bytes);
        if inline.len() as i64 > *budget {
            return Ok(None);
        }
        *budget -= inline.len() as i64;
        delta += inline.encode_utf16().count() as i64
            - crate::js_json::json_string(&Value::Object(stub))
                .encode_utf16()
                .count() as i64;
        set_at_path(payload, &path, Value::String(inline));
    }
    Ok(Some(delta))
}

use crate::migrations::transforms::{
    classify_inline_image, collect_deep_locations, read_image_dimensions, stored_image_dimensions,
};
use serde_json::{Map, json};
const MIN_REF_BYTES: usize = 8192;

struct Verified {
    path: Vec<Value>,
    hash: String,
    stub: Map<String, Value>,
}

fn verified(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
    payload: &Value,
) -> OpResult<Vec<Verified>> {
    let mut result = Vec::new();
    let refs = read_item_refs(conn, thread_id, item_id).map_err(failed)?;
    for (raw_path, hash) in refs {
        let Some(path) = parse_stored_path(&raw_path).filter(|path| !path.is_empty()) else {
            continue;
        };
        let Some(stub) = read_at_path(payload, &path).and_then(is_persisted_stub) else {
            continue;
        };
        if stub.get("hash").and_then(Value::as_str) != Some(hash.as_str())
            || ["bytes", "width", "height"].iter().any(|field| {
                stub.get(*field)
                    .and_then(Value::as_i64)
                    .is_some_and(|n| n > 9_007_199_254_740_991)
            })
        {
            continue;
        }

        result.push(Verified { path, hash, stub });
    }
    Ok(result)
}

fn dimensions(conn: &Connection, entry: &Verified) -> OpResult<Option<(i64, i64)>> {
    let stub = &entry.stub;
    // Measure the image itself. Older versions stored a wrong height for every
    // JPEG and ignored the rotation of some PNG and WebP images.
    if matches!(
        stub["mime"].as_str(),
        Some("image/jpeg" | "image/png" | "image/webp")
    ) {
        let size=conn.prepare_cached("SELECT mime,substr(raw_bytes,1,32768),length(raw_bytes) FROM runtime_inline_image_blobs WHERE blob_hash=?")
            .map_err(sql_failed)?.query_row([&entry.hash],|r|{
                let bytes=r.get::<_,Vec<u8>>(1)?;
                Ok(stored_image_dimensions(&bytes,&r.get::<_,String>(0)?,r.get::<_,i64>(2)? > bytes.len() as i64))
            }).optional().map_err(sql_failed)?.flatten();
        if size.is_some() {
            return Ok(size);
        }
    }
    Ok(stub
        .get("width")
        .and_then(Value::as_i64)
        .zip(stub.get("height").and_then(Value::as_i64)))
}

fn reference(
    thread: &str,
    item: &str,
    path: &[Value],
    mime: &Value,
    bytes: i64,
    size: Option<(i64, i64)>,
) -> Value {
    let mut value = json!({"threadId":thread,"itemId":item,"path":path,"mime":mime,"bytes":bytes});
    if let Some((width, height)) = size {
        value["width"] = json!(width);
        value["height"] = json!(height);
    }
    json!({"__poracodeImageRef":value})
}

pub(super) fn project_history(
    conn: &Connection,
    thread: &str,
    item: &str,
    payload: &mut Value,
    raw: &str,
    item_type: &str,
    previews: &mut Previews,
) -> OpResult<()> {
    let entries = if raw.contains(super::INLINE_IMAGE_STUB_MARKER) {
        verified(conn, thread, item, payload)?
    } else {
        Vec::new()
    };
    let delta = entries
        .iter()
        .map(|entry| {
            let bytes = entry.stub["bytes"].as_i64().unwrap_or_default();
            (bytes
                - crate::js_json::json_string(&Value::Object(entry.stub.clone()))
                    .encode_utf16()
                    .count() as i64)
                .max(0)
        })
        .sum();
    crate::export_session::projections::project_for_read(
        conn, thread, item, item_type, payload, raw, delta,
    )
    .map_err(|e| failed(e.message))?;
    for entry in entries {
        if read_at_path(payload, &entry.path)
            .and_then(is_persisted_stub)
            .as_ref()
            != Some(&entry.stub)
        {
            continue;
        }
        let size = dimensions(conn, &entry)?;
        let mut value = reference(
            thread,
            item,
            &entry.path,
            &entry.stub["mime"],
            entry.stub["bytes"].as_i64().unwrap_or_default(),
            size,
        );
        previews.decorate(&mut value, || entry.hash);
        set_at_path(payload, &entry.path, value);
    }
    if raw.len() >= MIN_REF_BYTES {
        reference_inline_images(thread, item, payload, previews);
    }
    Ok(())
}

/// Swap every inline image still in `payload` for a reference to its place in
/// the persisted item, which the image route resolves.
pub(super) fn reference_inline_images(
    thread: &str,
    item: &str,
    payload: &mut Value,
    previews: &mut Previews,
) {
    let mut found = Vec::new();
    collect_deep_locations(payload, &mut Vec::new(), 0, &mut found);
    for (path, text, class) in found {
        if text.len() < MIN_REF_BYTES {
            continue;
        }
        let size = read_image_dimensions(&text, &class);
        let mut value = reference(
            thread,
            item,
            &path,
            &json!(class.mime),
            text.len() as i64,
            size,
        );
        previews.decorate(&mut value, || digest(&text));
        set_at_path(payload, &path, value);
    }
}

pub(super) fn packing_delta(raw: Option<&str>) -> i64 {
    let Some(payload) = raw
        .filter(|s| s.len() >= MIN_REF_BYTES)
        .and_then(|s| super::parsed_payload(Some(s)))
    else {
        return 0;
    };
    let mut found = Vec::new();
    collect_deep_locations(&payload, &mut Vec::new(), 0, &mut found);
    found
        .into_iter()
        .filter(|(_, text, _)| text.len() >= MIN_REF_BYTES)
        .map(|(path, text, _)| {
            512 + crate::js_json::json_string(&Value::Array(path)).len() as i64 - text.len() as i64
        })
        .sum()
}

const RESULT_KEYS: [&str; 10] = [
    "dataUrl", "data_url", "image", "b64_json", "base64", "png", "data", "src", "content", "text",
];
const ARRAYS: [&str; 4] = ["images", "data", "content", "output"];

fn candidate(path: &[Value]) -> bool {
    let key = |i: usize| path.get(i).and_then(Value::as_str).unwrap_or_default();
    let index = |i: usize| path.get(i).is_some_and(Value::is_u64);
    match (key(0), path.len()) {
        ("images", 2) => index(1),
        ("result", 2) => RESULT_KEYS.contains(&key(1)),
        ("result", 3 | 4) => {
            ARRAYS.contains(&key(1))
                && index(2)
                && (path.len() == 3 || RESULT_KEYS.contains(&key(3)))
        }
        _ => false,
    }
}

fn renders_inline(payload: &Value) -> bool {
    let image = |v: &Value| {
        v.as_str()
            .is_some_and(|s| classify_inline_image(s).is_some())
    };
    let result = &payload["result"];
    payload["images"]
        .as_array()
        .is_some_and(|list| list.iter().any(image))
        || image(result)
        || RESULT_KEYS.iter().any(|k| image(&result[*k]))
        || ARRAYS.iter().any(|k| {
            result[*k].as_array().is_some_and(|list| {
                list.iter()
                    .any(|v| image(v) || RESULT_KEYS.iter().any(|name| image(&v[*name])))
            })
        })
}

pub(super) fn renders(
    conn: &Connection,
    thread: &str,
    item: &str,
    payload: &Value,
    has_refs: bool,
) -> OpResult<bool> {
    if payload["status"] == "error" {
        return Ok(false);
    }
    if has_refs
        && verified(conn, thread, item, payload)?
            .iter()
            .any(|v| candidate(&v.path))
    {
        return Ok(true);
    }
    Ok(renders_inline(payload) && !attachment_read(payload))
}

// A tool that only reads the user's own attachments stays in the tool group.
fn attachment_read(payload: &Value) -> bool {
    let text = |key: &str| payload[key].as_str().unwrap_or_default().trim();
    let name = text("name").to_ascii_lowercase();
    let normalized: String = name.chars().filter(char::is_ascii_alphanumeric).collect();
    if [
        "generate",
        "screenshot",
        "capture",
        "render",
        "create",
        "edit",
        "crop",
        "resize",
        "convert",
        "draw",
        "paint",
    ]
    .iter()
    .any(|v| normalized.contains(v))
    {
        return false;
    }
    let verb = |s: &str| {
        ["read", "view", "reading", "viewing"].iter().any(|v| {
            s.strip_prefix(v)
                .is_some_and(|tail| tail.starts_with(':') || tail.starts_with(char::is_whitespace))
        })
    };
    if !text("kind").eq_ignore_ascii_case("read")
        && !matches!(
            normalized.as_str(),
            "read"
                | "readfile"
                | "view"
                | "viewfile"
                | "viewimage"
                | "imageview"
                | "readimage"
                | "openimage"
                | "notebookread"
                | "mcpporacodereadprojectfile"
        )
        && !verb(&name)
        && !verb(&text("title").to_ascii_lowercase())
    {
        return false;
    }
    let args = &payload["args"];
    let mut paths: Vec<&str> = Vec::new();
    let local = |v: &str| {
        (!v.contains("://") || v.starts_with("file://") || v.starts_with("poracode-local://"))
            && v.contains(['/', '\\'])
    };
    for k in [
        "path",
        "file_path",
        "filePath",
        "image_path",
        "imagePath",
        "absolute_path",
        "absolutePath",
        "filename",
        "file",
    ] {
        paths.extend(args[k].as_str());
    }
    for k in ["source", "target", "uri"] {
        paths.extend(args[k].as_str().filter(|v| local(v)));
    }
    for k in ["paths", "files"] {
        if let Some(list) = args[k].as_array() {
            paths.extend(list.iter().filter_map(Value::as_str));
        }
    }
    if let Some(list) = payload["locations"].as_array() {
        paths.extend(list.iter().filter_map(|v| v["path"].as_str()));
    }
    paths.extend(payload["path"].as_str());
    paths.retain(|v| !v.trim().is_empty());
    if paths.is_empty() {
        let title = text("title");
        if local(title) {
            paths.push(title);
        }
        if let Some((v, _)) = text("result")
            .strip_prefix("Read image file \x60")
            .and_then(|v| v.split_once('\x60'))
        {
            paths.push(v);
        }
    }
    let mut absolute = false;
    let mut all = true;
    for raw in paths.iter() {
        let lower = raw.trim().to_ascii_lowercase().replace('\\', "/");
        let path = if let Some(uri) = lower
            .strip_prefix("file://")
            .or_else(|| lower.strip_prefix("poracode-local://local"))
        {
            percent_encoding::percent_decode_str(uri)
                .decode_utf8_lossy()
                .to_ascii_lowercase()
        } else if lower.contains("://") {
            return false;
        } else {
            lower
        };
        let is_absolute =
            path.starts_with('/') || path.starts_with("~/") || path.get(1..3) == Some(":/");
        if absolute && !is_absolute {
            continue;
        }
        if is_absolute && !absolute {
            absolute = true;
            all = true;
        }
        let parts: Vec<_> = path.split('/').filter(|s| !s.is_empty()).collect();
        all &= parts.windows(3).any(|w| {
            w[1] == "attachments"
                && w[0].strip_prefix(".poracode").is_some_and(|suffix| {
                    suffix.is_empty()
                        || (suffix.starts_with(['.', '-'])
                            && suffix.len() > 1
                            && suffix
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
                })
        });
    }
    !paths.is_empty() && all
}

fn digest(text: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// Desktop previews are optional decorations. Only the owner maintains the
/// persistent cache. Misses carry a locator, never the image bytes themselves.
#[derive(Default)]
pub(super) struct Previews {
    cache: Option<std::collections::HashMap<String, String>>,
    misses: Vec<Value>,
    retained: i64,
}
impl Previews {
    pub(super) fn new(params: &Value) -> Self {
        let cache = params["imagePreviews"].as_array().map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    Some((
                        row["key"].as_str()?.to_owned(),
                        row["preview"].as_str()?.to_owned(),
                    ))
                })
                .collect()
        });
        Self {
            cache,
            ..Self::default()
        }
    }
    fn decorate(&mut self, value: &mut Value, hash: impl FnOnce() -> String) {
        let Some(cache) = self.cache.as_ref() else {
            return;
        };
        let v = &mut value["__poracodeImageRef"];
        let thread = v["threadId"].as_str().unwrap_or_default();
        let item = v["itemId"].as_str().unwrap_or_default();
        let bytes = v["bytes"].as_i64().unwrap_or_default();
        if bytes <= 0 || bytes > 8 * 1024 * 1024 {
            return;
        }
        let hash = hash();
        let key = format!(
            "{thread}\0{item}\0{}\0{hash}",
            crate::js_json::json_string(&v["path"])
        );
        if let Some(preview) = cache.get(&key) {
            v["preview"] = json!(preview);
        } else if key.len() <= 4096
            && self.misses.len() < 32
            && self.retained + bytes <= 8 * 1024 * 1024
        {
            self.retained += bytes;
            self.misses.push(json!({"threadId":thread,"itemId":item,"path":v["path"],"key":key,"hash":hash,"bytes":bytes}));
        }
    }
    pub(super) fn finish(self, result: Value) -> Value {
        if self.misses.is_empty() || result.get("$poracodeReadFailure").is_some() {
            result
        } else {
            json!({"$poracodePreviewRequests":self.misses,"result":result})
        }
    }
}

/// Verify the placement again after the queued preview job starts. A stale
/// request must not retrieve a replacement image or populate the old key.
pub(super) fn preview_source(
    conn: &Connection,
    thread: &str,
    item: &str,
    request: &Value,
) -> OpResult<Value> {
    use base64::Engine;
    let Some(path) = request["path"].as_array().filter(|p| !p.is_empty()) else {
        return Ok(Value::Null);
    };
    let Some(hash) = request["hash"].as_str() else {
        return Ok(Value::Null);
    };
    let Some(max) = request["bytes"]
        .as_i64()
        .filter(|n| (1..=8 * 1024 * 1024).contains(n))
    else {
        return Ok(Value::Null);
    };
    let raw:Option<String>=conn.query_row("SELECT payload FROM thread_runtime_items WHERE thread_id=? AND item_id=? AND octet_length(payload)<=? ",
        params![thread,item,super::CATALOG_HOST_WIRE_MAX_BYTES],|r|r.get(0)).optional().map_err(sql_failed)?;
    let Some(payload) = super::parsed_payload(raw.as_deref()) else {
        return Ok(Value::Null);
    };
    if let Some(text) = read_at_path(&payload, path).and_then(Value::as_str) {
        if text.len() as i64 != max || digest(text) != hash {
            return Ok(Value::Null);
        }
        let Some(class) = classify_inline_image(text) else {
            return Ok(Value::Null);
        };
        let data = if text
            .trim_start()
            .get(..5)
            .is_some_and(|v| v.eq_ignore_ascii_case("data:"))
        {
            let Some((head, data)) = text.split_once(',') else {
                return Ok(Value::Null);
            };
            if !head.to_ascii_lowercase().contains(";base64") {
                return Ok(Value::Null);
            }
            data
        } else {
            text
        };
        return Ok(json!({"mime":class.mime,"data":data}));
    }
    if !verified(conn, thread, item, &payload)?
        .iter()
        .any(|e| e.path == *path && e.hash == hash && e.stub["bytes"] == max)
    {
        return Ok(Value::Null);
    }
    let source=conn.query_row("SELECT mime,raw_bytes FROM runtime_inline_image_blobs WHERE blob_hash=? AND length(raw_bytes)<=?",
        params![hash,max],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Vec<u8>>(1)?))).optional().map_err(sql_failed)?;
    Ok(source.map_or(Value::Null,|(mime,data)|json!({"mime":mime,"data":base64::engine::general_purpose::STANDARD.encode(data)})))
}

pub(super) fn preserved_item(
    conn: &Connection,
    thread: &str,
    row: &super::RuntimeItemRow,
    streams: bool,
) -> OpResult<Value> {
    let mut item = super::runtime_item_value(conn, thread, row, streams, true)?;
    let Some(payload) = item.get_mut("payload") else {
        return Ok(item);
    };
    let entries = verified(conn, thread, &row.item_id, payload)?;
    let mut refs = Vec::new();
    let mut delta = 0;
    for entry in entries {
        let bytes = entry.stub["bytes"].as_i64().unwrap_or_default();
        let mut info =
            json!({"hash":entry.hash,"path":entry.path,"mime":entry.stub["mime"],"bytes":bytes});
        if let Some((width, height)) = dimensions(conn, &entry)? {
            info["width"] = json!(width);
            info["height"] = json!(height);
        }
        delta += (bytes
            - crate::js_json::json_string(&Value::Object(entry.stub))
                .encode_utf16()
                .count() as i64)
            .max(0);
        refs.push(info);
    }
    crate::export_session::projections::project_for_read(
        conn,
        thread,
        &row.item_id,
        &row.item_type,
        payload,
        row.payload.as_deref().unwrap_or_default(),
        delta,
    )
    .map_err(|e| failed(e.message))?;
    if !refs.is_empty() {
        item["$poracodeVerifiedImages"] = Value::Array(refs);
    }
    Ok(item)
}

/// Resolve a placement, never a caller-supplied blob id. The card-cache lookup
/// needs only identity. Background jobs must still match their original hash.
pub(super) fn resolve_reference(conn: &Connection, input: &Value) -> OpResult<Value> {
    use crate::writer::req_str;
    use base64::Engine;
    let thread = req_str(input, "threadId")?;
    let item = req_str(input, "itemId")?;
    let Some(path) = input["path"].as_array().filter(|p| !p.is_empty()) else {
        return Ok(Value::Null);
    };
    let mode = req_str(input, "mode")?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT payload FROM thread_runtime_items WHERE thread_id=? AND item_id=?",
            params![thread, item],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(sql_failed)?
        .flatten();
    let Some(payload) = super::parsed_payload(raw.as_deref()) else {
        return Ok(Value::Null);
    };
    if mode == "full"
        && let Some(text) = read_at_path(&payload, path).and_then(Value::as_str)
    {
        if classify_inline_image(text).is_none() {
            return Ok(Value::Null);
        }
        return Ok(json!({"kind":"inline","value":text}));
    }
    let Some(entry) = verified(conn, &thread, &item, &payload)?
        .into_iter()
        .find(|e| e.path == *path)
    else {
        return Ok(Value::Null);
    };
    if mode == "metadata" {
        let exists = conn
            .prepare_cached("SELECT 1 FROM runtime_inline_image_blobs WHERE blob_hash=?")
            .map_err(sql_failed)?
            .exists([&entry.hash])
            .map_err(sql_failed)?;
        return Ok(if exists {
            json!({"kind":"metadata","hash":entry.hash})
        } else {
            Value::Null
        });
    }
    let preview = mode == "preview";
    if preview
        && (input["hash"].as_str() != Some(&entry.hash) || entry.stub["bytes"] != input["bytes"])
    {
        return Ok(Value::Null);
    }
    if !preview && mode != "full" {
        return Err(failed("Invalid image read mode."));
    }
    let source=conn.query_row(
        "SELECT mime,raw_bytes FROM runtime_inline_image_blobs WHERE blob_hash=?1 AND (?2=0 OR (encoding!='raw_svg' AND length(raw_bytes) BETWEEN 1 AND ?3))",
        params![entry.hash,preview,input["bytes"].as_i64().unwrap_or(0)], |r|Ok((r.get::<_,String>(0)?,r.get::<_,Vec<u8>>(1)?))
    ).optional().map_err(sql_failed)?;
    Ok(source.map_or(Value::Null,|(mime,data)|json!({"kind":"blob","hash":entry.hash,"mime":mime,"data":base64::engine::general_purpose::STANDARD.encode(data)})))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::{Verified, dimensions};
    use rusqlite::{Connection, params};
    use serde_json::json;

    #[test]
    fn a_wrong_stored_size_is_corrected_from_the_image() {
        let conn = Connection::open_in_memory().unwrap();
        crate::migrations::migrate_on_connection(&conn).unwrap();
        // A 300x200 JPEG that an older version stored as 300x769.
        let mut jpeg = b"\xff\xd8\xff\xc0\0\x11\x08\0\xc8\x01\x2c\x03".to_vec();
        jpeg.extend([1, 34, 0, 2, 17, 1, 3, 17, 1, 0xff, 0xda]);
        let hash = "a".repeat(64);
        conn.execute(
            "INSERT INTO runtime_inline_image_blobs
               (blob_hash, encoding, header, mime, raw_bytes, inline_utf8_bytes, width, height)
             VALUES (?, 'raw_base64', '', 'image/jpeg', ?, 9000, 300, 769)",
            params![hash, jpeg],
        )
        .unwrap();
        let stub = json!({"$poracodeInlineImageBlob":1,"hash":hash,"mime":"image/jpeg",
            "bytes":9000,"width":300,"height":769,"oriented":1});
        let entry = |stub: &serde_json::Value, hash: &str| Verified {
            path: Vec::new(),
            hash: hash.to_owned(),
            stub: stub.as_object().unwrap().clone(),
        };
        assert_eq!(
            dimensions(&conn, &entry(&stub, &hash)).unwrap(),
            Some((300, 200))
        );
        // Without the image the stored size is all there is.
        assert_eq!(
            dimensions(&conn, &entry(&stub, "missing")).unwrap(),
            Some((300, 769))
        );
    }
}
