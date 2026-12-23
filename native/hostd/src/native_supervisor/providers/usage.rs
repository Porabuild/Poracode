//! Canonical context and ledger fields shared by native provider adapters.
use super::{Value, json};

pub(super) fn count(value: &Value) -> Option<u64> {
    value.as_u64().filter(|n| *n <= 9_007_199_254_740_991)
}

pub(super) fn context(thread: &str, used: &Value, size: &Value) -> Option<Value> {
    let mut usage = json!({});
    if let Some(used) = count(used) {
        usage["usedTokens"] = json!(used);
    }
    if let Some(size) = count(size).filter(|n| *n > 0) {
        usage["maxTokens"] = json!(size);
    }
    if usage.as_object()?.is_empty() {
        return None;
    }
    Some(json!({"type":"context.updated","threadId":thread,"usage":usage}))
}

pub(super) fn add_usd(usage: &mut Value, cost: &Value) {
    if let Some(amount) = cost.as_f64().filter(|n| *n >= 0.0) {
        usage["cost"] = json!({"amount":amount,"currency":"USD"});
    }
}

pub(super) struct Cumulative {
    pub(super) session: String,
    epoch: u64,
    fresh: bool,
}

impl Cumulative {
    pub(super) fn new(session: &str, fresh: bool) -> Self {
        Self {
            session: session.to_owned(),
            epoch: 0,
            fresh,
        }
    }

    pub(super) fn switch(&mut self, session: &str) {
        if self.session != session {
            self.session = session.to_owned();
            self.epoch += 1;
            self.fresh = false;
        }
    }

    pub(super) fn sample(&mut self, total: u64, model: Option<&str>) -> Value {
        let mut usage = json!({"counterKind":"cumulative","counter":total,"scopeId":self.session,
            "epoch":self.epoch,"sampleId":format!("{}:{}:{total}",self.session,self.epoch)});
        if std::mem::take(&mut self.fresh) {
            usage["fresh"] = json!(true);
        }
        if let Some(model) = model.filter(|v| !v.is_empty()) {
            usage["model"] = json!(model);
        }
        usage
    }
}
