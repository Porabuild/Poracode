//! Projection for complete, unelided file creation records.
use super::super::{JNum, JVal, lossy, safe_int};
pub(super) const WIRE_EXPANSION: i64 = 16;
pub(super) const ITEM_TYPE: &str = "file_change";
pub(super) const OWNER: &str = "codex.file-change/v1";
const CODEX_MAX_STORED_JSON_UNITS: i64 = 512 * 1024;
const CODEX_MAX_INSPECTED_DIFF_UNITS: i64 = 256 * 1024;
const CODEX_MAX_CHANGES_PER_SOURCE: usize = 64;
pub(super) fn accepts(item_type: &str, units: i64) -> bool {
    item_type == ITEM_TYPE && (0..=CODEX_MAX_STORED_JSON_UNITS).contains(&units)
}
fn trimmed_units(text: &[u16]) -> String {
    lossy(text)
        .trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{FEFF}')
        .to_string()
}

fn complete_add_source(source: &JVal, work: &mut i64) -> Option<Vec<(Vec<u16>, Vec<u16>)>> {
    source.as_obj()?;
    if source.is_true_key("truncated")
        || source.is_true_key("elided")
        || source.is_true_key("omitted")
    {
        return None;
    }
    let JVal::Arr(changes) = source.get("changes")? else {
        return None;
    };
    if changes.is_empty() || changes.len() > CODEX_MAX_CHANGES_PER_SOURCE {
        return None;
    }
    let mut out = Vec::new();
    for change in changes {
        change.as_obj()?;
        let kind_type = change.get("kind").and_then(|kind| kind.str_key("type"))?;
        if lossy(kind_type) != "add" {
            return None;
        }
        let path = change.str_key("path")?;
        let diff = change.str_key("diff")?;
        if path.is_empty()
            || diff.is_empty()
            || change.is_true_key("truncated")
            || change.is_true_key("elided")
            || change.is_true_key("omitted")
        {
            return None;
        }
        *work += diff.len() as i64 + path.len() as i64;
        if *work > CODEX_MAX_INSPECTED_DIFF_UNITS || trimmed_units(path).is_empty() {
            return None;
        }
        out.push((path.clone(), diff.clone()));
    }
    Some(out)
}

fn count_added_lines(diff: &[u16]) -> i64 {
    if diff.is_empty() {
        return 0;
    }
    let mut count: i64 = if diff.last() == Some(&0x0A) { 0 } else { 1 };
    count += diff.iter().filter(|u| **u == 0x0A).count() as i64;
    count
}

pub(super) fn normalize(payload: &JVal, effective_len: i64) -> Option<JVal> {
    if !(0..=CODEX_MAX_STORED_JSON_UNITS).contains(&effective_len) {
        return None;
    }
    payload.as_obj()?;
    if lossy(payload.str_key("changeKind")?) != "create" {
        return None;
    }
    let path = payload.str_key("path")?;
    let summary = payload.get("diffSummary")?;
    summary.as_obj()?;
    let added = summary.get("added").and_then(safe_int)?;
    let removed = summary.get("removed").and_then(safe_int)?;
    if added < 0
        || removed < 0
        || payload.is_true_key("truncated")
        || payload.is_true_key("elided")
        || payload.is_true_key("omitted")
    {
        return None;
    }
    let mut work: i64 = path.len() as i64;
    if work > CODEX_MAX_INSPECTED_DIFF_UNITS {
        return None;
    }
    let has_result = payload.has("result");
    let source = if has_result {
        payload.get("result")?
    } else {
        payload.get("args")?
    };
    let changes = complete_add_source(source, &mut work)?;
    if trimmed_units(&changes[0].0) != trimmed_units(path) {
        return None;
    }
    if has_result && payload.has("args") {
        let prior = complete_add_source(payload.get("args")?, &mut work)?;
        if prior.len() != changes.len()
            || prior
                .iter()
                .zip(changes.iter())
                .any(|(a, b)| a.0 != b.0 || a.1 != b.1)
        {
            return None;
        }
    }
    let computed_added: i64 = changes
        .iter()
        .map(|(_, diff)| count_added_lines(diff))
        .sum();
    if added == computed_added && removed == 0 {
        return None;
    }
    let mut next = payload.clone();
    if let Some(summary) = next.get_mut("diffSummary") {
        summary.insert("added", JVal::Num(JNum::Int(computed_added)));
        summary.insert("removed", JVal::Num(JNum::Int(0)));
    }
    Some(next)
}

#[cfg(test)]
mod tests {
    use super::super::parse_jval;
    use super::*;
    #[test]
    fn empty_diff_add_change_keeps_stored_diff_summary() -> Result<(), String> {
        // Mirrors persistedRuntimePayload.ts: a complete add source never
        // has an empty diff, so normalization declines and the caller
        // keeps the stored payload (and its {added:1,removed:0} summary).
        let payload = parse_jval(
            r#"{"changeKind":"create","path":"a.txt","diffSummary":{"added":1,"removed":0},"result":{"changes":[{"path":"a.txt","kind":{"type":"add"},"diff":""}]}}"#,
        )
        .ok_or("expected decoded projection")?;
        assert!(normalize(&payload, 10).is_none());

        // Positive control: a non-empty diff still rewrites the summary.
        let payload = parse_jval(
            r#"{"changeKind":"create","path":"a.txt","diffSummary":{"added":0,"removed":5},"result":{"changes":[{"path":"a.txt","kind":{"type":"add"},"diff":"line\n"}]}}"#,
        )
        .ok_or("expected decoded projection")?;
        let normalized = normalize(&payload, 10).ok_or("expected decoded projection")?;
        let summary = normalized
            .get("diffSummary")
            .ok_or("expected decoded projection")?;
        assert_eq!(summary.get("added"), Some(&JVal::Num(JNum::Int(1))));
        assert_eq!(summary.get("removed"), Some(&JVal::Num(JNum::Int(0))));
        Ok(())
    }
}
