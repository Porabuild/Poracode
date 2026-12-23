//! Qwen tasks whose end is never said in a message.
//!
//! A cancelled or paused task, and one the model does not answer, ends only in
//! the agent's own notifications: a turn boundary of its own, or the heartbeat
//! of active work after which its task list is read.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use poracode_supervisor::acp_client::Extension;
use serde_json::{Value, json};

use super::acp_profiles::{ExtensionReader, Extensions};
use super::lock_unpoisoned;
use super::qwen_acp_shape::Shape;

const TURN_END: &str = "_qwencode/end_turn";
const ACTIVE_WORK: &str = "qwen/notify/channel/active-work";
const SESSION_TASKS: &str = "qwen/status/session/tasks";
/// How long a finished task may still report in messages of its own.
const REPORT_GRACE: Duration = Duration::from_secs(10);

/// One task list asked for.
struct Asked {
    session: String,
    holds: bool,
    /// Tasks whose report the agent is about to send.
    reporting: HashSet<String>,
}

pub(super) struct Tasks {
    shape: Arc<Mutex<Shape>>,
    asked: Option<Asked>,
    /// Sessions whose list is read until their tasks are settled.
    reconciling: HashSet<String>,
    ended_since: HashMap<String, Instant>,
}

pub(super) fn extensions() -> Extensions {
    let shape = Arc::new(Mutex::new(Shape::default()));
    let reader = Tasks::new(Arc::clone(&shape));
    Extensions {
        initialize_meta: json!({
            "qwen.daemon.activeWorkHeartbeat": {
                "v": 1, "intervalMs": 5000, "categories": ["agent", "notification"],
            },
        }),
        reader: Box::new(reader),
        shape: Box::new(move |update| lock_unpoisoned(&shape).update(&mut update.payload)),
    }
}

impl Tasks {
    fn new(shape: Arc<Mutex<Shape>>) -> Self {
        Self {
            shape,
            asked: None,
            reconciling: HashSet::new(),
            ended_since: HashMap::new(),
        }
    }

    fn heartbeat(&mut self, params: &Value) -> Extension {
        let mut made = Extension::default();
        if params["v"] != 1 || self.asked.is_some() {
            return made;
        }
        let has_tasks = lock_unpoisoned(&self.shape).has_tasks();
        for entry in params["sessions"].as_array().into_iter().flatten() {
            let Some(session) = entry["sessionId"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            let (mut holds, mut reporting) = (false, HashSet::new());
            for hold in entry["holds"].as_array().into_iter().flatten() {
                let Some(id) = hold["id"].as_str().filter(|id| !id.is_empty()) else {
                    continue;
                };
                match hold["category"].as_str() {
                    Some("agent") => holds = true,
                    Some("notification") => {
                        holds = true;
                        reporting.insert(id.to_owned());
                    }
                    _ => {}
                }
            }
            if holds || has_tasks {
                self.reconciling.insert(session.to_owned());
            }
            if !holds && !self.reconciling.contains(session) {
                continue;
            }
            self.asked = Some(Asked {
                session: session.to_owned(),
                holds,
                reporting,
            });
            made.request = Some((SESSION_TASKS.to_owned(), json!({ "sessionId": session })));
            break;
        }
        made
    }

    /// Ends the rows of the tasks the agent lists as over.
    fn settle(&mut self, snapshot: &Value, asked: &Asked, now: Instant) -> Extension {
        let mut made = Extension::default();
        let mut follow = false;
        let mut shape = lock_unpoisoned(&self.shape);
        for task in snapshot["tasks"].as_array().into_iter().flatten() {
            if task["kind"] != "agent" {
                continue;
            }
            let Some(id) = task["id"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            let Some(call) = shape.task_call(id, task["toolUseId"].as_str()) else {
                self.ended_since.remove(id);
                continue;
            };
            let status = match task["status"].as_str() {
                Some("running" | "pending") => {
                    self.ended_since.remove(id);
                    follow = true;
                    continue;
                }
                // A paused task sends no report.
                Some("paused") => "completed",
                Some(status @ ("completed" | "failed" | "cancelled")) => {
                    if asked.reporting.contains(id) {
                        self.ended_since.remove(id);
                        follow = true;
                        continue;
                    }
                    let since = *self.ended_since.entry(id.to_owned()).or_insert(now);
                    if now.duration_since(since) < REPORT_GRACE {
                        follow = true;
                        continue;
                    }
                    if status == "completed" {
                        "completed"
                    } else {
                        "failed"
                    }
                }
                _ => continue,
            };
            self.ended_since.remove(id);
            shape.forget_task(id);
            let mut update = json!({
                "sessionUpdate": "tool_call_update", "toolCallId": call, "status": status,
            });
            let reason = ["error", "resumeBlockedReason"]
                .iter()
                .find_map(|key| task[*key].as_str().map(str::trim))
                .filter(|reason| !reason.is_empty());
            if let Some(reason) = reason {
                update["rawOutput"] = json!(reason);
            }
            made.updates
                .push(json!({ "sessionId": asked.session, "update": update }));
        }
        if follow {
            self.reconciling.insert(asked.session.clone());
        } else if !asked.holds {
            self.reconciling.remove(&asked.session);
        }
        made
    }
}

impl ExtensionReader for Tasks {
    fn notification(&mut self, method: &str, params: &Value) -> Extension {
        match method {
            ACTIVE_WORK => self.heartbeat(params),
            TURN_END if params["source"] == "background_notification" => {
                // The boundary of a task's messages, as an empty chunk.
                let mut made = Extension::default();
                if let Some(session) = params["sessionId"].as_str() {
                    made.updates.push(json!({
                        "sessionId": session,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": "" },
                        },
                    }));
                }
                made
            }
            _ => Extension::default(),
        }
    }

    fn response(&mut self, method: &str, outcome: Result<Value, String>) -> Extension {
        let Some(asked) = (method == SESSION_TASKS)
            .then(|| self.asked.take())
            .flatten()
        else {
            return Extension::default();
        };
        match outcome {
            Ok(snapshot)
                if snapshot["v"] == 1 && snapshot["sessionId"] == asked.session.as_str() =>
            {
                self.settle(&snapshot, &asked, Instant::now())
            }
            _ => Extension::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_that_sends_no_report_ends_after_a_grace_period() {
        let shape = Arc::new(Mutex::new(Shape::default()));
        lock_unpoisoned(&shape).update(&mut json!({
            "sessionUpdate": "tool_call_update", "toolCallId": "a", "status": "completed",
            "_meta": { "toolName": "agent" }, "rawOutput": { "status": "background" },
            "content": [{ "type": "content", "content": { "type": "text",
                "text": "task_id: t1" } }],
        }));
        let mut tasks = Tasks::new(shape);
        let asked = Asked {
            session: "s".to_owned(),
            holds: false,
            reporting: HashSet::new(),
        };
        let listed = json!({ "tasks": [
            { "kind": "agent", "id": "t1", "status": "cancelled", "error": "stopped" },
        ] });
        let start = Instant::now();
        assert!(tasks.settle(&listed, &asked, start).updates.is_empty());
        let soon = start + REPORT_GRACE / 2;
        assert!(tasks.settle(&listed, &asked, soon).updates.is_empty());
        let made = tasks.settle(&listed, &asked, start + REPORT_GRACE);
        assert_eq!(made.updates[0]["update"]["toolCallId"], "a");
        assert_eq!(made.updates[0]["update"]["status"], "failed");
        assert_eq!(made.updates[0]["update"]["rawOutput"], "stopped");
        assert!(tasks.settle(&listed, &asked, start).updates.is_empty());
    }
}
