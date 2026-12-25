//! Listing, creating, removing and merging worktrees.

use serde_json::{Value, json};

use super::git::{copy, positional, with_git_retry};
use super::host::{arg, object, text};
use super::*;
use crate::db::HOME_PROJECT_ID;
use crate::thread_commands::worktree_key;
use crate::worktree_location::directory_key;

impl AppControlsMcpServer {
    pub(super) fn worktree_tool(&self, name: &str, args: &Value) -> Option<Result<Value, String>> {
        let run: fn(&Self, &Value) -> Result<Value, String> = match name {
            "list_worktrees" => Self::list_worktrees,
            "create_worktree" => Self::create_worktree,
            "remove_worktree" => Self::remove_worktree,
            "merge_worktree" => Self::merge_worktree,
            _ => return None,
        };
        Some(
            positional(args, &["branch", "startPoint", "sourceBranch"])
                .and_then(|()| with_git_retry(name, name == "list_worktrees", || run(self, args))),
        )
    }

    fn list_worktrees(&self, args: &Value) -> Result<Value, String> {
        let id = arg(args, "projectId");
        let location = self.require_project(id)?["location"].take();
        let folders = self.recorded_thread_folders(id)?;
        let mut worktrees = match self.worktrees(&location) {
            Ok(worktrees) => worktrees,
            // Git knows no worktrees of a folder that is not a repository.
            Err(error) => {
                if !self.has_no_own_repository(id)? {
                    return Err(error);
                }
                Vec::new()
            }
        };
        let paths: Vec<&Value> = worktrees.iter().map(|w| &w["path"]).collect();
        // Change counts are extra; the list stands without them.
        let statuses = if paths.is_empty() {
            Value::Null
        } else {
            self.call_supervisor(
                "gitWorktreeStatusBatch",
                json!({ "projectLocation": location, "worktreePaths": paths }),
            )
            .unwrap_or_default()
        };
        let windows = location["kind"] == "windows";
        let same = |a: &Value, b: &Value| {
            worktree_key(arg(a, "path"), windows) == worktree_key(arg(b, "path"), windows)
        };
        let known = worktrees.len();
        for folder in &folders {
            if !worktrees[..known].iter().any(|tree| same(tree, folder)) {
                worktrees.push(json!({ "path": folder["path"], "branch": folder["branch"],
                    "commit": null, "isMain": false }));
            }
        }
        let rows: Vec<Value> = worktrees
            .iter()
            .map(|worktree| {
                let mut row = json!({
                    "path": worktree["path"],
                    "branch": worktree["branch"],
                    "commit": worktree["commit"],
                    "isMain": worktree["isMain"],
                });
                let status = &statuses["statuses"][worktree["path"].as_str().unwrap_or_default()];
                if !status.is_null() {
                    let count = |key: &str| status[key].as_array().map_or(0, Vec::len);
                    row["status"] = json!({
                        "branch": status["branch"],
                        "ahead": status["ahead"],
                        "behind": status["behind"],
                        "changed": count("staged") + count("unstaged"),
                    });
                }
                if let Some(folder) = folders.iter().find(|folder| same(folder, worktree)) {
                    row["repositories"] = folder["repositories"].clone();
                }
                row
            })
            .collect();
        Ok(json!({ "projectId": id, "count": rows.len(), "worktrees": rows }))
    }

    /// The thread folders that hold several repositories.
    fn recorded_thread_folders(&self, project_id: &str) -> Result<Vec<Value>, String> {
        let rows = self
            .db
            .worktree_repositories(None, Some(project_id))
            .map_err(|error| error.message)?;
        let mut folders: Vec<Value> = Vec::new();
        for row in rows.iter().filter(|row| row.state == "ready") {
            let entry = json!({ "repository": row.repository_id, "name": row.name,
                "folder": row.checkout_path });
            let known = folders
                .iter_mut()
                .find(|folder| folder["path"] == row.worktree_path.as_str());
            match known.and_then(|folder| folder["repositories"].as_array_mut()) {
                Some(repositories) => repositories.push(entry),
                None => folders.push(json!({ "path": row.worktree_path, "branch": row.branch,
                    "repositories": [entry] })),
            }
        }
        Ok(folders)
    }

    fn has_no_own_repository(&self, project_id: &str) -> Result<bool, String> {
        let layout = self.repository_layout(project_id)?;
        Ok(matches!(layout.as_str(), "folder" | "separate"))
    }

    fn create_worktree(&self, args: &Value) -> Result<Value, String> {
        let id = arg(args, "projectId");
        let project = self.require_project(id)?;
        if id == HOME_PROJECT_ID {
            return Err("Choose a Git project to create a worktree.".to_owned());
        }
        if self.has_no_own_repository(id)? {
            return Err("This project has several repositories and none of its own. Use create_thread with worktreeIsNewBranch: true and repositories.".to_owned());
        }
        let branch = args.get("branch").is_some();
        let path = args["path"].as_str();
        let create = args["createBranch"] == true;
        if !branch && (path.is_none() || create) {
            return Err(
                "Provide a checkout path or branch. Creating a branch requires a branch name."
                    .to_owned(),
            );
        }
        if args.get("startPoint").is_some() && !create {
            return Err("startPoint requires createBranch:true.".to_owned());
        }
        let transfer = args["transferUncommitted"] == true;
        if args["keepChangesInSource"] == true && !transfer {
            return Err("keepChangesInSource requires transferUncommitted:true.".to_owned());
        }
        let mut request = json!({
            "createBranch": create,
            "transferUncommitted": transfer,
            "keepChangesInSource": args["keepChangesInSource"] == true,
        });
        copy(
            args,
            &mut request,
            &["branch", "startPoint", "copyIgnoredPatterns"],
        );
        if let Some(path) = path {
            request["path"] = json!(resolve_path(&project["location"], path));
        }
        let settings = self.settings.read_redacted().map_err(|e| e.to_string())?;
        let mut result = self.add_worktree(&project, &settings, request)?;
        if !result.is_object() {
            result = json!({});
        }
        result["projectId"] = json!(id);
        Ok(result)
    }

    fn remove_worktree(&self, args: &Value) -> Result<Value, String> {
        let id = arg(args, "projectId");
        let location = self.require_project(id)?["location"].take();
        let worktree = self.registered_worktree(&location, arg(args, "worktreePath"))?;
        if worktree["isMain"] == true {
            return Err("Cannot remove the main worktree.".to_owned());
        }
        let branch = arg(&worktree, "branch");
        if let Some(expected) = args["expectedBranch"].as_str()
            && expected != branch
        {
            return Err(format!(
                "Expected worktree branch \"{expected}\", found \"{branch}\"."
            ));
        }
        let path = arg(&worktree, "path");
        let open = self.open_threads_in(&location, path)?;
        if !open.is_empty() {
            return Err(format!(
                "Cannot remove this worktree: it is still referenced by open thread(s): {}.",
                open.join(", ")
            ));
        }
        let delete_branch = args["deleteBranch"] == true;
        let mut request = json!({
            "projectLocation": location,
            "path": path,
            "force": args["force"] == true,
            "deleteBranch": delete_branch,
        });
        if !branch.is_empty() {
            request["expectedBranch"] = json!(branch);
        }
        if let Some(confirmed) = args.get("confirmedRepositoryWork") {
            request["confirmedRepositoryWork"] = confirmed.clone();
        }
        self.guarded("gitRemoveWorktree", request)?;
        let mut result = json!({ "projectId": id, "worktreePath": path, "removed": true });
        if !delete_branch {
            return Ok(result);
        }
        if branch.is_empty() || branch == "detached" {
            result["branchDeleted"] = json!(false);
            return Ok(result);
        }
        let listed = self.call_supervisor(
            "gitListBranches",
            json!({ "projectLocation": location, "includeRemote": false }),
        );
        result["branch"] = json!(branch);
        result["branchDeleted"] = listed
            .ok()
            .and_then(|listed| {
                let branches = listed["branches"].as_array()?;
                Some(json!(!branches.iter().any(|entry| entry["name"] == branch)))
            })
            .unwrap_or_default();
        Ok(result)
    }

    /// The open threads, of any project, that work in this folder.
    fn open_threads_in(&self, location: &Value, path: &str) -> Result<Vec<String>, String> {
        let windows = location["kind"] == "windows";
        let folder = |location: &Value| {
            let key = directory_key(location);
            (
                location["kind"].clone(),
                location["distro"].clone(),
                worktree_key(arg(location, key), windows),
            )
        };
        let target = folder(&crate::worktree_location::thread_location(
            location,
            &json!({ "worktreePath": path }),
        ));
        let projects = self.read_op("read_projects", json!({}))?;
        let threads = self.read_op("read_threads", json!({}))?;
        Ok(threads
            .as_array()
            .into_iter()
            .flatten()
            .filter(|thread| thread["archived"] != true)
            .filter(|thread| {
                projects
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|project| project["id"] == thread["projectId"])
                    .is_some_and(|project| {
                        folder(&crate::worktree_location::thread_location(
                            &project["location"],
                            thread,
                        )) == target
                    })
            })
            .filter_map(|thread| thread["id"].as_str().map(str::to_owned))
            .collect())
    }

    fn merge_worktree(&self, args: &Value) -> Result<Value, String> {
        let id = arg(args, "projectId");
        let location = self.require_project(id)?["location"].take();
        let info = self.registered_worktree(&location, arg(args, "worktreePath"))?;
        let worktree = crate::worktree_location::thread_location(
            &location,
            &json!({ "worktreePath": info["path"] }),
        );
        let action = arg(args, "action");
        let scope = json!({
            "projectId": id,
            "worktreePath": args["worktreePath"],
            "action": action,
        });
        if matches!(action, "abort" | "finish") {
            let mut request = json!({ "worktreeLocation": worktree });
            copy(args, &mut request, &["reapplyStashCommit"]);
            let method = if action == "abort" {
                "gitAbortMerge"
            } else {
                "gitFinishMerge"
            };
            return Ok(merged(scope, self.guarded(method, request)?));
        }
        let source = match args["sourceBranch"].as_str() {
            Some(branch) => branch.to_owned(),
            None => self.call_supervisor(
                "gitGetWorktreeSourceBranch",
                json!({ "projectLocation": location, "branch": info["branch"] }),
            )?["sourceBranch"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        };
        if source.is_empty() {
            return Err(format!(
                "Could not determine a source branch for worktree branch \"{}\".",
                arg(&info, "branch")
            ));
        }
        let result = if action == "pull_from_source" {
            self.guarded(
                "gitPullFromSource",
                json!({
                    "worktreeLocation": worktree,
                    "sourceBranch": source,
                    "preserveLocalChanges": args["preserveLocalChanges"] == true,
                }),
            )?
        } else {
            let mut request = json!({
                "projectLocation": location,
                "worktreeLocation": worktree,
                "worktreeBranch": info["branch"],
                "sourceBranch": source,
            });
            let commit = args["expectedWorktreeCommit"]
                .as_str()
                .or_else(|| info["commit"].as_str().filter(|c| is_full_commit(c)));
            if let Some(commit) = commit {
                request["expectedWorktreeCommit"] = json!(commit);
            }
            self.guarded("gitMergeToSource", request)?
        };
        let mut scope = scope;
        scope["sourceBranch"] = json!(source);
        Ok(merged(scope, result))
    }
}

fn merged(mut scope: Value, result: Value) -> Value {
    if let (Some(scope), Value::Object(result)) = (scope.as_object_mut(), result) {
        scope.extend(result);
    }
    scope
}

fn is_full_commit(commit: &str) -> bool {
    matches!(commit.len(), 40 | 64) && commit.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A relative worktree path is resolved against the project folder.
fn resolve_path(location: &Value, path: &str) -> String {
    let windows = location["kind"] == "windows";
    let absolute = path.starts_with('/')
        || (windows && (path.starts_with('\\') || path.as_bytes().get(1) == Some(&b':')));
    if absolute {
        return path.to_owned();
    }
    let key = directory_key(location);
    let separator = if windows { '\\' } else { '/' };
    let mut parts: Vec<&str> = arg(location, key)
        .trim_end_matches(['/', '\\'])
        .split(['/', '\\'])
        .collect();
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                if parts.len() > 1 {
                    parts.pop();
                }
            }
            part => parts.push(part),
        }
    }
    parts.join(&separator.to_string())
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let boolean = || json!({ "type": "boolean" });
    let spec = |name, description, read_only, direct, required: &[&str], properties: Value| {
        tool(
            name,
            "git",
            description,
            read_only,
            direct,
            object(required, properties),
        )
    };
    let merge_variant = |action: &str, mut properties: Value| {
        properties["action"] = json!({ "type": "string", "const": action });
        properties["projectId"] = text();
        properties["worktreePath"] = text();
        object(&["projectId", "worktreePath", "action"], properties)
    };
    vec![
        spec(
            "list_worktrees",
            "List a project's git worktrees (path, branch, commit, whether it is the main checkout), each enriched with a short change-count status when available. Read-only.",
            true,
            true,
            &["projectId"],
            json!({ "projectId": text() }),
        ),
        spec(
            "create_worktree",
            "Create a linked Git checkout without launching a thread. Pass branch to check out an existing branch or set createBranch:true with branch and an optional startPoint. Explicit path is resolved on the host. Otherwise the checkout follows the project's worktree placement settings. Set transferUncommitted:true to move local changes from the project checkout, or also set keepChangesInSource:true to copy them. Confirm before moving changes. The result reports the exact path and whether changes transferred. Use that path as existingWorktreePath in create_thread.",
            false,
            false,
            &["projectId"],
            json!({
                "projectId": text(),
                "path": text(),
                "branch": text(),
                "createBranch": boolean(),
                "startPoint": text(),
                "copyIgnoredPatterns": { "type": "array", "items": text() },
                "transferUncommitted": boolean(),
                "keepChangesInSource": boolean(),
            }),
        ),
        spec(
            "remove_worktree",
            "Remove a registered linked worktree. Confirm the exact checkout, branch, and any deletion of local changes with the user first. Pass expectedBranch to reject a changed checkout. force and deleteBranch default to false. Open threads block removal. Use delete_worktree_group when the user wants to remove the checkout and its linked conversations together. When a branch deletion is requested, branchDeleted reports the observed result or null if it could not be checked.",
            false,
            false,
            &["projectId", "worktreePath"],
            json!({
                "projectId": text(),
                "worktreePath": text(),
                "force": boolean(),
                "deleteBranch": boolean(),
                "expectedBranch": text(),
                "confirmedRepositoryWork": super::thread_lifecycle::confirmed_work_schema(),
            }),
        ),
        tool(
            "merge_worktree",
            "git",
            "Merge a registered worktree into its source branch, pull_from_source into it, or abort or finish an in-progress merge. The source branch is inferred unless you pass sourceBranch. Merge can require expectedWorktreeCommit to match. For pull_from_source, choose preserveLocalChanges to stash and restore local edits. When a pull returns stashCommit after a conflict, pass it as reapplyStashCommit when you finish or abort the merge. Explain the Git changes to the user before applying them.",
            false,
            false,
            json!({ "type": "object", "oneOf": [
                merge_variant("merge", json!({ "sourceBranch": text(), "expectedWorktreeCommit": text() })),
                merge_variant("pull_from_source", json!({ "sourceBranch": text(), "preserveLocalChanges": boolean() })),
                merge_variant("abort", json!({ "reapplyStashCommit": text() })),
                merge_variant("finish", json!({ "reapplyStashCommit": text() })),
            ]}),
        ),
    ]
}
