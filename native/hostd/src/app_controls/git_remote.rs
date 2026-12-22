//! `git_repository`, `git_branch` and `git_sync`.

use serde_json::{Value, json};

use super::git::{checkout_properties, copy, positional, with_git_retry};
use super::host::{arg, text};
use super::*;

impl AppControlsMcpServer {
    pub(super) fn git_remote_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        let run: fn(&Self, &Value, &McpThreadIdentity) -> Result<Value, String> = match name {
            "git_repository" => Self::git_repository,
            "git_branch" => Self::git_branch,
            "git_sync" => Self::git_sync,
            _ => return None,
        };
        Some(self.check_args(name, args).and_then(|()| {
            positional(args, &["branch", "remote", "url"])?;
            with_git_retry(name, false, || run(self, args, identity))
        }))
    }

    fn git_repository(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        if args["action"] == "init" {
            self.guarded("gitInit", checkout.request(json!({})))?;
            return Ok(checkout.answer(json!({ "action": "init", "initialized": true })));
        }
        self.guarded(
            "gitAddRemote",
            checkout.request(json!({ "remote": args["remote"], "url": args["url"] })),
        )?;
        Ok(checkout
            .answer(json!({ "action": "add_remote", "remote": args["remote"], "added": true })))
    }

    fn git_branch(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        let action = arg(args, "action");
        let branch = &args["branch"];
        match action {
            "list" => {
                let result = self.call_supervisor(
                    "gitListBranches",
                    checkout.request(json!({ "includeRemote": args["includeRemote"] != false })),
                )?;
                Ok(checkout.answer(result))
            }
            "delete" => {
                let mut request = json!({ "branch": branch, "force": args["force"] == true });
                copy(args, &mut request, &["remote"]);
                self.guarded("gitDeleteBranch", checkout.request(request))?;
                Ok(checkout.answer(json!({ "action": action, "branch": branch, "deleted": true })))
            }
            _ => {
                let mut result = self.guarded(
                    "gitSwitchBranch",
                    checkout.request(json!({ "branch": branch, "createNew": action == "create" })),
                )?;
                if !result.is_object() {
                    result = json!({});
                }
                result["switched"] = json!(true);
                Ok(checkout.answer(result))
            }
        }
    }

    fn git_sync(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        let action = arg(args, "action");
        let mut request = json!({});
        copy(args, &mut request, &["remote"]);
        let method = match action {
            "fetch" => {
                request["remote"] = json!(args["remote"].as_str().unwrap_or("origin"));
                request["prune"] = json!(args["prune"] == true);
                "gitFetch"
            }
            "pull" | "pull_rebase" => {
                request["preserveLocalChanges"] = json!(args["preserveLocalChanges"] == true);
                if action == "pull" {
                    "gitPull"
                } else {
                    "gitPullRebase"
                }
            }
            "push" => {
                copy(args, &mut request, &["branch", "setUpstream"]);
                "gitPush"
            }
            "sync" => "gitSync",
            _ => "gitSyncRebase",
        };
        let result = self.guarded(method, checkout.request(request))?;
        let mut answer = json!({ "action": action, "done": true });
        if matches!(action, "sync" | "sync_rebase")
            && let (Some(answer), Value::Object(result)) = (answer.as_object_mut(), result)
        {
            answer.extend(result);
        }
        Ok(checkout.answer(answer))
    }
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let boolean = || json!({ "type": "boolean" });
    let variant = |action: &[&str], required: &[&str], properties: Value| {
        let mut properties = checkout_properties(properties);
        properties["action"] = json!({ "type": "string", "enum": action });
        let mut required: Vec<&str> = required.to_vec();
        required.push("action");
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": required,
            "properties": properties,
        })
    };
    let one = |action: &'static str, required: &[&str], properties: Value| {
        let mut schema = variant(&[action], required, properties);
        schema["properties"]["action"] = json!({ "type": "string", "const": action });
        schema
    };
    let union = |variants: Vec<Value>| json!({ "type": "object", "oneOf": variants });
    let remote_fields = json!({ "remote": text(), "branch": text(), "setUpstream": boolean() });
    let with = |extra: (&str, Value)| {
        let mut properties = remote_fields.clone();
        properties[extra.0] = extra.1;
        properties
    };
    vec![
        tool(
            "git_repository",
            "git",
            "Initialize Git in an existing Poracode project or add a named remote to its repository. Supply remote and url for add_remote. Use create_project_directory or clone_project to register new project folders.",
            false,
            false,
            union(vec![
                one("init", &[], json!({})),
                one(
                    "add_remote",
                    &["remote", "url"],
                    json!({ "remote": text(), "url": text() }),
                ),
            ]),
        ),
        tool(
            "git_branch",
            "git",
            "List branches (includeRemote defaults to true), switch to an existing branch, create and switch to a new branch, or delete a local or remote branch. Use branch for switch, create or delete. Delete defaults to a non-forcing local delete. Pass remote to delete on that remote and confirm the exact intended branch with the user before deleting. Use delete_worktree_group for a worktree with linked threads.",
            false,
            false,
            union(vec![
                one(
                    "list",
                    &[],
                    json!({ "includeRemote": boolean(), "branch": text() }),
                ),
                one(
                    "switch",
                    &["branch"],
                    json!({ "includeRemote": boolean(), "branch": text() }),
                ),
                one(
                    "create",
                    &["branch"],
                    json!({ "includeRemote": boolean(), "branch": text() }),
                ),
                one(
                    "delete",
                    &["branch"],
                    json!({ "branch": text(), "force": boolean(), "remote": text() }),
                ),
            ]),
        ),
        tool(
            "git_sync",
            "git",
            "Exchange commits in a project or registered worktree. Use fetch (with optional prune), pull or pull_rebase (with optional preserveLocalChanges), or push (with optional branch and setUpstream). The app's sync and sync_rebase actions fetch, pull when behind, and push when ahead. The result reports which steps ran. The default remote is origin. Push and both sync actions may publish commits. An explicit user request to push or publish the named work authorizes that publication after its normal checks. Obtain authorization before publishing other work.",
            false,
            true,
            union(vec![
                one("fetch", &[], with(("prune", boolean()))),
                one("pull", &[], with(("preserveLocalChanges", boolean()))),
                one(
                    "pull_rebase",
                    &[],
                    with(("preserveLocalChanges", boolean())),
                ),
                one("push", &[], remote_fields.clone()),
                one("sync", &[], json!({ "remote": text() })),
                one("sync_rebase", &[], json!({ "remote": text() })),
            ]),
        ),
    ]
}
