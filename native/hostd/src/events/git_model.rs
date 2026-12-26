//! The git read model paired clients mirror. Every publisher of
//! `remote-git-state` goes through it, so patches carry one revision sequence
//! and the next shell snapshot agrees with them.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::sync::Mutex;

use serde_json::{Map, Value, json};

use super::EventBus;

/// The snapshot's records (`GitStateSnapshot` in `gitState.ts`) with the patch
/// list that removes from each.
const SECTIONS: [(&str, Option<&str>); 5] = [
    ("projects", Some("removeProjects")),
    ("targets", Some("removeTargets")),
    ("pullRequests", Some("removePullRequests")),
    ("pullRequestKeyByBranch", None),
    (
        "projectPullRequestLists",
        Some("removeProjectPullRequestLists"),
    ),
];

/// Pull request bodies that only reach a connection which asked for them.
pub(crate) const HEAVY_PR_FIELDS: [&str; 3] = ["diff", "files", "reviewThreads"];

/// `[kind, ...parts]` with every part length-prefixed in UTF-16 code units, as
/// the clients build their keys.
pub(crate) fn git_key(kind: &str, parts: &[&str]) -> String {
    let mut key = kind.to_owned();
    for part in parts {
        let _ = write!(key, "\0{}:{part}", part.encode_utf16().count());
    }
    key
}

#[derive(Default)]
pub(crate) struct GitModel {
    revision: u64,
    sections: [Map<String, Value>; 5],
    /// Order of status reads, and the newest one published per target.
    reads: u64,
    published: HashMap<String, u64>,
    /// Pull requests seen open and then merged, until the host acts on them.
    merged: Vec<String>,
    /// Per-thread summaries the host projects from the model.
    summaries: Map<String, Value>,
    /// Summaries the desktop window pushes for checkouts the host has not read.
    supplemental: Map<String, Value>,
}

impl GitModel {
    pub(crate) fn section(&self, name: &str) -> impl Iterator<Item = (&String, &Value)> {
        section_index(name)
            .into_iter()
            .flat_map(|index| self.sections[index].iter())
    }

    pub(crate) fn entry(&self, name: &str, key: &str) -> Option<&Value> {
        self.sections.get(section_index(name)?)?.get(key)
    }

    fn thread_summaries(&self) -> impl Iterator<Item = (&String, &Value)> {
        self.summaries.iter().chain(
            self.supplemental
                .iter()
                .filter(|(thread, _)| !self.summaries.contains_key(*thread)),
        )
    }

    fn apply(&mut self, patch: &mut Value) {
        self.revision += 1;
        patch["revision"] = json!(self.revision);
        for (index, (name, remove)) in SECTIONS.into_iter().enumerate() {
            let records = &mut self.sections[index];
            if let Some(entries) = patch[name].as_object() {
                for (key, value) in entries {
                    if name == "pullRequests"
                        && value["data"]["state"] == "merged"
                        && let Some(old) = records.get(key)
                        && old["data"]["state"] != "merged"
                        // A worktree and the project root can track different remotes.
                        && ["host", "repository"].iter().all(|field| {
                            let before = &old["data"]["source"][*field];
                            let after = &value["data"]["source"][*field];
                            before.is_null() || after.is_null() || before == after
                        })
                    {
                        self.merged.push(key.clone());
                    }
                    if value.is_null() {
                        records.remove(key);
                    } else {
                        records.insert(key.clone(), value.clone());
                    }
                }
            }
            for key in remove
                .and_then(|remove| patch[remove].as_array())
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                records.remove(key);
            }
        }
    }

    /// The whole model for a shell snapshot, without pull request bodies.
    fn snapshot(&self) -> Value {
        let mut snapshot = Map::new();
        snapshot.insert("revision".into(), json!(self.revision));
        for (index, (name, _)) in SECTIONS.into_iter().enumerate() {
            let mut records = self.sections[index].clone();
            if name == "pullRequests" {
                for state in records.values_mut().filter_map(Value::as_object_mut) {
                    for field in HEAVY_PR_FIELDS {
                        state.remove(field);
                    }
                }
            }
            snapshot.insert(name.into(), Value::Object(records));
        }
        Value::Object(snapshot)
    }

    /// A status of one checkout merged into what the model holds, since clients
    /// replace whole entries. `None` when a later read was already published.
    pub(crate) fn status_patch(
        &mut self,
        reference: &Value,
        status: &Value,
        read: u64,
        at: &str,
    ) -> Option<Value> {
        let host = reference["hostId"].as_str()?;
        let project = reference["projectId"].as_str()?;
        let path = reference["worktreePath"].as_str();
        let key = git_key("target", &[host, project, path.unwrap_or_default()]);
        if self.published.get(&key).is_some_and(|newer| *newer > read) {
            return None;
        }
        self.published.insert(key.clone(), read);

        let mut target = self.entry("targets", &key).cloned().unwrap_or(json!({}));
        let branch = |status: &Value| status["branch"].as_str().map(str::to_owned);
        if target["status"].is_object() && branch(&target["status"]) != branch(status) {
            // The pull request and source belong to the branch that was left.
            if let Some(entry) = target.as_object_mut() {
                entry.remove("sourceInfo");
                entry.remove("pullRequestKey");
            }
            let alias = branch(status).and_then(|branch| {
                let key = git_key("pr-branch", &[host, project, &branch]);
                self.entry("pullRequestKeyByBranch", &key).cloned()
            });
            if let Some(alias) = alias {
                target["pullRequestKey"] = alias;
            }
        }
        target["ref"] = reference.clone();
        target["status"] = status.clone();
        target["refreshedAt"] = json!(at);
        let mut patch = json!({ "targets": { (key): target } });
        if path.is_none() {
            let key = git_key("project", &[host, project]);
            if let Some(mut entry) = self.entry("projects", &key).cloned() {
                entry["status"] = status.clone();
                entry["refreshedAt"] = json!(at);
                patch["projects"] = json!({ (key): entry });
            }
        }
        Some(patch)
    }
}

fn section_index(name: &str) -> Option<usize> {
    SECTIONS.iter().position(|(section, _)| *section == name)
}

pub(super) type SharedGitModel = Mutex<GitModel>;

impl EventBus {
    fn git_model(&self) -> std::sync::MutexGuard<'_, GitModel> {
        self.git_model
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Change the model and publish the patch `build` returns. Both happen
    /// under the model's lock, so revisions reach clients in order.
    pub(crate) fn update_git(&self, build: impl FnOnce(&mut GitModel) -> Option<Value>) {
        let mut model = self.git_model();
        let Some(mut patch) = build(&mut model) else {
            return;
        };
        model.apply(&mut patch);
        self.publish(json!({ "type": "remote-git-state", "patch": patch }));
        drop(model);
        self.git_changed(false);
    }

    pub(crate) fn take_merged_pulls(&self) -> Vec<String> {
        std::mem::take(&mut self.git_model().merged)
    }

    /// Called after the model or the desktop's summaries change; `true` asks
    /// for them to be published without waiting.
    pub(crate) fn on_git_change(&self, hook: Box<dyn Fn(bool) + Send + Sync>) {
        let _ = self.git_change_hook.set(hook);
    }

    fn git_changed(&self, immediate: bool) {
        if let Some(hook) = self.git_change_hook.get() {
            hook(immediate);
        }
    }

    /// Replace the desktop window's summaries; `None` once no window polls.
    pub(crate) fn set_git_supplemental(&self, summaries: Option<&Value>) {
        self.git_model().supplemental = summaries
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        self.git_changed(true);
    }

    /// Store the host's projection and return what clients should hold for
    /// `threads`, the host's entries taking precedence.
    pub(crate) fn merge_git_summaries(
        &self,
        host: Map<String, Value>,
        threads: &HashSet<&str>,
    ) -> Map<String, Value> {
        let mut model = self.git_model();
        model.summaries = host;
        model
            .thread_summaries()
            .filter(|(thread, _)| threads.contains(thread.as_str()))
            .map(|(thread, summary)| (thread.clone(), summary.clone()))
            .collect()
    }

    pub(crate) fn git_summaries_for(&self, threads: &[&str]) -> Value {
        let model = self.git_model();
        let entry = |thread: &&str| {
            let summary = model
                .summaries
                .get(*thread)
                .or_else(|| model.supplemental.get(*thread))?;
            Some(((*thread).to_owned(), summary.clone()))
        };
        Value::Object(threads.iter().filter_map(entry).collect())
    }

    /// Like [`Self::git_summaries_for`], in the order the summaries are held.
    pub(crate) fn git_summaries_in_order(&self, threads: &[&str]) -> Value {
        let threads: HashSet<&str> = threads.iter().copied().collect();
        let model = self.git_model();
        Value::Object(
            model
                .thread_summaries()
                .filter(|(thread, _)| threads.contains(thread.as_str()))
                .map(|(thread, summary)| (thread.clone(), summary.clone()))
                .collect(),
        )
    }

    pub(crate) fn read_git<T>(&self, read: impl FnOnce(&GitModel) -> T) -> T {
        read(&self.git_model())
    }

    /// Call before reading a status; [`GitModel::status_patch`] takes the result.
    pub(crate) fn begin_git_read(&self) -> u64 {
        let mut model = self.git_model();
        model.reads += 1;
        model.reads
    }

    pub(crate) fn git_snapshot(&self) -> Value {
        self.git_model().snapshot()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_status_keeps_the_pull_request_until_the_branch_changes() {
        let bus = EventBus::new();
        let reference = json!({"hostId":"h","projectId":"p"});
        let key = git_key("target", &["h", "p", ""]);
        let publish = |status: Value| {
            let read = bus.begin_git_read();
            bus.update_git(|model| model.status_patch(&reference, &status, read, "now"));
        };
        publish(json!({"branch":"a","ahead":0}));
        bus.update_git(|model| {
            let mut target = model.entry("targets", &key).cloned()?;
            target["pullRequestKey"] = json!("pr");
            Some(json!({"targets": {(key.clone()): target}}))
        });
        publish(json!({"branch":"a","ahead":1}));
        let target = || bus.git_snapshot()["targets"][&key].clone();
        assert_eq!(target()["pullRequestKey"], "pr");
        assert_eq!(target()["status"]["ahead"], 1);
        publish(json!({"branch":"b","ahead":0}));
        assert!(target().get("pullRequestKey").is_none());
        assert_eq!(bus.git_snapshot()["revision"], 4);
    }

    #[test]
    fn an_older_status_read_is_not_published_over_a_newer_one() {
        let bus = EventBus::new();
        let reference = json!({"hostId":"h","projectId":"p"});
        let older = bus.begin_git_read();
        let newer = bus.begin_git_read();
        for (read, branch) in [(newer, "new"), (older, "old")] {
            bus.update_git(|model| {
                model.status_patch(&reference, &json!({"branch":branch}), read, "now")
            });
        }
        let snapshot = bus.git_snapshot();
        assert_eq!(snapshot["revision"], 1);
        assert_eq!(
            snapshot["targets"][git_key("target", &["h", "p", ""])]["status"]["branch"],
            "new"
        );
    }
}
