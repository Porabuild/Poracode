//! Stable plugin-package receipt hashing shared by native managed and stdio APIs.
use super::scanner_file;
use aws_lc_rs::digest::{Context, SHA256};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const RECEIPT_FILE: &str = ".poracode-install.json";
const MAX_PACKAGE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_PACKAGE_FILES: usize = 10_000;
const MAX_ROOT_PATH_UNITS: usize = 32 * 1024;
const MAX_STDIO_REQUEST_BYTES: usize = 64 * 1024;

/// Compute the TypeScript plugin installer receipt digest without following
/// symbolic links or Windows reparse points.
pub(super) fn package_digest(root: &Path) -> Result<String, String> {
    package_digest_with_limits(root, MAX_PACKAGE_BYTES, MAX_PACKAGE_FILES)
}

/// Managed request adapter. The host request layer owns payload validation;
/// this function applies the same path policy as the one-shot entry point.
pub(super) fn digest_request(root: &str) -> Result<Value, String> {
    let digest = package_digest(&validated_root(root)?)?;
    Ok(json!({ "digest": digest }))
}

/// Narrow one-shot JSONL interface used by synchronous plugin receipt paths.
/// Input: `{"root":"/absolute/package/path"}`. Success output:
/// `{"digest":"<lowercase sha256>"}` followed by one newline.
pub fn serve_stdio() -> Result<(), String> {
    let mut input = Vec::with_capacity(1024);
    io::stdin()
        .take((MAX_STDIO_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .map_err(|_| "unable to read plugin digest request".to_owned())?;
    if input.len() > MAX_STDIO_REQUEST_BYTES
        || input.iter().find(|byte| !byte.is_ascii_whitespace()) != Some(&b'{')
    {
        return Err("invalid plugin digest request".into());
    }
    let request: StdioRequest =
        serde_json::from_slice(&input).map_err(|_| "invalid plugin digest request".to_owned())?;
    let digest = package_digest(&validated_root(&request.root)?)?;
    let mut output = io::stdout().lock();
    writeln!(output, "{{\"digest\":\"{digest}\"}}")
        .map_err(|_| "unable to write plugin digest reply".to_owned())?;
    output
        .flush()
        .map_err(|_| "unable to write plugin digest reply".to_owned())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StdioRequest {
    root: String,
}

fn validated_root(value: &str) -> Result<PathBuf, String> {
    if value.is_empty()
        || value.contains('\0')
        || value.encode_utf16().count() > MAX_ROOT_PATH_UNITS
    {
        return Err("Invalid plugin package root.".into());
    }
    let root = PathBuf::from(value);
    if !root.is_absolute() {
        return Err("Invalid plugin package root.".into());
    }
    Ok(root)
}

fn package_digest_with_limits(
    root: &Path,
    max_bytes: u64,
    max_files: usize,
) -> Result<String, String> {
    let metadata = fs::symlink_metadata(root).map_err(|_| "plugin package is unavailable")?;
    if scanner_file::is_reparse_point(&metadata) {
        return Err("Linked package roots are not supported by the installer.".into());
    }
    if !metadata.is_dir() {
        return Err("Plugin package root is not a directory.".into());
    }
    let mut state = DigestState {
        hash: Context::new(&SHA256),
        bytes: 0,
        files: 0,
        max_bytes,
        max_files,
    };
    visit_directory(root, "", &mut state)?;
    Ok(hex_digest(state.hash.finish().as_ref()))
}

struct DigestState {
    hash: Context,
    bytes: u64,
    files: usize,
    max_bytes: u64,
    max_files: usize,
}

fn visit_directory(directory: &Path, prefix: &str, state: &mut DigestState) -> Result<(), String> {
    let mut names = fs::read_dir(directory)
        .map_err(|_| "Plugin package could not be read.")?
        .map(|entry| {
            entry
                .map(|entry| entry.file_name())
                .map_err(|_| "Plugin package could not be read.")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let names = names
        .drain(..)
        .map(|name| {
            name.into_string()
                .map_err(|_| "Unsupported package filename.".to_owned())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut names = names;
    names.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));

    for name in names {
        if name == ".git" || name == RECEIPT_FILE {
            continue;
        }
        let path = directory.join(&name);
        let relative_path = format!("{prefix}{name}");
        let metadata =
            fs::symlink_metadata(&path).map_err(|_| "Plugin package could not be inspected.")?;
        if scanner_file::is_reparse_point(&metadata) {
            return Err("Linked package files are not supported by the installer.".into());
        }
        if metadata.is_dir() {
            // The package receipt uses POSIX separators on every host.
            visit_directory(&path, &format!("{relative_path}/"), state)?;
            continue;
        }
        if !metadata.is_file() {
            return Err("Unsupported package file type.".into());
        }
        state.files = state
            .files
            .checked_add(1)
            .ok_or("Plugin package exceeds installation limits.")?;
        if state.files > state.max_files {
            return Err("Plugin package exceeds installation limits.".into());
        }
        state.bytes = state
            .bytes
            .checked_add(metadata.len())
            .ok_or("Plugin package exceeds installation limits.")?;
        if state.bytes > state.max_bytes {
            return Err("Plugin package exceeds installation limits.".into());
        }

        let mut file = scanner_file::open_regular_file(&path)
            .map_err(|_| "Linked package files are not supported by the installer.")?;
        let opened = file
            .metadata()
            .map_err(|_| "Plugin package file could not be read.")?;
        #[cfg(windows)]
        let opened_identity = crate::windows_file::from_file(&file)
            .map_err(|_| "Linked package files are not supported by the installer.")?;
        #[cfg(windows)]
        let path_identity = crate::windows_file::at_path(&path)
            .map_err(|_| "Linked package files are not supported by the installer.")?;
        if scanner_file::is_reparse_point(&opened)
            || !opened.is_file()
            || {
                #[cfg(windows)]
                {
                    path_identity != opened_identity
                }
                #[cfg(unix)]
                {
                    !same_file_identity(&metadata, &opened)
                }
                #[cfg(not(any(unix, windows)))]
                {
                    false
                }
            }
            || opened.len() != metadata.len()
            || executable_bits(&opened) != executable_bits(&metadata)
        {
            return Err("Linked package files are not supported by the installer.".into());
        }

        let record = format!(
            "[{},{},{}]",
            json_string(&relative_path),
            metadata.len(),
            executable_bits(&metadata)
        );
        // Match JSON.stringify([path, content.length, stat.mode & 0o111]):
        // no whitespace is present in the receipt bytes.
        state.hash.update(record.as_bytes());
        let mut remaining = metadata.len();
        let mut buffer = [0u8; 64 * 1024];
        while remaining > 0 {
            let chunk_len = usize::try_from(remaining.min(buffer.len() as u64))
                .map_err(|_| "Plugin package file could not be read.")?;
            let bytes_read = Read::read(&mut file, &mut buffer[..chunk_len])
                .map_err(|_| "Plugin package file could not be read.")?;
            if bytes_read == 0 {
                return Err("Plugin package file changed during digest.".into());
            }
            state.hash.update(&buffer[..bytes_read]);
            remaining -= bytes_read as u64;
        }
        let mut extra = [0u8; 1];
        if Read::read(&mut file, &mut extra)
            .map_err(|_| "Plugin package file could not be read.")?
            != 0
        {
            return Err("Plugin package file changed during digest.".into());
        }
        let opened_after = file
            .metadata()
            .map_err(|_| "Plugin package file could not be read.")?;
        let path_after = fs::symlink_metadata(&path)
            .map_err(|_| "Plugin package file changed during digest.")?;
        #[cfg(windows)]
        let opened_after_identity = crate::windows_file::from_file(&file)
            .map_err(|_| "Plugin package file changed during digest.")?;
        #[cfg(windows)]
        let path_after_identity = crate::windows_file::at_path(&path)
            .map_err(|_| "Plugin package file changed during digest.")?;
        if {
            #[cfg(windows)]
            {
                opened_after_identity != opened_identity
            }
            #[cfg(unix)]
            {
                !same_file_identity(&opened, &opened_after)
            }
            #[cfg(not(any(unix, windows)))]
            {
                false
            }
        } || {
            #[cfg(windows)]
            {
                path_after_identity != opened_identity
            }
            #[cfg(unix)]
            {
                !same_file_identity(&opened, &path_after)
            }
            #[cfg(not(any(unix, windows)))]
            {
                false
            }
        } || opened_after.len() != metadata.len()
            || path_after.len() != metadata.len()
            || executable_bits(&opened_after) != executable_bits(&metadata)
            || executable_bits(&path_after) != executable_bits(&metadata)
        {
            return Err("Plugin package file changed during digest.".into());
        }
    }
    Ok(())
}

#[cfg(unix)]
fn same_file_identity(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    left.dev() == right.dev() && left.ino() == right.ino()
}

#[cfg(not(any(unix, windows)))]
fn same_file_identity(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    let _ = (left, right);
    true
}

fn executable_bits(metadata: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.mode() & 0o111
    }
    // Node/libuv reports no execute permission bits for Windows file stats;
    // the installer hashes `mode & 0o111`, which is therefore zero.
    #[cfg(windows)]
    {
        let _ = metadata;
        0
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = metadata;
        0
    }
}

fn json_string(value: &str) -> String {
    let mut output = String::with_capacity(value.len() + 2);
    output.push('"');
    for character in value.chars() {
        match character {
            '"' => output.push_str("\\\""),
            '\\' => output.push_str("\\\\"),
            '\u{0008}' => output.push_str("\\b"),
            '\u{0009}' => output.push_str("\\t"),
            '\n' => output.push_str("\\n"),
            '\u{000c}' => output.push_str("\\f"),
            '\r' => output.push_str("\\r"),
            control if control <= '\u{001f}' => {
                use std::fmt::Write as _;
                let _ = write!(output, "\\u{:04x}", control as u32);
            }
            other => output.push(other),
        }
    }
    output.push('"');
    output
}

fn hex_digest(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn matches_javascript_json_string_escaping() {
        assert_eq!(
            json_string("quote\" slash/ back\\ line\n tab\t nul\u{0000} U+2028\u{2028}"),
            "\"quote\\\" slash/ back\\\\ line\\n tab\\t nul\\u0000 U+2028\u{2028}\""
        );
    }

    #[test]
    fn sorts_names_by_javascript_utf16_code_units() {
        let mut names = ["\u{e000}".to_owned(), "\u{10000}".to_owned()];
        names.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        assert_eq!(names, ["\u{10000}", "\u{e000}"]);
    }

    #[test]
    fn excludes_receipt_and_git_files_but_hashes_nested_content() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        fs::create_dir(temp.path().join("nested")).map_err(|error| error.to_string())?;
        fs::create_dir(temp.path().join(".git")).map_err(|error| error.to_string())?;
        fs::write(temp.path().join("nested/plugin.json"), b"manifest")
            .map_err(|error| error.to_string())?;
        fs::write(temp.path().join(".poracode-install.json"), b"receipt-a")
            .map_err(|error| error.to_string())?;
        fs::write(temp.path().join(".git/ignored"), b"git-a").map_err(|error| error.to_string())?;
        let first = package_digest(temp.path())?;
        fs::write(temp.path().join(".poracode-install.json"), b"receipt-b")
            .map_err(|error| error.to_string())?;
        fs::write(temp.path().join(".git/ignored"), b"git-b").map_err(|error| error.to_string())?;
        assert_eq!(first, package_digest(temp.path())?);
        fs::write(temp.path().join("nested/plugin.json"), b"changed")
            .map_err(|error| error.to_string())?;
        assert_ne!(first, package_digest(temp.path())?);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn executable_bits_change_the_receipt_digest() -> Result<(), String> {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let file = temp.path().join("run.sh");
        fs::write(&file, b"#!/bin/sh\n").map_err(|error| error.to_string())?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644))
            .map_err(|error| error.to_string())?;
        let ordinary = package_digest(temp.path())?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755))
            .map_err(|error| error.to_string())?;
        assert_ne!(ordinary, package_digest(temp.path())?);
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn windows_readonly_bit_is_not_hashed_as_executable() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let file = temp.path().join("script.cmd");
        fs::write(&file, b"echo hi\r\n").map_err(|error| error.to_string())?;
        let writable = package_digest(temp.path())?;
        let mut permissions = fs::metadata(&file)
            .map_err(|error| error.to_string())?
            .permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&file, permissions).map_err(|error| error.to_string())?;
        assert_eq!(writable, package_digest(temp.path())?);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn rejects_root_directory_and_file_symlinks() -> Result<(), String> {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let root = temp.path().join("package");
        fs::create_dir(&root).map_err(|error| error.to_string())?;
        fs::write(root.join("file"), b"content").map_err(|error| error.to_string())?;
        symlink(root.join("file"), root.join("file-link")).map_err(|error| error.to_string())?;
        assert!(package_digest(&root).is_err());
        let root_link = temp.path().join("root-link");
        symlink(&root, &root_link).map_err(|error| error.to_string())?;
        assert!(package_digest(&root_link).is_err());
        Ok(())
    }

    #[test]
    fn enforces_byte_and_file_count_limits() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        fs::write(temp.path().join("a"), b"1234").map_err(|error| error.to_string())?;
        assert!(package_digest_with_limits(temp.path(), 3, MAX_PACKAGE_FILES).is_err());
        assert!(package_digest_with_limits(temp.path(), MAX_PACKAGE_BYTES, 0).is_err());
        Ok(())
    }
}
