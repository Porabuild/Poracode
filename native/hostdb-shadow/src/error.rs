//! Typed refusals shared by the library and the CLI.

use std::fmt;
use std::path::Path;

/// Stable machine-readable refusal classes. These strings are part of the
/// shadow contract: the comparator records them, and the CLI prints them as
/// `error[<code>]: <message>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ShadowErrorCode {
    /// The snapshot directory, manifest, or database could not be read.
    Io,
    /// `manifest.json` is missing, unparsable, or violates the v1 shape.
    ManifestInvalid,
    /// The database bytes do not match `manifest.databaseSha256`.
    HashMismatch,
    /// A `-wal`, `-shm`, or `-journal` sidecar exists (or appeared).
    SidecarPresent,
    /// The raw SQLite header violates the pinned expectations.
    HeaderInvalid,
    /// `app_state`, the ledger table/index, or another required shape differs.
    SchemaInvalid,
    /// A projected row violates a pinned value/type/range constraint.
    ConstraintViolation,
    /// Reading the snapshot changed the database bytes or created a sidecar.
    SnapshotMutated,
    /// SQLite itself rejected a read.
    Sqlite,
}

impl ShadowErrorCode {
    /// The stable code string used by the CLI and comparator reports.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Io => "io",
            Self::ManifestInvalid => "manifest-invalid",
            Self::HashMismatch => "hash-mismatch",
            Self::SidecarPresent => "sidecar-present",
            Self::HeaderInvalid => "header-invalid",
            Self::SchemaInvalid => "schema-invalid",
            Self::ConstraintViolation => "constraint-violation",
            Self::SnapshotMutated => "snapshot-mutated",
            Self::Sqlite => "sqlite",
        }
    }
}

/// A shadow refusal. The message is diagnostic; `code` is stable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShadowError {
    code: ShadowErrorCode,
    message: String,
}

impl ShadowError {
    pub(crate) fn new(code: ShadowErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// The stable refusal class.
    pub const fn code(&self) -> ShadowErrorCode {
        self.code
    }

    /// Human-readable detail for logs and stderr.
    pub fn message(&self) -> &str {
        &self.message
    }

    pub(crate) fn io(action: &str, path: &Path, error: &std::io::Error) -> Self {
        Self::new(
            ShadowErrorCode::Io,
            format!("{action} {}: {error}", path.display()),
        )
    }

    /// Build an I/O refusal without a path. Exposed for thin CLI writers.
    pub fn io_message(action: &str, error: &std::io::Error) -> Self {
        Self::new(ShadowErrorCode::Io, format!("{action}: {error}"))
    }
}

impl fmt::Display for ShadowError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for ShadowError {}

impl From<rusqlite::Error> for ShadowError {
    fn from(error: rusqlite::Error) -> Self {
        Self::new(ShadowErrorCode::Sqlite, error.to_string())
    }
}
