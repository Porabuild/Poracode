//! Git tools on a project checkout. `git_remote`, `worktrees` and `git_text`
//! hold the rest of the group.

use serde_json::{Value, json};

use super::checkout::Checkout;
use super::host::{arg, object, page_text, text};
use super::*;

const DIFF_MAX_CHARS: usize = 80_000;
const SIDE_DEFAULT_CHARS: u64 = 8_000;
const SIDE_MAX_CHARS: u64 = 100_000;
const LOG_MAX_COUNT: u64 = 200;
const GIT_BUSY_RETRIES: u32 = 3;

impl AppControlsMcpServer {
    pub(super) fn git_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        let run: fn(&Self, &Value, &McpThreadIdentity) -> Result<Value, String> = match name {
            "list_repositories" => Self::list_repositories,
            "git_status" => Self::git_status,
            "git_diff" => Self::git_diff,
            "git_log" => Self::git_log,
            "git_range_diff" => Self::git_range_diff,
            "git_file_content" => Self::git_file_content,
            "git_stage" => Self::git_stage,
            "git_commit" => Self::git_commit,
            "git_discard" => Self::git_discard,
            _ => return None,
        };
        // Reads and staging can run again after a busy Git queue refused a step.
        let repeatable = !matches!(name, "git_commit" | "git_discard");
        Some(with_git_retry(name, repeatable, || {
            run(self, args, identity)
        }))
    }

    fn list_repositories(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        let repositories = self.repositories(&checkout, true)?;
        let mut result = json!({ "count": repositories.len(), "repositories": repositories });
        if checkout.worktree_path.is_some() {
            let available = self.repositories_to_add(&checkout, &repositories)?;
            if !available.is_empty() {
                result["notInThread"] = json!(available);
            }
        }
        Ok(checkout.answer(result))
    }

    /// The project's repositories that a thread's folder does not have.
    fn repositories_to_add(
        &self,
        checkout: &Checkout,
        present: &[Value],
    ) -> Result<Vec<Value>, String> {
        let all = self.call_supervisor(
            "listProjectRepositories",
            json!({ "projectId": checkout.project_id }),
        )?;
        Ok(all["repositories"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| entry["hidden"] != true && entry["source"] != "root")
            .filter(|entry| {
                !present
                    .iter()
                    .any(|known| known["repository"] == entry["id"])
            })
            .map(|entry| {
                let mut shown = json!({ "repository": entry["id"], "name": entry["name"] });
                if entry["description"].is_string() {
                    shown["description"] = entry["description"].clone();
                }
                shown
            })
            .collect())
    }

    fn git_status(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let mut checkout = self.checkout(args, identity)?;
        let known = self.repositories(&checkout, true);
        if let Some(wanted) = args["repository"].as_str() {
            checkout = checkout.in_repository(wanted, known.as_ref().map_err(Clone::clone)?)?;
        }
        let mut answer = self.checkout_status(args, &checkout)?;
        // The status stands without them, but a failure must not look like none.
        match known {
            Ok(repositories) => {
                let own = checkout.repository.as_deref().unwrap_or_default();
                let changed: Vec<Value> = repositories
                    .into_iter()
                    .filter(|entry| {
                        entry["repository"] != own
                            && (entry["changedFiles"] != 0 && !entry["changedFiles"].is_null()
                                || !entry["error"].is_null())
                    })
                    .collect();
                if !changed.is_empty() {
                    answer["otherRepositories"] = json!(changed);
                }
            }
            Err(error) => answer["otherRepositoriesError"] = json!(error),
        }
        Ok(answer)
    }

    fn checkout_status(&self, args: &Value, checkout: &Checkout) -> Result<Value, String> {
        let include = args["include"].as_array();
        let wants = |section: &str| include.is_some_and(|list| list.iter().any(|v| v == section));
        let full = if include.is_none() || wants("branches") || wants("worktrees") {
            Some(self.call_supervisor(
                "gitProjectSnapshot",
                checkout.request(json!({ "includeGhCheck": false })),
            )?)
        } else {
            None
        };
        if include.is_none() {
            return Ok(checkout.answer(json!({ "snapshot": full })));
        }
        let status = match &full {
            Some(full) => full["status"].clone(),
            None => self.call_supervisor("getGitStatus", checkout.request(json!({})))?,
        };
        let full = full.unwrap_or_default();
        let mut snapshot = json!({ "status": status, "ghAvailable": full["ghAvailable"] });
        for section in ["branches", "worktrees"] {
            if wants(section) {
                snapshot[section] = full[section].clone();
            }
        }
        // Pin the file list to the observed commit even if HEAD moves meanwhile.
        let head = status["headSha"].as_str().unwrap_or_default();
        if wants("headFiles") && !head.is_empty() && head != "(initial)" {
            let files = self.call_supervisor(
                "gitGetRangeDiff",
                checkout.request(json!({
                    "commit": head,
                    "mergeBase": false,
                    "format": "names",
                    "filePaths": [],
                })),
            )?;
            snapshot["headFiles"] = cap_diff(files["diff"].as_str().unwrap_or_default());
        }
        Ok(checkout.answer(json!({ "snapshot": snapshot })))
    }

    fn git_diff(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let checkout = self.repository_checkout(args, identity)?;
        if let Some(file) = args["filePath"].as_str() {
            let result = self.call_supervisor(
                "getGitDiff",
                checkout.request(json!({ "filePath": file, "staged": args["staged"] == true })),
            )?;
            let mut answer = cap_diff(result["diff"].as_str().unwrap_or_default());
            answer["filePath"] = json!(file);
            return Ok(checkout.answer(answer));
        }
        let batch = self.call_supervisor(
            "getGitDiffBatch",
            checkout.request(json!({ "untrackedPaths": [] })),
        )?;
        let mut names = [Vec::new(), Vec::new()];
        let mut parts = Vec::new();
        for (index, side) in ["staged", "unstaged"].into_iter().enumerate() {
            for (path, diff) in batch[side].as_object().into_iter().flatten() {
                names[index].push(path.clone());
                parts.push(format!(
                    "# {side}: {path}\n{}",
                    diff.as_str().unwrap_or_default()
                ));
            }
        }
        let mut answer = cap_diff(&parts.join("\n"));
        answer["stagedFiles"] = json!(names[0]);
        answer["unstagedFiles"] = json!(names[1]);
        Ok(checkout.answer(answer))
    }

    fn git_log(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        check_revisions(args, &["base", "head"])?;
        let mut request = json!({
            "maxCount": args["maxCount"].as_u64().unwrap_or(20),
            "includeBody": args["includeBody"] == true,
            "filePaths": args.get("filePaths").cloned().unwrap_or_else(|| json!([])),
        });
        copy(args, &mut request, &["base", "head"]);
        self.call_supervisor("gitGetLog", checkout.request(request))
    }

    fn git_range_diff(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        check_revisions(args, &["commit", "base", "head"])?;
        let commit = args.get("commit").is_some();
        if commit == args.get("base").is_some() || (commit && args.get("head").is_some()) {
            return Err("Pass either commit, or base with an optional head.".to_owned());
        }
        let mut request = json!({
            "mergeBase": args["mergeBase"] != false,
            "format": args["format"].as_str().unwrap_or("patch"),
            "filePaths": args.get("filePaths").cloned().unwrap_or_else(|| json!([])),
        });
        copy(args, &mut request, &["commit", "base", "head"]);
        let result = self.call_supervisor("gitGetRangeDiff", checkout.request(request))?;
        Ok(cap_diff(result["diff"].as_str().unwrap_or_default()))
    }

    fn git_file_content(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        let result = self.call_supervisor(
            "getGitFileContent",
            checkout.request(json!({ "filePath": args["filePath"], "staged": args["staged"] })),
        )?;
        let max = args["maxChars"].as_u64().unwrap_or(SIDE_DEFAULT_CHARS);
        let side = |key: &str, offset: &str| {
            let text = result[key].as_str().unwrap_or_default();
            page_text(text, args[offset].as_u64().unwrap_or(0), max)
        };
        Ok(checkout.answer(json!({
            "filePath": args["filePath"],
            "staged": args["staged"],
            "old": side("oldContent", "oldOffset"),
            "new": side("newContent", "newOffset"),
        })))
    }

    fn git_stage(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let all = args["all"] == true;
        let paths = args["paths"].as_array().map_or(&[][..], Vec::as_slice);
        if !all && paths.is_empty() {
            return Err("Pass paths (specific files) or all: true.".to_owned());
        }
        let checkout = self.checkout(args, identity)?;
        let unstage = args["unstage"] == true;
        let action = if unstage { "unstage" } else { "stage" };
        match paths {
            _ if all => {
                let method = if unstage {
                    "gitUnstageAll"
                } else {
                    "gitStageAll"
                };
                self.guarded(method, checkout.request(json!({})))?;
                return Ok(checkout.answer(json!({ "action": action, "all": true })));
            }
            [path] => {
                let method = if unstage { "gitUnstage" } else { "gitStage" };
                self.guarded(method, checkout.request(json!({ "filePath": path })))?;
            }
            _ => {
                self.guarded(
                    "gitStagePaths",
                    checkout.request(json!({ "filePaths": paths, "unstage": unstage })),
                )?;
            }
        }
        Ok(checkout.answer(json!({ "action": action, "paths": paths })))
    }

    fn git_commit(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        let mut request = json!({ "message": args["message"], "addAll": args["addAll"] == true });
        copy(args, &mut request, &["reapplyStashCommit"]);
        let mut result = self.guarded("gitCommit", checkout.request(request))?;
        if !result.is_object() {
            result = json!({});
        }
        result["committed"] = json!(true);
        Ok(checkout.answer(result))
    }

    fn git_discard(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let paths = args["paths"].as_array().map_or(&[][..], Vec::as_slice);
        if paths.is_empty() == (args["all"] != true) {
            return Err(
                "git_discard permanently deletes uncommitted changes. Pass exactly one of paths or all: true."
                    .to_owned(),
            );
        }
        let checkout = self.checkout(args, identity)?;
        if paths.is_empty() {
            self.guarded("gitRevertAll", checkout.request(json!({})))?;
            return Ok(checkout.answer(json!({ "discarded": "all" })));
        }
        for path in paths {
            self.guarded("gitRevert", checkout.request(json!({ "filePath": path })))?;
        }
        Ok(checkout.answer(json!({ "discardedPaths": paths })))
    }
}

/// Waits out the host's bound on concurrent Git processes where running again
/// is safe, and says what to do next where it is not.
pub(super) fn with_git_retry(
    name: &str,
    repeatable: bool,
    run: impl Fn() -> Result<Value, String>,
) -> Result<Value, String> {
    let mut attempt = 0;
    loop {
        let error = match run() {
            Ok(value) => return Ok(value),
            Err(error) => error,
        };
        if !crate::native_supervisor::git_admission::is_git_admission_error(&error) {
            return Err(error);
        }
        if !repeatable || attempt == GIT_BUSY_RETRIES {
            return Err(format!(
                "{error} Poracode is running other Git work, and one step of {name} was refused before it started. Read git_status to see what completed, then call {name} again."
            ));
        }
        attempt += 1;
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
}

/// Git receives these as positional arguments, so none may look like a flag.
pub(super) fn positional(args: &Value, keys: &[&str]) -> Result<(), String> {
    for key in keys {
        if arg(args, key).starts_with('-') {
            return Err(format!("{key} must not start with \"-\"."));
        }
    }
    Ok(())
}

fn check_revisions(args: &Value, keys: &[&str]) -> Result<(), String> {
    positional(args, keys)?;
    for key in keys {
        if arg(args, key).chars().any(char::is_whitespace) {
            return Err(format!("{key} must be a revision without spaces."));
        }
    }
    Ok(())
}

/// Copies the arguments the caller supplied into a supervisor request.
pub(super) fn copy(args: &Value, request: &mut Value, keys: &[&str]) {
    for key in keys {
        if let Some(value) = args.get(*key) {
            request[*key] = value.clone();
        }
    }
}

pub(super) fn cap_diff(diff: &str) -> Value {
    let (kept, cut) = super::host::truncate(diff, DIFF_MAX_CHARS);
    if !cut {
        return json!({ "diff": kept });
    }
    json!({
        "diff": kept,
        "truncated": true,
        "note": format!("Diff truncated to the first {DIFF_MAX_CHARS} characters."),
    })
}

/// The properties that name a checkout. Without them the calling thread's own
/// checkout is used.
pub(super) fn checkout_properties(mut properties: Value) -> Value {
    properties["projectId"] = text();
    properties["worktreePath"] = text();
    properties
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let paths = || json!({ "type": "array", "items": text(), "minItems": 1 });
    let history = || json!({ "type": "array", "items": text(), "maxItems": 500 });
    let revision = || json!({ "type": "string", "minLength": 1, "maxLength": 256 });
    let boolean = || json!({ "type": "boolean" });
    let spec = |name, description, read_only, direct, required: &[&str], properties| {
        tool(
            name,
            "git",
            description,
            read_only,
            direct,
            object(required, checkout_properties(properties)),
        )
    };
    let read = |name, description, direct, required, properties| {
        spec(name, description, true, direct, required, properties)
    };
    let write = |name, description, direct, required, properties| {
        spec(name, description, false, direct, required, properties)
    };
    let side_chars = json!({ "type": "integer", "minimum": 2, "maximum": SIDE_MAX_CHARS, "default": SIDE_DEFAULT_CHARS });
    let offset = json!({ "type": "integer", "minimum": 0 });
    vec![
        read(
            "list_repositories",
            "List the Git repositories of a project or worktree with id, name, folder, branch and number of changed files. A project folder can hold several repositories; the id \"\" is the project folder's own. Pass an id as repository to git_status or git_diff. For a worktree, notInThread names the project's other repositories; add_repository adds one to your thread.",
            false,
            &[],
            json!({}),
        ),
        // Old hints: a status or diff can run repository-configured programs.
        write(
            "git_status",
            "Read the calling checkout's branch, head SHA, ahead/behind and staged/unstaged changes. Use include: [] for compact status, or include: ['headFiles'] to also list files changed by that commit in one call. Omitting include adds all branches and worktrees. In a project with several repositories, discover list_repositories and pass repository for one of them; otherRepositories names the others that have changes. Read-only.",
            true,
            &[],
            json!({
                "include": { "type": "array", "items": { "type": "string", "enum": ["branches", "worktrees", "headFiles"] } },
                "repository": text(),
            }),
        ),
        write(
            "git_diff",
            "Show uncommitted changes as a unified diff. For committed changes discover git_range_diff and git_log. Pass filePath for one file (set staged to diff the staged copy), or omit it for every changed file. Pass repository for one of several repositories. Output is capped at 80000 characters (truncation is flagged). Read-only.",
            true,
            &[],
            json!({ "filePath": text(), "staged": boolean(), "repository": text() }),
        ),
        read(
            "git_log",
            "Read commit history from head (default HEAD), excluding base and its ancestors. Filter by filePaths, request includeBody or set maxCount (default 20, maximum 200).",
            false,
            &[],
            json!({
                "base": revision(),
                "head": revision(),
                "maxCount": { "type": "integer", "minimum": 1, "maximum": LOG_MAX_COUNT, "default": 20 },
                "includeBody": boolean(),
                "filePaths": history(),
            }),
        ),
        read(
            "git_range_diff",
            "Show one commit, or compare base with head (default working tree). With head, mergeBase defaults true for a PR diff. Choose format patch, stat or names and optional filePaths.",
            false,
            &[],
            json!({
                "commit": revision(),
                "base": revision(),
                "head": revision(),
                "mergeBase": boolean(),
                "format": { "type": "string", "enum": ["patch", "stat", "names"] },
                "filePaths": history(),
            }),
        ),
        read(
            "git_file_content",
            "Read both text sides of the app’s Git file comparison in a project or registered worktree. staged:true compares HEAD with the index. staged:false compares the index with the working tree. maxChars applies to each side. Pass each side's nextOffset as oldOffset or newOffset to continue.",
            false,
            &["filePath", "staged"],
            json!({
                "filePath": text(),
                "staged": boolean(),
                "oldOffset": offset.clone(),
                "newOffset": offset,
                "maxChars": side_chars,
            }),
        ),
        write(
            "git_stage",
            "Stage or unstage changes for the next commit. Pass paths for specific files or all: true for every change; set unstage: true to move them out of the index instead. Non-destructive (does not touch file contents).",
            true,
            &[],
            json!({ "paths": paths(), "all": boolean(), "unstage": boolean() }),
        ),
        write(
            "git_commit",
            "Create a Git commit with the supplied message. Set addAll:true to stage all changes first. When committing a resolved pull-from-source merge, pass its stashCommit as reapplyStashCommit to restore local edits after the commit. Explain the commit to the user before applying it.",
            true,
            &["message"],
            json!({ "message": text(), "addAll": boolean(), "reapplyStashCommit": text() }),
        ),
        write(
            "git_discard",
            "DESTRUCTIVE: permanently delete uncommitted changes, reverting files to their last committed state. Discarded work cannot be recovered. Confirm with the user before calling. Pass either paths (specific files) or all: true — never both, and never neither.",
            false,
            &[],
            json!({ "paths": paths(), "all": boolean() }),
        ),
    ]
}

#[cfg(test)]
mod tests;
