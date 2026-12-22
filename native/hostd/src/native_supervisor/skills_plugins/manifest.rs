//! `.poracode-skill.json`, the record of how Poracode created a skill folder.
//! The same file and version the Node host wrote, so its folders stay owned.

use std::fs;
use std::path::Path;

use serde::Serialize;

pub(super) const MANIFEST_FILE: &str = ".poracode-skill.json";
const VERSION: u32 = 1;

/// A downloaded or imported skill the user owns.
pub(super) const MODE_COPY: &str = "copy";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillManifest {
    version: u32,
    mode: String,
    source_path: String,
    source_hash: String,
}

pub(super) fn write(
    folder: &Path,
    mode: &str,
    source_path: String,
    source_hash: String,
) -> Result<(), String> {
    let manifest = SkillManifest {
        version: VERSION,
        mode: mode.to_owned(),
        source_path,
        source_hash,
    };
    let mut encoded = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    encoded.push(b'\n');
    fs::write(folder.join(MANIFEST_FILE), encoded)
        .map_err(|e| format!("Failed writing the skill manifest: {e}"))
}
