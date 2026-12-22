//! Per-file patches of a unified diff and the fingerprint clients store for a
//! viewed file. Must match `src/shared/reviewDiff.ts`, which clients compute.

use std::collections::HashMap;

/// Git's C-quoted UTF-8 path, decoded.
fn unquote_git_path(raw: &str) -> String {
    let Some(body) = raw
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    else {
        return raw.to_owned();
    };
    let bytes = body.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        index += 1;
        let Some(&next) = bytes.get(index).filter(|_| byte == b'\\') else {
            out.push(byte);
            continue;
        };
        let digits = bytes[index..]
            .iter()
            .take(3)
            .take_while(|digit| (b'0'..=b'7').contains(digit))
            .count();
        if digits > 0 {
            let value = bytes[index..index + digits]
                .iter()
                .fold(0u32, |value, digit| value * 8 + u32::from(digit - b'0'));
            out.push((value & 255) as u8);
            index += digits;
            continue;
        }
        match next {
            b'n' => out.push(b'\n'),
            b'r' => out.push(b'\r'),
            b't' => out.push(b'\t'),
            other => out.push(other),
        }
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn header_path(lines: &[&str], marker: &str, prefix: &str) -> Option<String> {
    let line = lines.iter().find_map(|line| line.strip_prefix(marker))?;
    // Git ends these headers with a tab when the path has a space.
    let path = unquote_git_path(line.strip_suffix('\t').unwrap_or(line));
    Some(path.strip_prefix(prefix).unwrap_or(&path).to_owned())
}

/// Both sides of an unquoted `diff --git` header naming one file.
fn header_line_path(header: &str) -> Option<String> {
    if header.starts_with('"') {
        let close = header.match_indices("\" ").next()?.0;
        let path = unquote_git_path(&header[close + 2..]);
        return Some(path.strip_prefix("b/").unwrap_or(&path).to_owned());
    }
    header.match_indices(" b/").find_map(|(index, _)| {
        let old = &header[..index];
        let new = &header[index + 3..];
        (old.strip_prefix("a/").unwrap_or(old) == new).then(|| new.to_owned())
    })
}

/// The patch of each changed file, including deleted and binary ones.
pub(super) fn split_unified_diff(raw: &str) -> HashMap<String, &str> {
    const START: &str = "diff --git ";
    let mut starts: Vec<usize> = raw
        .match_indices(START)
        .map(|(index, _)| index)
        .filter(|&index| index == 0 || raw.as_bytes()[index - 1] == b'\n')
        .collect();
    starts.push(raw.len());
    let mut patches = HashMap::new();
    for window in starts.windows(2) {
        let (start, end) = (window[0], window[1]);
        let mut block = &raw[start..end];
        if end < raw.len() {
            block = block.strip_suffix('\n').unwrap_or(block);
        }
        let lines: Vec<&str> = block.split('\n').collect();
        let new = header_path(&lines, "+++ ", "b/");
        let old = header_path(&lines, "--- ", "a/");
        let path = match new {
            Some(path) if path == "/dev/null" => old,
            other => other,
        }
        .or_else(|| {
            lines
                .iter()
                .find_map(|line| line.strip_prefix("rename to "))
                .map(unquote_git_path)
        })
        .or_else(|| header_line_path(&lines[0][START.len()..]));
        if let Some(path) = path.filter(|path| !path.is_empty() && path != "/dev/null") {
            patches.insert(path, block);
        }
    }
    patches
}

/// FNV-1a over UTF-16 code units, as JavaScript sees the patch.
pub(super) fn viewed_fingerprint(patch: Option<&str>, additions: i64, deletions: i64) -> String {
    let Some(patch) = patch else {
        return format!("pending:{additions}:{deletions}");
    };
    let (hash, length) = patch
        .encode_utf16()
        .fold((0x811c_9dc5_u32, 0_usize), |acc, unit| {
            (
                (acc.0 ^ u32::from(unit)).wrapping_mul(0x0100_0193),
                acc.1 + 1,
            )
        });
    format!("ready:{additions}:{deletions}:{length}:{hash}")
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn fingerprints_match_the_ones_clients_stored() {
        assert_eq!(
            viewed_fingerprint(Some("patch 😀"), 2, 1),
            "ready:2:1:8:81558662"
        );
    }

    #[test]
    fn splits_patches_by_the_path_that_changed() {
        let first = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new";
        let deleted =
            "diff --git a/old.ts b/old.ts\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
        let binary =
            "diff --git a/i b/with spaces.png b/i b/with spaces.png\nBinary files differ\n";
        let quoted = "diff --git \"a/\\321\\204.txt\" \"b/\\321\\204.txt\"\n--- \"a/\\321\\204.txt\"\n+++ \"b/\\321\\204.txt\"\n";
        let spaced = "diff --git a/my file b/my file\n--- a/my file\t\n+++ b/my file\t\n";
        let diff = format!("{first}\n{deleted}{binary}{quoted}{spaced}");
        let patches = split_unified_diff(&diff);
        assert_eq!(patches["a.ts"], first);
        assert!(patches.contains_key("old.ts"));
        assert!(patches.contains_key("i b/with spaces.png"));
        assert!(patches.contains_key("ф.txt"));
        assert!(patches.contains_key("my file"));
        assert_eq!(patches.len(), 5);
        assert!(split_unified_diff("unavailable diff").is_empty());
    }
}
