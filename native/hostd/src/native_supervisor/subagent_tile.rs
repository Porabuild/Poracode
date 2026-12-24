//! A delegated child's events, as the parent thread shows them: one tool row
//! for the run, with the child's own items nested under it and its requests
//! answerable from the parent.

use std::collections::BTreeSet;

use poracode_supervisor::SubagentRunStatus;
use serde_json::{Value, json};

/// Item kinds whose payload carries a status that must be closed.
const STATUS_ITEMS: &[&str] = &[
    "command_execution",
    "file_change",
    "tool_call",
    "mcp_tool_call",
    "dynamic_tool_call",
];

struct OpenItem {
    id: String,
    kind: String,
    payload: Value,
}

pub(super) struct RunTile {
    parent: String,
    run_id: String,
    label: String,
    provider: String,
    resumed: bool,
    /// A crew run's role label and task title.
    role: Option<(String, String)>,
    steps: u32,
    open: Vec<OpenItem>,
    requests: BTreeSet<String>,
}

impl RunTile {
    pub(super) fn new(parent: &str, run_id: &str, label: &str, provider: &str) -> Self {
        Self {
            parent: parent.to_owned(),
            run_id: run_id.to_owned(),
            label: label.to_owned(),
            provider: provider.to_owned(),
            resumed: false,
            role: None,
            steps: 0,
            open: Vec::new(),
            requests: BTreeSet::new(),
        }
    }

    /// This run continues an earlier one's session.
    pub(super) fn resumed(mut self, resumed: bool) -> Self {
        self.resumed = resumed;
        self
    }

    /// The run fills a crew role.
    pub(super) fn role(mut self, role: Option<(String, String)>) -> Self {
        self.role = role;
        self
    }

    /// The run moved to another agent.
    pub(super) fn moved_to(&mut self, provider: &str) {
        self.provider = provider.to_owned();
    }

    fn item_id(&self) -> String {
        format!("sub:{}", self.run_id)
    }

    fn payload(&self, status: SubagentRunStatus) -> Value {
        let mut payload = json!({
            "name": self.label,
            "status": match status {
                SubagentRunStatus::Running => "running",
                SubagentRunStatus::Completed => "success",
                _ => "error",
            },
            "isCrossagent": true,
            "crossagentStatus": status.as_str(),
            "crossagentProvider": self.provider,
        });
        if self.resumed {
            payload["isSubAgentResume"] = json!(true);
        }
        if let Some((label, title)) = &self.role {
            payload["subAgentType"] = json!(label);
            payload["title"] = json!(title);
        }
        if self.steps > 0 {
            payload["progress"] = json!({"stepCount": self.steps});
        }
        payload
    }

    pub(super) fn started(&self) -> Value {
        json!({
            "type": "item.started",
            "threadId": self.parent,
            "itemId": self.item_id(),
            "itemType": "tool_call",
            "payload": self.payload(SubagentRunStatus::Running),
        })
    }

    /// The child's event rewritten for the parent thread. Events about the
    /// child's own turn and session stay with the run.
    pub(super) fn forward(&mut self, mut event: Value) -> Vec<Value> {
        let prefix = format!("{}:1:", self.run_id);
        let kind = event["type"].as_str().unwrap_or_default().to_owned();
        let prefixed = |value: &Value| value.as_str().map(|id| format!("{prefix}{id}"));
        let mut progress = None;
        match kind.as_str() {
            "item.started" | "item.updated" | "item.completed" | "content.delta" => {
                let Some(id) = prefixed(&event["itemId"]) else {
                    return Vec::new();
                };
                event["itemId"] = json!(id);
                if kind == "item.started" {
                    match prefixed(&event["parentItemId"]) {
                        Some(parent) => event["parentItemId"] = json!(parent),
                        None => {
                            event["parentItemId"] = json!(self.item_id());
                            self.steps += 1;
                            progress = Some(json!({
                                "type": "item.updated",
                                "threadId": self.parent,
                                "itemId": self.item_id(),
                                "payload": {"progress": {"stepCount": self.steps}},
                            }));
                        }
                    }
                    self.open.push(OpenItem {
                        id,
                        kind: event["itemType"].as_str().unwrap_or_default().to_owned(),
                        payload: event["payload"].clone(),
                    });
                } else if kind == "item.completed" {
                    self.open.retain(|item| item.id != id);
                } else if kind == "item.updated"
                    && let Some(item) = self.open.iter_mut().find(|item| item.id == id)
                    && let (Some(current), Some(update)) =
                        (item.payload.as_object_mut(), event["payload"].as_object())
                {
                    current.extend(update.clone());
                }
            }
            "request.opened" | "request.resolved" => {
                let Some(request) = event["requestId"].as_str() else {
                    return Vec::new();
                };
                let request = format!("{}::{request}", self.run_id);
                if kind == "request.opened" {
                    self.requests.insert(request.clone());
                } else {
                    self.requests.remove(&request);
                }
                event["requestId"] = json!(request);
            }
            "usage.spent" => event["helper"] = json!({"agentKind": self.provider}),
            _ => return Vec::new(),
        }
        event["threadId"] = json!(self.parent);
        std::iter::once(event).chain(progress).collect()
    }

    /// Cancel the child's requests and close the items it left open.
    pub(super) fn abandon(&mut self) -> Vec<Value> {
        let mut events: Vec<Value> = std::mem::take(&mut self.requests)
            .into_iter()
            .map(|request| {
                json!({
                    "type": "request.resolved",
                    "threadId": self.parent,
                    "requestId": request,
                    "outcome": "cancelled",
                })
            })
            .collect();
        // Newest first, so nested items close before the items holding them.
        for item in std::mem::take(&mut self.open).into_iter().rev() {
            let mut completed =
                json!({"type": "item.completed", "threadId": self.parent, "itemId": item.id});
            if STATUS_ITEMS.contains(&item.kind.as_str()) && item.payload.is_object() {
                completed["payload"] = item.payload;
                completed["payload"]["status"] = json!("error");
            }
            events.push(completed);
        }
        events
    }

    /// Close whatever the child left open, then the run's own row.
    pub(super) fn finished(&mut self, status: SubagentRunStatus, result: &str) -> Vec<Value> {
        let mut events = self.abandon();
        let mut payload = self.payload(status);
        if !result.is_empty() {
            payload["result"] = json!(result);
        }
        events.push(json!({
            "type": "item.completed",
            "threadId": self.parent,
            "itemId": self.item_id(),
            "payload": payload,
        }));
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_items_and_requests_move_under_the_parents_run_row() {
        let mut tile = RunTile::new("lead", "run", "review", "helper");
        let started = tile.started();
        assert_eq!(started["itemId"], "sub:run");
        assert_eq!(started["payload"]["crossagentProvider"], "helper");

        let events = tile.forward(json!({"type":"item.started","threadId":"child",
            "itemId":"a","itemType":"command_execution","payload":{"command":"ls"}}));
        assert_eq!(events[0]["threadId"], "lead");
        assert_eq!(events[0]["itemId"], "run:1:a");
        assert_eq!(events[0]["parentItemId"], "sub:run");
        assert_eq!(events[1]["payload"]["progress"]["stepCount"], 1);
        let nested = tile.forward(json!({"type":"item.started","threadId":"child",
            "itemId":"b","parentItemId":"a","itemType":"tool_call","payload":{}}));
        assert_eq!(nested.len(), 1);
        assert_eq!(nested[0]["parentItemId"], "run:1:a");
        let request = tile.forward(json!({"type":"request.opened","threadId":"child",
            "requestId":"r1","requestType":"command_execution_approval"}));
        assert_eq!(request[0]["requestId"], "run::r1");
        assert!(
            tile.forward(json!({"type":"turn.completed","threadId":"child"}))
                .is_empty()
        );

        let done = tile.finished(SubagentRunStatus::Cancelled, "partial");
        let ids: Vec<_> = done
            .iter()
            .map(|event| {
                event["itemId"]
                    .as_str()
                    .or_else(|| event["requestId"].as_str())
            })
            .collect();
        assert_eq!(
            ids,
            [
                Some("run::r1"),
                Some("run:1:b"),
                Some("run:1:a"),
                Some("sub:run")
            ]
        );
        assert_eq!(done[0]["outcome"], "cancelled");
        assert_eq!(done[2]["payload"]["status"], "error");
        assert_eq!(done[3]["payload"]["crossagentStatus"], "cancelled");
        assert_eq!(done[3]["payload"]["result"], "partial");
    }
}
