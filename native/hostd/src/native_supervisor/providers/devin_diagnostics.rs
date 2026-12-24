//! Devin pulls the editor's diagnostics from the host with
//! `_cognition.ai/request_diagnostics`. Its result items require exactly these
//! six fields, with string severity and source.

use std::collections::HashMap;

use poracode_supervisor::DevinRequestError;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::super::lsp::diagnostics::{Diagnostic, Snapshot};

pub(super) const METHOD: &str = "_cognition.ai/request_diagnostics";
const MAX_RESULT_BYTES: usize = 512 * 1024;

/// The client capability that makes Devin ask.
pub(super) fn capability_meta() -> Value {
    json!({ "cognition.ai/requestDiagnostics": true })
}

fn refusal(code: i64, message: String) -> DevinRequestError {
    DevinRequestError { code, message }
}

/// `None` when no diagnostics source is available: the agent is told the method
/// is missing, never that the project has no findings.
pub(super) fn answer(
    params: &Value,
    read: Option<impl FnOnce() -> Option<Snapshot>>,
) -> Option<Result<Value, DevinRequestError>> {
    let read = read?;
    if !params.as_object().is_some_and(serde_json::Map::is_empty) {
        return Some(Err(refusal(
            -32602,
            format!("{METHOD} expects empty {{}} params."),
        )));
    }
    let result = wire_result(&read()?);
    if serde_json::to_vec(&result).map_or(true, |bytes| bytes.len() > MAX_RESULT_BYTES) {
        return Some(Err(refusal(
            -32603,
            format!(
                "Host diagnostics snapshot rejected: wire result exceeds the {MAX_RESULT_BYTES}-byte bound."
            ),
        )));
    }
    Some(Ok(result))
}

fn severity(diagnostic: &Diagnostic) -> &'static str {
    match diagnostic.severity {
        Some(1) => "error",
        Some(2) => "warning",
        Some(4) => "hint",
        // An absent severity is shown as information.
        _ => "info",
    }
}

/// The same finding gets the same id on every pull; repeats are numbered.
fn wire_result(snapshot: &Snapshot) -> Value {
    let mut occurrences: HashMap<String, u32> = HashMap::new();
    let mut items = Vec::new();
    for document in &snapshot.documents {
        for diagnostic in &document.diagnostics {
            let source = diagnostic.source.as_deref().unwrap_or(document.language_id);
            let severity = severity(diagnostic);
            let code = match &diagnostic.code {
                Some(Value::String(code)) => format!("code:string:{code}"),
                Some(code) => format!("code:number:{code}"),
                None => String::new(),
            };
            let (start, end) = (diagnostic.start, diagnostic.end);
            let identity = json!([
                document.uri,
                format!(
                    "{}:{}-{}:{}",
                    start.line, start.character, end.line, end.character
                ),
                diagnostic.message,
                source,
                severity,
                code,
            ]);
            let hash: String = Sha256::digest(identity.to_string().as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            let base = format!("diag-v1-{hash}");
            let occurrence = occurrences.entry(base.clone()).or_default();
            *occurrence += 1;
            let id = if *occurrence == 1 {
                base
            } else {
                format!("{base}-{occurrence}")
            };
            items.push(json!({
                "id": id,
                "uri": document.uri,
                "message": diagnostic.message,
                "range": {
                    "start": { "line": start.line, "character": start.character },
                    "end": { "line": end.line, "character": end.character },
                },
                "severity": severity,
                "source": source,
            }));
        }
    }
    json!({ "items": items, "truncated": snapshot.truncated })
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::super::super::lsp::diagnostics::{Document, Position};
    use super::*;

    fn finding(severity: Option<u8>, source: Option<&str>) -> Diagnostic {
        Diagnostic {
            start: Position {
                line: 1,
                character: 2,
            },
            end: Position {
                line: 1,
                character: 4,
            },
            message: "bad".to_owned(),
            severity,
            source: source.map(str::to_owned),
            code: Some(json!(7)),
        }
    }

    fn snapshot(diagnostics: Vec<Diagnostic>) -> Snapshot {
        Snapshot {
            documents: vec![Document {
                uri: "file:///work/a.ts".to_owned(),
                language_id: "typescript",
                diagnostics,
            }],
            truncated: true,
        }
    }

    #[test]
    fn findings_become_devins_six_fields() {
        let found = snapshot(vec![
            finding(Some(1), Some("ts")),
            finding(Some(1), Some("ts")),
            finding(None, None),
        ]);
        let result = answer(&json!({}), Some(|| Some(found)))
            .expect("served")
            .expect("result");
        assert_eq!(result["truncated"], true);
        let items = result["items"].as_array().expect("items");
        let first = items[0]["id"].as_str().expect("id");
        assert_eq!(items[1]["id"], format!("{first}-2"));
        assert_eq!(items[0]["severity"], "error");
        assert_eq!(items[2]["severity"], "info");
        assert_eq!(items[2]["source"], "typescript");
        assert_eq!(
            items[0].as_object().expect("item").keys().count(),
            6,
            "{}",
            items[0]
        );
    }

    #[test]
    fn an_unavailable_source_declines_and_wrong_params_are_refused() {
        assert!(answer(&json!({}), None::<fn() -> Option<Snapshot>>).is_none());
        assert!(answer(&json!({}), Some(|| None)).is_none());
        let refused = answer(&json!({"path":"a"}), Some(|| Some(Snapshot::default())))
            .expect("served")
            .expect_err("params");
        assert_eq!(refused.code, -32602);
        let empty = answer(&json!({}), Some(|| Some(Snapshot::default())))
            .expect("served")
            .expect("result");
        assert_eq!(empty, json!({"items":[], "truncated":false}));
    }
}
