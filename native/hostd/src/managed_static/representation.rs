use serde_json::{Value, json};

const COMPRESSION_MIN_BYTES: u64 = 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Encoding {
    Brotli,
    Gzip,
}

pub(super) struct Plan {
    pub(super) status: u16,
    pub(super) headers: Value,
    pub(super) encoding: Option<Encoding>,
    /// Rewritten representation bytes that precede the selected file bytes.
    pub(super) prefix: Vec<u8>,
    /// Byte offset in the original asset file.
    pub(super) offset: u64,
    /// Number of original file bytes to stream; excludes `prefix`.
    pub(super) length: u64,
}

pub(super) fn plan(
    method: &str,
    range: Option<&str>,
    accept_encoding: Option<&str>,
    asset: &Value,
    prefix: Option<(usize, Vec<u8>)>,
) -> Result<Plan, String> {
    let source_size = asset
        .get("size")
        .and_then(Value::as_u64)
        .filter(|size| *size <= MAX_SAFE_INTEGER)
        .ok_or_else(|| "Invalid managed static asset size".to_owned())?;
    let content_type = asset
        .get("contentType")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid managed static asset content type".to_owned())?;
    let cache_control = asset
        .get("cacheControl")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid managed static asset cache policy".to_owned())?;
    let compressible = asset
        .get("compressible")
        .and_then(Value::as_bool)
        .ok_or_else(|| "Invalid managed static asset compression metadata".to_owned())?;

    let (source_prefix_bytes, rewritten_prefix) = match prefix {
        Some((count, rewritten)) => {
            if count as u64 > source_size || rewritten.len() as u64 > MAX_SAFE_INTEGER {
                return Err("Invalid rewritten static asset prefix".to_owned());
            }
            (count as u64, rewritten)
        }
        None => (0, Vec::new()),
    };
    let representation_size = source_size
        .checked_sub(source_prefix_bytes)
        .and_then(|tail| tail.checked_add(rewritten_prefix.len() as u64))
        .filter(|size| *size <= MAX_SAFE_INTEGER)
        .ok_or_else(|| "Invalid rewritten static asset size".to_owned())?;

    let parsed_range = if method == "GET" {
        parse_byte_range(range, representation_size)
    } else {
        RangeResult::Ignore
    };
    if parsed_range == RangeResult::Unsatisfiable {
        return Ok(Plan {
            status: 416,
            headers: json!({
                "cache-control": cache_control,
                "content-length": "0",
                "content-range": format!("bytes */{representation_size}"),
            }),
            encoding: None,
            prefix: Vec::new(),
            offset: 0,
            length: 0,
        });
    }

    let range = parsed_range.range();
    let start = range.map_or(0, |range| range.start);
    let end = range.map_or_else(|| representation_size.saturating_sub(1), |range| range.end);
    let encoding = if method == "GET"
        && range.is_none()
        && representation_size >= COMPRESSION_MIN_BYTES
        && compressible
    {
        accept_encoding.and_then(preferred_encoding)
    } else {
        None
    };

    let mut headers = json!({
        "content-type": content_type,
        "cache-control": cache_control,
        "accept-ranges": "bytes",
        "x-content-type-options": "nosniff",
    });
    if compressible {
        headers["vary"] = json!("Accept-Encoding");
    }
    if let Some(encoding) = encoding {
        headers["content-encoding"] = json!(match encoding {
            Encoding::Brotli => "br",
            Encoding::Gzip => "gzip",
        });
    } else {
        let content_length = if representation_size == 0 {
            0
        } else {
            end - start + 1
        };
        headers["content-length"] = json!(content_length.to_string());
    }
    if let Some(range) = range {
        headers["content-range"] = json!(format!(
            "bytes {}-{}/{representation_size}",
            range.start, range.end
        ));
    }

    if method == "HEAD" || representation_size == 0 {
        return Ok(Plan {
            status: if range.is_some() { 206 } else { 200 },
            headers,
            encoding,
            prefix: Vec::new(),
            offset: 0,
            length: 0,
        });
    }

    let prefix_start = start.min(rewritten_prefix.len() as u64) as usize;
    let prefix_end = end.saturating_add(1).min(rewritten_prefix.len() as u64) as usize;
    let selected_prefix = if prefix_start < prefix_end {
        rewritten_prefix[prefix_start..prefix_end].to_vec()
    } else {
        Vec::new()
    };

    // Range coordinates refer to the rewritten representation. Convert only
    // the part after the new prefix back to a source-file offset.
    let selected_file_start = start.max(rewritten_prefix.len() as u64);
    let selected_file_end = end.saturating_add(1);
    let file_count =
        if source_size == source_prefix_bytes || selected_file_end <= selected_file_start {
            0
        } else {
            selected_file_end - selected_file_start
        };
    let file_offset = source_prefix_bytes
        .checked_add(selected_file_start.saturating_sub(rewritten_prefix.len() as u64))
        .ok_or_else(|| "Invalid static asset stream offset".to_owned())?;

    Ok(Plan {
        status: if range.is_some() { 206 } else { 200 },
        headers,
        encoding,
        prefix: selected_prefix,
        offset: if file_count == 0 { 0 } else { file_offset },
        length: file_count,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ByteRange {
    start: u64,
    end: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RangeResult {
    Ignore,
    Unsatisfiable,
    Range(ByteRange),
}

impl RangeResult {
    fn range(self) -> Option<ByteRange> {
        match self {
            Self::Range(range) => Some(range),
            Self::Ignore | Self::Unsatisfiable => None,
        }
    }
}

fn parse_byte_range(header: Option<&str>, size: u64) -> RangeResult {
    let Some(header) = header else {
        return RangeResult::Ignore;
    };
    let value = header.trim();
    let Some(spec) = value.strip_prefix("bytes=") else {
        return RangeResult::Ignore;
    };
    if spec.contains(',') {
        return RangeResult::Ignore;
    }
    let Some((raw_start, raw_end)) = spec.split_once('-') else {
        return RangeResult::Ignore;
    };
    if raw_start.contains('-') || raw_end.contains('-') {
        return RangeResult::Ignore;
    }
    if raw_start.is_empty() && raw_end.is_empty() {
        return RangeResult::Ignore;
    }
    if !raw_start.bytes().all(|byte| byte.is_ascii_digit())
        || !raw_end.bytes().all(|byte| byte.is_ascii_digit())
    {
        return RangeResult::Ignore;
    }
    if size == 0 {
        return RangeResult::Unsatisfiable;
    }
    if raw_start.is_empty() {
        let Some(suffix) = parse_safe_integer(raw_end) else {
            return RangeResult::Unsatisfiable;
        };
        if suffix == 0 {
            return RangeResult::Unsatisfiable;
        }
        return RangeResult::Range(ByteRange {
            start: size.saturating_sub(suffix),
            end: size - 1,
        });
    }
    let Some(start) = parse_safe_integer(raw_start) else {
        return RangeResult::Unsatisfiable;
    };
    if start >= size {
        return RangeResult::Unsatisfiable;
    }
    let end = if raw_end.is_empty() {
        size - 1
    } else {
        let Some(end) = parse_safe_integer(raw_end) else {
            return RangeResult::Unsatisfiable;
        };
        if end < start {
            return RangeResult::Unsatisfiable;
        }
        end.min(size - 1)
    };
    RangeResult::Range(ByteRange { start, end })
}

fn parse_safe_integer(value: &str) -> Option<u64> {
    let normalized = value.trim_start_matches('0');
    let normalized = if normalized.is_empty() {
        "0"
    } else {
        normalized
    };
    normalized
        .parse::<u64>()
        .ok()
        .filter(|number| *number <= MAX_SAFE_INTEGER)
}

/// Prefer Brotli on a tie. Explicit refusals override a wildcard.
fn preferred_encoding(header: &str) -> Option<Encoding> {
    let (mut br, mut gzip, mut wildcard, mut identity) = (None, None, 0.0, None);
    for token in header.split(',') {
        let (name, quality) = match token.trim().split_once(';') {
            None => (token.trim(), 1.0),
            Some((name, weight)) => {
                let quality = weight
                    .trim()
                    .split_once('=')
                    .filter(|(key, _)| key.trim().eq_ignore_ascii_case("q"))
                    .and_then(|(_, value)| value.trim().parse::<f32>().ok())
                    .filter(|q| (0.0..=1.0).contains(q))
                    .unwrap_or(0.0);
                (name.trim(), quality)
            }
        };
        if name.eq_ignore_ascii_case("br") {
            br = Some(quality);
        } else if name.eq_ignore_ascii_case("gzip") || name.eq_ignore_ascii_case("x-gzip") {
            gzip = Some(quality);
        } else if name == "*" {
            wildcard = quality;
        } else if name.eq_ignore_ascii_case("identity") {
            identity = Some(quality);
        }
    }
    let identity = identity.unwrap_or(wildcard);
    let br = br.unwrap_or(wildcard);
    let gzip = gzip.unwrap_or(wildcard);
    if br > 0.0 && br >= gzip && br >= identity {
        Some(Encoding::Brotli)
    } else if gzip > 0.0 && gzip >= identity {
        Some(Encoding::Gzip)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(size: u64, compressible: bool) -> Value {
        json!({
            "size": size,
            "contentType": "text/html; charset=utf-8",
            "cacheControl": "no-cache",
            "compressible": compressible,
        })
    }

    #[test]
    fn plans_range_over_rewritten_prefix_and_source_tail() -> Result<(), Box<dyn std::error::Error>>
    {
        let plan = plan(
            "GET",
            Some("bytes=2-7"),
            None,
            &asset(10, true),
            Some((4, b"abcdef".to_vec())),
        )?;
        assert_eq!(plan.status, 206);
        assert_eq!(plan.headers["content-range"], "bytes 2-7/12");
        assert_eq!(plan.prefix, b"cdef");
        assert_eq!(plan.offset, 4);
        assert_eq!(plan.length, 2);
        Ok(())
    }

    #[test]
    fn byte_range_parser_handles_suffix_and_unsatisfiable_ranges()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            parse_byte_range(Some("bytes=-3"), 10),
            RangeResult::Range(ByteRange { start: 7, end: 9 })
        );
        assert_eq!(
            parse_byte_range(Some("bytes=0-0,2-3"), 10),
            RangeResult::Ignore
        );
        assert_eq!(
            parse_byte_range(Some("bytes=10-"), 10),
            RangeResult::Unsatisfiable
        );
        let empty = plan("GET", Some("bytes=0-"), None, &asset(0, true), None)?;
        assert_eq!(empty.status, 416);
        assert_eq!(empty.headers["content-range"], "bytes */0");
        assert_eq!(empty.length, 0);
        Ok(())
    }

    #[test]
    fn gzip_negotiation_matches_precedence_and_head_rules() -> Result<(), Box<dyn std::error::Error>>
    {
        let gzip = plan("GET", None, Some("gzip, deflate"), &asset(2048, true), None)?;
        assert_eq!(gzip.encoding, Some(Encoding::Gzip));
        assert_eq!(gzip.headers["content-encoding"], "gzip");
        assert!(gzip.headers.get("content-length").is_none());

        let brotli_first = plan("GET", None, Some("gzip, br"), &asset(2048, true), None)?;
        assert_eq!(brotli_first.encoding, Some(Encoding::Brotli));
        assert_eq!(preferred_encoding("br;q=0, *"), Some(Encoding::Gzip));
        assert_eq!(preferred_encoding("br;q=0.1, gzip;q=0.1, *"), None);
        assert_eq!(
            preferred_encoding("br;q=0.1, gzip;q=0.1, *, identity;q=0"),
            Some(Encoding::Brotli)
        );
        assert_eq!(preferred_encoding("*"), Some(Encoding::Brotli));
        assert_eq!(
            preferred_encoding("br;q=0.1, GZIP;q=0.5"),
            Some(Encoding::Gzip)
        );
        assert_eq!(preferred_encoding("br;q=0.1, identity"), None);
        assert_eq!(preferred_encoding("br;q=invalid, gzip;q=0"), None);

        let head = plan("HEAD", None, Some("gzip"), &asset(2048, true), None)?;
        assert_eq!(head.status, 200);
        assert_eq!(head.encoding, None);
        assert!(head.prefix.is_empty());
        assert_eq!(head.length, 0);
        assert_eq!(head.headers["content-length"], "2048");
        Ok(())
    }
}
