use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) struct CodexUsage {
    scope_id: String,
    epoch: u64,
    last_counter: Option<u64>,
    fresh_pending: bool,
    model: Option<String>,
}

fn record(value: &Value) -> Option<&Value> {
    value.is_object().then_some(value)
}

fn number(value: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|key| {
        value.get(key).and_then(|n| {
            n.as_u64()
                .filter(|n| *n <= 9_007_199_254_740_991)
                .or_else(|| {
                    n.as_f64()
                        .filter(|n| n.is_finite() && *n >= 0.0 && *n <= 9_007_199_254_740_991.0)
                        .map(|n| n as u64)
                })
        })
    })
}

fn total(value: &Value) -> Option<u64> {
    number(value, &["totalTokens", "total_tokens"])
}

fn cumulative(params: &Value) -> Option<&Value> {
    let current = record(&params["tokenUsage"]);
    if let Some(value) = current.and_then(|v| record(&v["total"]))
        && total(value).is_some()
    {
        return Some(value);
    }
    let legacy = record(&params["token_usage"]).or(current);
    let value = legacy.and_then(|v| {
        ["total", "totalTokenUsage", "total_token_usage"]
            .iter()
            .find_map(|key| record(&v[key]))
    });
    if value.is_some_and(|v| total(v).is_some()) {
        return value;
    }
    let info = record(&params["info"])?;
    record(&info["total_token_usage"]).or_else(|| record(&info["totalTokenUsage"]))
}

fn context(params: &Value, thread_id: &str) -> Option<Value> {
    let current = record(&params["tokenUsage"]);
    let (usage, max) = if let Some(last) = current.and_then(|v| record(&v["last"])) {
        (
            last,
            current.and_then(|v| number(v, &["modelContextWindow"])),
        )
    } else if let Some(legacy) = record(&params["token_usage"]).or(current) {
        let usage = [
            "last",
            "lastTokenUsage",
            "last_token_usage",
            "total",
            "totalTokenUsage",
            "total_token_usage",
        ]
        .iter()
        .find_map(|key| record(&legacy[key]))?;
        (
            usage,
            number(legacy, &["modelContextWindow", "model_context_window"]),
        )
    } else {
        let info = record(&params["info"])?;
        let usage = [
            "last_token_usage",
            "lastTokenUsage",
            "total_token_usage",
            "totalTokenUsage",
        ]
        .iter()
        .find_map(|key| record(&info[key]))?;
        (
            usage,
            number(info, &["model_context_window", "modelContextWindow"]),
        )
    };
    let mut usage_json = json!({});
    let breakdown: Vec<_> = [
        (
            "input",
            "Input",
            number(usage, &["inputTokens", "input_tokens"]),
        ),
        (
            "output",
            "Output",
            number(usage, &["outputTokens", "output_tokens"]),
        ),
        (
            "reasoning",
            "Reasoning",
            number(
                usage,
                &[
                    "thoughtTokens",
                    "reasoningTokens",
                    "reasoningOutputTokens",
                    "reasoning_output_tokens",
                    "reasoning_tokens",
                ],
            ),
        ),
        (
            "cache-read",
            "Cache read",
            number(
                usage,
                &[
                    "cachedInputTokens",
                    "cachedReadTokens",
                    "cacheReadTokens",
                    "cached_input_tokens",
                    "cache_read_tokens",
                ],
            ),
        ),
        (
            "cache-write",
            "Cache write",
            number(
                usage,
                &[
                    "cachedWriteTokens",
                    "cacheWriteTokens",
                    "cache_write_tokens",
                ],
            ),
        ),
    ]
    .into_iter()
    .filter_map(|(id, label, tokens)| {
        let tokens = tokens.filter(|n| *n > 0)?;
        Some(json!({"id": id, "label": label, "tokens": tokens}))
    })
    .collect();
    let used = number(usage, &["totalTokens", "total_tokens", "used"]).or_else(|| {
        (!breakdown.is_empty()).then(|| {
            breakdown
                .iter()
                .filter_map(|entry| entry["tokens"].as_u64())
                .sum::<u64>()
        })
    });
    if let Some(used) = used {
        usage_json["usedTokens"] = json!(used);
    }
    if let Some(max) = max
        .or_else(|| {
            number(
                usage,
                &[
                    "modelContextWindow",
                    "model_context_window",
                    "maxTokens",
                    "max_tokens",
                    "size",
                ],
            )
        })
        .filter(|n| *n > 0)
    {
        usage_json["maxTokens"] = json!(max);
    }
    if !breakdown.is_empty() {
        usage_json["breakdown"] = json!(breakdown);
    }
    if usage_json.as_object()?.is_empty() {
        return None;
    }
    Some(json!({"type": "context.updated", "threadId": thread_id, "usage": usage_json}))
}

impl CodexUsage {
    pub(super) fn new(scope_id: &str, fresh: bool) -> Self {
        Self {
            scope_id: scope_id.to_owned(),
            epoch: 0,
            last_counter: None,
            fresh_pending: fresh,
            model: None,
        }
    }

    /// A forked thread carries inherited totals: its first sample is a baseline.
    pub(super) fn replace_scope(&mut self, scope_id: &str) {
        let model = self.model.take();
        *self = Self {
            model,
            ..Self::new(scope_id, false)
        };
    }

    pub(super) fn model(&self) -> Option<&str> {
        self.model.as_deref()
    }

    pub(super) fn set_model(&mut self, model: Option<&str>) {
        if let Some(model) = model.map(str::trim).filter(|s| !s.is_empty()) {
            self.model = Some(model.to_owned());
        }
    }

    pub(super) fn update_model(&mut self, params: &Value) {
        self.set_model(params["threadSettings"]["model"].as_str());
    }

    pub(super) fn clear_model(&mut self) {
        self.model = None;
    }

    pub(super) fn events(&mut self, thread_id: &str, params: &Value) -> Vec<Value> {
        let mut events = Vec::new();
        if let Some(event) = context(params, thread_id) {
            events.push(event);
        }
        let Some(native) = cumulative(params) else {
            return events;
        };
        let Some(counter) = total(native) else {
            return events;
        };
        if self.last_counter.is_some_and(|last| counter < last) {
            self.epoch += 1;
            self.fresh_pending = false;
        }
        self.last_counter = Some(counter);
        let mut usage = json!({
            "counterKind": "cumulative",
            "counter": counter,
            "scopeId": self.scope_id,
            "epoch": self.epoch,
            "sampleId": format!("{}:{}:{}", self.scope_id, self.epoch, counter),
            "occurredAt": u64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)
                .unwrap_or_default().as_millis()).unwrap_or(u64::MAX),
        });
        if self.fresh_pending {
            usage["fresh"] = json!(true);
            self.fresh_pending = false;
        }
        if let Some(model) = &self.model {
            usage["model"] = json!(model);
        }
        let cached_field = native
            .get("cachedInputTokens")
            .filter(|value| !value.is_null())
            .or_else(|| {
                native
                    .get("cached_input_tokens")
                    .filter(|value| !value.is_null())
            });
        let cached = match cached_field {
            None => Some(0),
            Some(_) => number(native, &["cachedInputTokens", "cached_input_tokens"]),
        };
        if let (Some(input), Some(output), Some(cached)) = (
            number(native, &["inputTokens", "input_tokens"]),
            number(native, &["outputTokens", "output_tokens"]),
            cached,
        ) && cached <= input
        {
            usage["tokens"] = json!({
                "input": input - cached, "output": output, "cacheRead": cached, "cacheWrite": 0,
            });
        }
        events.push(json!({"type": "usage.spent", "threadId": thread_id, "usage": usage}));
        events
    }
}

#[cfg(test)]
mod tests {
    use super::CodexUsage;
    use serde_json::json;

    #[test]
    fn context_uses_last_and_spend_uses_cumulative_total() {
        let mut usage = CodexUsage::new("provider", true);
        usage.update_model(&json!({"threadSettings":{"model":"model-a"}}));
        let events = usage.events("host", &json!({
            "tokenUsage": {
                "modelContextWindow": 1000,
                "last": {"totalTokens": 20, "inputTokens": 12, "outputTokens": 8},
                "total": {"totalTokens": 100, "inputTokens": 70, "outputTokens": 30, "cachedInputTokens": 25}
            }
        }));
        assert_eq!(
            events[0],
            json!({
                "type":"context.updated", "threadId":"host",
                "usage": {"usedTokens":20, "maxTokens":1000, "breakdown":[
                    {"id":"input","label":"Input","tokens":12},
                    {"id":"output","label":"Output","tokens":8}
                ]}
            })
        );
        let spent = &events[1]["usage"];
        assert_eq!(spent["counter"], 100);
        assert_eq!(spent["scopeId"], "provider");
        assert_eq!(spent["epoch"], 0);
        assert_eq!(spent["fresh"], true);
        assert_eq!(spent["model"], "model-a");
        assert_eq!(spent["sampleId"], "provider:0:100");
        assert!(spent["occurredAt"].as_u64().is_some());
        assert_eq!(
            spent["tokens"],
            json!({"input":45,"output":30,"cacheRead":25,"cacheWrite":0})
        );
    }

    #[test]
    fn resumed_samples_replay_and_reset_without_fresh_spend() {
        let mut usage = CodexUsage::new("provider", false);
        let sample = |usage: &mut CodexUsage, counter| {
            usage
                .events(
                    "host",
                    &json!({"token_usage":{"total":{"total_tokens":counter}}}),
                )
                .pop()
                .unwrap_or_default()["usage"]
                .clone()
        };
        let first = sample(&mut usage, 100);
        assert!(first.get("fresh").is_none());
        assert_eq!(first["sampleId"], "provider:0:100");
        assert_eq!(sample(&mut usage, 100)["sampleId"], first["sampleId"]);
        assert_eq!(sample(&mut usage, 3)["sampleId"], "provider:1:3");
        assert_eq!(sample(&mut usage, 4)["sampleId"], "provider:1:4");
    }

    #[test]
    fn malformed_totals_do_not_consume_fresh_and_rerouting_clears_model() {
        let mut usage = CodexUsage::new("provider", true);
        usage.update_model(&json!({"threadSettings":{"model":"model-a"}}));
        assert!(
            usage
                .events("host", &json!({"tokenUsage":{"last":{"totalTokens":2}}}))
                .iter()
                .all(|event| event["type"] != "usage.spent")
        );
        usage.clear_model();
        let events = usage.events("host", &json!({
            "info":{"last_token_usage":{"input_tokens":2,"output_tokens":0},
            "model_context_window":20,
            "total_token_usage":{"total_tokens":5,"input_tokens":2,"output_tokens":3,"cached_input_tokens":4}}
        }));
        assert_eq!(events[0]["usage"]["usedTokens"], 2);
        assert_eq!(events[0]["usage"]["maxTokens"], 20);
        assert_eq!(events[1]["usage"]["fresh"], true);
        assert!(events[1]["usage"].get("model").is_none());
        assert!(events[1]["usage"].get("tokens").is_none());
    }

    #[test]
    fn seeded_model_and_absent_cached_tokens_emit_priced_categories() {
        let mut usage = CodexUsage::new("provider", true);
        usage.set_model(Some("gpt-6.2-sol"));
        let events = usage.events(
            "host",
            &json!({
                "tokenUsage": {
                    "total": {"totalTokens": 100, "inputTokens": 70, "outputTokens": 30}
                }
            }),
        );
        let spent = &events
            .iter()
            .find(|event| event["type"] == "usage.spent")
            .unwrap_or(&serde_json::Value::Null)["usage"];
        assert_eq!(spent["model"], "gpt-6.2-sol");
        assert_eq!(
            spent["tokens"],
            json!({"input": 70, "output": 30, "cacheRead": 0, "cacheWrite": 0})
        );
    }

    #[test]
    fn null_camel_case_cached_tokens_does_not_mask_snake_case_value() {
        let mut usage = CodexUsage::new("provider", true);
        usage.set_model(Some("gpt-6.2-sol"));
        let events = usage.events(
            "host",
            &json!({
                "tokenUsage": {
                    "total": {
                        "totalTokens": 120,
                        "inputTokens": 100,
                        "outputTokens": 20,
                        "cachedInputTokens": null,
                        "cached_input_tokens": 40
                    }
                }
            }),
        );
        let spent = &events
            .iter()
            .find(|event| event["type"] == "usage.spent")
            .unwrap_or(&serde_json::Value::Null)["usage"];
        assert_eq!(
            spent["tokens"],
            json!({"input": 60, "output": 20, "cacheRead": 40, "cacheWrite": 0})
        );
    }
}
