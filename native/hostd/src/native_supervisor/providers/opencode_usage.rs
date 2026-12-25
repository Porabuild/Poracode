//! A completed OpenCode step is one model call, including calls within a tool loop.
use super::{Arc, HashMap, HashSet, Mutex, Value, json, lock_unpoisoned, usage};

#[derive(Default)]
pub(super) struct Steps {
    models: HashMap<String, String>,
    fallback_model: Arc<Mutex<Option<String>>>,
    sampled: HashSet<String>,
    fresh: bool,
}

impl Steps {
    pub(super) fn with_fallback_model(
        fresh: bool,
        fallback_model: Arc<Mutex<Option<String>>>,
    ) -> Self {
        Self {
            fresh,
            fallback_model,
            ..Self::default()
        }
    }

    pub(super) fn begin_execution(&mut self) {
        self.models.clear();
        self.sampled.clear();
    }

    pub(super) fn start(&mut self, data: &Value) {
        let model = &data["model"];
        if let Some(message) = data["assistantMessageID"].as_str()
            && let Some(id) = model["id"].as_str().filter(|id| !id.is_empty())
        {
            let name = match model["providerID"].as_str().filter(|s| !s.is_empty()) {
                Some(provider) => format!("{provider}/{id}"),
                None => id.to_owned(),
            };
            *lock_unpoisoned(&self.fallback_model) = Some(name.clone());
            self.models.insert(message.to_owned(), name);
        }
    }

    pub(super) fn finish(&mut self, session: &str, data: &Value) -> Option<Value> {
        let id = data["assistantMessageID"]
            .as_str()
            .filter(|id| !id.is_empty())?;
        let model = self
            .models
            .remove(id)
            .or_else(|| lock_unpoisoned(&self.fallback_model).clone());
        let tokens = &data["tokens"];
        let counts = [
            &tokens["input"],
            &tokens["output"],
            &tokens["reasoning"],
            &tokens["cache"]["read"],
            &tokens["cache"]["write"],
        ]
        .map(usage::count);
        if counts.iter().all(Option::is_none) || !self.sampled.insert(id.to_owned()) {
            return None;
        }
        let total: u64 = counts.iter().flatten().sum();
        let mut sample = json!({"counterKind":"per-call","scopeId":session,"epoch":0,
            "counter":total,"sampleId":id});
        if let [
            Some(input),
            Some(output),
            Some(reasoning),
            Some(read),
            Some(write),
        ] = counts
        {
            sample["tokens"] = json!({"input":input,"output":output+reasoning,"cacheRead":read,"cacheWrite":write});
        }
        if std::mem::take(&mut self.fresh) {
            sample["fresh"] = json!(true);
        }
        if let Some(model) = model {
            sample["model"] = json!(model);
        }
        usage::add_usd(&mut sample, &data["cost"]);
        Some(sample)
    }
}

pub(super) fn update_fallback_model(slot: &Arc<Mutex<Option<String>>>, model: Option<&str>) {
    if let Some(model) = model.map(str::trim).filter(|s| !s.is_empty()) {
        *lock_unpoisoned(slot) = Some(model.to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replays_are_free_but_identical_steps_are_distinct() {
        let mut steps = Steps::with_fallback_model(true, Arc::default());
        steps.start(&json!({"assistantMessageID":"a","model":{"id":"m","providerID":"p"}}));
        let end = |id| {
            json!({"assistantMessageID":id,"cost":0.1,"tokens":{
            "input":5,"output":2,"reasoning":3,"cache":{"read":4,"write":1}}})
        };
        let first = steps.finish("s", &end("a")).unwrap_or_default();
        assert_eq!(first["counter"], 15);
        assert_eq!(first["model"], "p/m");
        assert_eq!(first["tokens"]["output"], 5);
        assert_eq!(first["fresh"], true);
        assert!(steps.finish("s", &end("a")).is_none());
        steps.start(&json!({"assistantMessageID":"unfinished","model":{"id":"m"}}));
        steps.begin_execution();
        assert!(steps.models.is_empty());
        assert!(steps.sampled.is_empty());
        let next = steps.finish("s", &end("b")).unwrap_or_default();
        assert_eq!(next["counter"], 15);
        assert!(next["fresh"].is_null());
        assert_eq!(next["model"], "m");
    }

    #[test]
    fn shared_fallback_model_tracks_mid_session_model_switches() {
        let shared = Arc::new(Mutex::new(None));
        update_fallback_model(&shared, Some("anthropic/claude-opus-5-6"));
        let mut steps = Steps::with_fallback_model(false, Arc::clone(&shared));
        update_fallback_model(&shared, Some("openai/gpt-6.2-sol"));
        let end = json!({"assistantMessageID":"b","cost":0.1,"tokens":{
            "input":5,"output":2,"reasoning":0,"cache":{"read":0,"write":0}}});
        let sample = steps.finish("s", &end).unwrap_or_default();
        assert_eq!(sample["model"], "openai/gpt-6.2-sol");
    }
}
