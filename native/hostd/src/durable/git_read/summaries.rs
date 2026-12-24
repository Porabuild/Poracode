//! The compact git and pull request state of every thread, which clients show
//! in their lists. Broadcast whole: clients replace what they hold.

use serde_json::Map;

use crate::events::{GitModel, git_key};

use super::*;

struct ThreadRow {
    id: String,
    project: String,
    path: Option<String>,
}

#[derive(Default)]
pub(super) struct Summaries {
    /// Read again only after a thread change; the model changes far more often.
    threads: Option<Vec<ThreadRow>>,
    published: Map<String, Value>,
}

impl DurableServices {
    pub(super) fn publish_due_git_summaries(&self, now: u64) {
        let threads_changed = {
            let mut state = lock_unpoisoned(&self.git_read.state);
            if state.summaries_due.is_none_or(|due| due > now) {
                return;
            }
            state.summaries_due = None;
            std::mem::take(&mut state.threads_changed)
        };
        let host = self.git_host_id();
        let mut summaries = lock_unpoisoned(&self.git_read.summaries);
        if threads_changed {
            summaries.threads = None;
        }
        if summaries.threads.is_none() {
            summaries.threads = self.read_summary_threads();
        }
        let Some(threads) = &summaries.threads else {
            return;
        };
        let projected = self.events.read_git(|model| {
            threads
                .iter()
                .filter_map(|thread| Some((thread.id.clone(), summary(model, host, thread)?)))
                .collect()
        });
        let ids = threads.iter().map(|thread| thread.id.as_str()).collect();
        let merged = self.events.merge_git_summaries(projected, &ids);
        if merged != summaries.published {
            summaries.published = merged.clone();
            self.events
                .publish(json!({ "type": "remote-git-summaries", "summaries": merged }));
        }
    }

    fn read_summary_threads(&self) -> Option<Vec<ThreadRow>> {
        let threads = match self.db.threads(None) {
            Ok(threads) => threads,
            Err(error) => {
                eprintln!("poracode-hostd: could not read threads for git summaries: {error}");
                return None;
            }
        };
        let row = |thread: &Value| {
            if thread["archived"] == true || thread["archived"] == 1 {
                return None;
            }
            Some(ThreadRow {
                id: thread["id"].as_str()?.to_owned(),
                project: thread["projectId"].as_str()?.to_owned(),
                path: thread["worktreePath"]
                    .as_str()
                    .filter(|path| !path.is_empty())
                    .map(str::to_owned),
            })
        };
        Some(threads.as_array()?.iter().filter_map(row).collect())
    }
}

/// `toRemoteThreadGitSummary` over the model. `None` until the checkout's
/// status has been read.
fn summary(model: &GitModel, host: &str, thread: &ThreadRow) -> Option<Value> {
    let path = thread.path.as_deref();
    let target = model.entry(
        "targets",
        &git_key("target", &[host, &thread.project, path.unwrap_or_default()]),
    );
    let status = target
        .map(|target| &target["status"])
        .filter(|status| status.is_object())
        .or_else(|| {
            path.is_none().then_some(())?;
            let key = git_key("project", &[host, &thread.project]);
            Some(&model.entry("projects", &key)?["status"]).filter(|status| status.is_object())
        })?;
    // A target's own link wins, including "no pull request"; the branch's is
    // used only while the target has none yet.
    let key = match target.and_then(|target| target.get("pullRequestKey")) {
        Some(linked) => linked.as_str(),
        None => status["branch"]
            .as_str()
            .filter(|branch| !branch.is_empty())
            .and_then(|branch| {
                let alias = git_key("pr-branch", &[host, &thread.project, branch]);
                model.entry("pullRequestKeyByBranch", &alias)?.as_str()
            }),
    };
    let pr = key
        .and_then(|key| model.entry("pullRequests", key))
        .map(|state| &state["data"]);

    let count = |field: &str| status[field].as_u64().unwrap_or_default();
    let mut summary = json!({
        "isRepo": status["isRepo"] == true,
        "branch": status["branch"].as_str().unwrap_or_default(),
        "totalInsertions": count("totalInsertions"),
        "totalDeletions": count("totalDeletions"),
        "ahead": count("ahead"),
        "behind": count("behind"),
        "pr": Value::Null,
    });
    if let Some(pr) = pr {
        let fields = [
            "number",
            "state",
            "title",
            "url",
            "isDraft",
            "checksStatus",
            "isInMergeQueue",
            "mergeQueue",
        ];
        summary["pr"] = fields
            .into_iter()
            .filter(|field| !pr[*field].is_null())
            .map(|field| (field.to_owned(), pr[field].clone()))
            .collect::<Map<_, _>>()
            .into();
    }
    let problem = &status["remoteFetchProblem"];
    if problem.is_object() {
        summary["remoteFetchProblem"] = json!({ "remote": problem["remote"],
            "message": problem["message"], "failedAt": problem["failedAt"] });
    }
    Some(summary)
}
