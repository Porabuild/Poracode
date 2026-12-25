//! What the self-contained REST adapters share: the operations each performs,
//! its API client, and the normalized payloads.

use super::*;

pub(in crate::native_supervisor) const HEAD_CHANGED: &str =
    "The pull request head changed or is unavailable. Refresh and review it before merging.";
pub(in crate::native_supervisor) const REVIEW_HEAD_CHANGED: &str = "The pull request changed after these line comments were drafted. Refresh and check them before submitting.";
pub(super) const REVIEW_PARTIAL: &str = "The review was submitted, but its comment failed. Refresh before posting the comment separately.";
pub(super) const REVIEW_DRAFT_EXISTS: &str = "You have an unfinished review on the source host. Submit or discard it there before submitting this one.";
pub(super) const REVIEW_DRAFT_PARTIAL: &str = "Some line comments were posted, but the review did not finish. Refresh before submitting again.";
pub(super) const LABEL_UNKNOWN: &str =
    "That label does not exist in this repository. Refresh the label list and try again.";
pub(super) const DIFF_UNAVAILABLE: &str =
    "The source host omitted this file's diff content. Open the review on its source host.";

pub(super) const REACTIONS: [&str; 8] = [
    "+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes",
];

/// A review to submit with line comments, all anchored on `head_sha`.
pub(super) struct ReviewDraft<'a> {
    pub(super) decision: &'a str,
    pub(super) body: &'a str,
    pub(super) head_sha: &'a str,
    pub(super) comments: &'a [Value],
}

/// Bound to one repository and one credential. The caller checks the matching
/// capability before an operation that not every host has.
pub(super) trait ReviewAdapter {
    fn list(&self, state: &str, branch: Option<&str>) -> Result<Vec<Value>, String>;
    /// The `{ pr, details }` reply.
    fn details(&self, number: u64) -> Result<Value, String>;
    fn files(&self, number: u64) -> Result<Vec<Value>, String>;
    fn diff(&self, number: u64) -> Result<String, String>;
    fn checks(&self, number: u64) -> Result<Vec<Value>, String>;
    fn threads(&self, number: u64) -> Result<Vec<Value>, String>;
    fn create(
        &self,
        branch: &str,
        base_branch: &str,
        title: &str,
        body: &str,
        draft: bool,
    ) -> Result<Value, String>;
    fn edit(
        &self,
        number: u64,
        title: Option<&str>,
        body: Option<&str>,
        base_branch: Option<&str>,
    ) -> Result<(), String>;
    fn comment(&self, number: u64, body: &str) -> Result<Value, String>;
    /// `expected_body` is what the editor started from.
    fn edit_comment(
        &self,
        number: u64,
        comment_id: &str,
        body: &str,
        expected_body: &str,
    ) -> Result<(), String>;
    fn review(&self, number: u64, decision: &str, body: &str) -> Result<(), String>;
    fn merge(&self, number: u64, method: &str, expected_head: Option<&str>) -> Result<(), String>;
    /// `state` is `closed`, `open`, `ready` or `draft`.
    fn set_state(&self, number: u64, state: &str) -> Result<(), String>;
    fn update_branch(&self, number: u64, rebase: bool) -> Result<(), String>;
    fn label_candidates(&self) -> Result<Value, String>;
    fn set_labels(&self, number: u64, add: &[String], remove: &[String]) -> Result<(), String>;
    fn reviewer_candidates(&self, number: u64, query: Option<&str>) -> Result<Value, String>;
    fn request_reviewers(&self, number: u64, add: &[Value], remove: &[Value])
    -> Result<(), String>;
    fn commit_diff(&self, number: u64, commit: &str) -> Result<String, String>;
    /// Without a `subject` comment id the reaction is on the description.
    fn react(
        &self,
        number: u64,
        subject: Option<&str>,
        content: &str,
        reacted: bool,
    ) -> Result<(), String>;
    fn submit_draft(&self, number: u64, draft: &ReviewDraft) -> Result<(), String>;
}

/// The API of one repository's host; paths are relative to its root.
#[derive(Clone, Copy)]
pub(super) struct Api<'a> {
    pub(super) service: &'a ForgeService,
    pub(super) repo: &'a ResolvedRepo,
}

impl Api<'_> {
    pub(super) fn url(&self, path: &str) -> String {
        format!("{}/{path}", self.service.api_root(self.repo))
    }

    pub(super) fn get(&self, path: &str) -> Result<Value, String> {
        self.service
            .http_json(self.repo, "GET", &self.url(path), None)
    }

    pub(super) fn send(&self, method: &str, path: &str, body: &Value) -> Result<Value, String> {
        self.service
            .http_json(self.repo, method, &self.url(path), Some(body))
    }

    /// A write without a body.
    pub(super) fn act(&self, method: &str, path: &str) -> Result<Value, String> {
        self.service
            .http_json(self.repo, method, &self.url(path), None)
    }

    pub(super) fn list(&self, path: &str) -> Result<Vec<Value>, String> {
        self.service.http_list(self.repo, &self.url(path), None)
    }

    pub(super) fn text(&self, path: &str) -> Result<String, String> {
        self.service.http_text(self.repo, &self.url(path))
    }

    pub(super) fn viewer(&self) -> Option<&str> {
        self.repo.account.as_ref().map(|a| a.login.as_str())
    }
}

pub(super) fn is_not_found(error: &str) -> bool {
    error.starts_with("Source host ") && error.ends_with(" returned HTTP 404.")
}

/// The result of a read that ran on its own thread.
pub(super) fn joined<T>(read: std::thread::ScopedJoinHandle<'_, T>) -> T {
    read.join()
        .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}

/// One read per item, all at once: each is a round trip to the source host.
pub(super) fn read_each<I: Sync, T: Send>(items: &[I], read: impl Fn(&I) -> T + Sync) -> Vec<T> {
    let read = &read;
    std::thread::scope(|scope| {
        let reads: Vec<_> = items
            .iter()
            .map(|item| scope.spawn(move || read(item)))
            .collect();
        reads.into_iter().map(joined).collect()
    })
}

/// Each segment of a repository path, encoded.
pub(super) fn encode_path(path: &str) -> String {
    path.split('/')
        .map(url_encode)
        .collect::<Vec<_>>()
        .join("/")
}

pub(super) fn str_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

pub(super) fn num(value: &Value) -> u64 {
    value.as_u64().unwrap_or(0)
}

pub(super) fn rows(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// Host identifiers arrive as numbers or strings.
pub(super) fn id_of(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

pub(super) fn required_number(value: &Value) -> Result<u64, String> {
    value
        .as_u64()
        .filter(|number| *number > 0)
        .ok_or_else(|| http::RESPONSE_INVALID.to_owned())
}

pub(super) fn required_str(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|text| !text.is_empty())
        .ok_or_else(|| http::RESPONSE_INVALID.to_owned())
}

/// `actual`, unless it is unknown or differs from what the caller reviewed.
pub(super) fn assert_head<'a>(actual: &'a str, expected: Option<&str>) -> Result<&'a str, String> {
    if actual.is_empty() || expected.is_some_and(|sha| !sha.eq_ignore_ascii_case(actual)) {
        return Err(HEAD_CHANGED.to_owned());
    }
    Ok(actual)
}

/// Inserts `key` only when there is text: the wire schemas refuse null.
pub(super) fn put_text(object: &mut Value, key: &str, text: &str) {
    if !text.is_empty() {
        object[key] = json!(text);
    }
}

/// `{ name, color, description }` as a label. Host colors arrive as
/// `#rrggbb`, `rrggbb` or not at all.
pub(super) fn label_from(raw: &Value) -> Option<Value> {
    let name = raw["name"].as_str().filter(|name| !name.is_empty())?;
    let mut label = json!({ "name": name });
    let color = str_of(&raw["color"]);
    let color = color.strip_prefix('#').unwrap_or(color);
    if color.len() == 6 && color.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        label["color"] = json!(color.to_ascii_lowercase());
    }
    put_text(&mut label, "description", str_of(&raw["description"]));
    Some(label)
}

pub(super) fn checks_status(checks: &[Value]) -> Option<&'static str> {
    if checks.is_empty() {
        None
    } else if checks
        .iter()
        .any(|check| matches!(str_of(&check["conclusion"]), "FAILURE" | "CANCELLED"))
    {
        Some("FAILURE")
    } else if checks.iter().any(|check| check["state"] != "COMPLETED") {
        Some("PENDING")
    } else {
        Some("SUCCESS")
    }
}

/// Events from a review's timestamps, for hosts whose feed lacks them.
pub(in crate::native_supervisor) fn lifecycle_events(
    created_at: &str,
    author: Option<&Value>,
    merged_at: &str,
    merged_by: Option<&Value>,
    closed_at: &str,
) -> Vec<Value> {
    let event = |kind: &str, at: &str, actor: Option<&Value>| {
        let mut event = json!({ "id": kind, "kind": kind, "createdAt": at });
        if let Some(actor) = actor {
            event["actor"] = actor.clone();
        }
        event
    };
    let mut events = Vec::new();
    if !created_at.is_empty() {
        events.push(event("opened", created_at, author));
    }
    if !merged_at.is_empty() {
        events.push(event("merged", merged_at, merged_by));
    } else if !closed_at.is_empty() {
        events.push(event("closed", closed_at, None));
    }
    events
}

impl ForgeService {
    /// The adapter for hosts this module speaks to itself; the others have
    /// their own paths.
    pub(super) fn review_adapter<'a>(
        &'a self,
        repo: &'a ResolvedRepo,
    ) -> Option<Box<dyn ReviewAdapter + 'a>> {
        let api = Api {
            service: self,
            repo,
        };
        match repo.forge {
            ForgeKind::GitLab => Some(Box::new(gitlab::GitLab::new(api))),
            ForgeKind::Gitea | ForgeKind::Forgejo => Some(Box::new(gitea::Gitea::new(api))),
            ForgeKind::GitCafe => Some(Box::new(gitcafe::GitCafe::new(api))),
            ForgeKind::GitHub | ForgeKind::Bitbucket | ForgeKind::AzureDevOps => None,
        }
    }
}
