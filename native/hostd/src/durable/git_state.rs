//! The latest git state of each project.

use super::*;

/// Bounded LRU cache of project git-state snapshots and O(1) thread git summaries.
#[derive(Default)]
pub struct GitStateCache {
    pub(super) max_projects: usize,
    pub(super) max_threads: usize,
    pub(super) projects: HashMap<String, Value>,
    pub(super) project_order: VecDeque<String>,
    pub(super) thread_summaries: HashMap<String, Value>,
    pub(super) thread_order: VecDeque<String>,
}

impl GitStateCache {
    /// Construct a bounded cache with explicit capacities.
    pub fn with_capacity(max_projects: usize, max_threads: usize) -> Self {
        Self {
            max_projects: max_projects.max(1),
            max_threads: max_threads.max(1),
            projects: HashMap::new(),
            project_order: VecDeque::new(),
            thread_summaries: HashMap::new(),
            thread_order: VecDeque::new(),
        }
    }

    /// Apply a git-state patch in O(1) amortized time, evicting the oldest entry
    /// when over capacity, and publish the patch to `EventBus`.
    pub fn apply_patch(&mut self, patch: &Value, events: &EventBus) {
        if let Some(project_key) = patch
            .get("projectKey")
            .and_then(Value::as_str)
            .or_else(|| patch.get("projectId").and_then(Value::as_str))
            .filter(|k| !k.is_empty())
        {
            self.touch_project(project_key, patch.clone());
        }
        if let Some(summaries) = patch.get("threadSummaries").and_then(Value::as_object) {
            for (thread_id, summary) in summaries {
                self.touch_thread_summary(thread_id, summary.clone());
            }
            events.publish(json!({
                "type": "git-summaries-changed",
                "kind": "git-summaries-changed",
                "summaries": summaries,
            }));
        }
        events.publish(json!({
            "type": "git-state-patch",
            "kind": "git-state-patch",
            "patch": patch,
        }));
    }

    /// Update or insert one thread's summary entry in O(1) amortized time.
    pub fn put_thread_summary(&mut self, thread_id: &str, summary: Value) {
        self.touch_thread_summary(thread_id, summary);
    }

    pub(super) fn touch_project(&mut self, key: &str, value: Value) {
        if self.projects.contains_key(key) {
            self.project_order.retain(|existing| existing != key);
        } else if self.projects.len() >= self.max_projects
            && let Some(evicted) = self.project_order.pop_front()
        {
            self.projects.remove(&evicted);
        }
        self.project_order.push_back(key.to_owned());
        self.projects.insert(key.to_owned(), value);
    }

    pub(super) fn touch_thread_summary(&mut self, thread_id: &str, value: Value) {
        if self.thread_summaries.contains_key(thread_id) {
            self.thread_order.retain(|existing| existing != thread_id);
        } else if self.thread_summaries.len() >= self.max_threads
            && let Some(evicted) = self.thread_order.pop_front()
        {
            self.thread_summaries.remove(&evicted);
        }
        self.thread_order.push_back(thread_id.to_owned());
        self.thread_summaries.insert(thread_id.to_owned(), value);
    }

    /// Current cached project snapshots.
    pub fn snapshot(&self) -> Value {
        let mut map = Map::new();
        for (key, value) in &self.projects {
            map.insert(key.clone(), value.clone());
        }
        Value::Object(map)
    }

    /// Slice cached thread git summaries for a bounded page of thread ids.
    pub fn summaries_for_threads(&self, thread_ids: &[&str]) -> Value {
        let mut map = Map::new();
        for id in thread_ids {
            if let Some(summary) = self.thread_summaries.get(*id) {
                map.insert((*id).to_owned(), summary.clone());
            }
        }
        Value::Object(map)
    }

    /// Number of cached project states.
    pub fn project_count(&self) -> usize {
        self.projects.len()
    }

    /// Number of cached thread summaries.
    pub fn thread_summary_count(&self) -> usize {
        self.thread_summaries.len()
    }
}
