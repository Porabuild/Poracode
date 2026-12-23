//! A completed OpenCode step is one model call, including calls within a tool loop.
use super::{HashMap, HashSet, Value, json, usage};

#[derive(Default)]
pub(super) struct Steps {
    models: HashMap<String, String>,
    sampled: HashSet<String>,
    fresh: bool,
}

impl Steps {
    pub(super) fn new(fresh: bool) -> Self {
        Self {
            fresh,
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
            self.models.insert(message.to_owned(), name);
        }
    }

    pub(super) fn finish(&mut self, session: &str, data: &Value) -> Option<Value> {
        let id = data["assistantMessageID"]
            .as_str()
            .filter(|id| !id.is_empty())?;
        let model = self.models.remove(id);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replays_are_free_but_identical_steps_are_distinct() {
        let mut steps = Steps::new(true);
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
    }
}
