//! Bounded recognition and rewriting of the generated local web-client head.
use super::allowed_relative_path;

const HEAD_LIMIT: usize = 64 * 1024;
const ASSET_BASE: &[u8] = b"<meta name=\"poracode-build-asset-base\" content=\"/\">";

/// Return the original source prefix covered by the head and its rewritten form.
/// `None` means that the bounded input is incomplete, malformed, or custom HTML.
pub(super) fn rewrite(bytes: &[u8]) -> Option<(usize, Vec<u8>)> {
    let b = &bytes[..bytes.len().min(HEAD_LIMIT)];
    let mut cursor = 0;
    let mut head_start = None;
    let mut head_end = None;
    let mut copied = 0;
    let mut output = Vec::new();
    let mut has_base = false;

    while cursor < b.len() {
        let Some(rel) = b[cursor..].iter().position(|c| *c == b'<') else {
            break;
        };
        let start = cursor + rel;
        if b.get(start..start + 4) == Some(b"<!--") {
            cursor = b[start + 4..]
                .windows(3)
                .position(|w| w == b"-->")
                .map(|p| start + 4 + p + 3)
                .unwrap_or(b.len());
            continue;
        }
        let Some((end, name, closing)) = parse_tag(b, start) else {
            cursor = start + 1;
            continue;
        };
        cursor = end;
        if name.is_empty() {
            continue;
        }
        if name == "head" {
            if closing {
                if head_start.is_some() {
                    head_end = Some(end);
                    break;
                }
            } else {
                if head_start.is_some() {
                    return None;
                }
                head_start = Some(end);
                copied = end;
                output.extend_from_slice(&b[..end]);
            }
        }
        if name == "body" && !closing {
            return None;
        }
        if head_start.is_some() && !closing && name == "meta" {
            has_base |= attr(b, start, end, "name").as_deref() == Some("poracode-build-asset-base")
                && attr(b, start, end, "content").as_deref() == Some("/");
        }
        if head_start.is_some() && !closing && (name == "script" || name == "link") {
            let attr_name = if name == "script" { "src" } else { "href" };
            let changed = normalize_tag(b, start, end, attr_name);
            output.extend_from_slice(&b[copied..start]);
            output.extend_from_slice(&changed);
            copied = end;
        }
        if !closing && matches!(name.as_str(), "script" | "style" | "title") {
            let needle = format!("</{name}");
            let mut found = None;
            let mut p = end;
            while p + needle.len() <= b.len() {
                if b[p..p + needle.len()].eq_ignore_ascii_case(needle.as_bytes()) {
                    let mut q = p + needle.len();
                    while q < b.len() && b[q].is_ascii_whitespace() {
                        q += 1;
                    }
                    if b.get(q) == Some(&b'>') {
                        found = Some(q + 1);
                        break;
                    }
                }
                p += 1;
            }
            cursor = found?;
        }
    }

    let head_end = head_end?;
    let head_start = head_start?;
    // Match the source offset safety check: invalid body bytes after the head
    // are irrelevant, while invalid bytes in the copied prefix make offsets
    // unsafe to use.
    std::str::from_utf8(&b[..head_end]).ok()?;
    output.extend_from_slice(&b[copied..head_end]);
    if !has_base {
        output.splice(head_start..head_start, ASSET_BASE.iter().copied());
    }
    Some((head_end, output))
}

// Return end-exclusive offset, lowercase tag name, and closing marker.
fn parse_tag(b: &[u8], start: usize) -> Option<(usize, String, bool)> {
    if b.get(start + 1) == Some(&b'!') || b.get(start + 1) == Some(&b'?') {
        let end = b[start..].iter().position(|c| *c == b'>')? + start + 1;
        return Some((end, String::new(), false));
    }
    let mut p = start + 1;
    let closing = b.get(p) == Some(&b'/');
    if closing {
        p += 1;
    }
    if !b.get(p).is_some_and(u8::is_ascii_alphabetic) {
        return None;
    }
    let ns = p;
    while p < b.len() && (b[p].is_ascii_alphanumeric() || matches!(b[p], b':' | b'-')) {
        p += 1;
    }
    let name = std::str::from_utf8(&b[ns..p]).ok()?.to_ascii_lowercase();
    let mut quote = 0;
    while p < b.len() {
        let c = b[p];
        if quote != 0 {
            if c == quote {
                quote = 0;
            }
        } else if c == b'"' || c == b'\'' {
            quote = c;
        } else if c == b'>' {
            return Some((p + 1, name, closing));
        } else if c == b'<' {
            return None;
        }
        p += 1;
    }
    None
}

fn attributes(
    b: &[u8],
    start: usize,
    end: usize,
) -> Vec<(usize, usize, usize, usize, String, String)> {
    let mut out = Vec::new();
    let mut p = start + 1;
    while p < end && !b[p].is_ascii_whitespace() && b[p] != b'>' {
        p += 1;
    }
    while p < end {
        while p < end && (b[p].is_ascii_whitespace() || matches!(b[p], b'/' | b'>')) {
            p += 1;
        }
        let ns = p;
        while p < end && !b[p].is_ascii_whitespace() && !matches!(b[p], b'=' | b'/' | b'>') {
            p += 1;
        }
        if ns == p {
            p += 1;
            continue;
        }
        let ne = p;
        while p < end && b[p].is_ascii_whitespace() {
            p += 1;
        }
        if b.get(p) != Some(&b'=') {
            continue;
        }
        p += 1;
        while p < end && b[p].is_ascii_whitespace() {
            p += 1;
        }
        if p >= end || !matches!(b[p], b'"' | b'\'') {
            continue;
        }
        let quote = b[p];
        p += 1;
        let vs = p;
        while p < end && b[p] != quote {
            p += 1;
        }
        if p >= end {
            break;
        }
        let ve = p;
        p += 1;
        let Ok(n) = std::str::from_utf8(&b[ns..ne]) else {
            continue;
        };
        let Ok(v) = std::str::from_utf8(&b[vs..ve]) else {
            continue;
        };
        out.push((ns, ne, vs, ve, n.to_ascii_lowercase(), v.to_owned()));
    }
    out
}

fn attr(b: &[u8], start: usize, end: usize, wanted: &str) -> Option<String> {
    attributes(b, start, end)
        .into_iter()
        .find(|a| a.4 == wanted)
        .map(|a| a.5)
}

fn normalize_tag(b: &[u8], start: usize, end: usize, wanted: &str) -> Vec<u8> {
    let changes: Vec<_> = attributes(b, start, end)
        .into_iter()
        .filter(|a| a.4 == wanted)
        .filter_map(|(_, _, vs, ve, _, value)| {
            rooted_allowlisted_path(&value).map(|_| (vs, ve, value))
        })
        .collect();
    if changes.is_empty() {
        return b[start..end].to_vec();
    }
    let mut result = Vec::with_capacity(end - start);
    let mut copied = start;
    for (vs, ve, value) in changes {
        result.extend_from_slice(&b[copied..vs]);
        result.extend_from_slice(&value.as_bytes()[1..]);
        copied = ve;
    }
    result.extend_from_slice(&b[copied..end]);
    result
}

fn rooted_allowlisted_path(url: &str) -> Option<String> {
    if !url.starts_with("./") {
        return None;
    }
    let rooted = &url[1..];
    let path = rooted.split(['?', '#']).next()?;
    if path.contains('&')
        || path.contains('\\')
        || path
            .as_bytes()
            .iter()
            .any(|c| matches!(c, b'\t' | b'\n' | b'\r'))
    {
        return None;
    }
    if path.starts_with("//") {
        return None;
    }
    // Check literal and percent-encoded dot segments before allowing a URL
    // to be rooted. The original query and fragment remain byte-for-byte.
    let mut segments = Vec::new();
    for segment in path.split('/').skip(1) {
        match segment.to_ascii_lowercase().as_str() {
            "." | "%2e" => continue,
            ".." | ".%2e" | "%2e." | "%2e%2e" => {
                segments.pop();
            }
            _ => segments.push(segment),
        }
    }
    let pathname = format!("/{}", segments.join("/"));
    if matches!(pathname.as_str(), "/" | "/index.html") {
        return None;
    }
    allowed_relative_path(&pathname)?;
    Some(pathname)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_only_allowlisted_assets_in_complete_head() -> Result<(), Box<dyn std::error::Error>>
    {
        let input = br#"<!doctype html><html><head><script type="module" src="./assets/app.js"></script><link href='./icons/a.svg'></head><body>./assets/no.js</body></html>"#;
        let (prefix, output) = rewrite(input).ok_or("expected rewritten head")?;
        assert_eq!(&input[prefix..], b"<body>./assets/no.js</body></html>");
        let output = String::from_utf8(output)?;
        assert!(output.contains("src=\"/assets/app.js\""));
        assert!(output.contains("href='/icons/a.svg'"));
        assert!(output.contains("poracode-build-asset-base"));
        assert!(!output.contains("./assets/no.js"));
        Ok(())
    }

    #[test]
    fn leaves_existing_base_and_custom_or_incomplete_documents_unrecognized()
    -> Result<(), Box<dyn std::error::Error>> {
        let existing = br#"<html><head><meta name="poracode-build-asset-base" content="/"><script src="./assets/a.js"></script></head></html>"#;
        let (_, out) = rewrite(existing).ok_or("expected rewritten head")?;
        assert_eq!(
            String::from_utf8(out)?
                .matches("poracode-build-asset-base")
                .count(),
            1
        );
        assert!(rewrite(b"<html><head><script src='./assets/a.js'></script>").is_none());
        assert!(rewrite(b"<html><head></head><body></body>").is_some());
        Ok(())
    }

    #[test]
    fn rejects_unsafe_urls_invalid_utf8_and_unallowlisted_paths()
    -> Result<(), Box<dyn std::error::Error>> {
        let input = br#"<head><script src="./assets/../secret.js"></script><script src="./assets/a.js?x&amp;y"></script><script src="./assets//evil.js"></script></head>"#;
        let (_, out) = rewrite(input).ok_or("expected rewritten head")?;
        let out = String::from_utf8(out)?;
        assert!(out.contains("src=\"./assets/../secret.js\""));
        assert!(out.contains("src=\"/assets/a.js?x&amp;y\""));
        assert!(out.contains("src=\"/assets//evil.js\""));
        assert!(rewrite(b"<head>\xff</head>").is_none());
        Ok(())
    }
}
