//! Qoder reports writes to its goal manager as edits to a file named "file".
use super::*;

enum Change {
    Set(String),
    Status(&'static str),
    View,
    Clear,
}

#[derive(Default)]
pub(super) struct Goals {
    item: Option<String>,
    objective: Option<String>,
    status: Option<&'static str>,
    pending: HashMap<String, Change>,
}

fn tool_change(payload: &Value) -> Option<Change> {
    let input = payload["rawInput"].as_object()?;
    match payload["_meta"]["qoder"]["toolName"].as_str() {
        Some("CreateGoal") => {
            let objective = input.get("objective")?.as_str()?.trim();
            return (!objective.is_empty()).then(|| Change::Set(objective.to_owned()));
        }
        Some("UpdateGoal") => {}
        // Older agents omit the tool name. Match only the synthetic edit.
        None if payload["title"] == "Edit file"
            && payload["kind"] == "edit"
            && input.len() == 1
            && payload["locations"]
                .as_array()?
                .iter()
                .any(|loc| loc["path"] == "file") => {}
        _ => return None,
    }
    Some(Change::Status(match input.get("status")?.as_str()? {
        "active" => "active",
        "paused" | "blocked" => "paused",
        "budget_limited" | "usage_limited" => "budget_limited",
        "complete" => "complete",
        _ => return None,
    }))
}

impl Goals {
    fn map_tool(
        &mut self,
        update: &SessionUpdate,
        thread: &str,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        let id = match &update.kind {
            SessionUpdateKind::ToolCall { tool_call_id } => {
                let Some(change) = tool_change(&update.payload) else {
                    return false;
                };
                self.pending.insert(tool_call_id.clone(), change);
                tool_call_id
            }
            SessionUpdateKind::ToolCallUpdate { tool_call_id }
                if self.pending.contains_key(tool_call_id) =>
            {
                tool_call_id
            }
            _ => return false,
        };
        match update.payload["status"].as_str() {
            Some("completed" | "success") => {
                if let Some(change) = self.pending.remove(id) {
                    self.emit(change, thread, sink);
                }
            }
            Some("failed" | "error" | "cancelled") => {
                self.pending.remove(id);
            }
            _ => {}
        }
        true
    }

    fn command(&mut self, prompt: &str, thread: &str, sink: &dyn ProviderEventSink) {
        let mut parts = prompt.trim().splitn(2, char::is_whitespace);
        if parts.next() != Some("/goal") {
            return;
        }
        let args = parts.next().unwrap_or_default().trim();
        let change = match args {
            "pause" => Change::Status("paused"),
            "resume" => Change::Status("active"),
            "clear" => Change::Clear,
            "" | "status" => Change::View,
            "set" => return,
            _ => {
                // 1.2 accepts a bare objective and still accepts the old set verb.
                let text = args
                    .strip_prefix("set")
                    .and_then(|s| s.strip_prefix(char::is_whitespace))
                    .unwrap_or(args)
                    .trim();
                let mut objective = text.to_owned();
                if let Some((before, after)) = text.split_once("--turns") {
                    let mut parts = after.trim_start().splitn(2, char::is_whitespace);
                    let turns = parts.next().and_then(|v| v.parse::<i64>().ok());
                    if !matches!(turns, Some(-1 | 1..)) {
                        return;
                    }
                    objective = format!("{before}{}", parts.next().unwrap_or_default())
                        .trim()
                        .to_owned();
                }
                if objective.is_empty() {
                    return;
                }
                Change::Set(objective)
            }
        };
        if self.objective.is_none() && matches!(change, Change::View | Change::Status(_)) {
            return;
        }
        self.emit(change, thread, sink);
    }

    fn emit(&mut self, change: Change, thread: &str, sink: &dyn ProviderEventSink) {
        let action = match change {
            Change::Set(objective) => {
                self.item = None;
                self.objective = Some(objective);
                self.status = Some("active");
                "set"
            }
            Change::Status(status) => {
                self.status = Some(status);
                "updated"
            }
            Change::View => "viewed",
            Change::Clear => {
                self.objective = None;
                self.status = None;
                "cleared"
            }
        };
        let mut payload = json!({"action":action});
        if let Some(status) = self.status {
            payload["status"] = json!(status);
        }
        if let Some(objective) = &self.objective {
            payload["objective"] = json!(objective);
        }
        emit_goal_item(&mut self.item, thread, sink, payload);
    }
}

impl acp_profiles::UpdateReader for Goals {
    fn read(
        &mut self,
        update: &SessionUpdate,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) -> bool {
        self.map_tool(update, &mapper.thread_id, sink)
    }

    fn prompt_completed(
        &mut self,
        prompt: &str,
        mapper: &mut CanonicalTurnMapper,
        sink: &dyn ProviderEventSink,
    ) {
        self.command(prompt, &mapper.thread_id, sink);
    }

    fn turn_ended(&mut self, _mapper: &mut CanonicalTurnMapper, _sink: &dyn ProviderEventSink) {
        self.pending.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Sink(Mutex<Vec<Value>>);
    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }

    #[test]
    fn goal_commands_reuse_the_item_until_clear() {
        let sink = Sink::default();
        let mut goals = Goals::default();
        assert!(acp_profiles::update_reader("qoder").is_some());
        assert!(acp_profiles::update_reader("acp").is_none());
        for prompt in [
            "/goal set Ship it --turns 8",
            "/goal pause",
            "/goal status",
            "/goal resume",
            "/goal clear",
            "/goal status",
            "/goals",
            "/goal --turns 0 invalid",
            "/goal New goal",
        ] {
            goals.command(prompt, "thread", &sink);
        }
        let events = lock_unpoisoned(&sink.0);
        assert_eq!(events.len(), 12);
        assert_eq!(events[0]["itemType"], "goal");
        assert_eq!(events[0]["payload"]["objective"], "Ship it");
        assert_eq!(events[0]["payload"]["timeUsedSeconds"], 0);
        assert_eq!(events[2]["payload"]["status"], "paused");
        assert_eq!(events[4]["payload"]["action"], "viewed");
        assert_eq!(events[4]["payload"]["status"], "paused");
        assert_eq!(events[6]["payload"]["status"], "active");
        assert_eq!(events[8]["payload"], json!({"action":"cleared"}));
        assert_eq!(events[8]["itemId"], events[0]["itemId"]);
        assert_ne!(events[10]["itemId"], events[0]["itemId"]);
        assert_eq!(events[10]["payload"]["objective"], "New goal");
    }

    #[test]
    fn only_successful_goal_tools_change_the_objective_or_status() {
        let sink = Sink::default();
        let mut goals = Goals::default();
        let mut update = SessionUpdate {
            session_id: "s".into(),
            kind: SessionUpdateKind::ToolCall {
                tool_call_id: "a".into(),
            },
            payload: json!({"status":"completed","_meta":{"qoder":{"toolName":"CreateGoal"}},"rawInput":{"objective":"Ship"}}),
        };
        assert!(goals.map_tool(&update, "thread", &sink));
        update.payload = json!({"status":"in_progress","title":"Edit file","kind":"edit","locations":[{"path":"file"}],"rawInput":{"status":"complete"}});
        assert!(goals.map_tool(&update, "thread", &sink));
        let mut result = SessionUpdate {
            session_id: "s".into(),
            kind: SessionUpdateKind::ToolCallUpdate {
                tool_call_id: "a".into(),
            },
            payload: json!({"status":"failed"}),
        };
        assert!(goals.map_tool(&result, "thread", &sink));
        assert_eq!(lock_unpoisoned(&sink.0).len(), 2);
        update.payload["rawInput"]["path"] = json!("real.txt");
        assert!(!goals.map_tool(&update, "thread", &sink));
        update.payload["rawInput"] = json!({"status":"blocked"});
        update.payload["_meta"] = json!({"qoder":{"toolName":"Edit"}});
        assert!(!goals.map_tool(&update, "thread", &sink));
        update.payload["_meta"]["qoder"]["toolName"] = json!("UpdateGoal");
        assert!(goals.map_tool(&update, "thread", &sink));
        result.payload = json!({"status":"completed"});
        assert!(goals.map_tool(&result, "thread", &sink));
        let events = lock_unpoisoned(&sink.0);
        assert_eq!(events.len(), 4);
        assert_eq!(events[2]["itemId"], events[0]["itemId"]);
        assert_eq!(
            events[2]["payload"],
            json!({"action":"updated","status":"paused","objective":"Ship"})
        );
    }
}
