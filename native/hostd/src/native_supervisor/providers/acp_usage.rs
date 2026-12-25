//! ACP occupancy notifications and prompt spending have independent lifetimes.

use super::{ProviderEventSink, Value, json};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum PromptUsage {
    PerCall,
    Cumulative,
    CumulativeWithContext,
}

use super::usage::count;

pub(super) fn context(thread: &str, update: &Value) -> Option<Value> {
    super::usage::context(thread, &update["used"], &update["size"])
}

// Bridges differ on whether input includes cached tokens and whether output
// includes reasoning. Publish only a split that reconciles to the billable total.
fn categories(sample: &Value, total: u64) -> Option<Value> {
    let optional =
        |key: &str, previous: &str| match sample.get(key).or_else(|| sample.get(previous)) {
            None | Some(Value::Null) => Some(0),
            Some(value) => count(value),
        };
    let input = count(&sample["inputTokens"])?;
    let output = count(&sample["outputTokens"])?;
    let read = optional("cachedReadTokens", "cacheReadTokens")?;
    let write = optional("cachedWriteTokens", "cacheWriteTokens")?;
    let thought = optional("thoughtTokens", "reasoningTokens")?;
    for uncached in [
        Some(input),
        input.checked_sub(read + write),
        (write > 0).then(|| input.checked_sub(read)).flatten(),
    ]
    .into_iter()
    .flatten()
    {
        let sum = uncached + output + read + write;
        let billed_output = if sum == total && thought <= output {
            output
        } else if thought > 0 && sum + thought == total {
            output + thought
        } else {
            continue;
        };
        return Some(
            json!({"input":uncached,"output":billed_output,"cacheRead":read,"cacheWrite":write}),
        );
    }
    None
}

pub(super) struct Prompt<'a> {
    pub(super) profile: PromptUsage,
    pub(super) session: &'a str,
    pub(super) thread: &'a str,
    pub(super) turn: &'a str,
    pub(super) model: Option<&'a str>,
    pub(super) sample_key: Option<&'a str>,
    pub(super) provider_usd: Option<fn(&Value) -> Option<f64>>,
}

impl Prompt<'_> {
    fn spent(&self, sample: &Value, fresh: bool) -> Option<Value> {
        let total = count(&sample["totalTokens"])?;
        let per_call = self.profile == PromptUsage::PerCall;
        let sample_id = if per_call {
            format!(
                "acp-prompt-v1:{}:0:{}",
                self.session,
                self.sample_key.unwrap_or(self.turn)
            )
        } else {
            format!("{}:0:{total}", self.session)
        };
        let mut usage = json!({
            "counterKind": if per_call {"per-call"} else {"cumulative"},
            "counter":total,"scopeId":self.session,"epoch":0,"sampleId":sample_id,
            "occurredAt":u64::try_from(std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()).ok()?,
        });
        if per_call {
            usage["turnId"] = json!(self.turn);
        }
        if fresh {
            usage["fresh"] = json!(true);
        }
        if let Some(tokens) = categories(sample, total) {
            usage["tokens"] = tokens;
        }
        if let Some(model) = ["model", "modelId", "model_id"]
            .iter()
            .find_map(|key| sample[*key].as_str())
            .or(self.model)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            usage["model"] = json!(model);
        }
        if let Some(amount) = sample["cost"]["amount"].as_f64().filter(|n| *n >= 0.0)
            && let Some(currency) = sample["cost"]["currency"].as_str()
            && currency.len() == 3
            && currency.bytes().all(|c| c.is_ascii_uppercase())
        {
            usage["cost"] = json!({"amount":amount,"currency":currency});
        } else if let Some(usd) = sample["costUsd"]
            .as_f64()
            .or_else(|| sample["cost_usd"].as_f64())
            .or_else(|| self.provider_usd.and_then(|read| read(sample)))
            .filter(|n| *n >= 0.0)
        {
            usage["cost"] = json!({"amount":usd,"currency":"USD"});
        }
        Some(usage)
    }

    pub(super) fn emit(&self, sample: &Value, sink: &dyn ProviderEventSink, fresh: bool) -> bool {
        if self.profile == PromptUsage::CumulativeWithContext
            && let Some(usage) = prompt_context(sample)
        {
            sink.on_runtime_event(
                json!({"type":"context.updated","threadId":self.thread,"usage":usage}),
            );
        }
        let Some(usage) = self.spent(sample, fresh) else {
            return false;
        };
        sink.on_runtime_event(json!({"type":"usage.spent","threadId":self.thread,"usage":usage}));
        true
    }
}

fn prompt_context(sample: &Value) -> Option<Value> {
    let mut breakdown = Vec::new();
    let mut sum = 0;
    for (field, id, label) in [
        ("inputTokens", "input", "Input"),
        ("outputTokens", "output", "Output"),
        ("thoughtTokens", "reasoning", "Reasoning"),
        ("cachedReadTokens", "cache-read", "Cache read"),
        ("cachedWriteTokens", "cache-write", "Cache write"),
    ] {
        if let Some(tokens) = count(&sample[field]).filter(|n| *n > 0) {
            sum += tokens;
            breakdown.push(json!({"id":id,"label":label,"tokens":tokens}));
        }
    }
    let used = count(&sample["totalTokens"]).or_else(|| (sum > 0).then_some(sum))?;
    let mut usage = json!({"usedTokens":used});
    if !breakdown.is_empty() {
        usage["breakdown"] = json!(breakdown);
    }
    Some(usage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn occupancy_is_independent_of_prompt_consumption() {
        assert!(context("t", &json!({"used":-1,"size":0})).is_none());
        assert_eq!(
            context("t", &json!({"used":0,"size":200})).unwrap_or_default()["usage"],
            json!({"usedTokens":0,"maxTokens":200})
        );
        let mut prompt = Prompt {
            profile: PromptUsage::PerCall,
            session: "s",
            thread: "t",
            turn: "one",
            model: None,
            sample_key: None,
            provider_usd: None,
        };
        assert!(prompt.spent(&Value::Null, true).is_none());
        let sample = json!({"totalTokens":15,"inputTokens":10,"outputTokens":3,"thoughtTokens":2,"cachedReadTokens":4});
        let first = prompt.spent(&sample, true).unwrap_or_default();
        assert_eq!(
            first["tokens"],
            json!({"input":6,"output":5,"cacheRead":4,"cacheWrite":0})
        );
        assert_eq!(first["sampleId"], "acp-prompt-v1:s:0:one");
        let partial = prompt_context(&json!({"inputTokens":7})).unwrap_or_default();
        assert_eq!(partial["usedTokens"], 7);
        assert_eq!(partial["breakdown"][0]["id"], "input");
        assert_eq!(
            prompt_context(&sample).unwrap_or_default()["usedTokens"],
            15
        );
        prompt.sample_key = Some("one:steer-1");
        assert_ne!(
            prompt.spent(&sample, false).unwrap_or_default()["sampleId"],
            first["sampleId"]
        );
        prompt.profile = PromptUsage::Cumulative;
        let prior = prompt.spent(&sample, false).unwrap_or_default();
        prompt.sample_key = Some("one:steer-2");
        assert_eq!(prior["sampleId"], "s:0:15");
        assert_eq!(
            prior["sampleId"],
            prompt.spent(&sample, false).unwrap_or_default()["sampleId"]
        );
    }

    #[test]
    fn old_and_new_cache_fields_reconcile_without_guessing() {
        for sample in [
            json!({"inputTokens":6,"outputTokens":4,"cachedReadTokens":2,"thoughtTokens":1}),
            json!({"inputTokens":6,"outputTokens":4,"cacheReadTokens":2,"reasoningTokens":1}),
        ] {
            assert_eq!(
                categories(&sample, 12),
                Some(json!({"input":6,"output":4,"cacheRead":2,"cacheWrite":0}))
            );
            assert!(categories(&sample, 1).is_none());
        }
        // Input inclusive of cachedReadTokens only (excluding cachedWriteTokens).
        assert_eq!(
            categories(
                &json!({"inputTokens":10,"outputTokens":5,"cachedReadTokens":4,"cachedWriteTokens":3}),
                18
            ),
            Some(json!({"input":6,"output":5,"cacheRead":4,"cacheWrite":3}))
        );
    }
}
