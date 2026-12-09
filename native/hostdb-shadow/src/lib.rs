#![doc = include_str!("../README.md")]

mod error;
pub mod format;
mod manifest;
pub mod probe;
mod snapshot;

pub use error::{ShadowError, ShadowErrorCode};
pub use format::{
    LatestRow, LedgerProjection, LedgerRow, NULL_VALUE, PROJECTION_MAGIC, Projection,
    SHADOW_PROJECTION_VERSION, encode_blob, encode_integer, encode_text, lower_hex,
};
pub use manifest::{
    DATABASE_FILE, MANIFEST_FILE, Manifest, SHADOW_FORMAT_VERSION, SourceKind, database_path,
};
pub use snapshot::project_snapshot;
