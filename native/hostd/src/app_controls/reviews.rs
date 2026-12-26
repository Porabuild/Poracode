//! Pull request tools. Every call goes through the source-host service the UI
//! uses; `gh_*` names are kept for agents, `review_*` names add an explicit
//! account and repository.

use super::args::check_args;
use super::*;

mod actions;
mod get_pr;
mod manage;
mod specs;
#[cfg(test)]
mod tests;

pub(super) use specs::specs;

/// Tools that act on a checkout, so an omitted worktree is the caller's own.
const CHECKOUT_TOOLS: [&str; 5] = [
    "github_actions",
    "gh_create_pr",
    "gh_attach_pr_files",
    "review_create_pr",
    "review_attach_pr_files",
];

/// One tool call, resolved to its project and checkout.
struct ReviewCall<'a> {
    server: &'a AppControlsMcpServer,
    /// Whether the call names its account and repository (`review_*`).
    scoped: bool,
    caller_thread_id: Option<String>,
    args: Value,
    project: Value,
    location: Value,
}

impl ReviewCall<'_> {
    /// Call the source-host service for this checkout and account.
    fn forge(&self, method: &str, fields: Value) -> Result<Value, String> {
        let mut payload = fields;
        payload["projectLocation"] = self.location.clone();
        for key in ["forgeAccount", "forgeRepository"] {
            if let Some(value) = self.args.get(key) {
                payload[key] = value.clone();
            }
        }
        self.server.call_supervisor(method, payload)
    }

    fn pr_number(&self) -> Value {
        self.args["prNumber"].clone()
    }

    fn observe_pr(&self, branch: &Value, pr: &Value, details: Option<&Value>) {
        if let Some(host) = self.server.durable.as_ref().and_then(Weak::upgrade) {
            host.apply_observed_pull_request(&self.project["id"], branch, pr, details);
        }
    }

    fn read_pr(&self, number: &Value) -> Result<Value, String> {
        let result = self.forge("forgeGetPrDetails", json!({ "prNumber": number }))?;
        self.observe_pr(
            &result["details"]["headBranch"],
            &result["pr"],
            result.get("details"),
        );
        Ok(result)
    }

    fn auto_link_caller_pr(&self, pr: &Value, details: Option<&Value>, source: &str) {
        let Some(thread_id) = self.caller_thread_id.as_deref() else {
            return;
        };
        let Some(project_id) = self.project["id"].as_str().filter(|s| !s.is_empty()) else {
            return;
        };
        let Some(number) = pr["number"].as_u64().filter(|n| *n > 0) else {
            return;
        };
        let repository = pr["source"]["repository"]
            .as_str()
            .or_else(|| self.args["forgeRepository"].as_str())
            .filter(|s| !s.is_empty());
        let Some(repository) = repository else {
            return;
        };
        let Some(url) = pr["url"].as_str().filter(|s| !s.is_empty()) else {
            return;
        };
        let now = pr["updatedAt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(now_iso_utc);
        let mut link = json!({
            "projectId": project_id,
            "repository": repository,
            "number": number,
            "url": url,
            "source": source,
            "isDraft": pr["isDraft"] == true,
            "linkedAt": now,
            "updatedAt": now,
        });
        if let Some(head) = details
            .and_then(|d| d["headBranch"].as_str())
            .filter(|s| !s.is_empty())
        {
            link["headBranch"] = json!(head);
        }
        for (dst, src) in [
            ("baseBranch", "baseBranch"),
            ("title", "title"),
            ("state", "state"),
            ("checksStatus", "checksStatus"),
            ("reviewDecision", "reviewDecision"),
            ("mergeable", "mergeable"),
            ("mergeStateStatus", "mergeStateStatus"),
        ] {
            if let Some(v) = pr.get(src).filter(|v| !v.is_null()) {
                link[dst] = v.clone();
            }
        }
        if let Some(queued) = pr["isInMergeQueue"].as_bool() {
            link["isInMergeQueue"] = json!(queued);
        }
        if let Some(mq) = pr.get("mergeQueue").filter(|v| v.is_object()) {
            link["mergeQueue"] = mq.clone();
        }
        if let Some(d) = details {
            for k in ["additions", "deletions"] {
                if let Some(n) = d[k].as_i64().filter(|n| *n >= 0) {
                    link[k] = json!(n);
                }
            }
        }
        if let Ok(res) = self.server.db.execute_op(
            "link_thread_pull_request",
            &json!({
                "threadId": thread_id,
                "link": link,
                "force": false,
            }),
        ) && res["linked"] == true
        {
            self.server.events.publish(json!({
                "type": "remote-threads-changed",
                "threadIds": [thread_id],
            }));
        }
    }

    fn sync_pr_snapshot(&self, pr: &Value, details: Option<&Value>) {
        let Some(project_id) = self.project["id"].as_str().filter(|s| !s.is_empty()) else {
            return;
        };
        let Some(number) = pr["number"].as_u64().filter(|n| *n > 0) else {
            return;
        };
        let mut snap = json!({
            "projectId": project_id,
            "prNumber": number,
        });
        if let Some(repo) = pr["source"]["repository"]
            .as_str()
            .or_else(|| self.args["forgeRepository"].as_str())
            .filter(|s| !s.is_empty())
        {
            snap["repository"] = json!(repo);
        }
        if let Some(head) = details
            .and_then(|d| d["headBranch"].as_str())
            .filter(|s| !s.is_empty())
        {
            snap["headBranch"] = json!(head);
        }
        for key in [
            "baseBranch",
            "title",
            "state",
            "isDraft",
            "isInMergeQueue",
            "checksStatus",
            "reviewDecision",
            "mergeable",
            "mergeStateStatus",
            "updatedAt",
        ] {
            if let Some(v) = pr.get(key).filter(|v| !v.is_null()) {
                snap[key] = v.clone();
            }
        }
        if matches!(pr["state"].as_str(), Some("merged" | "closed")) {
            snap["isInMergeQueue"] = json!(false);
            snap["mergeQueue"] = Value::Null;
        } else if let Some(mq) = pr.get("mergeQueue").filter(|v| v.is_object()) {
            snap["mergeQueue"] = mq.clone();
        } else if pr["isInMergeQueue"] == false {
            snap["mergeQueue"] = Value::Null;
        }
        if let Some(d) = details {
            for k in ["additions", "deletions"] {
                if let Some(n) = d[k].as_i64().filter(|n| *n >= 0) {
                    snap[k] = json!(n);
                }
            }
        }
        if let Ok(res) = self.server.db.execute_op(
            "sync_thread_pull_request_snapshots",
            &json!({ "snapshots": [snap] }),
        ) && let Some(ids) = res["threadIds"].as_array()
            && !ids.is_empty()
        {
            self.server.events.publish(json!({
                "type": "remote-threads-changed",
                "threadIds": ids,
            }));
        }
    }

    /// The named fields of the arguments, leaving out the ones not given.
    fn picked(&self, keys: &[&str]) -> Value {
        keys.iter()
            .filter_map(|key| Some(((*key).to_owned(), self.args.get(*key)?.clone())))
            .collect::<Map<String, Value>>()
            .into()
    }

    /// The result of a call plus the pull request as it is now. A failed read
    /// back must not look like a failed operation.
    fn with_pull_request(&self, pr_number: &Value, mut result: Value) -> Value {
        match self.read_pr(pr_number) {
            Ok(Value::Object(current)) => {
                for (key, value) in current {
                    result[key] = value;
                }
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!("poracode-hostd: could not read back a pull request: {error}");
                result["syncWarning"] = json!(
                    "The operation completed, but reading the pull request back failed. Check it without repeating the operation."
                );
            }
        }
        result
    }

    fn require_repository(&self) -> Result<(), String> {
        if self.forge("forgeGetRepository", json!({}))?["repository"].is_null() {
            return Err("This project has no source host repository.".to_owned());
        }
        Ok(())
    }

    fn list(&self) -> Result<Value, String> {
        self.require_repository()?;
        let state = self.args["state"].as_str().unwrap_or("open");
        let mut result = if state == "open" {
            self.forge("forgeListPullRequests", json!({}))?
        } else {
            let mut listed =
                self.forge("forgeListPullRequestsInState", json!({ "state": state }))?;
            listed["state"] = json!(state);
            listed
        };
        result["projectId"] = self.project["id"].clone();
        result["count"] = json!(result["pullRequests"].as_array().map_or(0, Vec::len));
        Ok(result)
    }

    fn create(&self) -> Result<Value, String> {
        let branch = &self.args["branch"];
        let base = match self.args.get("baseBranch") {
            Some(base) => base.clone(),
            None => self.source_branch(branch)?.ok_or_else(|| {
                "baseBranch is required: could not infer the base branch to open the PR against. Pass baseBranch explicitly.".to_owned()
            })?,
        };
        let pr = self.forge(
            "forgeCreatePr",
            json!({
                "branch": branch,
                "baseBranch": base,
                "title": self.args["title"],
                "body": self.args["body"],
                "isDraft": self.args["draft"].as_bool().unwrap_or(false),
            }),
        )?;
        if matches!(pr["state"].as_str(), Some("open" | "draft")) {
            self.observe_pr(branch, &pr, None);
        }
        // The runtime sees the gateway tool name, not the operation it ran.
        // Refresh the checkout even if uploads or the readback fail.
        if let Some(thread_id) = &self.caller_thread_id {
            let mut event = json!({
                "type": "remote-forge-activity", "action": "create",
                "projectId": self.project["id"], "threadId": thread_id, "branch": branch,
            });
            if let Some(path) = self.args.get("worktreePath") {
                event["worktreePath"] = path.clone();
            }
            self.server.events.publish(event);
        }
        let number = pr["number"].clone();
        let mut result = json!({ "projectId": self.project["id"], "created": true, "pr": pr });
        if let Some(attachments) = self.args.get("attachments")
            && let Err(error) = self.forge(
                "forgeAttachPrFiles",
                json!({ "prNumber": number, "attachments": attachments }),
            )
        {
            let tool = if self.scoped {
                "review_attach_pr_files"
            } else {
                "gh_attach_pr_files"
            };
            result["attachmentWarning"] = json!(format!(
                "PR created. Check its body and retry missing uploads with {tool} in the same scope. {error}"
            ));
        }
        let enriched = self.with_pull_request(&number, result);
        self.auto_link_caller_pr(&enriched["pr"], enriched.get("details"), "created");
        Ok(enriched)
    }

    /// The branch a worktree's branch was taken from, without its remote prefix.
    fn source_branch(&self, branch: &Value) -> Result<Option<Value>, String> {
        if self.args.get("worktreePath").is_none() {
            return Ok(None);
        }
        let location = &self.project["location"];
        let source = self.server.call_supervisor(
            "gitGetWorktreeSourceBranch",
            json!({ "projectLocation": location, "branch": branch }),
        )?;
        let Some(source) = source["sourceBranch"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let listed = self.server.call_supervisor(
            "gitListBranches",
            json!({ "projectLocation": location, "includeRemote": true }),
        )?;
        let branches = listed["branches"].as_array().map_or(&[][..], Vec::as_slice);
        Ok(Some(json!(branch_name_from_remote_ref(source, branches))))
    }

    fn attach(&self) -> Result<Value, String> {
        self.forge(
            "forgeAttachPrFiles",
            self.picked(&["prNumber", "attachments"]),
        )?;
        let number = self.pr_number();
        let result = json!({ "projectId": self.project["id"], "prNumber": number });
        Ok(self.with_pull_request(&number, result))
    }

    fn comment(&self) -> Result<Value, String> {
        let comment = self.forge("forgePostPrComment", self.picked(&["prNumber", "body"]))?;
        let number = self.pr_number();
        let result = json!({
            "projectId": self.project["id"], "prNumber": number,
            "posted": true, "comment": comment,
        });
        Ok(self.with_pull_request(&number, result))
    }

    fn merge(&self) -> Result<Value, String> {
        let method = match self.args.get("method") {
            Some(method) => method.clone(),
            None => {
                let settings = self
                    .server
                    .settings
                    .read_redacted()
                    .map_err(|e| e.to_string())?;
                json!(settings["prMergeMethod"].as_str().unwrap_or("squash"))
            }
        };
        let mut payload = self.picked(&["prNumber", "expectedHeadSha"]);
        if let Some(queue) = self.args["queue"].as_str() {
            if queue == "enqueue" {
                self.forge("forgeEnqueuePr", payload)?;
            } else {
                self.forge("forgeDequeuePr", self.picked(&["prNumber"]))?;
            }
        } else if let Some(auto) = self.args["auto"].as_str() {
            payload["method"] = method.clone();
            payload["enabled"] = json!(auto == "enable");
            self.forge("forgeSetPrAutoMerge", payload)?;
        } else {
            payload["method"] = method.clone();
            payload["admin"] = json!(false);
            let call = if self.args.get("expectedHeadSha").is_some() {
                "forgeMergePrAtHead"
            } else {
                "forgeMergePr"
            };
            self.forge(call, payload)?;
        }
        let number = self.pr_number();
        let result = json!({
            "projectId": self.project["id"], "prNumber": number, "method": method,
        });
        let mut result = self.with_pull_request(&number, result);
        if let Some(state) = result["pr"]["state"].as_str() {
            result["merged"] = json!(state == "merged");
        }
        self.auto_link_caller_pr(&result["pr"], result.get("details"), "agent");
        Ok(result)
    }

    fn update(&self) -> Result<Value, String> {
        let action = self.args["action"].as_str().unwrap_or_default();
        let number = self.pr_number();
        let mut payload = json!({ "prNumber": number });
        let method = match action {
            "close" => "forgeClosePr",
            "reopen" => "forgeReopenPr",
            "ready" => "forgeMarkPrReady",
            _ => {
                payload["rebase"] = json!(self.args["rebase"].as_bool().unwrap_or(false));
                "forgeUpdatePrBranch"
            }
        };
        self.forge(method, payload)?;
        let result = json!({
            "projectId": self.project["id"], "prNumber": number,
            "action": action, "done": true,
        });
        let enriched = self.with_pull_request(&number, result);
        self.auto_link_caller_pr(&enriched["pr"], enriched.get("details"), "agent");
        Ok(enriched)
    }

    fn submit_review(&self) -> Result<Value, String> {
        self.forge(
            "forgeSubmitPrReview",
            self.picked(&["prNumber", "decision", "body"]),
        )?;
        Ok(self.with_pull_request(&self.pr_number(), json!({ "submitted": true })))
    }

    fn edit(&self) -> Result<Value, String> {
        let fields = ["title", "body", "baseBranch"];
        if fields.iter().all(|key| self.args.get(*key).is_none()) {
            return Err("Supply at least one of title, body or baseBranch.".to_owned());
        }
        self.forge(
            "forgeEditPr",
            self.picked(&["prNumber", "title", "body", "baseBranch"]),
        )?;
        Ok(self.with_pull_request(&self.pr_number(), json!({ "updated": true })))
    }
}

/// `origin/main` and `refs/remotes/origin/main` name the branch `main`; a
/// local branch whose name has a slash keeps it.
fn branch_name_from_remote_ref(reference: &str, branches: &[Value]) -> String {
    if let Some(qualified) = reference.strip_prefix("refs/remotes/") {
        return match qualified.split_once('/') {
            Some((remote, name)) if !remote.is_empty() => name.to_owned(),
            _ => reference.to_owned(),
        };
    }
    if let Some(local) = reference.strip_prefix("refs/heads/") {
        return local.to_owned();
    }
    if branches
        .iter()
        .any(|branch| branch["isRemote"] != true && branch["name"] == reference)
    {
        return reference.to_owned();
    }
    branches
        .iter()
        .filter(|branch| branch["isRemote"] == true)
        .find_map(|branch| {
            let name = branch["name"].as_str()?;
            let remote = branch["remote"].as_str()?;
            (format!("{remote}/{name}") == reference).then(|| name.to_owned())
        })
        .unwrap_or_else(|| reference.to_owned())
}

impl AppControlsMcpServer {
    pub(super) fn review_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        let spec = &self.tools[*self.tools_by_name.get(name)?];
        (spec.domain == "reviews").then(|| self.run_review_tool(spec, args, identity))
    }

    fn run_review_tool(
        &self,
        spec: &ToolSpec,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let mut args = args.clone();
        if args.is_object()
            && args.get("projectId").is_none()
            && let Some(thread) = self.caller_thread(identity)?
        {
            args["projectId"] = thread["projectId"].clone();
            let worktree = &thread["worktreePath"];
            if CHECKOUT_TOOLS.contains(&spec.name)
                && args.get("worktreePath").is_none()
                && worktree.as_str().is_some_and(|path| !path.is_empty())
            {
                args["worktreePath"] = worktree.clone();
            }
        }
        check_args(&spec.input_schema, &args)?;
        let project_id = args["projectId"]
            .as_str()
            .ok_or_else(|| "projectId is required.".to_owned())?;
        let project = self.require_project(project_id)?;
        let location = match args["worktreePath"].as_str() {
            Some(path) => self.worktree_location(&project, path)?,
            None => project["location"].clone(),
        };
        let call = ReviewCall {
            server: self,
            scoped: spec.name.starts_with("review_"),
            caller_thread_id: identity.thread_id.clone(),
            args,
            project,
            location,
        };
        match spec.name {
            "gh_list_prs" | "review_list_prs" => call.list(),
            "gh_get_pr" | "review_get_pr" => call.get_pr(),
            "gh_create_pr" | "review_create_pr" => call.create(),
            "gh_attach_pr_files" | "review_attach_pr_files" => call.attach(),
            "gh_pr_comment" | "review_comment" => call.comment(),
            "gh_merge_pr" | "review_merge_pr" => call.merge(),
            "gh_update_pr" | "review_update_pr" => call.update(),
            "review_repository" => call.forge("forgeGetRepository", json!({})),
            "review_threads" => call.forge("forgeGetPrReviewComments", call.picked(&["prNumber"])),
            "review_submit" => call.submit_review(),
            "review_edit" => call.edit(),
            "review_manage" => call.manage(),
            "github_actions" => call.github_actions(),
            other => Err(format!("Unknown review tool: {other}")),
        }
    }

    /// The location of one of the project's worktrees. Any other path is
    /// refused, so a tool stays inside its project.
    pub(super) fn worktree_location(&self, project: &Value, path: &str) -> Result<Value, String> {
        let location = &project["location"];
        let listed =
            self.call_supervisor("gitListWorktrees", json!({ "projectLocation": location }))?;
        let comparable = |path: &str| {
            let path = path.replace('\\', "/");
            let path = path.trim_end_matches('/');
            if location["kind"] == "windows" {
                path.to_lowercase()
            } else {
                path.to_owned()
            }
        };
        let wanted = comparable(path);
        let found = listed["worktrees"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|worktree| worktree["path"].as_str())
            .find(|listed| comparable(listed) == wanted)
            .ok_or_else(|| {
                format!(
                    "No worktree found at {path}. Call list_worktrees to see the project's worktrees."
                )
            })?;
        Ok(crate::native_supervisor::sessions::apply_reopen_worktree_location(location, found))
    }
}
