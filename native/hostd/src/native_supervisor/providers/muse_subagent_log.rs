//! Muse 1.4.6 records a child's session in the parent's log but sends no
//! `subagent` item for it. Only those control records are read; the child's
//! transcript still comes from Muse.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

use super::muse_subagents::{ChildStatus, MAX_CHILDREN};
use super::*;

/// What one read of the log takes at most.
const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Default)]
pub(super) struct FoundChild {
    pub(super) session: Option<String>,
    pub(super) status: Option<ChildStatus>,
    pub(super) result: Option<String>,
}

#[derive(Default)]
pub(super) struct LogDiscovery {
    path: Option<PathBuf>,
    offset: u64,
    children: BTreeMap<String, FoundChild>,
}

impl LogDiscovery {
    /// `path` as this host opens it.
    pub(super) fn new(path: Option<PathBuf>) -> Self {
        Self {
            path,
            ..Self::default()
        }
    }

    pub(super) fn children(&self) -> impl Iterator<Item = (&String, &FoundChild)> {
        self.children.iter()
    }

    /// Takes what was appended since the last read. A log that cannot be read
    /// is tried again next time.
    pub(super) fn read(&mut self) {
        let Some(path) = &self.path else { return };
        let Ok(mut file) = File::open(path) else {
            return;
        };
        let Ok(length) = file.metadata().map(|metadata| metadata.len()) else {
            return;
        };
        if length < self.offset {
            self.offset = 0;
        }
        while self.offset < length {
            if file.seek(SeekFrom::Start(self.offset)).is_err() {
                return;
            }
            let mut chunk = Vec::new();
            if (&mut file)
                .take(MAX_READ_BYTES)
                .read_to_end(&mut chunk)
                .is_err()
            {
                return;
            }
            // A partial last line waits for the rest of it.
            let end = match chunk.iter().rposition(|byte| *byte == b'\n') {
                Some(newline) => newline + 1,
                // One line longer than a whole read carries no control record.
                None if chunk.len() as u64 == MAX_READ_BYTES => chunk.len(),
                None => return,
            };
            self.ingest(&String::from_utf8_lossy(&chunk[..end]));
            self.offset += end as u64;
        }
    }

    fn ingest(&mut self, text: &str) {
        for line in text.lines() {
            if !line.contains("\"subagent.control.") {
                continue;
            }
            let Ok(frame) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let record = &frame["payload"]["record"];
            let Some(id) = record["subagent_id"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            if !self.children.contains_key(id) && self.children.len() >= MAX_CHILDREN {
                continue;
            }
            let child = self.children.entry(id.to_owned()).or_default();
            match frame["payload_type"].as_str() {
                Some("subagent.control.child_session_bound") => {
                    let session = record["child_session_id"].as_str();
                    if let Some(session) = session.filter(|session| !session.is_empty())
                        && child.session.as_deref() != Some(session)
                    {
                        child.session = Some(session.to_owned());
                        child.status = Some(ChildStatus::InProgress);
                        child.result = None;
                    }
                }
                Some("subagent.control.status_updated")
                    if record["control_status"] == "running" =>
                {
                    child.status = Some(ChildStatus::InProgress);
                    child.result = None;
                }
                Some("subagent.control.result_ready") => {
                    child.status = Some(ChildStatus::of_error(record["error_kind"].as_str()));
                    if let Some(summary) =
                        record["summary"].as_str().filter(|text| !text.is_empty())
                    {
                        child.result = Some(summary.to_owned());
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn record(kind: &str, fields: Value) -> String {
        format!(
            "{}\n",
            json!({"payload_type":format!("subagent.control.{kind}"), "payload":{"record":fields}})
        )
    }

    #[test]
    fn keeps_a_partial_line_and_follows_a_child_to_its_next_attempt() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("session.jsonl");
        let bound = record(
            "child_session_bound",
            json!({"subagent_id":"a1","child_session_id":"c1"}),
        );
        let ready = record(
            "result_ready",
            json!({"subagent_id":"a1","summary":"Failed","error_kind":"failed"}),
        );
        let ignored = record("unknown", json!({"subagent_id":"other"}));
        let whole = format!("{ignored}{{broken}}\n{bound}");
        std::fs::write(&path, &whole[..whole.len() - 5]).expect("log");
        let mut log = LogDiscovery::new(Some(path.clone()));
        log.read();
        assert!(!log.children.contains_key("a1"));

        std::fs::write(&path, &whole).expect("log");
        log.read();
        let child = &log.children["a1"];
        assert_eq!(child.session.as_deref(), Some("c1"));
        assert_eq!(child.status, Some(ChildStatus::InProgress));

        std::fs::write(&path, format!("{whole}{ready}")).expect("log");
        log.read();
        assert_eq!(log.children["a1"].status, Some(ChildStatus::Failed));
        assert_eq!(log.children["a1"].result.as_deref(), Some("Failed"));

        let again = record(
            "child_session_bound",
            json!({"subagent_id":"a1","child_session_id":"c2"}),
        );
        std::fs::write(&path, format!("{whole}{ready}{again}")).expect("log");
        log.read();
        assert_eq!(log.children["a1"].session.as_deref(), Some("c2"));
        assert_eq!(log.children["a1"].result, None);
    }
}
