use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::Path;

use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::portable_path::is_portable_relative_path;

const ENTRY: &str = "node_modules/expo-device-hub/dist/server/cli.mjs";
const NATIVE_MODULE: &str = "node_modules/expo-device-hub/vendor/serve-emu/dist/scrcpy.js";
const NATIVE_MODULE_SHA256: &str =
    "e3bf920d99d900cd759cf311e13b857d8dc00b81b203b73a8e7cc3bffc59f4c1";
const RECEIPT: &str = "poracode-native-patch-v1.json";
const RECEIPT_SHA256: &str = "ca7a7b30a2a6c9ebffc038ee894ba142e430c91c4ea259ef5231954f315d4ad4";
const SCRCPY: &str = "node_modules/expo-device-hub/vendor/serve-emu/vendor/scrcpy-server-v4.0";
const SCRCPY_SHA256: &str = "84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a";
const MAX_MANIFEST: u64 = 4 * 1024 * 1024;

/// The one hub build this host can run: its platform, CPU and what it shows.
struct Target {
    platform: &'static str,
    arch: &'static str,
    shows: &'static str,
}

#[cfg(any(windows, test))]
const WINDOWS: Target = Target {
    platform: "win32",
    arch: "x64",
    shows: "android",
};
#[cfg(any(target_os = "macos", test))]
const MACOS: Target = Target {
    platform: "darwin",
    arch: "arm64",
    shows: "ios",
};
#[cfg(target_os = "macos")]
const HOST: Target = MACOS;
#[cfg(windows)]
const HOST: Target = WINDOWS;

const MAX_FILE: u64 = 256 * 1024 * 1024;
const MAX_TOTAL: u64 = 1024 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    version: u32,
    adapter_version: u32,
    hub_version: String,
    client_version: String,
    source_commit: String,
    package_integrity: String,
    client_integrity: String,
    client_patch_sha256: String,
    scrcpy_version: String,
    scrcpy_sha256: String,
    platform: String,
    arch: String,
    runtime_abi: String,
    qualified_platforms: Vec<String>,
    entry: String,
    files: Vec<ManifestFile>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestFile {
    path: String,
    sha256: String,
}

fn hex_digest(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    bytes
        .iter()
        .flat_map(|byte| {
            [
                HEX[(byte >> 4) as usize] as char,
                HEX[(byte & 15) as usize] as char,
            ]
        })
        .collect()
}

fn plain(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !meta.file_type().is_symlink() && (meta.is_file() || meta.is_dir())
}

fn open_file(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options
        .open(path)
        .map_err(|_| "Device hub file unavailable")?;
    let meta = file.metadata().map_err(|_| "Device hub file unavailable")?;
    if !plain(&meta) || !meta.is_file() {
        return Err("Invalid device hub file".into());
    }
    Ok(file)
}

fn manifest_files(
    manifest: Manifest,
    target: &Target,
    abi: &str,
) -> Result<BTreeMap<String, String>, String> {
    if !matches!(abi, "149" | "150")
        || manifest.version != 3
        || manifest.adapter_version != 3
        || manifest.hub_version != "0.23.2"
        || manifest.client_version != "1.12.2"
        || manifest.source_commit != "469524564f7d31c9450d0bd50b1c83d2b3c745b8"
        || manifest.package_integrity
            != "sha512-j96m6mWj0w++zGWkMEpDidvFTwT8Pj7aUMtWlfPYrpvqsANZI8D/1ee2I7f2+sshFfvxYsclrrfuN2vJjLcBig=="
        || manifest.client_integrity
            != "sha512-cs27+un0dh63lJUybm/wlepF6D9BN1qFRwnj80Ju+RPi4TLp3uKX5MCIS4nnLYlbTIHM+M0M/DOPo7i280fPsg=="
        || manifest.client_patch_sha256
            != "70ef1cce3e419488f9c99007e2e97c221fe007636e15509b35ccd0f39e6629be"
        || manifest.scrcpy_version != "4.0"
        || manifest.scrcpy_sha256 != SCRCPY_SHA256
        || manifest.platform != target.platform
        || manifest.arch != target.arch
        || manifest.runtime_abi != abi
        || manifest.qualified_platforms != [target.shows]
        || manifest.entry != ENTRY
        || manifest.files.is_empty()
        || manifest.files.len() > 16_384
    {
        return Err("Unqualified device hub artifact".into());
    }
    let mut files = BTreeMap::new();
    let mut folded = HashSet::new();
    for file in manifest.files {
        if !is_portable_relative_path(&file.path)
            || file.path.eq_ignore_ascii_case("manifest.json")
            || file.sha256.len() != 64
            || !file
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !folded.insert(file.path.to_lowercase())
        {
            return Err("Invalid device hub file list".into());
        }
        files.insert(file.path, file.sha256);
    }
    for (path, hash) in [
        (NATIVE_MODULE, NATIVE_MODULE_SHA256),
        (RECEIPT, RECEIPT_SHA256),
        (SCRCPY, SCRCPY_SHA256),
    ] {
        // The scrcpy server is staged only in a hub that serves Android.
        let optional = path == SCRCPY && target.shows != "android";
        if files
            .get(path)
            .map_or(!optional, |found| found.as_str() != hash)
        {
            return Err("Device hub pin mismatch".into());
        }
    }
    if [ENTRY, "bootstrap.mjs", "package-lock.json"]
        .iter()
        .any(|path| !files.contains_key(*path))
    {
        return Err("Incomplete device hub artifact".into());
    }
    Ok(files)
}

pub(super) fn verify_tree(root: &Path, files: &BTreeMap<String, String>) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|_| "Device hub root unavailable")?;
    let mut directories = HashSet::new();
    for path in files.keys() {
        for (index, _) in path.match_indices('/') {
            directories.insert(path[..index].to_owned());
        }
    }
    let mut pending = vec![(root.clone(), String::new())];
    let mut members = 0usize;
    let mut seen = 0usize;
    let mut total = 0u64;
    while let Some((directory, prefix)) = pending.pop() {
        for entry in fs::read_dir(&directory).map_err(|_| "Device hub directory unavailable")? {
            let entry = entry.map_err(|_| "Device hub directory unavailable")?;
            members += 1;
            if members > 32_768 {
                return Err("Device hub directory exceeds limit".into());
            }
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| "Invalid device hub path")?;
            let relative = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            if !is_portable_relative_path(&relative) {
                return Err("Invalid device hub path".into());
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|_| "Device hub entry unavailable")?;
            if !plain(&meta)
                || fs::canonicalize(&path).map_err(|_| "Device hub entry unavailable")? != path
            {
                return Err("Invalid device hub entry".into());
            }
            if meta.is_dir() {
                if !directories.contains(&relative) {
                    return Err("Undeclared device hub directory".into());
                }
                pending.push((path, relative));
            } else if relative != "manifest.json" {
                let expected = files.get(&relative).ok_or("Undeclared device hub file")?;
                let file = open_file(&path)?;
                let size = file
                    .metadata()
                    .map_err(|_| "Device hub file unavailable")?
                    .len();
                if size > MAX_FILE || total.checked_add(size).is_none_or(|n| n > MAX_TOTAL) {
                    return Err("Device hub file exceeds limit".into());
                }
                total += size;
                let mut hash = Sha256::new();
                let mut reader = file.take(MAX_FILE + 1);
                let mut copied = 0u64;
                let mut buffer = [0u8; 64 * 1024];
                loop {
                    let count = reader
                        .read(&mut buffer)
                        .map_err(|_| "Device hub file read failed")?;
                    if count == 0 {
                        break;
                    }
                    copied += count as u64;
                    hash.update(&buffer[..count]);
                }
                if copied != size || hex_digest(&hash.finalize()) != *expected {
                    return Err("Device hub file hash mismatch".into());
                }
                seen += 1;
            }
        }
    }
    if seen != files.len() {
        return Err("Incomplete device hub artifact".into());
    }
    Ok(())
}

fn read_manifest(
    root: &Path,
    target: &Target,
    abi: &str,
) -> Result<BTreeMap<String, String>, String> {
    let meta = fs::symlink_metadata(root).map_err(|_| "Device hub root unavailable")?;
    if !plain(&meta) || !meta.is_dir() {
        return Err("Invalid device hub root".into());
    }
    let file = open_file(&root.join("manifest.json"))?;
    let mut bytes = Vec::new();
    file.take(MAX_MANIFEST + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Device hub manifest unavailable")?;
    if bytes.len() as u64 > MAX_MANIFEST {
        return Err("Device hub manifest exceeds limit".into());
    }
    let manifest = serde_json::from_slice(&bytes).map_err(|_| "Invalid device hub manifest")?;
    manifest_files(manifest, target, abi)
}

#[cfg(windows)]
pub(super) fn qualifies(root: &Path, abi: &str) -> bool {
    read_manifest(root, &HOST, abi).is_ok()
}

#[cfg(any(windows, target_os = "macos"))]
pub(super) fn verify(root: &Path, abi: &str) -> Result<(), String> {
    let files = read_manifest(root, &HOST, abi)?;
    verify_tree(root, &files)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn hash(bytes: &[u8]) -> String {
        hex_digest(&Sha256::digest(bytes))
    }

    fn manifest() -> serde_json::Value {
        json!({
            "version":3, "adapterVersion":3, "hubVersion":"0.23.2", "clientVersion":"1.12.2",
            "sourceCommit":"469524564f7d31c9450d0bd50b1c83d2b3c745b8",
            "packageIntegrity":"sha512-j96m6mWj0w++zGWkMEpDidvFTwT8Pj7aUMtWlfPYrpvqsANZI8D/1ee2I7f2+sshFfvxYsclrrfuN2vJjLcBig==",
            "clientIntegrity":"sha512-cs27+un0dh63lJUybm/wlepF6D9BN1qFRwnj80Ju+RPi4TLp3uKX5MCIS4nnLYlbTIHM+M0M/DOPo7i280fPsg==",
            "clientPatchSha256":"70ef1cce3e419488f9c99007e2e97c221fe007636e15509b35ccd0f39e6629be",
            "scrcpyVersion":"4.0", "scrcpySha256":SCRCPY_SHA256,
            "platform":"win32", "arch":"x64", "runtimeAbi":"149", "qualifiedPlatforms":["android"],
            "entry":ENTRY, "files":[
                {"path":ENTRY,"sha256":hash(b"entry")},
                {"path":"bootstrap.mjs","sha256":hash(b"bootstrap")},
                {"path":"package-lock.json","sha256":hash(b"lock")},
                {"path":NATIVE_MODULE,"sha256":NATIVE_MODULE_SHA256},
                {"path":RECEIPT,"sha256":RECEIPT_SHA256},
                {"path":SCRCPY,"sha256":SCRCPY_SHA256}
            ]
        })
    }

    fn parse(value: serde_json::Value, abi: &str) -> Result<BTreeMap<String, String>, String> {
        manifest_files(serde_json::from_value(value).unwrap(), &WINDOWS, abi)
    }

    #[test]
    fn manifest_requires_exact_qualification_and_pins() {
        assert!(parse(manifest(), "149").is_ok());
        assert!(parse(manifest(), "148").is_err());
        let mut electron = manifest();
        electron["runtimeAbi"] = json!("150");
        assert!(parse(electron.clone(), "150").is_ok());
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("manifest.json"), electron.to_string()).unwrap();
        let files = read_manifest(root.path(), &WINDOWS, "150").unwrap();
        assert!(read_manifest(root.path(), &WINDOWS, "149").is_err());
        assert!(verify_tree(root.path(), &files).is_err());
        assert!(parse(electron, "149").is_err());
        for (field, value) in [
            ("arch", json!("arm64")),
            ("platform", json!("darwin")),
            ("runtimeAbi", json!("148")),
            ("qualifiedPlatforms", json!(["android", "ios"])),
            ("clientPatchSha256", json!("wrong")),
        ] {
            let mut changed = manifest();
            changed[field] = value;
            assert!(parse(changed, "149").is_err());
        }
        let mut changed = manifest();
        changed["files"][4]["sha256"] = json!(hash(b"forged receipt"));
        assert!(parse(changed, "149").is_err());
        let mut changed = manifest();
        changed["files"]
            .as_array_mut()
            .unwrap()
            .push(json!({"path":"../escape","sha256":hash(b"x")}));
        assert!(parse(changed, "149").is_err());
        let mut changed = manifest();
        changed["files"]
            .as_array_mut()
            .unwrap()
            .push(json!({"path":"BOOTSTRAP.mjs","sha256":hash(b"x")}));
        assert!(parse(changed, "149").is_err());
        let mut changed = manifest();
        changed["unexpected"] = json!(true);
        assert!(serde_json::from_value::<Manifest>(changed).is_err());
    }

    #[test]
    fn a_mac_accepts_only_its_own_simulator_hub() {
        let mut mac = manifest();
        mac["platform"] = json!("darwin");
        mac["arch"] = json!("arm64");
        mac["runtimeAbi"] = json!("150");
        mac["qualifiedPlatforms"] = json!(["ios"]);
        let parse = |value: &serde_json::Value, target: &Target| {
            manifest_files(
                serde_json::from_value(value.clone()).unwrap(),
                target,
                "150",
            )
        };
        assert!(parse(&mac, &MACOS).is_ok());
        assert!(parse(&mac, &WINDOWS).is_err());
        // What the staging script writes for a Mac: no scrcpy server.
        let files = mac["files"].as_array_mut().unwrap();
        let scrcpy = files
            .iter()
            .position(|file| file["path"] == SCRCPY)
            .unwrap();
        files[scrcpy]["sha256"] = json!("0".repeat(64));
        assert!(parse(&mac, &MACOS).is_err());
        mac["files"].as_array_mut().unwrap().remove(scrcpy);
        assert!(parse(&mac, &MACOS).is_ok());
        let mut windows = manifest();
        windows["files"].as_array_mut().unwrap().remove(scrcpy);
        assert!(manifest_files(serde_json::from_value(windows).unwrap(), &WINDOWS, "149").is_err());
        for (field, value) in [
            ("arch", json!("x64")),
            ("qualifiedPlatforms", json!([])),
            ("runtimeAbi", json!("149")),
        ] {
            let mut changed = mac.clone();
            changed[field] = value;
            assert!(parse(&changed, &MACOS).is_err());
        }
        #[cfg(target_os = "macos")]
        {
            let root = tempfile::tempdir().unwrap();
            fs::write(root.path().join("manifest.json"), mac.to_string()).unwrap();
            assert_eq!(
                verify(root.path(), "150").unwrap_err(),
                "Incomplete device hub artifact"
            );
        }
    }

    #[test]
    fn tree_requires_all_and_only_declared_regular_files() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("nested")).unwrap();
        fs::write(root.path().join("nested/file"), b"content").unwrap();
        fs::write(root.path().join("manifest.json"), b"manifest").unwrap();
        let files = BTreeMap::from([("nested/file".to_owned(), hash(b"content"))]);
        assert!(verify_tree(root.path(), &files).is_ok());
        fs::write(root.path().join("nested/file"), b"tampered").unwrap();
        assert!(verify_tree(root.path(), &files).is_err());
        fs::write(root.path().join("nested/file"), b"content").unwrap();
        fs::write(root.path().join("extra"), b"extra").unwrap();
        assert!(verify_tree(root.path(), &files).is_err());
        fs::remove_file(root.path().join("extra")).unwrap();
        fs::remove_file(root.path().join("nested/file")).unwrap();
        assert!(verify_tree(root.path(), &files).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn tree_rejects_links() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("file"), b"content").unwrap();
        std::os::unix::fs::symlink(outside.path().join("file"), root.path().join("file")).unwrap();
        let files = BTreeMap::from([("file".to_owned(), hash(b"content"))]);
        assert!(verify_tree(root.path(), &files).is_err());
    }

    #[test]
    fn rejects_windows_aliases_and_traversal() {
        for path in [
            "../file",
            "/file",
            "dir//file",
            "dir\\file",
            "file:stream",
            "NUL.txt",
            "a.",
        ] {
            assert!(!is_portable_relative_path(path));
        }
        assert!(is_portable_relative_path(
            "node_modules/@scope/package/index.mjs"
        ));
    }
}
