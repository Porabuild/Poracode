//! Names, descriptions and input schemas of the pull request tools.

use super::get_pr::WAIT_MAX_SECONDS;
use super::*;
use std::sync::LazyLock;

const ATTACHMENT_MAX_FILES: u64 = 20;
const SHA: &str = "^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$";
const SHORT_SHA: &str = "^[0-9a-fA-F]{7,64}$";
const REVIEW_SUFFIX: &str = " Supports GitHub, GitLab, Forgejo/Gitea, Bitbucket Cloud, Azure DevOps and GitCafe according to review_repository capabilities. An explicit forgeAccount never falls back to another account. Unsupported operations fail without bypassing host policies.";

fn object(required: &[&str], properties: Value) -> Value {
    json!({
        "type": "object", "additionalProperties": false,
        "required": required, "properties": properties,
    })
}

fn string() -> Value {
    json!({ "type": "string" })
}

fn text(max: u64) -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": max })
}

fn non_empty() -> Value {
    json!({ "type": "string", "minLength": 1 })
}

fn id() -> Value {
    json!({ "type": "integer", "minimum": 1 })
}

fn boolean() -> Value {
    json!({ "type": "boolean" })
}

fn one_of(values: &[&str]) -> Value {
    json!({ "type": "string", "enum": values })
}

fn list(items: Value, min: u64, max: u64) -> Value {
    json!({ "type": "array", "items": items, "minItems": min, "maxItems": max })
}

/// `base` with the given properties added.
fn with(mut base: Value, properties: Value) -> Value {
    if let (Some(base), Value::Object(added)) = (base.as_object_mut(), properties) {
        base.extend(added);
    }
    base
}

fn account() -> Value {
    object(
        &["forge", "host", "login"],
        json!({
            "forge": one_of(&["github", "gitlab", "forgejo", "gitea", "bitbucket", "azure-devops", "gitcafe"]),
            "host": { "type": "string", "pattern": "^[Hh][Tt][Tt][Pp][Ss]://", "description": "Exact HTTPS deployment URL, including subpath or Azure organization." },
            "login": { "type": "string", "minLength": 1, "description": "Public account identity returned by review_repository; never a token." },
        }),
    )
}

fn scope_properties() -> Value {
    json!({
        "forgeAccount": account(),
        "forgeRepository": { "type": "string", "minLength": 1, "description": "Full repository namespace from review_repository. Pins writes to this repository if the project's remote or CLI default changes." },
    })
}

fn attachments() -> Value {
    list(
        object(
            &["path"],
            json!({
                "path": { "type": "string", "minLength": 1, "maxLength": 1024, "pattern": "^[^#\\r\\n]+$" },
                "alt": { "type": "string", "minLength": 1, "maxLength": 300, "pattern": "^[^\\r\\n]+$" },
            }),
        ),
        1,
        ATTACHMENT_MAX_FILES,
    )
}

/// The tools shared by the `gh_*` and `review_*` names:
/// (`gh_*` name, `review_*` name, description, required, properties).
fn shared() -> Vec<(
    &'static str,
    &'static str,
    &'static str,
    Vec<&'static str>,
    Value,
)> {
    vec![
        (
            "gh_get_pr",
            "review_get_pr",
            "Read one pull request. Returns core pr state, details, and merge-queue metadata (isMergeQueueEnabled, isInMergeQueue, mergeQueue, mergeQueueRemoval) when available; pass include to add checks, files, diff, and/or stack (diff is capped at 80000 characters). Checks come with a checksSummary count. Set waitForChecks: true to block until no check is pending or one fails (waitTimeoutSeconds, default 600), instead of polling or watching from a shell; checksSettled reports whether every check finished. Set waitForMergeQueue: true while a PR is queued to block until it merges, closes, leaves the merge queue (e.g. failed merge-group checks or conflict), or changes head, instead of polling or calling `gh event listen`; mergeQueueOutcome reports the terminal or stop reason. Read-only.",
            vec!["prNumber"],
            json!({
                "prNumber": id(),
                "include": { "type": "array", "items": one_of(&["details", "checks", "files", "diff", "stack"]) },
                "waitForChecks": boolean(),
                "waitForMergeQueue": boolean(),
                "waitTimeoutSeconds": { "type": "integer", "minimum": 1, "maximum": WAIT_MAX_SECONDS },
            }),
        ),
        (
            "gh_create_pr",
            "review_create_pr",
            "Pass attachments with checkout-relative path and optional alt for images or videos. Create a GitHub pull request from branch into baseBranch (defaults to the worktree's source branch). Consequential: this publishes a pull request others can see; explain it to the user first. Pass worktreePath to run from one of the project's worktrees.",
            vec!["branch", "title", "body"],
            json!({
                "worktreePath": non_empty(),
                "branch": non_empty(),
                "baseBranch": non_empty(),
                "title": non_empty(),
                "body": string(),
                "draft": boolean(),
                "attachments": attachments(),
            }),
        ),
        (
            "gh_attach_pr_files",
            "review_attach_pr_files",
            "Publish checkout-relative images or videos on an existing GitHub PR. Check the body before retrying partial uploads.",
            vec!["prNumber", "attachments"],
            json!({ "worktreePath": non_empty(), "prNumber": id(), "attachments": attachments() }),
        ),
        (
            "gh_pr_comment",
            "review_comment",
            "Post a comment on a pull request. Consequential: the comment is publicly visible; explain it to the user first.",
            vec!["prNumber", "body"],
            json!({ "prNumber": id(), "body": non_empty() }),
        ),
        (
            "gh_merge_pr",
            "review_merge_pr",
            "Set auto to enable (may merge immediately) or disable auto-merge, set queue to enqueue or dequeue from the merge queue, or omit both to merge now (automatically enqueuing on merge-queue repos). Merge a pull request into its base branch (method: merge, squash, or rebase; defaults to the user's Poracode setting). The user must explicitly request the merge, including by invoking finalize through merge; that request is authorization without another confirmation. Pass expectedHeadSha from the verified head to atomically reject a concurrent push. Never bypass branch protection. Read back pr.state and isInMergeQueue: GitHub may queue a merge instead of completing it immediately.",
            vec!["prNumber"],
            json!({
                "prNumber": id(),
                "auto": one_of(&["enable", "disable"]),
                "queue": one_of(&["enqueue", "dequeue"]),
                "method": one_of(&["merge", "squash", "rebase"]),
                "expectedHeadSha": { "type": "string", "pattern": SHA },
            }),
        ),
        (
            "gh_update_pr",
            "review_update_pr",
            "Change a pull request's state: close, reopen, ready (mark a draft ready for review), or update_branch (merge/rebase the base into the PR branch; set rebase: true to rebase). Consequential: explain it to the user first.",
            vec!["prNumber", "action"],
            json!({
                "prNumber": id(),
                "action": one_of(&["close", "reopen", "ready", "update_branch"]),
                "rebase": boolean(),
            }),
        ),
    ]
}

/// One variant of `review_manage`; mutations also take an operation key.
fn manage_action(action: &str, mutates: bool, required: &[&str], properties: Value) -> Value {
    let mut all_required = vec![
        "action",
        "projectId",
        "forgeAccount",
        "forgeRepository",
        "prNumber",
    ];
    let mut base = with(
        scope_properties(),
        json!({ "action": { "const": action }, "projectId": non_empty(), "prNumber": id() }),
    );
    if mutates {
        all_required.push("operationKey");
        base["operationKey"] = json!({ "type": "string", "minLength": 8, "maxLength": 128 });
    }
    all_required.extend(required);
    object(&all_required, with(base, properties))
}

fn manage_schema() -> Value {
    let names = list(text(255), 0, 50);
    let reviewers = list(
        object(&["id"], json!({ "id": text(512), "team": boolean() })),
        0,
        25,
    );
    let decision = || one_of(&["approve", "request-changes", "comment"]);
    let comment = object(
        &["path", "side", "line", "body"],
        json!({
            "path": text(4096),
            "side": one_of(&["LEFT", "RIGHT"]),
            "line": id(),
            "startLine": id(),
            "body": text(65_536),
        }),
    );
    let stack_pin = object(
        &["number", "headBranch", "headSha"],
        json!({
            "number": id(),
            "headBranch": non_empty(),
            "headSha": { "type": "string", "pattern": SHA },
        }),
    );
    json!({
        "type": "object",
        "oneOf": [
            manage_action("list_labels", false, &[], json!({})),
            manage_action("list_reviewers", false, &[], json!({ "query": { "type": "string", "maxLength": 200 } })),
            manage_action("viewed_files", false, &[], json!({})),
            manage_action("get_stack", false, &[], json!({})),
            manage_action("commit_diff", false, &["commit"], json!({ "commit": { "type": "string", "pattern": SHORT_SHA } })),
            manage_action("set_labels", true, &["add", "remove"], json!({ "add": names, "remove": names })),
            manage_action("request_reviewers", true, &["add", "remove"], json!({ "add": reviewers, "remove": reviewers })),
            manage_action("convert_to_draft", true, &[], json!({})),
            manage_action("set_file_viewed", true, &["path", "fingerprint"], json!({
                "path": text(4096),
                "fingerprint": { "type": ["string", "null"], "minLength": 1, "maxLength": 256 },
            })),
            manage_action("edit_comment", true, &["commentId", "body", "expectedBody"], json!({
                "commentId": text(256), "threadId": text(256), "body": non_empty(), "expectedBody": string(),
            })),
            manage_action("set_reaction", true, &["content", "reacted"], json!({
                "subjectId": text(256), "content": text(64), "reacted": boolean(),
            })),
            manage_action("submit_draft", true, &["decision", "body", "expectedHeadSha", "comments"], json!({
                "decision": decision(),
                "body": { "type": "string", "maxLength": 65_536 },
                "expectedHeadSha": { "type": "string", "pattern": SHORT_SHA },
                "comments": list(comment, 1, 100),
            })),
            manage_action("enqueue", true, &[], json!({
                "expectedHeadSha": { "type": "string", "pattern": SHA },
            })),
            manage_action("dequeue", true, &[], json!({})),
            manage_action("link_stack", true, &[], json!({})),
            manage_action("restack", true, &["expectedLayers"], json!({
                "expectedLayers": list(stack_pin.clone(), 1, 30),
                "targetBaseBranch": non_empty(),
            })),
            manage_action("merge_stack", true, &["expectedLayers"], json!({
                "stackNumber": id(),
                "expectedLayers": list(stack_pin, 1, 30),
                "method": one_of(&["merge", "squash", "rebase"]),
            })),
        ],
    })
}

fn actions_schema() -> Value {
    let variant = |action: &str, required: &[&str], properties: Value| {
        let mut all_required = vec!["action"];
        all_required.extend(required);
        let base = json!({
            "action": { "const": action },
            "projectId": non_empty(),
            "worktreePath": non_empty(),
            "ghAccount": object(&["host", "login"], json!({ "host": non_empty(), "login": non_empty() })),
        });
        object(&all_required, with(base, properties))
    };
    json!({
        "type": "object",
        "oneOf": [
            variant("list_workflows", &[], json!({})),
            variant("list_runs", &[], json!({ "workflowId": id() })),
            variant("get_log", &["runId"], json!({
                "runId": id(), "jobId": id(), "failedOnly": boolean(),
                "maxChars": { "type": "integer", "minimum": 1000, "maximum": 200_000 },
            })),
            variant("get_run", &["runId"], json!({ "runId": id() })),
            variant("get_definition", &["workflowId"], json!({ "workflowId": id(), "ref": non_empty() })),
            variant("dispatch", &["workflowId"], json!({
                "workflowId": id(), "ref": non_empty(),
                "inputs": { "type": "object", "additionalProperties": string() },
            })),
            variant("rerun", &["runId"], json!({ "runId": id(), "failedOnly": boolean() })),
            variant("cancel", &["runId"], json!({ "runId": id() })),
            variant("delete", &["runId"], json!({ "runId": id() })),
        ],
    })
}

/// `projectId` is never required: it defaults to the calling thread's project.
fn project_object(required: &[&str], properties: Value) -> Value {
    object(
        required,
        with(json!({ "projectId": non_empty() }), properties),
    )
}

pub(in crate::app_controls) fn specs() -> Vec<ToolSpec> {
    let spec = |name, description, read_only, direct, schema| {
        tool(name, "reviews", description, read_only, direct, schema)
    };
    let mut specs = vec![
        tool(
            "gh_list_prs",
            "reviews",
            "List the project's GitHub pull requests (with author, additions/deletions, review status, and the viewer's login) via the `gh` CLI. Read-only.",
            true,
            true,
            project_object(&[], json!({})),
        ),
        tool(
            "review_list_prs",
            "reviews",
            "List a project's reviews by state. Set state to closed, merged, or all where supported. Use the public account and repository from review_repository to select a source explicitly.",
            true,
            false,
            project_object(
                &[],
                with(
                    scope_properties(),
                    json!({ "state": { "type": "string", "enum": ["open", "closed", "merged", "all"], "default": "open" } }),
                ),
            ),
        ),
    ];
    for (gh, review, description, required, properties) in shared() {
        let read_only = gh == "gh_get_pr";
        specs.push(spec(
            gh,
            description,
            read_only,
            read_only,
            project_object(&required, properties.clone()),
        ));
        specs.push(spec(
            review,
            REVIEW_DESCRIPTIONS[review],
            read_only,
            false,
            project_object(&required, with(scope_properties(), properties)),
        ));
    }
    let scoped = |required: &[&str], properties: Value| {
        project_object(required, with(scope_properties(), properties))
    };
    specs.extend([
        tool(
            "review_repository",
            "reviews",
            "Discover the project's source host, full repository identity, current public account and supported review operations. Credentials stay in the host. Read-only.",
            true,
            false,
            scoped(&[], json!({})),
        ),
        tool(
            "review_threads",
            "reviews",
            "Read review conversations, resolution state and file locations. Read-only.",
            true,
            false,
            scoped(&["prNumber"], json!({ "prNumber": id() })),
        ),
        tool(
            "review_submit",
            "reviews",
            "Submit an approval, a change request or a review comment where supported. Publishes feedback; the user's request must authorize it. Review bodies are required except for approvals.",
            false,
            false,
            scoped(
                &["prNumber", "decision", "body"],
                json!({
                    "prNumber": id(),
                    "decision": one_of(&["approve", "request-changes", "comment"]),
                    "body": string(),
                }),
            ),
        ),
        tool(
            "review_edit",
            "reviews",
            "Update a PR/MR title, body or target branch where supported. Publishes the change; the user's request must authorize it. Supply at least one field.",
            false,
            false,
            scoped(
                &["prNumber"],
                json!({ "prNumber": id(), "title": non_empty(), "body": string(), "baseBranch": non_empty() }),
            ),
        ),
        tool(
            "review_manage",
            "reviews",
            "Use the app's account-scoped review controls. Pass the exact forgeAccount and forgeRepository returned by review_repository, plus projectId and prNumber. list_labels and list_reviewers return eligible choices. commit_diff reads one commit. viewed_files returns file marks and current fingerprints. get_stack returns the PR's native or branch-chain stack. Mutations can set_labels, request_reviewers, convert_to_draft, set_file_viewed, edit_comment, set_reaction, submit_draft with inline comments and the expected head, enqueue, dequeue, link_stack, restack, or merge_stack. Use a null fingerprint to clear a viewed mark. The user's request must authorize published changes. Reuse the same operationKey if a mutation's response is lost.",
            false,
            false,
            manage_schema(),
        ),
        tool(
            "github_actions",
            "reviews",
            "List GitHub Actions workflows or runs, inspect a run or workflow definition, read logs with get_log (runId, optional jobId, failedOnly defaults true, maxChars limits the tail), dispatch a workflow, rerun, cancel, or delete a run. The owning project provides the repository and default account. Run-changing actions require the user's authorization.",
            false,
            false,
            actions_schema(),
        ),
    ]);
    specs
}

/// The `review_*` wording of each shared description, built once: tool
/// descriptions are `'static`.
static REVIEW_DESCRIPTIONS: LazyLock<HashMap<&'static str, &'static str>> = LazyLock::new(|| {
    shared()
        .into_iter()
        .map(|(_, review, description, ..)| {
            let text = description
                .replace("GitHub", "source-host")
                .replace("via the `gh` CLI", "using the host integration");
            let text: &'static str = Box::leak(format!("{text}{REVIEW_SUFFIX}").into_boxed_str());
            (review, text)
        })
        .collect()
});
