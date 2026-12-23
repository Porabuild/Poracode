//! Pi extension status rows and durable goal entries.
use super::*;

#[derive(Default)]
pub(super) struct Extensions {
    statuses: HashMap<String, String>,
    goal_item: Option<String>,
    goal: Value,
    created: Option<f64>,
    source: Option<String>,
}

fn status(value: &Value) -> Option<&'static str> {
    Some(match value.as_str()? {
        "active" => "active",
        "paused" | "blocked" => "paused",
        "budgetLimited" | "usage_limited" | "budget_limited" => "budget_limited",
        "complete" => "complete",
        _ => return None,
    })
}

fn epoch(value: &Value) -> Option<f64> {
    let n = value.as_f64().filter(|n| *n >= 0.0)?;
    Some(if n > 1e12 { n / 1000.0 } else { n })
}

fn usage(payload: &mut Value, data: &Value, time_key: &str) {
    if let Some(tokens) = data["tokensUsed"].as_u64() {
        payload["tokensUsed"] = json!(tokens);
    }
    if let Some(time) = data[time_key].as_f64().filter(|v| *v >= 0.0) {
        payload["timeUsedSeconds"] = json!(time);
    }
}

impl Extensions {
    pub(super) fn status(&mut self, raw: &Value, thread: &str, sink: &dyn ProviderEventSink) {
        let key = raw["statusKey"].as_str().unwrap_or_default().trim();
        let text = raw["statusText"].as_str().unwrap_or_default().trim();
        // Goal extensions also send a durable entry.
        if key.is_empty() || key == "goal" || text.is_empty() {
            return;
        }
        let item = self.statuses.get(key);
        let payload =
            json!({"name":key,"title":key,"kind":"other","result":text,"status":"success"});
        if let Some(item) = item {
            sink.on_runtime_event(
                json!({"type":"item.updated","threadId":thread,"itemId":item,"payload":payload}),
            );
        } else {
            let item = format!("plugin-status-{}", Uuid::new_v4());
            sink.on_runtime_event(json!({"type":"item.started","threadId":thread,"itemId":item,"itemType":"dynamic_tool_call","payload":payload}));
            sink.on_runtime_event(json!({"type":"item.completed","threadId":thread,"itemId":item}));
            self.statuses.insert(key.to_owned(), item);
        }
    }

    pub(super) fn entry(&mut self, entry: &Value, thread: &str, sink: &dyn ProviderEventSink) {
        if entry["type"] != "custom" {
            return;
        }
        let Some(name) = entry["customType"].as_str() else {
            return;
        };
        let data = &entry["data"];
        let goal = &data["goal"];
        let codex = name == "pi-codex-goal";
        match (name, data["kind"].as_str()) {
            ("goal-state", _) if data.get("goal").is_some_and(Value::is_null) => {
                self.clear(thread, sink)
            }
            ("pi-codex-goal", Some("clear")) => self.clear(thread, sink),
            ("pi-codex-goal", Some("usage")) if self.source.as_deref() == Some(name) => {
                if let Some(state) = status(&data["status"]) {
                    self.goal["status"] = json!(state);
                }
                usage(&mut self.goal, &data["usage"], "activeSeconds");
                if let Some(time) = epoch(&data["updatedAt"]) {
                    self.goal["updatedAt"] = json!(time);
                }
                self.goal["action"] = json!("updated");
                emit_goal_item(&mut self.goal_item, thread, sink, self.goal.clone());
            }
            ("goal-state", _) | ("pi-codex-goal", Some("set")) => {
                let (text, id, start) = if codex {
                    ("objective", "goalId", "createdAt")
                } else {
                    ("text", "id", "startedAt")
                };
                let Some(objective) = goal[text].as_str().map(str::trim).filter(|s| !s.is_empty())
                else {
                    return;
                };
                let Some(state) = status(&goal["status"]) else {
                    return;
                };
                let created = epoch(&goal[start]);
                if self.source.as_deref() != Some(name)
                    || self.created.is_some() && self.created != created
                {
                    self.goal_item = None;
                }
                self.source = Some(name.to_owned());
                self.created = created;
                let action = if self.goal_item.is_none() && state == "active" {
                    "set"
                } else {
                    "updated"
                };
                let mut payload = json!({"action":action,"objective":objective,"status":state});
                if let Some(value) = goal[id].as_str() {
                    payload["providerThreadId"] = json!(value);
                }
                if let Some(value) = goal
                    .get("tokenBudget")
                    .filter(|v| v.is_u64() || (codex && v.is_null()))
                {
                    payload["tokenBudget"] = value.clone();
                }
                if let Some(time) = epoch(&goal["updatedAt"]) {
                    payload["updatedAt"] = json!(time);
                }
                if codex {
                    usage(&mut payload, &goal["usage"], "activeSeconds");
                } else {
                    usage(&mut payload, goal, "timeUsedSeconds");
                    if let Some(iteration) = goal["iteration"].as_u64() {
                        payload["iterations"] = json!(iteration);
                    }
                }
                self.goal = payload;
                emit_goal_item(&mut self.goal_item, thread, sink, self.goal.clone());
            }
            ("pi-codex-goal", _) => {}
            _ => {
                let item = format!("plugin-entry-{}", Uuid::new_v4());
                sink.on_runtime_event(json!({"type":"item.started","threadId":thread,"itemId":item,"itemType":"dynamic_tool_call",
                    "payload":{"name":name,"title":name,"kind":"other","result":data,"status":"success"}}));
                sink.on_runtime_event(
                    json!({"type":"item.completed","threadId":thread,"itemId":item}),
                );
            }
        }
    }

    fn clear(&mut self, thread: &str, sink: &dyn ProviderEventSink) {
        if self.goal_item.is_some() && self.goal["status"] != "complete" {
            emit_goal_item(
                &mut self.goal_item,
                thread,
                sink,
                json!({"action":"cleared"}),
            );
        }
        self.goal_item = None;
        self.goal = Value::Null;
        self.source = None;
        self.created = None;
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
    fn plugin_status_updates_reuse_the_row_and_skip_goal_duplicates() {
        let sink = Sink::default();
        let mut plugins = Extensions::default();
        for (key, text) in [
            ("goal", "a"),
            ("index", "scanning"),
            ("index", "done"),
            ("index", ""),
        ] {
            plugins.status(&json!({"statusKey":key,"statusText":text}), "thread", &sink);
        }
        plugins.entry(
            &json!({"type":"custom","customType":"progress","data":{"count":5}}),
            "thread",
            &sink,
        );
        let events = lock_unpoisoned(&sink.0);
        assert_eq!(events.len(), 5);
        assert_eq!(events[0]["itemId"], events[2]["itemId"]);
        assert_eq!(events[2]["payload"]["result"], "done");
        assert_eq!(events[3]["payload"]["result"]["count"], 5);
    }

    #[test]
    fn goals_keep_completion_and_clear_only_live_items() {
        let sink = Sink::default();
        let mut plugins = Extensions::default();
        for data in [
            json!({"kind":"set","goal":{"objective":"Ship","status":"active","goalId":"first","tokenBudget":null,"createdAt":1700000000000u64}}),
            json!({"kind":"usage","status":"complete","usage":{"tokensUsed":7,"activeSeconds":4},"updatedAt":1700000001000u64}),
            json!({"kind":"clear"}),
            json!({"kind":"usage","usage":{"tokensUsed":55}}),
        ] {
            plugins.entry(
                &json!({"type":"custom","customType":"pi-codex-goal","data":data}),
                "thread",
                &sink,
            );
        }
        for goal in [
            json!({"text":"Next","status":"blocked","iteration":2}),
            Value::Null,
        ] {
            plugins.entry(
                &json!({"type":"custom","customType":"goal-state","data":{"goal":goal}}),
                "thread",
                &sink,
            );
        }
        let events = lock_unpoisoned(&sink.0);
        assert_eq!(events.len(), 8);
        assert_eq!(events[0]["itemId"], events[2]["itemId"]);
        assert_eq!(events[2]["payload"]["providerThreadId"], "first");
        assert_eq!(events[2]["payload"]["status"], "complete");
        assert_eq!(events[2]["payload"]["tokensUsed"], 7);
        assert_eq!(events[2]["payload"]["updatedAt"], 1700000001.0);
        assert_ne!(events[0]["itemId"], events[4]["itemId"]);
        assert_eq!(events[4]["payload"]["status"], "paused");
        assert_eq!(events[4]["payload"]["iterations"], 2);
        assert_eq!(events[6]["payload"]["action"], "cleared");
    }
}
