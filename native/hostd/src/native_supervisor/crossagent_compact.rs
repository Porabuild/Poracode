//! The structured report a worker writes when `result_mode` is `compact`: what
//! it is asked for, and what counts as one. Anything else is an explicit error,
//! never a success.

use std::collections::HashSet;

use serde_json::{Map, Value};

/// Most characters (UTF-16 units) a whole report may take.
pub(crate) const MAX_CHARS: usize = 16_000;
const MAX_ITEMS: usize = 64;
const MAX_SUMMARY: usize = 4_000;
const MAX_TEXT: usize = 2_000;
const FENCE: &str = "```crossagents-result";

/// `prompt` followed by the report the worker has to end with.
pub(crate) fn prompt(prompt: &str) -> String {
    format!(
        r#"{prompt}

Author your own compact result from the work you actually performed; the parent will not summarize it with another model. End your final message with exactly one fenced crossagents-result JSON object and no text after the closing fence:
```crossagents-result
{{"version":1,"outcome":"completed","summary":"What was accomplished or blocked","changes":[],"checks":[{{"command":"actual command or check","result":"passed","details":"optional evidence"}}],"findings":[{{"severity":"nit","message":"actual finding","reference":"optional file:line or URL"}}],"risks":[],"evidence":[]}}
```
Use outcome completed or blocked; check result passed, failed, or not_run; finding severity important or nit. The example entries are placeholders: replace them with real results, or use empty arrays. All eight top-level fields are required; add no other fields. Only check details and finding reference are optional. Never claim a check passed unless it ran successfully. A listed not_run check blocks automatic continuation; omit checks that do not apply.
changes, risks and evidence are arrays of strings, never objects. Put research conclusions and requirements in summary/evidence; findings describe actual defects. An important finding blocks dependent work, so do not classify an ordinary requirement as a defect.
Aim for at most 500 words, but retain every critical finding and its reference even when that exceeds the word target. Keep full evidence in files or the transcript and include precise references in evidence. Never silently omit important findings, failed checks, risks, or references to fit. The complete fenced envelope must fit {MAX_CHARS} characters; each array permits at most {MAX_ITEMS} entries, summary at most {MAX_SUMMARY} characters, and each other string at most {MAX_TEXT} nonblank characters. Invalid or oversized results fail explicitly; they are never treated as success."#
    )
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The report that ends `output`, or why there is none.
pub(crate) fn parse(output: &str) -> Result<Value, String> {
    let missing = || {
        format!(
            "Missing final crossagents-result envelope or envelope exceeds {MAX_CHARS} characters."
        )
    };
    // Only the tail counts, so an earlier sample or partial report never wins.
    let mut start = output.len();
    let mut taken = 0;
    for (index, ch) in output.char_indices().rev() {
        taken += ch.len_utf16();
        if taken > MAX_CHARS + 1 {
            break;
        }
        start = index;
    }
    let opening = output[start..]
        .match_indices(FENCE)
        .map(|(index, _)| start + index)
        .filter(|&index| {
            (index == 0 || output.as_bytes()[index - 1] == b'\n')
                && output[index + FENCE.len()..]
                    .split_once('\n')
                    .is_some_and(|(rest, _)| rest.trim_end_matches('\r').trim().is_empty())
        })
        .last()
        .ok_or_else(missing)?;
    let envelope = &output[opening..];
    if units(envelope) > MAX_CHARS {
        return Err(format!(
            "Compact result envelope exceeds {MAX_CHARS} characters."
        ));
    }
    let malformed =
        || "Malformed final crossagents-result envelope; it must end the output.".to_owned();
    let (_, body) = envelope.split_once('\n').ok_or_else(malformed)?;
    let trimmed = body.trim_end();
    let json = trimmed
        .strip_suffix("```")
        .and_then(|json| json.strip_suffix('\n'))
        .ok_or_else(malformed)?;
    let json = json.strip_suffix('\r').unwrap_or(json);
    let value: Value =
        serde_json::from_str(json).map_err(|_| "Malformed compact result JSON.".to_owned())?;
    if has_duplicate_keys(json) {
        return Err("Compact result JSON contains duplicate object keys.".into());
    }
    validate(&value).map_err(|issue| format!("Invalid compact result: {issue}"))?;
    Ok(value)
}

/// Whether a report lets dependent work go on without the parent looking.
pub(crate) fn can_continue(result: &Value) -> bool {
    result["outcome"] == "completed"
        && !result["findings"]
            .as_array()
            .is_some_and(|list| list.iter().any(|f| f["severity"] == "important"))
        && result["checks"]
            .as_array()
            .is_some_and(|list| list.iter().all(|check| check["result"] == "passed"))
}

/// A JSON parser keeps the last of two equal keys, which could erase a failed
/// check or finding. `json` is already known to parse.
fn has_duplicate_keys(json: &str) -> bool {
    let bytes = json.as_bytes();
    let mut objects: Vec<Option<HashSet<String>>> = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'{' => objects.push(Some(HashSet::new())),
            b'[' => objects.push(None),
            b'}' | b']' => {
                objects.pop();
            }
            b'"' => {
                let mut end = index + 1;
                while end < bytes.len() && bytes[end] != b'"' {
                    end += if bytes[end] == b'\\' { 2 } else { 1 };
                }
                let after = json.get(end + 1..).unwrap_or_default().trim_start();
                if after.starts_with(':')
                    && let Some(Some(keys)) = objects.last_mut()
                    && let Ok(key) = serde_json::from_str::<String>(&json[index..=end])
                    && !keys.insert(key)
                {
                    return true;
                }
                index = end;
            }
            _ => {}
        }
        index += 1;
    }
    false
}

fn object<'a>(
    value: &'a Value,
    path: &str,
    required: &[&str],
    optional: &[&str],
) -> Result<&'a Map<String, Value>, String> {
    let object = value
        .as_object()
        .ok_or_else(|| format!("{path}: expected an object"))?;
    if let Some(key) = object
        .keys()
        .find(|key| !required.contains(&key.as_str()) && !optional.contains(&key.as_str()))
    {
        return Err(format!("{path}: unrecognized key \"{key}\""));
    }
    if let Some(key) = required.iter().find(|key| !object.contains_key(**key)) {
        return Err(format!("{path}: missing \"{key}\""));
    }
    Ok(object)
}

fn text(value: &Value, path: &str, max: usize) -> Result<(), String> {
    value
        .as_str()
        .filter(|text| !text.trim().is_empty() && units(text) <= max)
        .map(|_| ())
        .ok_or_else(|| format!("{path}: expected non-blank text of at most {max} characters"))
}

fn one_of(value: &Value, path: &str, allowed: &[&str]) -> Result<(), String> {
    value
        .as_str()
        .filter(|value| allowed.contains(value))
        .map(|_| ())
        .ok_or_else(|| format!("{path}: expected one of {}", allowed.join(", ")))
}

fn list<'a>(value: &'a Value, path: &str) -> Result<&'a Vec<Value>, String> {
    value
        .as_array()
        .filter(|list| list.len() <= MAX_ITEMS)
        .ok_or_else(|| format!("{path}: expected at most {MAX_ITEMS} entries"))
}

fn validate(value: &Value) -> Result<(), String> {
    const FIELDS: &[&str] = &[
        "version", "outcome", "summary", "changes", "checks", "findings", "risks", "evidence",
    ];
    object(value, "result", FIELDS, &[])?;
    if value["version"].as_f64() != Some(1.0) {
        return Err("version: expected 1".into());
    }
    one_of(&value["outcome"], "outcome", &["completed", "blocked"])?;
    text(&value["summary"], "summary", MAX_SUMMARY)?;
    for key in ["changes", "risks", "evidence"] {
        for (index, item) in list(&value[key], key)?.iter().enumerate() {
            text(item, &format!("{key}.{index}"), MAX_TEXT)?;
        }
    }
    for (index, check) in list(&value["checks"], "checks")?.iter().enumerate() {
        let path = format!("checks.{index}");
        let fields = object(check, &path, &["command", "result"], &["details"])?;
        text(&check["command"], &format!("{path}.command"), MAX_TEXT)?;
        one_of(
            &check["result"],
            &format!("{path}.result"),
            &["passed", "failed", "not_run"],
        )?;
        if let Some(details) = fields.get("details") {
            text(details, &format!("{path}.details"), MAX_TEXT)?;
        }
    }
    for (index, finding) in list(&value["findings"], "findings")?.iter().enumerate() {
        let path = format!("findings.{index}");
        let fields = object(finding, &path, &["severity", "message"], &["reference"])?;
        one_of(
            &finding["severity"],
            &format!("{path}.severity"),
            &["important", "nit"],
        )?;
        text(&finding["message"], &format!("{path}.message"), MAX_TEXT)?;
        if let Some(reference) = fields.get("reference") {
            text(reference, &format!("{path}.reference"), MAX_TEXT)?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    /// A report as a worker would end its answer with it.
    pub(crate) fn report(outcome: &str) -> String {
        format!(
            "Done.\n```crossagents-result\n{}\n```\n",
            json!({"version":1,"outcome":outcome,"summary":"s","changes":[],"checks":[],
                "findings":[],"risks":[],"evidence":["a.rs:1"]})
        )
    }

    #[test]
    fn only_a_complete_report_that_ends_the_output_counts() {
        let done = parse(&report("completed")).expect("report");
        assert_eq!(done["evidence"][0], "a.rs:1");
        assert!(can_continue(&done));
        assert!(!can_continue(&parse(&report("blocked")).expect("report")));
        let quoted = format!("{}\nand more", report("completed"));
        for bad in [
            "finished".to_owned(),
            quoted,
            format!(
                "inline {}",
                report("completed").trim_start_matches("Done.\n")
            ),
            "```crossagents-result\n{\"version\":1\n```".to_owned(),
            "```crossagents-result\n{\"version\":1}\n```".to_owned(),
            report("completed").replace("\"risks\":[]", "\"risks\":[],\"extra\":1"),
            report("completed").replace("\"risks\":[]", "\"risks\":[\"r\"],\"risks\":[]"),
            report("completed").replace("\"s\"", &format!("\"{}\"", "x".repeat(MAX_SUMMARY + 1))),
            report("completed").replace("\"s\"", &format!("\"{}\"", "x".repeat(MAX_CHARS))),
        ] {
            assert!(parse(&bad).is_err(), "{}", &bad[..bad.len().min(120)]);
        }
    }

    #[test]
    fn a_failed_check_or_important_finding_stops_dependent_work() {
        let base = parse(&report("completed")).expect("report");
        for (key, value) in [
            ("checks", json!([{"command":"c","result":"not_run"}])),
            ("findings", json!([{"severity":"important","message":"m"}])),
        ] {
            let mut changed = base.clone();
            changed[key] = value;
            assert!(!can_continue(&changed), "{key}");
        }
    }
}
