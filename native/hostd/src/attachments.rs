//! Content-addressed attachment storage for the host HTTP surface.
//!
//! Attachments live under `<base_dir>/attachments/<sha256-hex>` with a JSON
//! metadata sidecar `<sha256-hex>.json` (`{ id, mimeType, sizeBytes,
//! filename? }`). The id is the SHA-256 hex of the stored bytes, so a read can
//! verify both the path and the content it returns.
//!
//! Uploads are strict by construction: the id is exactly 64 lowercase hex
//! characters (never a path component), the MIME type must be in
//! [`ALLOWED_MIME_TYPES`], and the decoded payload is capped at
//! [`MAX_ATTACHMENT_BYTES`]. Writes go through a same-directory temp file and
//! rename so a reader never observes a partial body or sidecar.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::relay_client::base64_decode;

/// Largest decoded attachment body accepted (16 MiB).
pub const MAX_ATTACHMENT_BYTES: usize = 16 * 1024 * 1024;

/// Largest request body for an upload: the base64 expansion of the decoded
/// cap plus headroom for the JSON envelope and filename.
pub const MAX_UPLOAD_BODY_BYTES: usize = MAX_ATTACHMENT_BYTES.div_ceil(3) * 4 + 64 * 1024;

/// Exact MIME types an attachment may claim. Anything else is a 400, even if
/// the bytes would be a plausible image.
pub const ALLOWED_MIME_TYPES: [&str; 7] = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "text/plain",
    "application/pdf",
    "application/json",
];

/// One stored attachment's metadata (also the sidecar shape on the wire).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRecord {
    pub id: String,
    pub mime_type: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
}

/// A body plus its verified metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredAttachment {
    pub record: AttachmentRecord,
    pub bytes: Vec<u8>,
}

/// Why an attachment operation was refused. The HTTP layer maps these to
/// wire status and error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachmentError {
    /// Malformed JSON, id, base64, or filename.
    InvalidRequest,
    /// MIME type outside [`ALLOWED_MIME_TYPES`].
    UnsupportedMimeType,
    /// Decoded body larger than [`MAX_ATTACHMENT_BYTES`].
    TooLarge,
    /// No body and sidecar for a valid id.
    NotFound,
    /// Local storage failed or the stored artifact no longer matches the id.
    Storage,
}

/// Attachment storage rooted at one host data directory.
pub struct AttachmentStore {
    root: PathBuf,
}

impl AttachmentStore {
    /// Bind storage to `<base_dir>/attachments`.
    pub fn new(base_dir: &Path) -> Self {
        AttachmentStore {
            root: base_dir.join("attachments"),
        }
    }

    /// The directory bodies and sidecars are written to.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Decode and store one `{ mimeType, dataBase64, filename? }` upload.
    pub fn put_json(&self, body: &Value) -> Result<AttachmentRecord, AttachmentError> {
        let Some(object) = body.as_object() else {
            return Err(AttachmentError::InvalidRequest);
        };
        let mime_type = object
            .get("mimeType")
            .and_then(Value::as_str)
            .ok_or(AttachmentError::InvalidRequest)?;
        let encoded = object
            .get("dataBase64")
            .and_then(Value::as_str)
            .ok_or(AttachmentError::InvalidRequest)?;
        if encoded.len() > MAX_ATTACHMENT_BYTES.div_ceil(3) * 4 {
            return Err(AttachmentError::TooLarge);
        }
        let bytes = base64_decode(encoded).ok_or(AttachmentError::InvalidRequest)?;
        let filename = normalize_filename(object.get("filename"))?;
        self.put(mime_type, &bytes, filename.as_deref())
    }

    /// Store already-decoded bytes under their SHA-256 id, atomically
    /// replacing any previous body and sidecar for the same content.
    pub fn put(
        &self,
        mime_type: &str,
        bytes: &[u8],
        filename: Option<&str>,
    ) -> Result<AttachmentRecord, AttachmentError> {
        if !ALLOWED_MIME_TYPES.contains(&mime_type) {
            return Err(AttachmentError::UnsupportedMimeType);
        }
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            return Err(AttachmentError::TooLarge);
        }
        let filename = filename.map(str::trim).filter(|name| !name.is_empty());
        if let Some(name) = filename {
            validate_filename(name)?;
        }
        std::fs::create_dir_all(&self.root).map_err(|_| AttachmentError::Storage)?;
        let id = attachment_id(bytes);
        let record = AttachmentRecord {
            id: id.clone(),
            mime_type: mime_type.to_owned(),
            size_bytes: bytes.len() as u64,
            filename: filename.map(str::to_owned),
        };
        let body_existed = self.root.join(&id).is_file();
        write_atomic(&self.root, &id, bytes)?;
        let sidecar = format!("{}\n", json!(record));
        if let Err(error) = write_atomic(&self.root, &format!("{id}.json"), sidecar.as_bytes()) {
            // Do not strand a body that had no metadata before this upload.
            if !body_existed {
                let _ = std::fs::remove_file(self.root.join(&id));
            }
            return Err(error);
        }
        Ok(record)
    }

    /// Read one attachment by id, verifying the sidecar and content hash.
    pub fn get(&self, id: &str) -> Result<StoredAttachment, AttachmentError> {
        if !is_attachment_id(id) {
            return Err(AttachmentError::InvalidRequest);
        }
        let sidecar_path = self.root.join(format!("{id}.json"));
        let sidecar = match std::fs::read_to_string(&sidecar_path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(AttachmentError::NotFound);
            }
            Err(_) => return Err(AttachmentError::Storage),
        };
        let record: AttachmentRecord =
            serde_json::from_str(&sidecar).map_err(|_| AttachmentError::Storage)?;
        if record.id != id || !ALLOWED_MIME_TYPES.contains(&record.mime_type.as_str()) {
            return Err(AttachmentError::Storage);
        }
        let body_path = self.root.join(id);
        let metadata = match std::fs::metadata(&body_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(AttachmentError::NotFound);
            }
            Err(_) => return Err(AttachmentError::Storage),
        };
        if metadata.len() != record.size_bytes || metadata.len() > MAX_ATTACHMENT_BYTES as u64 {
            return Err(AttachmentError::Storage);
        }
        let bytes = std::fs::read(&body_path).map_err(|_| AttachmentError::Storage)?;
        if attachment_id(&bytes) != id {
            return Err(AttachmentError::Storage);
        }
        Ok(StoredAttachment { record, bytes })
    }
}

/// Strict attachment id: exactly 64 lowercase hex characters. This is the
/// only thing ever joined onto the storage root, so no input can traverse it.
pub fn is_attachment_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// SHA-256 hex of the stored bytes, matching the path id.
fn attachment_id(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Optional filename: absent/null/blank means none; otherwise a bounded,
/// control-free display name that never reaches a path.
fn normalize_filename(value: Option<&Value>) -> Result<Option<String>, AttachmentError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(name)) => {
            let name = name.trim();
            if name.is_empty() {
                return Ok(None);
            }
            validate_filename(name)?;
            Ok(Some(name.to_owned()))
        }
        Some(_) => Err(AttachmentError::InvalidRequest),
    }
}

fn validate_filename(name: &str) -> Result<(), AttachmentError> {
    if name.chars().count() > 255 || name.chars().any(char::is_control) {
        return Err(AttachmentError::InvalidRequest);
    }
    Ok(())
}

/// Write `bytes` to `dir/name` through a unique same-directory temp file and
/// a rename. Unix temp files are created `0o600`.
fn write_atomic(dir: &Path, name: &str, bytes: &[u8]) -> Result<(), AttachmentError> {
    let temp = dir.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4()));
    let write = || -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()
    };
    if write().is_err() {
        let _ = std::fs::remove_file(&temp);
        return Err(AttachmentError::Storage);
    }
    crate::private_file::rename(&temp, &dir.join(name)).map_err(|_| {
        let _ = std::fs::remove_file(&temp);
        AttachmentError::Storage
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::relay_client::base64_encode;

    fn store() -> (tempfile::TempDir, AttachmentStore) {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = AttachmentStore::new(dir.path());
        (dir, store)
    }

    fn upload(store: &AttachmentStore, mime: &str, bytes: &[u8]) -> AttachmentRecord {
        store
            .put(mime, bytes, Some("note.txt"))
            .expect("store attachment")
    }

    #[test]
    fn stores_body_and_sidecar_then_reads_them_back() {
        let (dir, store) = store();
        let bytes = b"content-addressed attachment\n";
        let record = upload(&store, "text/plain", bytes);
        assert!(is_attachment_id(&record.id), "{}", record.id);
        assert_eq!(record.mime_type, "text/plain");
        assert_eq!(record.size_bytes, bytes.len() as u64);
        assert_eq!(record.filename.as_deref(), Some("note.txt"));
        let body_path = dir.path().join("attachments").join(&record.id);
        let sidecar_path = dir
            .path()
            .join("attachments")
            .join(format!("{}.json", record.id));
        assert_eq!(std::fs::read(&body_path).expect("body"), bytes);
        let sidecar: Value =
            serde_json::from_str(&std::fs::read_to_string(sidecar_path).expect("sidecar"))
                .expect("sidecar JSON");
        assert_eq!(sidecar["id"], json!(record.id));
        assert_eq!(sidecar["mimeType"], json!("text/plain"));
        assert_eq!(sidecar["sizeBytes"], json!(bytes.len()));
        assert_eq!(sidecar["filename"], json!("note.txt"));

        let stored = store.get(&record.id).expect("get attachment");
        assert_eq!(stored.record, record);
        assert_eq!(stored.bytes, bytes);
    }

    #[test]
    fn json_upload_decodes_base64_and_is_content_addressed() {
        let (_dir, store) = store();
        let bytes = b"pixel";
        let body = json!({
            "mimeType": "image/png",
            "dataBase64": base64_encode(bytes),
            "filename": "pixel.png",
        });
        let first = store.put_json(&body).expect("put JSON upload");
        let second = store.put_json(&body).expect("idempotent put");
        assert_eq!(first, second);
        assert_eq!(store.get(&first.id).expect("stored").bytes, bytes);
    }

    #[test]
    fn rejects_mime_types_outside_the_allowlist() {
        let (_dir, store) = store();
        assert_eq!(
            store.put("text/html", b"<script>", None),
            Err(AttachmentError::UnsupportedMimeType)
        );
        let body = json!({"mimeType": "image/svg+xml", "dataBase64": "PHN2Zz4="});
        assert_eq!(
            store.put_json(&body),
            Err(AttachmentError::UnsupportedMimeType)
        );
    }

    #[test]
    fn rejects_invalid_ids_without_touching_the_filesystem() {
        let (_dir, store) = store();
        for id in [
            "",
            "..",
            "../../etc/passwd",
            "..\\..\\windows",
            "a/b",
            "AABB",
            &"a".repeat(63),
            &"a".repeat(65),
            &"Aa".repeat(32),
            &"g".repeat(64),
        ] {
            assert!(!is_attachment_id(id), "{id}");
            assert_eq!(store.get(id), Err(AttachmentError::InvalidRequest), "{id}");
        }
        assert!(is_attachment_id(&"a".repeat(64)));
        assert_eq!(store.get(&"a".repeat(64)), Err(AttachmentError::NotFound));
    }

    #[test]
    fn rejects_oversized_payloads_and_malformed_requests() {
        let (_dir, store) = store();
        assert_eq!(
            store.put("text/plain", &vec![b'a'; MAX_ATTACHMENT_BYTES + 1], None),
            Err(AttachmentError::TooLarge)
        );
        let oversized = base64_encode(&vec![b'a'; MAX_ATTACHMENT_BYTES + 1]);
        assert_eq!(
            store.put_json(&json!({"mimeType": "text/plain", "dataBase64": oversized})),
            Err(AttachmentError::TooLarge)
        );
        for body in [
            json!({}),
            json!({"mimeType": "text/plain"}),
            json!({"mimeType": "text/plain", "dataBase64": "not base64!"}),
            json!({"mimeType": "text/plain", "dataBase64": 7}),
            json!({"mimeType": "text/plain", "dataBase64": "", "filename": 7}),
        ] {
            assert_eq!(
                store.put_json(&body),
                Err(AttachmentError::InvalidRequest),
                "{body}"
            );
        }
    }

    #[test]
    fn rejects_unsafe_filenames() {
        let (_dir, store) = store();
        for name in ["bad\nname", "bad\rname", "bad\0name"] {
            assert_eq!(
                store.put("text/plain", b"x", Some(name)),
                Err(AttachmentError::InvalidRequest)
            );
        }
        let long = "n".repeat(256);
        assert_eq!(
            store.put("text/plain", b"x", Some(&long)),
            Err(AttachmentError::InvalidRequest)
        );
        let record = store
            .put("text/plain", b"x", Some("   "))
            .expect("blank filename becomes none");
        assert_eq!(record.filename, None);
    }

    #[test]
    fn detects_tampered_body_or_sidecar() {
        let (dir, store) = store();
        let record = upload(&store, "text/plain", b"original");
        std::fs::write(dir.path().join("attachments").join(&record.id), b"tampered")
            .expect("tamper body");
        assert_eq!(store.get(&record.id), Err(AttachmentError::Storage));
    }
}
