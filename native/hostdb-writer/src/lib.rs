//! Poracode child-process `state.sqlite` migration engine and writer (Slice 5c).
//!
//! The Rust implementation mirrors the TypeScript oracle in
//! `src/host/db/migrations.ts` (registry digest, per-migration transactions,
//! `schema_version` write-back) and the Cluster 1 writers in
//! `src/host/db/projectsThreads.ts` et al. byte-for-byte at the logical row
//! level.

pub mod base_schema;
pub mod chromium_import;
pub mod export_session;
pub mod js_json;
pub mod migrations;
pub mod reader;
pub mod stdio;
pub mod transfer_import;
pub mod writer;
