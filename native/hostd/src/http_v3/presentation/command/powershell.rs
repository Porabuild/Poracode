use super::{basename, view};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;

pub(super) fn file(path: &str, lines: Option<String>) -> Value {
    view(
        if lines.is_some() {
            path
        } else {
            basename(path)
        },
        Some(path),
        lines.as_deref(),
        Some(!path.contains('$')),
    )
}

pub(super) fn window(cmd: &str) -> Option<String> {
    let select = pattern!(r"(?i)\|\s*select(?:-object)?\s+([^|;]+)").captures(cmd)?;
    let skip = pattern!(r"(?i)-skip[: ]([0-9]+)")
        .captures(&select[1])
        .and_then(|m| m[1].parse::<u64>().ok())
        .unwrap_or(0);
    let count = pattern!(r"(?i)-first[: ]([0-9]+)").captures(&select[1])?[1]
        .parse::<u64>()
        .ok()?;
    Some(format!(
        "{}-{}",
        skip.checked_add(1)?,
        skip.checked_add(count)?
    ))
}

fn resolve(expr: &str, vars: &HashMap<String, String>) -> Option<String> {
    let raw = expr
        .trim()
        .trim_start_matches('(')
        .trim_end_matches(')')
        .trim();
    let value = if let Some(join) = pattern!(r"(?i)^join-path\s+(.+)$").captures(raw) {
        let mut parts = Vec::new();
        let mut bytes = 0;
        for token in pattern!(r#"'[^']*'|"[^"]*"|\S+"#).find_iter(&join[1]) {
            if token.as_str().starts_with('-') {
                return None;
            }
            let part = resolve(token.as_str(), vars)?;
            bytes += part.len();
            if bytes > 4 * 1024 * 1024 {
                return None;
            }
            parts.push(part);
        }
        parts.join("/")
    } else if raw.eq_ignore_ascii_case("get-location") || raw.eq_ignore_ascii_case("$pwd") {
        ".".to_owned()
    } else if pattern!(r"^\$\w+$").is_match(raw) {
        vars.get(&raw.to_ascii_lowercase())?.clone()
    } else {
        if raw.contains(' ') && !raw.starts_with(['\'', '"']) {
            return None;
        }
        raw.trim_matches(['\'', '"']).to_owned()
    };
    let path = value
        .strip_prefix("./")
        .or_else(|| value.strip_prefix(".\\"))
        .unwrap_or(&value);
    if path.is_empty()
        || pattern!(r"(?i)\$env:[a-z_]\w*")
            .replace_all(path, "")
            .contains(['(', '$'])
    {
        return None;
    }
    Some(path.to_owned())
}

pub(super) fn read(cmd: &str) -> Option<Value> {
    if !pattern!(r"(?i)\b(?:get-content|gc)\s").is_match(cmd) {
        return None;
    }
    let mut vars = HashMap::new();
    let mut paths = Vec::new();
    let mut lines = None;
    let mut content = None;
    let mut bytes = 0;
    for statement in cmd.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        let assignment = pattern!(r"^(\$\w+)\s*=\s*(.+)$").captures(statement);
        let expr = assignment.as_ref().map_or(statement, |m| &m[2]);
        let Some(m) = pattern!(r"(?i)^(?:get-content|gc)\s+([^|]+)").captures(expr) else {
            if let Some(m) = assignment {
                let value = resolve(&m[2], &vars)?;
                bytes += value.len();
                if bytes > 4 * 1024 * 1024 {
                    return None;
                }
                vars.insert(m[1].to_ascii_lowercase(), value);
            } else if let Some(slice) =
                pattern!(r"^(\$\w+)\s*\[\s*(\d+)\s*\.\.\s*(\d+)\s*\]").captures(expr)
                && content.as_ref() == Some(&slice[1].to_ascii_lowercase())
            {
                let start = slice[2].parse::<u64>().ok()?.checked_add(1)?;
                let end = slice[3].parse::<u64>().ok()?.checked_add(1)?;
                if end >= start {
                    lines = Some(format!("{start}-{end}"));
                }
            } else if pattern!(r"(?i)^foreach\s*\(").is_match(expr) && content.is_some() {
                let mut ranges = Vec::new();
                for range in pattern!(r"@\(\s*(\d+)\s*,\s*(\d+)\s*\)").captures_iter(expr) {
                    ranges.push(if range[1] == range[2] {
                        range[1].to_owned()
                    } else {
                        format!("{}-{}", &range[1], &range[2])
                    });
                }
                if !ranges.is_empty() {
                    lines = Some(ranges.join(","));
                }
                break;
            } else if !expr.starts_with(['\'', '"'])
                && !expr.eq_ignore_ascii_case(content.as_deref().unwrap_or(""))
            {
                return None;
            }
            continue;
        };
        if expr
            .split('|')
            .skip(1)
            .any(|s| !pattern!(r"(?i)^\s*select(?:-object)?\b").is_match(s))
        {
            return None;
        }
        let mut tokens = pattern!(r#"(?:'[^']*'|"[^"]*"|\([^)]*\)|[^\s'"]+)+"#)
            .find_iter(&m[1])
            .map(|m| m.as_str());
        let operand = loop {
            let token = tokens.next()?;
            match token.to_ascii_lowercase().as_str() {
                "-path" | "-literalpath" => break tokens.next()?,
                "-encoding" | "-filter" | "-include" | "-exclude" | "-readcount"
                | "-totalcount" | "-tail" | "-delimiter" | "-stream" | "-credential" => {
                    tokens.next();
                }
                s if s.starts_with("-path:") || s.starts_with("-literalpath:") => {
                    break token.split_once(':')?.1;
                }
                _ if token.starts_with('-') => {}
                _ => break token,
            }
        };
        for part in operand.split(',') {
            let path = resolve(part, &vars)?;
            bytes += path.len();
            if bytes > 4 * 1024 * 1024 {
                return None;
            }
            paths.push(path);
        }
        if lines.is_none() {
            lines = window(expr);
        }
        if let Some(m) = assignment {
            content = Some(m[1].to_ascii_lowercase());
        }
    }
    match paths.as_slice() {
        [] => None,
        [path] => Some(file(path, lines)),
        _ => Some(view(
            &paths
                .iter()
                .map(|p| basename(p))
                .collect::<Vec<_>>()
                .join(", "),
            None,
            None,
            None,
        )),
    }
}
