//! Snapshot manifest (v1) and database digest verification.

use crate::error::{ShadowError, ShadowErrorCode};
use crate::format::lower_hex;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

/// File names are part of the snapshot directory contract.
pub const MANIFEST_FILE: &str = "manifest.json";
pub const DATABASE_FILE: &str = "state.sqlite";

/// The only supported manifest/projection format version.
pub const SHADOW_FORMAT_VERSION: i64 = 1;

/// Maximum accepted manifest size. A manifest is a few hundred bytes; the
/// bound keeps a malformed snapshot from forcing an unbounded read.
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;

/// Source kinds the exporter may declare. Unknown values are refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    Live,
    OldRelease,
    Crash,
}

impl SourceKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::OldRelease => "old-release",
            Self::Crash => "crash",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "live" => Some(Self::Live),
            "old-release" => Some(Self::OldRelease),
            "crash" => Some(Self::Crash),
            _ => None,
        }
    }
}

/// Validated owner-side snapshot metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    pub shadow_format_version: i64,
    pub schema_version: i64,
    pub database_sha256: String,
    pub source_kind: SourceKind,
    pub created_at: String,
    pub owner_generation: Option<String>,
    pub owner_phase: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawManifest {
    shadow_format_version: i64,
    schema_version: i64,
    database_sha256: String,
    source_kind: String,
    created_at: String,
    #[serde(default)]
    owner_generation: Option<String>,
    #[serde(default)]
    owner_phase: Option<String>,
}

impl Manifest {
    /// Read and validate `<snapshot-dir>/manifest.json`.
    pub fn read(snapshot_dir: &Path) -> Result<Self, ShadowError> {
        let path = snapshot_dir.join(MANIFEST_FILE);
        let metadata = fs::metadata(&path)
            .map_err(|error| ShadowError::io("reading manifest metadata", &path, &error))?;
        if !metadata.is_file() {
            return Err(invalid(format!("{} is not a regular file", path.display())));
        }
        if metadata.len() > MAX_MANIFEST_BYTES {
            return Err(invalid(format!(
                "{} is {} bytes, above the {MAX_MANIFEST_BYTES}-byte limit",
                path.display(),
                metadata.len()
            )));
        }
        let bytes =
            fs::read(&path).map_err(|error| ShadowError::io("reading manifest", &path, &error))?;
        if bytes.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(invalid(format!(
                "{} is {} bytes, above the {MAX_MANIFEST_BYTES}-byte limit",
                path.display(),
                bytes.len()
            )));
        }
        Self::parse(&bytes)
    }

    /// Parse and validate manifest bytes. Exposed for embedding and tests.
    pub fn parse(bytes: &[u8]) -> Result<Self, ShadowError> {
        let raw: RawManifest = serde_json::from_slice(bytes)
            .map_err(|error| invalid(format!("manifest is not valid v1 JSON: {error}")))?;
        if raw.shadow_format_version != SHADOW_FORMAT_VERSION {
            return Err(invalid(format!(
                "unsupported shadowFormatVersion {}; this reader implements {SHADOW_FORMAT_VERSION}",
                raw.shadow_format_version
            )));
        }
        if raw.schema_version < 1 {
            return Err(invalid(format!(
                "schemaVersion {} is not a positive supported schema",
                raw.schema_version
            )));
        }
        if raw.database_sha256.len() != 64
            || !raw
                .database_sha256
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err(invalid(
                "databaseSha256 must be exactly 64 lowercase hexadecimal characters",
            ));
        }
        let source_kind = SourceKind::parse(&raw.source_kind).ok_or_else(|| {
            invalid(format!(
                "unknown sourceKind {:?}; expected \"live\", \"old-release\", or \"crash\"",
                raw.source_kind
            ))
        })?;
        validate_metadata_string("createdAt", &raw.created_at)?;
        if let Some(value) = &raw.owner_generation {
            validate_metadata_string("ownerGeneration", value)?;
        }
        if let Some(value) = &raw.owner_phase {
            validate_metadata_string("ownerPhase", value)?;
        }
        Ok(Self {
            shadow_format_version: raw.shadow_format_version,
            schema_version: raw.schema_version,
            database_sha256: raw.database_sha256,
            source_kind,
            created_at: raw.created_at,
            owner_generation: raw.owner_generation,
            owner_phase: raw.owner_phase,
        })
    }

    /// Hash `<snapshot-dir>/state.sqlite` and compare it to the manifest.
    pub fn verify_database_sha256(&self, snapshot_dir: &Path) -> Result<(), ShadowError> {
        let path = database_path(snapshot_dir);
        let actual = sha256_file(&path)?;
        if actual != self.database_sha256 {
            return Err(ShadowError::new(
                ShadowErrorCode::HashMismatch,
                format!(
                    "{} sha256 is {actual}, manifest declares {}",
                    path.display(),
                    self.database_sha256
                ),
            ));
        }
        Ok(())
    }
}

/// The database path inside a snapshot directory.
pub fn database_path(snapshot_dir: &Path) -> PathBuf {
    snapshot_dir.join(DATABASE_FILE)
}

fn invalid(message: impl Into<String>) -> ShadowError {
    ShadowError::new(ShadowErrorCode::ManifestInvalid, message)
}

fn validate_metadata_string(field: &str, value: &str) -> Result<(), ShadowError> {
    if value.is_empty() {
        return Err(invalid(format!("{field} must not be empty")));
    }
    if value.len() > 256 {
        return Err(invalid(format!("{field} exceeds 256 bytes")));
    }
    if value.chars().any(char::is_control) {
        return Err(invalid(format!("{field} contains control characters")));
    }
    Ok(())
}

pub(crate) fn sha256_file(path: &Path) -> Result<String, ShadowError> {
    let mut file = File::open(path)
        .map_err(|error| ShadowError::io("opening database for hashing", path, &error))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| ShadowError::io("hashing database", path, &error))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(lower_hex(&hasher.finalize()))
}
