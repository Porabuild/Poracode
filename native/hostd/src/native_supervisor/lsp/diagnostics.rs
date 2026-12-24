//! What the editor's language servers last published, bounded, for agents that
//! ask the host for it.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::{Value, json};

const MAX_DOCUMENTS: usize = 256;
const MAX_RETAINED_BYTES: usize = 512 * 1024;
const MAX_SNAPSHOT_BYTES: usize = 256 * 1024;
const MAX_SNAPSHOT_ITEMS: usize = 1000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Position {
    pub(crate) line: u32,
    pub(crate) character: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Diagnostic {
    pub(crate) start: Position,
    pub(crate) end: Position,
    pub(crate) message: String,
    /// LSP severity, 1 (error) to 4 (hint).
    pub(crate) severity: Option<u8>,
    pub(crate) source: Option<String>,
    /// A string or a number.
    pub(crate) code: Option<Value>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Document {
    pub(crate) uri: String,
    pub(crate) language_id: &'static str,
    pub(crate) diagnostics: Vec<Diagnostic>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Snapshot {
    pub(crate) documents: Vec<Document>,
    /// Something was left out, or an open document has no answer yet.
    pub(crate) truncated: bool,
}

/// Reads the diagnostics of one `ProjectLocation`. `None` means no language
/// server is ready for it, which is not the same as a project without findings.
pub(crate) type Source = Arc<dyn Fn(&Value) -> Option<Snapshot> + Send + Sync>;

/// The execution environment and folder that diagnostics belong to.
#[derive(Debug, Eq, PartialEq)]
pub(super) struct Scope {
    kind: String,
    distro: Option<String>,
    root_uri: String,
}

impl Scope {
    pub(super) fn new(location: &Value, root_uri: String) -> Self {
        let kind = location["kind"].as_str().unwrap_or_default().to_owned();
        let distro = (kind == "wsl")
            .then(|| location["distro"].as_str().map(str::to_owned))
            .flatten();
        Self {
            kind,
            distro,
            root_uri,
        }
    }

    /// Windows paths compare without case.
    fn fold(&self, uri: &str) -> String {
        if self.kind == "windows" {
            uri.to_lowercase()
        } else {
            uri.to_owned()
        }
    }

    pub(super) fn same_project(&self, other: &Self) -> bool {
        self.kind == other.kind
            && self.distro == other.distro
            && self.fold(&self.root_uri) == self.fold(&other.root_uri)
    }

    /// Whether `uri` names a file under this root, in normal form: an encoded
    /// dot segment must not escape it.
    fn owns(&self, uri: &str) -> bool {
        let Ok(parsed) = url::Url::parse(uri) else {
            return false;
        };
        if parsed.scheme() != "file" || parsed.query().is_some() || parsed.fragment().is_some() {
            return false;
        }
        let candidate = self.fold(uri);
        if self.fold(parsed.as_str()) != candidate {
            return false;
        }
        let root = self.fold(&self.root_uri);
        candidate == root
            || candidate
                .strip_prefix(&root)
                .is_some_and(|rest| root.ends_with('/') || rest.starts_with('/'))
    }
}

struct Retained {
    document: Document,
    bytes: usize,
}

/// The published diagnostics of one language server connection.
pub(super) struct Store {
    scope: Scope,
    language_id: &'static str,
    /// In publication order.
    documents: Vec<Retained>,
    versions: HashMap<String, i64>,
    closed: HashSet<String>,
    pending: HashSet<String>,
    retained_bytes: usize,
    incomplete: bool,
    tracking_overflow: bool,
}

impl Store {
    pub(super) fn new(scope: Scope, language_id: &'static str) -> Self {
        Self {
            scope,
            language_id,
            documents: Vec::new(),
            versions: HashMap::new(),
            closed: HashSet::new(),
            pending: HashSet::new(),
            retained_bytes: 0,
            incomplete: false,
            tracking_overflow: false,
        }
    }

    pub(super) fn scope(&self) -> &Scope {
        &self.scope
    }

    /// A restarted server has published nothing yet.
    pub(super) fn clear(&mut self) {
        self.documents.clear();
        self.versions.clear();
        self.closed.clear();
        self.pending.clear();
        self.retained_bytes = 0;
        self.incomplete = false;
        self.tracking_overflow = false;
    }

    fn forget(&mut self, uri: &str) {
        if let Some(index) = self
            .documents
            .iter()
            .position(|retained| retained.document.uri == uri)
        {
            self.retained_bytes -= self.documents.remove(index).bytes;
        }
    }

    /// What the editor tells the server: which documents are open and changed.
    pub(super) fn observe_client_message(&mut self, message: &Value) {
        let document = &message["params"]["textDocument"];
        let Some(uri) = document["uri"].as_str().filter(|uri| self.scope.owns(uri)) else {
            return;
        };
        match message["method"].as_str() {
            Some("textDocument/didClose") => {
                self.forget(uri);
                self.versions.remove(uri);
                self.pending.remove(uri);
                self.closed.insert(uri.to_owned());
            }
            Some("textDocument/didOpen" | "textDocument/didChange") => {
                self.forget(uri);
                self.closed.remove(uri);
                self.pending.insert(uri.to_owned());
                match document["version"].as_i64() {
                    Some(version) => self.versions.insert(uri.to_owned(), version),
                    None => self.versions.remove(uri),
                };
            }
            _ => {}
        }
        // The bookkeeping stays bounded under a long-lived editor too.
        if [self.closed.len(), self.versions.len(), self.pending.len()]
            .iter()
            .any(|len| *len > MAX_DOCUMENTS)
        {
            self.clear();
            self.tracking_overflow = true;
            self.incomplete = true;
        }
    }

    /// A `textDocument/publishDiagnostics` notification's params.
    pub(super) fn publish(&mut self, params: &Value) {
        if self.tracking_overflow {
            return;
        }
        let Some(uri) = params["uri"].as_str().filter(|uri| self.scope.owns(uri)) else {
            return;
        };
        if self.closed.contains(uri) {
            return;
        }
        let version = &params["version"];
        if let (Some(published), Some(known)) = (version.as_f64(), self.versions.get(uri))
            && published < *known as f64
        {
            return;
        }
        self.forget(uri);
        if json_bytes(params) > MAX_RETAINED_BYTES
            || (!version.is_null() && version.as_i64().is_none())
        {
            self.incomplete = true;
            return;
        }
        let Some(diagnostics) = params["diagnostics"].as_array().and_then(|items| {
            items
                .iter()
                .map(parse_diagnostic)
                .collect::<Option<Vec<_>>>()
        }) else {
            self.incomplete = true;
            return;
        };
        let document = Document {
            uri: uri.to_owned(),
            language_id: self.language_id,
            diagnostics,
        };
        let bytes = document_bytes(&document);
        if self.documents.len() >= MAX_DOCUMENTS || self.retained_bytes + bytes > MAX_RETAINED_BYTES
        {
            self.incomplete = true;
            return;
        }
        self.retained_bytes += bytes;
        self.documents.push(Retained { document, bytes });
        self.pending.remove(uri);
        if let Some(version) = version.as_i64() {
            self.versions.insert(uri.to_owned(), version);
        }
    }

    pub(super) fn snapshot(&self) -> Snapshot {
        Snapshot {
            documents: self
                .documents
                .iter()
                .map(|retained| retained.document.clone())
                .collect(),
            truncated: self.incomplete || !self.pending.is_empty(),
        }
    }
}

/// Bounds what all of a project's servers hold together. Messages are never
/// shortened: what does not fit is left out and reported.
pub(super) fn bound(snapshots: Vec<Snapshot>) -> Snapshot {
    let mut bounded = Snapshot {
        documents: Vec::new(),
        truncated: snapshots.iter().any(|snapshot| snapshot.truncated),
    };
    let mut used = 64;
    let mut count = 0;
    for mut document in snapshots
        .into_iter()
        .flat_map(|snapshot| snapshot.documents)
    {
        let overhead = json_bytes(&json!({
            "uri": document.uri,
            "languageId": document.language_id,
            "diagnostics": [],
        })) + 1;
        if used + overhead > MAX_SNAPSHOT_BYTES || bounded.documents.len() >= MAX_DOCUMENTS {
            bounded.truncated = true;
            continue;
        }
        used += overhead;
        document.diagnostics.retain(|diagnostic| {
            let bytes = diagnostic_bytes(diagnostic) + 1;
            let fits = used + bytes <= MAX_SNAPSHOT_BYTES && count < MAX_SNAPSHOT_ITEMS;
            if fits {
                used += bytes;
                count += 1;
            } else {
                bounded.truncated = true;
            }
            fits
        });
        bounded.documents.push(document);
    }
    bounded
}

fn json_bytes(value: &Value) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |bytes| bytes.len())
}

fn diagnostic_json(diagnostic: &Diagnostic) -> Value {
    let point =
        |position: Position| json!({ "line": position.line, "character": position.character });
    let mut value = json!({
        "range": { "start": point(diagnostic.start), "end": point(diagnostic.end) },
        "message": diagnostic.message,
    });
    if let Some(severity) = diagnostic.severity {
        value["severity"] = json!(severity);
    }
    if let Some(source) = &diagnostic.source {
        value["source"] = json!(source);
    }
    if let Some(code) = &diagnostic.code {
        value["code"] = code.clone();
    }
    value
}

fn diagnostic_bytes(diagnostic: &Diagnostic) -> usize {
    json_bytes(&diagnostic_json(diagnostic))
}

fn document_bytes(document: &Document) -> usize {
    json_bytes(&json!({
        "uri": document.uri,
        "languageId": document.language_id,
        "diagnostics": document.diagnostics.iter().map(diagnostic_json).collect::<Vec<_>>(),
    }))
}

fn parse_position(value: &Value) -> Option<Position> {
    let number = |key: &str| value[key].as_u64().and_then(|n| u32::try_from(n).ok());
    Some(Position {
        line: number("line")?,
        character: number("character")?,
    })
}

/// `None` for an entry that is not a well-formed LSP diagnostic.
fn parse_diagnostic(value: &Value) -> Option<Diagnostic> {
    let start = parse_position(&value["range"]["start"])?;
    let end = parse_position(&value["range"]["end"])?;
    if (end.line, end.character) < (start.line, start.character) {
        return None;
    }
    let severity = match value.get("severity") {
        None => None,
        Some(severity) => Some(
            severity
                .as_u64()
                .filter(|severity| (1..=4).contains(severity))
                .and_then(|severity| u8::try_from(severity).ok())?,
        ),
    };
    let source = match value.get("source") {
        None => None,
        Some(source) => Some(source.as_str()?.to_owned()),
    };
    let code = match value.get("code") {
        None => None,
        Some(code) if code.is_string() || code.is_number() => Some(code.clone()),
        Some(_) => return None,
    };
    Some(Diagnostic {
        start,
        end,
        message: value["message"].as_str()?.to_owned(),
        severity,
        source,
        code,
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn store(kind: &str, root_uri: &str) -> Store {
        Store::new(
            Scope::new(&json!({ "kind": kind }), root_uri.to_owned()),
            "typescript",
        )
    }

    fn finding(message: &str) -> Value {
        json!({
            "message": message,
            "severity": 1,
            "range": {"start": {"line": 1, "character": 2}, "end": {"line": 1, "character": 3}},
        })
    }

    fn open(uri: &str, version: i64) -> Value {
        json!({"method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": uri, "version": version}}})
    }

    #[test]
    fn only_files_inside_the_project_are_kept() {
        let mut posix = store("posix", "file:///work/app");
        for uri in [
            "file:///work/app-other/a.ts",
            "file:///work/app/%2e%2e/secret.ts",
            "file:///work/app/../secret.ts",
            "file:///Work/app/a.ts",
            "file:///work/app/a.ts?x=1",
            "untitled:a.ts",
        ] {
            posix.publish(&json!({ "uri": uri, "diagnostics": [finding("out")] }));
        }
        assert!(posix.snapshot().documents.is_empty());
        posix.publish(&json!({ "uri": "file:///work/app/a.ts", "diagnostics": [finding("in")] }));
        assert_eq!(posix.snapshot().documents.len(), 1);

        let mut windows = store("windows", "file:///C:/Work/app");
        windows.publish(&json!({ "uri": "file:///c:/work/APP/a.ts", "diagnostics": [] }));
        assert_eq!(windows.snapshot().documents.len(), 1);
    }

    #[test]
    fn changes_and_closes_retire_what_no_longer_describes_the_file() {
        let uri = "file:///work/app/a.ts";
        let mut store = store("posix", "file:///work/app");
        store.observe_client_message(&open(uri, 1));
        // Open and unanswered: the answer is not complete yet.
        assert!(store.snapshot().truncated);
        store.publish(&json!({ "uri": uri, "version": 1, "diagnostics": [finding("first")] }));
        assert!(!store.snapshot().truncated);
        store.observe_client_message(&open(uri, 2));
        assert!(store.snapshot().documents.is_empty());
        store.publish(&json!({ "uri": uri, "version": 1, "diagnostics": [finding("stale")] }));
        assert!(store.snapshot().documents.is_empty());
        store.publish(&json!({ "uri": uri, "version": 2, "diagnostics": [finding("second")] }));
        assert_eq!(
            store.snapshot().documents[0].diagnostics[0].message,
            "second"
        );
        store.observe_client_message(&json!({"method": "textDocument/didClose",
            "params": {"textDocument": {"uri": uri}}}));
        store.publish(&json!({ "uri": uri, "diagnostics": [finding("late")] }));
        assert!(store.snapshot().documents.is_empty());
    }

    #[test]
    fn malformed_or_oversized_publications_are_reported_not_shortened() {
        let mut store = store("posix", "file:///work/app");
        let mut reversed = finding("reversed");
        reversed["range"]["end"] = json!({"line": 0, "character": 0});
        store.publish(&json!({ "uri": "file:///work/app/a.ts", "diagnostics": [reversed] }));
        store.publish(&json!({ "uri": "file:///work/app/b.ts",
            "diagnostics": [finding(&"x".repeat(MAX_RETAINED_BYTES))] }));
        let snapshot = store.snapshot();
        assert!(snapshot.documents.is_empty() && snapshot.truncated);
    }

    #[test]
    fn the_combined_answer_has_an_item_limit() {
        let mut store = store("posix", "file:///work/app");
        let items: Vec<Value> = (0..MAX_SNAPSHOT_ITEMS + 1).map(|_| finding("x")).collect();
        store.publish(&json!({ "uri": "file:///work/app/a.ts", "diagnostics": items }));
        let bounded = bound(vec![store.snapshot()]);
        assert!(bounded.truncated);
        assert_eq!(bounded.documents[0].diagnostics.len(), MAX_SNAPSHOT_ITEMS);
    }
}
