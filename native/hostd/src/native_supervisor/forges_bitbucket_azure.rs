//! Bitbucket Cloud and Azure DevOps REST review/mutation handlers for `ForgeService`.
//!
//! Keeps Bitbucket (`api.bitbucket.org/2.0`, braced UUID reviewers, inline
//! `from`/`to` anchors, decline/draft transitions) and Azure DevOps
//! (`{project}/_apis/git/repositories/{repo}`, `api-version=7.1` /
//! `7.1-preview.1`, vote-based reviews, PR labels via project tags, team/member
//! reviewers, `az` CLI fallback token) isolated cleanly from GitHub/GitLab/Gitea.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde_json::{Map, Value, json};

use super::binary_exec;
use super::forges::{
    ForgeKind, ForgeService, Invocation, Place, ResolvedRepo, RunError, map_pr_state,
    resolve_binary, url_encode,
};

const AZURE_RESOURCE_ID: &str = "499b84ac-1321-427f-aa17-267ca6975798";
const AZURE_API_VERSION: &str = "7.1";
const AZURE_PREVIEW_VERSION: &str = "7.1-preview.1";
const AZURE_DIFF_LIMIT: usize = 50 * 1024 * 1024;
const AZURE_LABEL_LIMIT: usize = 300;
const AZURE_MEMBER_LIMIT: usize = 200;
const AZURE_TEAM_LIMIT: usize = 100;
const REVIEWER_CANDIDATE_LIMIT: usize = 50;

/// Encode a `owner/repo` path one `/` segment at a time (Bitbucket Cloud).
fn encode_repo_segments(repository: &str) -> String {
    repository
        .split('/')
        .map(url_encode)
        .collect::<Vec<_>>()
        .join("/")
}

/// Split `{project}/{repo}` for Azure DevOps and URL-encode both segments.
fn azure_project_and_repo(repo: &ResolvedRepo) -> Result<(String, String, String, String), String> {
    let mut parts = repo.repository.split('/');
    let project = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or("");
    if project.is_empty() || name.is_empty() || parts.next().is_some() {
        return Err("Invalid Azure DevOps repository format; expected <project>/<repo>".to_owned());
    }
    let enc_project = url_encode(project);
    let enc_name = url_encode(name);
    let repo_prefix = format!("{enc_project}/_apis/git/repositories/{enc_name}");
    Ok((enc_project, enc_name, project.to_owned(), repo_prefix))
}

fn bitbucket_pr_base(root: &str, repo: &ResolvedRepo, pr_number: Option<u64>) -> String {
    let encoded_repo = encode_repo_segments(&repo.repository);
    match pr_number {
        Some(n) => format!("{root}/repositories/{encoded_repo}/pullrequests/{n}"),
        None => format!("{root}/repositories/{encoded_repo}/pullrequests"),
    }
}

fn azure_url(root: &str, path: &str, query: &[(&str, &str)]) -> String {
    let mut serializer = form_urlencoded::Serializer::new(String::new());
    let has_version = query.iter().any(|(k, _)| *k == "api-version");
    if !has_version {
        serializer.append_pair("api-version", AZURE_API_VERSION);
    }
    for (k, v) in query {
        serializer.append_pair(k, v);
    }
    let base = root.trim_end_matches('/');
    let rel = path.trim_start_matches('/');
    format!("{base}/{rel}?{}", serializer.finish())
}

/// Resolve an Azure DevOps bearer token via the `az` CLI (`az account get-access-token`).
pub(super) fn azure_cli_access_token(svc: &ForgeService, place: &Place) -> Result<String, String> {
    let mut invocation = Invocation::new(
        "az",
        &[
            "account",
            "get-access-token",
            "--resource",
            AZURE_RESOURCE_ID,
            "--output",
            "json",
        ],
    );
    invocation.timeout = Duration::from_secs(15);
    let output = match svc.runtime.run(place, &invocation) {
        Ok(output) => output,
        Err(RunError::Missing) => {
            return Err(
                "Missing Azure DevOps credentials: set AZURE_DEVOPS_EXT_PAT or sign in with `az login`"
                    .to_owned(),
            );
        }
        Err(RunError::Failed(message)) => return Err(message),
    };
    // The output can hold a token, so no part of it reaches the message.
    let failed = || "Azure CLI authentication failed; run `az login`".to_owned();
    if !output.success() {
        return Err(failed());
    }
    let parsed: Value = serde_json::from_str(&output.stdout).map_err(|_| failed())?;
    let token = parsed["accessToken"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(failed)?;
    Ok(format!("Bearer {token}"))
}

// ── Shared mappers ────────────────────────────────────────────────────────

fn bitbucket_author(raw: &Value) -> Value {
    let login = raw["uuid"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| raw["nickname"].as_str().filter(|s| !s.is_empty()))
        .or_else(|| raw["display_name"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("unknown");
    let mut obj = Map::new();
    obj.insert("login".into(), json!(login));
    if let Some(avatar) = raw["links"]["avatar"]["href"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        obj.insert("avatarUrl".into(), json!(avatar));
    }
    Value::Object(obj)
}

fn bitbucket_is_user(raw: &Value, login: Option<&str>) -> bool {
    let Some(login) = login.filter(|s| !s.is_empty()) else {
        return false;
    };
    [
        raw["uuid"].as_str(),
        raw["nickname"].as_str(),
        raw["account_id"].as_str(),
        raw["username"].as_str(),
    ]
    .into_iter()
    .flatten()
    .any(|v| v == login)
}

fn bitbucket_reviewer(raw: &Value) -> Option<Value> {
    let id = raw["uuid"].as_str().filter(|s| !s.is_empty())?;
    let login = raw["nickname"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(id);
    let mut obj = Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("login".into(), json!(login));
    if let Some(name) = raw["display_name"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("name".into(), json!(name));
    }
    if let Some(avatar) = raw["links"]["avatar"]["href"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        obj.insert("avatarUrl".into(), json!(avatar));
    }
    Some(Value::Object(obj))
}

fn bitbucket_comment_json(raw: &Value) -> Value {
    let id = raw["id"]
        .as_u64()
        .map(|n| n.to_string())
        .or_else(|| raw["id"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "0".to_owned());
    let mut obj = Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("author".into(), bitbucket_author(&raw["user"]));
    obj.insert(
        "body".into(),
        json!(raw["content"]["raw"].as_str().unwrap_or_default()),
    );
    obj.insert(
        "createdAt".into(),
        json!(raw["created_on"].as_str().unwrap_or_default()),
    );
    if let Some(url) = raw["links"]["html"]["href"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        obj.insert("url".into(), json!(url));
    }
    Value::Object(obj)
}

fn bitbucket_pr_json(repo: &ResolvedRepo, r: &Value) -> Value {
    let state_str = r["state"].as_str().unwrap_or("OPEN");
    let draft = r["draft"].as_bool().unwrap_or(false);
    let mapped_state = map_pr_state(state_str, draft);
    let changes_requested = r["participants"]
        .as_array()
        .is_some_and(|parts| parts.iter().any(|p| p["state"] == "changes_requested"));

    let same_repo = r["source"]["repository"]["full_name"]
        .as_str()
        .is_some_and(|full| full.eq_ignore_ascii_case(&repo.repository));
    let source_json = repo.to_pr_source_json(same_repo);

    let mut pr = Map::new();
    pr.insert("source".into(), source_json);
    pr.insert("number".into(), json!(r["id"].as_u64().unwrap_or(0)));
    pr.insert(
        "title".into(),
        json!(r["title"].as_str().unwrap_or_default()),
    );
    pr.insert(
        "url".into(),
        json!(r["links"]["html"]["href"].as_str().unwrap_or_default()),
    );
    pr.insert(
        "baseBranch".into(),
        json!(
            r["destination"]["branch"]["name"]
                .as_str()
                .unwrap_or("main")
        ),
    );
    if let Some(sha) = r["source"]["commit"]["hash"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        pr.insert("headSha".into(), json!(sha));
    }
    pr.insert("isDraft".into(), json!(draft));
    pr.insert("state".into(), json!(mapped_state));
    pr.insert(
        "updatedAt".into(),
        json!(r["updated_on"].as_str().unwrap_or_default()),
    );
    let viewer_login = repo.account.as_ref().map(|a| a.login.as_str());
    pr.insert(
        "viewerDidAuthor".into(),
        json!(bitbucket_is_user(&r["author"], viewer_login)),
    );
    pr.insert("mergeable".into(), json!("UNKNOWN"));
    pr.insert(
        "mergeStateStatus".into(),
        json!(if draft {
            "DRAFT"
        } else if changes_requested {
            "BLOCKED"
        } else {
            "UNKNOWN"
        }),
    );
    if changes_requested {
        pr.insert("reviewDecision".into(), json!("CHANGES_REQUESTED"));
    }
    if let (Some(src_uuid), Some(dst_uuid)) = (
        r["source"]["repository"]["uuid"]
            .as_str()
            .filter(|s| !s.is_empty()),
        r["destination"]["repository"]["uuid"]
            .as_str()
            .filter(|s| !s.is_empty()),
    ) {
        pr.insert("isCrossRepository".into(), json!(src_uuid != dst_uuid));
    } else if let (Some(src_full), Some(dst_full)) = (
        r["source"]["repository"]["full_name"]
            .as_str()
            .filter(|s| !s.is_empty()),
        r["destination"]["repository"]["full_name"]
            .as_str()
            .filter(|s| !s.is_empty()),
    ) {
        pr.insert(
            "isCrossRepository".into(),
            json!(!src_full.eq_ignore_ascii_case(dst_full)),
        );
    }
    Value::Object(pr)
}

fn azure_author(raw: &Value) -> Value {
    let login = raw["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| raw["uniqueName"].as_str().filter(|s| !s.is_empty()))
        .or_else(|| raw["displayName"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("unknown");
    let mut obj = Map::new();
    obj.insert("login".into(), json!(login));
    if let Some(avatar) = raw["imageUrl"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("avatarUrl".into(), json!(avatar));
    }
    Value::Object(obj)
}

fn azure_reviewer_json(raw: &Value, team_override: Option<bool>) -> Option<Value> {
    let id = raw["id"].as_str().filter(|s| !s.is_empty())?;
    let team = team_override.unwrap_or_else(|| raw["isContainer"].as_bool().unwrap_or(false));
    let login = raw["uniqueName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| raw["displayName"].as_str().filter(|s| !s.is_empty()))
        .or_else(|| raw["name"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or(id);
    let mut obj = Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("login".into(), json!(login));
    let name = raw["displayName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| raw["name"].as_str().filter(|s| !s.is_empty()));
    if let Some(n) = name {
        obj.insert("name".into(), json!(n));
    }
    if let Some(avatar) = raw["imageUrl"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("avatarUrl".into(), json!(avatar));
    }
    if team {
        obj.insert("team".into(), json!(true));
    }
    Some(Value::Object(obj))
}

fn azure_labels(raw: &Value) -> Vec<Value> {
    raw.as_array()
        .map(|arr| {
            arr.iter()
                .filter(|item| item["active"].as_bool() != Some(false))
                .filter_map(|item| {
                    item["name"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(|name| json!({ "name": name }))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn azure_pr_json(repo: &ResolvedRepo, r: &Value) -> Result<Value, String> {
    let (enc_project, enc_name, _, _) = azure_project_and_repo(repo)?;
    let pr_id = r["pullRequestId"].as_u64().unwrap_or(0);
    let draft = r["isDraft"].as_bool().unwrap_or(false);
    let status = r["status"].as_str().unwrap_or("active");
    let mapped_state = match status {
        "completed" => "merged",
        "abandoned" => "closed",
        _ if draft => "draft",
        _ => "open",
    };
    let source_json = repo.to_pr_source_json(r["forkSource"].is_null());
    let target_branch = r["targetRefName"]
        .as_str()
        .unwrap_or("")
        .strip_prefix("refs/heads/")
        .unwrap_or_else(|| r["targetRefName"].as_str().unwrap_or("main"));
    let viewer_login = repo.account.as_ref().map(|a| a.login.as_str());
    let created_by = azure_author(&r["createdBy"]);
    let viewer_did_author = viewer_login.is_some_and(|vl| created_by["login"].as_str() == Some(vl));
    let merge_status = r["mergeStatus"].as_str().unwrap_or("");
    let mergeable = match merge_status {
        "conflicts" => "CONFLICTING",
        "succeeded" => "MERGEABLE",
        _ => "UNKNOWN",
    };
    let merge_state_status = if draft {
        "DRAFT"
    } else if merge_status == "conflicts" {
        "DIRTY"
    } else {
        "UNKNOWN"
    };

    let mut pr = Map::new();
    pr.insert("source".into(), source_json);
    pr.insert("number".into(), json!(pr_id));
    pr.insert(
        "title".into(),
        json!(r["title"].as_str().unwrap_or_default()),
    );
    pr.insert(
        "url".into(),
        json!(format!(
            "{}/{enc_project}/_git/{enc_name}/pullrequest/{pr_id}",
            repo.host.trim_end_matches('/')
        )),
    );
    pr.insert("baseBranch".into(), json!(target_branch));
    if let Some(sha) = r["lastMergeSourceCommit"]["commitId"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        pr.insert("headSha".into(), json!(sha));
    }
    pr.insert("isDraft".into(), json!(draft));
    pr.insert("state".into(), json!(mapped_state));
    pr.insert(
        "updatedAt".into(),
        json!(
            r["closedDate"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| r["creationDate"].as_str())
                .unwrap_or_default()
        ),
    );
    pr.insert("viewerDidAuthor".into(), json!(viewer_did_author));
    pr.insert("mergeable".into(), json!(mergeable));
    pr.insert("mergeStateStatus".into(), json!(merge_state_status));
    Ok(Value::Object(pr))
}

fn azure_comment_json(raw: &Value, thread_id: &str) -> Value {
    let cid = raw["id"]
        .as_u64()
        .map(|n| n.to_string())
        .or_else(|| raw["id"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "0".to_owned());
    json!({
        "id": format!("{thread_id}:{cid}"),
        "author": azure_author(&raw["author"]),
        "body": raw["content"].as_str().unwrap_or_default(),
        "createdAt": raw["publishedDate"].as_str().unwrap_or_default(),
    })
}

fn normalized_check(name: &str, status: &str, url: Option<&str>) -> Value {
    let lower = status.to_ascii_lowercase();
    let conclusion = if matches!(
        lower.as_str(),
        "success" | "successful" | "succeeded" | "passed" | "approved"
    ) {
        "SUCCESS"
    } else if matches!(
        lower.as_str(),
        "failure" | "failed" | "error" | "errored" | "rejected" | "broken"
    ) {
        "FAILURE"
    } else if matches!(lower.as_str(), "cancelled" | "canceled" | "stopped") {
        "CANCELLED"
    } else if matches!(lower.as_str(), "skipped" | "not_applicable") {
        "SKIPPED"
    } else {
        ""
    };
    let state = if conclusion.is_empty() {
        "PENDING"
    } else {
        "COMPLETED"
    };
    let mut obj = Map::new();
    obj.insert("name".into(), json!(name));
    obj.insert("state".into(), json!(state));
    obj.insert("conclusion".into(), json!(conclusion));
    if let Some(u) = url.filter(|s| !s.is_empty()) {
        obj.insert("url".into(), json!(u));
    }
    Value::Object(obj)
}

fn bitbucket_inline_anchor(draft: &Value) -> Result<Value, String> {
    let path = draft["path"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Draft comment path is required".to_owned())?;
    let line = draft["line"]
        .as_u64()
        .ok_or_else(|| "Draft comment line is required".to_owned())?;
    let is_left = draft["side"].as_str() == Some("LEFT");
    let (line_key, start_key) = if is_left {
        ("from", "start_from")
    } else {
        ("to", "start_to")
    };
    let mut obj = Map::new();
    obj.insert("path".into(), json!(path));
    obj.insert(line_key.into(), json!(line));
    if let Some(start) = draft["startLine"].as_u64()
        && start < line
    {
        obj.insert(start_key.into(), json!(start));
    }
    Ok(Value::Object(obj))
}

fn azure_thread_context(draft: &Value) -> Result<Value, String> {
    let path = draft["path"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Draft comment path is required".to_owned())?;
    let line = draft["line"]
        .as_u64()
        .ok_or_else(|| "Draft comment line is required".to_owned())?;
    let start_line = draft["startLine"]
        .as_u64()
        .filter(|s| *s < line)
        .unwrap_or(line);
    let start = json!({ "line": start_line, "offset": 1 });
    let end = json!({ "line": line, "offset": 1 });
    let file_path = format!("/{}", path.trim_start_matches('/'));
    if draft["side"].as_str() == Some("LEFT") {
        Ok(json!({
            "filePath": file_path,
            "leftFileStart": start,
            "leftFileEnd": end,
        }))
    } else {
        Ok(json!({
            "filePath": file_path,
            "rightFileStart": start,
            "rightFileEnd": end,
        }))
    }
}

type ReviewerSide = Vec<(String, bool)>;

fn net_reviewer_changes(params: &Value) -> (ReviewerSide, ReviewerSide) {
    let parse_side = |key: &str| -> ReviewerSide {
        params[key]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| {
                        let id = v["id"].as_str().map(str::trim).filter(|s| !s.is_empty())?;
                        let team = v["team"].as_bool().unwrap_or(false);
                        Some((id.to_owned(), team))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let raw_add = parse_side("add");
    let raw_remove = parse_side("remove");
    let add_keys: BTreeSet<(bool, String)> =
        raw_add.iter().map(|(id, t)| (*t, id.clone())).collect();
    let remove_keys: BTreeSet<(bool, String)> =
        raw_remove.iter().map(|(id, t)| (*t, id.clone())).collect();

    let mut seen_add = BTreeSet::new();
    let mut net_add = Vec::new();
    for (id, team) in raw_add {
        let key = (team, id.clone());
        if !remove_keys.contains(&key) && seen_add.insert(key) {
            net_add.push((id, team));
        }
    }

    let mut seen_remove = BTreeSet::new();
    let mut net_remove = Vec::new();
    for (id, team) in raw_remove {
        let key = (team, id.clone());
        if !add_keys.contains(&key) && seen_remove.insert(key) {
            net_remove.push((id, team));
        }
    }
    (net_add, net_remove)
}

// ── List / Read operations ────────────────────────────────────────────────

pub(super) fn list_prs(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    state: &str,
    branch: Option<&str>,
) -> Result<Vec<Value>, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let states: &[&str] = match state {
                "open" => &["OPEN"],
                "closed" => &["DECLINED", "SUPERSEDED"],
                "merged" => &["MERGED"],
                _ => &["OPEN", "MERGED", "DECLINED", "SUPERSEDED"],
            };
            let mut query = form_urlencoded::Serializer::new(String::new());
            query.append_pair("pagelen", "100");
            query.append_pair("sort", "-updated_on");
            query.append_pair("fields", "+values.reviewers,+values.participants");
            if let Some(b) = branch {
                let q = format!(
                    "source.branch.name={}",
                    serde_json::to_string(b).unwrap_or_default()
                );
                query.append_pair("q", &q);
            }
            for s in states {
                query.append_pair("state", s);
            }
            let url = format!(
                "{}?{}",
                bitbucket_pr_base(&root, repo, None),
                query.finish()
            );
            let raw = svc.http_json(repo, "GET", &url, None)?;
            let viewer_login = repo.account.as_ref().map(|a| a.login.as_str());
            let rows = raw["values"].as_array().cloned().unwrap_or_default();
            Ok(rows
                .into_iter()
                .map(|r| {
                    let pr = bitbucket_pr_json(repo, &r);
                    let head_branch = r["source"]["branch"]["name"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned();
                    let decided: BTreeSet<String> = r["participants"]
                        .as_array()
                        .map(|parts| {
                            parts
                                .iter()
                                .filter(|p| {
                                    p["approved"].as_bool() == Some(true)
                                        || p["state"].as_str().is_some_and(|s| !s.is_empty())
                                })
                                .filter_map(|p| p["user"]["uuid"].as_str().map(str::to_owned))
                                .collect()
                        })
                        .unwrap_or_default();
                    let review_requested = r["reviewers"].as_array().is_some_and(|revs| {
                        revs.iter().any(|rev| {
                            let uuid = rev["uuid"].as_str().unwrap_or("");
                            !uuid.is_empty()
                                && !decided.contains(uuid)
                                && bitbucket_is_user(rev, viewer_login)
                        })
                    });
                    json!({
                        "pr": pr,
                        "headBranch": head_branch,
                        "author": bitbucket_author(&r["author"]),
                        "additions": 0,
                        "deletions": 0,
                        "repository": repo.repository,
                        "reviewRequested": review_requested,
                    })
                })
                .collect())
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let az_status = match state {
                "open" => "active",
                "closed" => "abandoned",
                "merged" => "completed",
                _ => "all",
            };
            let source_ref = branch.map(|b| format!("refs/heads/{b}"));
            let mut items = Vec::new();
            let mut skip = 0usize;
            while skip < 10_000 {
                let skip_str = skip.to_string();
                let mut query = vec![
                    ("searchCriteria.status", az_status),
                    ("$top", "100"),
                    ("$skip", skip_str.as_str()),
                ];
                if let Some(ref sref) = source_ref {
                    query.push(("searchCriteria.sourceRefName", sref.as_str()));
                }
                let url = azure_url(&root, &format!("{repo_prefix}/pullRequests"), &query);
                let raw = svc.http_json(repo, "GET", &url, None)?;
                let batch = raw["value"].as_array().cloned().unwrap_or_default();
                let len = batch.len();
                items.extend(batch);
                if len < 100 {
                    break;
                }
                skip += 100;
            }
            let viewer_login = repo.account.as_ref().map(|a| a.login.as_str());
            let mut out = Vec::with_capacity(items.len());
            for r in items {
                let pr = azure_pr_json(repo, &r)?;
                let head_branch = r["sourceRefName"]
                    .as_str()
                    .unwrap_or("")
                    .strip_prefix("refs/heads/")
                    .unwrap_or_else(|| r["sourceRefName"].as_str().unwrap_or(""))
                    .to_owned();
                let review_requested = r["reviewers"].as_array().is_some_and(|revs| {
                    revs.iter().any(|u| {
                        u["vote"].as_i64().unwrap_or(0) == 0
                            && viewer_login
                                .is_some_and(|vl| azure_author(u)["login"].as_str() == Some(vl))
                    })
                });
                let mut summary = Map::new();
                summary.insert("pr".into(), pr);
                if r["labels"].is_array() {
                    summary.insert("labels".into(), Value::Array(azure_labels(&r["labels"])));
                }
                summary.insert("headBranch".into(), json!(head_branch));
                summary.insert("author".into(), azure_author(&r["createdBy"]));
                summary.insert("additions".into(), json!(0));
                summary.insert("deletions".into(), json!(0));
                summary.insert("repository".into(), json!(repo.repository));
                summary.insert("reviewRequested".into(), json!(review_requested));
                out.push(Value::Object(summary));
            }
            Ok(out)
        }
        _ => Err("list_prs called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn get_pr_checks_for_pr(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
) -> Result<Vec<Value>, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let url = format!(
                "{}/statuses?pagelen=100",
                bitbucket_pr_base(&root, repo, Some(pr_number))
            );
            let raw = svc.http_json(repo, "GET", &url, None)?;
            Ok(raw["values"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .map(|s| {
                            let name = s["name"]
                                .as_str()
                                .filter(|n| !n.is_empty())
                                .or_else(|| s["key"].as_str())
                                .unwrap_or("check");
                            normalized_check(
                                name,
                                s["state"].as_str().unwrap_or(""),
                                s["url"].as_str(),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default())
        }
        ForgeKind::AzureDevOps => {
            let (enc_project, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let pr_url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}"),
                &[],
            );
            let pr = svc.http_json(repo, "GET", &pr_url, None)?;
            let statuses_url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}/statuses"),
                &[],
            );
            let statuses = svc.http_json(repo, "GET", &statuses_url, None)?;
            let mut latest: BTreeMap<String, Value> = BTreeMap::new();
            let mut status_rows = statuses["value"].as_array().cloned().unwrap_or_default();
            status_rows.sort_by_key(|s| s["id"].as_u64().unwrap_or(0));
            for s in status_rows {
                let genre = s["context"]["genre"].as_str().unwrap_or("");
                let name = s["context"]["name"].as_str().unwrap_or("");
                latest.insert(format!("{genre}/{name}"), s);
            }
            let mut checks: Vec<Value> = latest
                .into_iter()
                .map(|(name, s)| {
                    normalized_check(
                        &name,
                        s["state"].as_str().unwrap_or(""),
                        s["targetUrl"].as_str(),
                    )
                })
                .collect();

            if let Some(project_id) = pr["repository"]["project"]["id"]
                .as_str()
                .filter(|s| !s.is_empty())
            {
                let artifact_id =
                    format!("vstfs:///CodeReview/CodeReviewId/{project_id}/{pr_number}");
                let policies_url = azure_url(
                    &root,
                    &format!("{enc_project}/_apis/policy/evaluations"),
                    &[
                        ("api-version", AZURE_PREVIEW_VERSION),
                        ("artifactId", &artifact_id),
                    ],
                );
                if let Ok(policies_json) = svc.http_json(repo, "GET", &policies_url, None)
                    && let Some(arr) = policies_json["value"].as_array()
                {
                    for p in arr {
                        let cfg = &p["configuration"];
                        if cfg["isEnabled"].as_bool() != Some(false)
                            && cfg["isBlocking"].as_bool() == Some(true)
                        {
                            let display_name = cfg["type"]["displayName"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .unwrap_or("Policy");
                            checks.push(normalized_check(
                                display_name,
                                p["status"].as_str().unwrap_or(""),
                                None,
                            ));
                        }
                    }
                }
            }
            Ok(checks)
        }
        _ => Ok(Vec::new()),
    }
}

pub(super) fn get_pr_checks(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    branch: &str,
) -> Result<Value, String> {
    let mut prs = list_prs(svc, repo, "all", Some(branch))?;
    prs.sort_by_key(|item| std::cmp::Reverse(item["pr"]["number"].as_u64().unwrap_or(0)));
    let checks = if let Some(first) = prs.first()
        && let Some(pr_num) = first["pr"]["number"].as_u64()
    {
        get_pr_checks_for_pr(svc, repo, pr_num)?
    } else {
        Vec::new()
    };
    Ok(json!({ "checks": checks }))
}

pub(super) fn get_pr_files(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let url = format!(
                "{}/diffstat?pagelen=100",
                bitbucket_pr_base(&root, repo, Some(pr_number))
            );
            let raw = svc.http_json(repo, "GET", &url, None)?;
            let files: Vec<Value> = raw["values"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .map(|f| {
                            let path = f["new"]["path"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .or_else(|| f["old"]["path"].as_str())
                                .unwrap_or_default();
                            json!({
                                "path": path,
                                "additions": f["lines_added"].as_i64().unwrap_or(0),
                                "deletions": f["lines_removed"].as_i64().unwrap_or(0),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({ "files": files }))
        }
        ForgeKind::AzureDevOps => Ok(json!({ "files": azure_pr_patches(svc, repo, pr_number)?.0 })),
        _ => Ok(json!({ "files": [] })),
    }
}

fn azure_wsl_location(cwd: &Path) -> Option<(String, String)> {
    let path = cwd.to_string_lossy().replace('\\', "/");
    let unc = path.strip_prefix("//")?;
    let (host, rest) = unc.split_once('/')?;
    if !host.eq_ignore_ascii_case("wsl.localhost") && !host.eq_ignore_ascii_case("wsl$") {
        return None;
    }
    let (distro, path) = rest.split_once('/').unwrap_or((rest, ""));
    if distro.is_empty() {
        return None;
    }
    Some((distro.to_owned(), format!("/{path}")))
}

fn azure_patch(
    cwd: &Path,
    path: &str,
    previous_path: &str,
    before: Option<&str>,
    after: Option<&str>,
) -> Result<String, String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let old = dir.path().join("old");
    let new = dir.path().join("new");
    fs::write(&old, before.unwrap_or_default()).map_err(|e| e.to_string())?;
    fs::write(&new, after.unwrap_or_default()).map_err(|e| e.to_string())?;
    // Even --no-index discovers the cwd's Git metadata. A linked worktree's
    // .git file can point to a path only the other OS understands.
    let (mut cmd, old, new) = if cfg!(windows)
        && let Some((distro, _)) = azure_wsl_location(cwd)
    {
        let distro = super::wsl::validate_distro_name(&distro)?;
        let mut convert = super::binary_exec::hidden_command("wsl.exe");
        convert
            .args(["-d", distro, "--exec", "wslpath", "-a"])
            .arg(dir.path());
        let converted = binary_exec::run_command_with_timeout(convert, Duration::from_secs(30))?;
        if !converted.status.success() {
            return Err("Could not resolve Azure patch files in WSL.".into());
        }
        let converted = String::from_utf8_lossy(&converted.stdout);
        let linux_dir = converted.trim_end_matches(['\r', '\n']);
        if !linux_dir.starts_with('/') || linux_dir.contains(['\r', '\n', '\0']) {
            return Err("Invalid WSL patch directory.".into());
        }
        let mut cmd = super::binary_exec::hidden_command("wsl.exe");
        cmd.args(["-d", distro, "--cd", linux_dir, "--exec", "git"]);
        (
            cmd,
            format!("{linux_dir}/old").into(),
            format!("{linux_dir}/new").into(),
        )
    } else {
        let git = resolve_binary("git").ok_or("Git is required to generate Azure patches.")?;
        let mut cmd = super::binary_exec::hidden_command(git);
        cmd.current_dir(dir.path());
        (cmd, old.into_os_string(), new.into_os_string())
    };
    cmd.args([
        "diff",
        "--no-index",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--",
    ])
    .arg(old)
    .arg(new);
    let output =
        binary_exec::run_command_with_output_limit(cmd, Duration::from_secs(30), AZURE_DIFF_LIMIT)?;
    if !matches!(output.status.code(), Some(0 | 1)) {
        return Err("Could not generate the Azure patch.".into());
    }
    let diff = String::from_utf8_lossy(&output.stdout);
    let a = serde_json::to_string(&format!("a/{previous_path}")).map_err(|e| e.to_string())?;
    let b = serde_json::to_string(&format!("b/{path}")).map_err(|e| e.to_string())?;
    let mut header = format!("diff --git {a} {b}\n");
    if before.is_none() {
        header.push_str("new file mode 100644\n");
    } else if after.is_none() {
        header.push_str("deleted file mode 100644\n");
    } else if previous_path != path {
        header.push_str(&format!(
            "rename from {}\nrename to {}\n",
            serde_json::to_string(previous_path).map_err(|e| e.to_string())?,
            serde_json::to_string(path).map_err(|e| e.to_string())?
        ));
    }
    if let Some(hunk) = diff.find("@@ ") {
        let old_label = if before.is_none() { "/dev/null" } else { &a };
        let new_label = if after.is_none() { "/dev/null" } else { &b };
        header.push_str(&format!(
            "--- {old_label}\n+++ {new_label}\n{}",
            &diff[hunk..]
        ));
    } else if diff.contains("Binary files") {
        header.push_str(&format!("Binary files {a} and {b} differ\n"));
    } else if before.is_some() && after.is_some() && previous_path == path {
        header.clear();
    }
    Ok(header)
}

type AzurePatches = (Vec<Value>, String);
type AzurePatchResult = Result<Arc<AzurePatches>, String>;

#[derive(Default)]
struct AzurePatchFlight {
    result: Mutex<Option<AzurePatchResult>>,
    ready: Condvar,
}

#[derive(Default)]
pub(super) struct AzurePatchFlights {
    pending: Mutex<HashMap<String, Arc<AzurePatchFlight>>>,
}

impl AzurePatchFlights {
    fn run(
        &self,
        key: String,
        compute: impl FnOnce() -> Result<AzurePatches, String>,
    ) -> AzurePatchResult {
        let (flight, owner) = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(flight) = pending.get(&key) {
                (Arc::clone(flight), false)
            } else {
                let flight = Arc::new(AzurePatchFlight::default());
                pending.insert(key.clone(), Arc::clone(&flight));
                (flight, true)
            }
        };
        if !owner {
            let mut result = flight.result.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if let Some(result) = result.as_ref() {
                    return result.clone();
                }
                result = flight.ready.wait(result).unwrap_or_else(|e| e.into_inner());
            }
        }
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(compute))
            .unwrap_or_else(|_| Err("Azure patch computation failed.".to_owned()))
            .map(Arc::new);
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            *flight.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(result.clone());
            pending.remove(&key);
        }
        flight.ready.notify_all();
        result
    }
}

fn azure_patches(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    base: &str,
    head: &str,
) -> AzurePatchResult {
    let key = json!([
        repo.place.fs_path().to_string_lossy(),
        repo.host,
        repo.repository,
        repo.account,
        base,
        head
    ])
    .to_string();
    svc.azure_patch_flights
        .run(key, || compute_azure_patches(svc, repo, base, head))
}

fn compute_azure_patches(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    base: &str,
    head: &str,
) -> Result<AzurePatches, String> {
    let root = svc.api_root(repo);
    let (_, _, _, prefix) = azure_project_and_repo(repo)?;
    let mut changes = Vec::new();
    let mut skip = 0;
    let common = loop {
        let page = svc.http_json(
            repo,
            "GET",
            &azure_url(
                &root,
                &format!("{prefix}/diffs/commits"),
                &[
                    ("baseVersion", base),
                    ("baseVersionType", "commit"),
                    ("targetVersion", head),
                    ("targetVersionType", "commit"),
                    ("diffCommonCommit", "true"),
                    ("$top", "1000"),
                    ("$skip", &skip.to_string()),
                ],
            ),
            None,
        )?;
        let common = page["commonCommit"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Azure diff has no common commit.")?
            .to_owned();
        let batch = page["changes"].as_array().cloned().unwrap_or_default();
        let done = page["allChangesIncluded"] == true || batch.len() < 1000;
        changes.extend(batch);
        if done {
            break common;
        }
        if skip == 9000 {
            return Err("Azure diff exceeds the change limit.".into());
        }
        skip += 1000;
    };
    let mut files = Vec::new();
    let mut diff = String::new();
    for change in changes {
        let item = &change["item"];
        if item["isFolder"] == true || item["gitObjectType"] == "tree" {
            continue;
        }
        let path = item["path"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Azure diff has no file path.")?
            .trim_start_matches('/');
        let old_path = change["originalPath"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(path)
            .trim_start_matches('/');
        let kind = change["changeType"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let content = |file: &str, version: &str| -> Result<String, String> {
            let file = format!("/{file}");
            let result = svc.http_json(
                repo,
                "GET",
                &azure_url(
                    &root,
                    &format!("{prefix}/items"),
                    &[
                        ("path", &file),
                        ("versionDescriptor.version", version),
                        ("versionDescriptor.versionType", "commit"),
                        ("$format", "json"),
                        ("includeContent", "true"),
                    ],
                ),
                None,
            )?;
            result["content"]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| "Azure diff content is unavailable.".to_owned())
        };
        let before = if kind.contains("add") {
            None
        } else {
            Some(content(old_path, &common)?)
        };
        let after = if kind.contains("delete") {
            None
        } else {
            Some(content(path, head)?)
        };
        let patch = azure_patch(
            &repo.place.fs_path(),
            path,
            old_path,
            before.as_deref(),
            after.as_deref(),
        )?;
        let additions = patch
            .lines()
            .filter(|line| line.starts_with('+') && !line.starts_with("+++"))
            .count();
        let deletions = patch
            .lines()
            .filter(|line| line.starts_with('-') && !line.starts_with("---"))
            .count();
        files.push(json!({"path":path,"additions":additions,"deletions":deletions}));
        if patch.len() > AZURE_DIFF_LIMIT.saturating_sub(diff.len()) {
            return Err("Azure diff exceeds the byte limit.".into());
        }
        diff.push_str(&patch);
    }
    Ok((files, diff))
}

fn azure_pr_patches(svc: &ForgeService, repo: &ResolvedRepo, pr_number: u64) -> AzurePatchResult {
    let root = svc.api_root(repo);
    let (_, _, _, prefix) = azure_project_and_repo(repo)?;
    let pr = svc.http_json(
        repo,
        "GET",
        &azure_url(&root, &format!("{prefix}/pullRequests/{pr_number}"), &[]),
        None,
    )?;
    let base = pr["lastMergeTargetCommit"]["commitId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("Azure PR target commit is unavailable.")?;
    let head = pr["lastMergeSourceCommit"]["commitId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("Azure PR source commit is unavailable.")?;
    azure_patches(svc, repo, base, head)
}

pub(super) fn get_pr_diff(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let url = format!("{}/diff", bitbucket_pr_base(&root, repo, Some(pr_number)));
            let diff = svc.http_text(repo, &url)?;
            Ok(json!({ "diff": diff }))
        }
        ForgeKind::AzureDevOps => Ok(json!({ "diff": azure_pr_patches(svc, repo, pr_number)?.1 })),
        _ => Ok(json!({ "diff": "" })),
    }
}

pub(super) fn get_pr_review_threads(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let url = format!(
                "{}/comments?pagelen=100",
                bitbucket_pr_base(&root, repo, Some(pr_number))
            );
            let raw = svc.http_json(repo, "GET", &url, None)?;
            let mut groups: BTreeMap<String, Vec<Value>> = BTreeMap::new();
            for c in raw["values"].as_array().into_iter().flatten() {
                if c["deleted"].as_bool() == Some(true) {
                    continue;
                }
                let parent_id = c["parent"]["id"]
                    .as_u64()
                    .map(|n| n.to_string())
                    .or_else(|| c["parent"]["id"].as_str().map(str::to_owned));
                let self_id = c["id"]
                    .as_u64()
                    .map(|n| n.to_string())
                    .or_else(|| c["id"].as_str().map(str::to_owned))
                    .unwrap_or_default();
                let key = parent_id.unwrap_or(self_id);
                groups.entry(key).or_default().push(c.clone());
            }
            let threads: Vec<Value> = groups
                .into_iter()
                .map(|(id, group)| {
                    let root_comment = group
                        .iter()
                        .find(|c| c["parent"]["id"].is_null())
                        .unwrap_or(&group[0]);
                    let inline = &root_comment["inline"];
                    let mut obj = Map::new();
                    obj.insert("id".into(), json!(id));
                    obj.insert(
                        "isResolved".into(),
                        json!(!root_comment["resolution"].is_null()),
                    );
                    obj.insert("isOutdated".into(), json!(false));
                    if let Some(p) = inline["path"].as_str().filter(|s| !s.is_empty()) {
                        obj.insert("path".into(), json!(p));
                    }
                    if let Some(line) = inline["to"].as_u64().filter(|n| *n > 0) {
                        obj.insert("line".into(), json!(line));
                        obj.insert("side".into(), json!("RIGHT"));
                    } else if let Some(line) = inline["from"].as_u64().filter(|n| *n > 0) {
                        obj.insert("line".into(), json!(line));
                        obj.insert("side".into(), json!("LEFT"));
                    }
                    obj.insert(
                        "comments".into(),
                        Value::Array(group.iter().map(bitbucket_comment_json).collect()),
                    );
                    Value::Object(obj)
                })
                .collect();
            let comments: Vec<Value> = threads
                .iter()
                .filter_map(|t| t["comments"].as_array())
                .flatten()
                .cloned()
                .collect();
            Ok(json!({ "comments": comments, "threads": threads }))
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}/threads"),
                &[],
            );
            let raw = svc.http_json(repo, "GET", &url, None)?;
            let threads: Vec<Value> = raw["value"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|t| t["isDeleted"].as_bool() != Some(true))
                .map(|t| {
                    let tid = t["id"]
                        .as_u64()
                        .map(|n| n.to_string())
                        .or_else(|| t["id"].as_str().map(str::to_owned))
                        .unwrap_or_default();
                    let status = t["status"].as_str().unwrap_or("");
                    let resolved = matches!(status, "fixed" | "wontFix" | "closed" | "byDesign");
                    let ctx = &t["threadContext"];
                    let comments: Vec<Value> = t["comments"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|c| {
                            c["isDeleted"].as_bool() != Some(true)
                                && c["commentType"].as_str() != Some("system")
                        })
                        .map(|c| azure_comment_json(c, &tid))
                        .collect();
                    let mut obj = Map::new();
                    obj.insert("id".into(), json!(tid));
                    obj.insert("isResolved".into(), json!(resolved));
                    obj.insert("isOutdated".into(), json!(false));
                    if let Some(p) = ctx["filePath"].as_str().filter(|s| !s.is_empty()) {
                        obj.insert("path".into(), json!(p.trim_start_matches('/')));
                    }
                    if let Some(line) = ctx["rightFileStart"]["line"].as_u64().filter(|n| *n > 0) {
                        obj.insert("line".into(), json!(line));
                        obj.insert("side".into(), json!("RIGHT"));
                    } else if let Some(line) =
                        ctx["leftFileStart"]["line"].as_u64().filter(|n| *n > 0)
                    {
                        obj.insert("line".into(), json!(line));
                        obj.insert("side".into(), json!("LEFT"));
                    }
                    obj.insert("comments".into(), Value::Array(comments));
                    Value::Object(obj)
                })
                .collect();
            let comments: Vec<Value> = threads
                .iter()
                .filter_map(|t| t["comments"].as_array())
                .flatten()
                .cloned()
                .collect();
            Ok(json!({ "comments": comments, "threads": threads }))
        }
        _ => Ok(json!({ "comments": [], "threads": [] })),
    }
}

pub(super) fn get_pr_details(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let base = bitbucket_pr_base(&root, repo, Some(pr_number));
            let r = svc.http_json(repo, "GET", &base, None)?;
            let mut pr = bitbucket_pr_json(repo, &r);
            let commits_raw = svc
                .http_json(repo, "GET", &format!("{base}/commits?pagelen=100"), None)
                .unwrap_or_else(|_| json!({ "values": [] }));
            let comments_raw = svc
                .http_json(repo, "GET", &format!("{base}/comments?pagelen=100"), None)
                .unwrap_or_else(|_| json!({ "values": [] }));
            let files = get_pr_files(svc, repo, pr_number)
                .ok()
                .and_then(|v| v["files"].as_array().cloned())
                .unwrap_or_default();
            let checks = get_pr_checks_for_pr(svc, repo, pr_number).unwrap_or_default();
            let commits: Vec<Value> = commits_raw["values"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| {
                    let hash = c["hash"].as_str().unwrap_or_default();
                    let msg = c["message"].as_str().unwrap_or_default();
                    let headline = msg.lines().next().unwrap_or("");
                    let mut obj = Map::new();
                    obj.insert("oid".into(), json!(hash));
                    obj.insert("abbreviatedOid".into(), json!(&hash[..hash.len().min(7)]));
                    obj.insert("messageHeadline".into(), json!(headline));
                    obj.insert("messageBody".into(), json!(msg));
                    obj.insert(
                        "authoredDate".into(),
                        json!(c["date"].as_str().unwrap_or_default()),
                    );
                    obj.insert("author".into(), bitbucket_author(&c["author"]["user"]));
                    if let Some(u) = c["links"]["html"]["href"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                    {
                        obj.insert("url".into(), json!(u));
                    }
                    Value::Object(obj)
                })
                .collect();
            let top_comments: Vec<Value> = comments_raw["values"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|c| {
                    c["deleted"].as_bool() != Some(true)
                        && c["inline"].is_null()
                        && c["parent"].is_null()
                })
                .map(bitbucket_comment_json)
                .collect();
            let reviews: Vec<Value> = r["participants"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|p| {
                    p["approved"].as_bool() == Some(true)
                        || p["state"].as_str() == Some("changes_requested")
                })
                .map(|p| {
                    let author = bitbucket_author(&p["user"]);
                    json!({
                        "id": author["login"],
                        "author": author,
                        "state": if p["state"].as_str() == Some("changes_requested") {
                            "CHANGES_REQUESTED"
                        } else {
                            "APPROVED"
                        },
                        "body": "",
                        "submittedAt": p["participated_on"].as_str().unwrap_or_default(),
                    })
                })
                .collect();
            let additions: i64 = files
                .iter()
                .map(|f| f["additions"].as_i64().unwrap_or(0))
                .sum();
            let deletions: i64 = files
                .iter()
                .map(|f| f["deletions"].as_i64().unwrap_or(0))
                .sum();

            let decided: BTreeSet<String> = r["participants"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|p| {
                    p["approved"].as_bool() == Some(true)
                        || p["state"].as_str().is_some_and(|s| !s.is_empty())
                })
                .filter_map(|p| p["user"]["uuid"].as_str().map(str::to_owned))
                .collect();
            let requested_reviewers: Vec<Value> = r["reviewers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|u| {
                    u["uuid"]
                        .as_str()
                        .is_some_and(|id| !id.is_empty() && !decided.contains(id))
                })
                .filter_map(bitbucket_reviewer)
                .collect();

            if let Some(pr_obj) = pr.as_object_mut()
                && !checks.is_empty()
            {
                let has_failure = checks
                    .iter()
                    .any(|c| matches!(c["conclusion"].as_str(), Some("FAILURE" | "CANCELLED")));
                let has_pending = checks
                    .iter()
                    .any(|c| c["state"].as_str() != Some("COMPLETED"));
                let cs = if has_failure {
                    "FAILURE"
                } else if has_pending {
                    "PENDING"
                } else {
                    "SUCCESS"
                };
                pr_obj.insert("checksStatus".into(), json!(cs));
            }

            Ok(json!({
                "pr": pr,
                "details": {
                    "source": pr["source"],
                    "number": pr_number,
                    "title": r["title"].as_str().unwrap_or_default(),
                    "body": r["description"].as_str().unwrap_or_default(),
                    "author": bitbucket_author(&r["author"]),
                    "baseBranch": r["destination"]["branch"]["name"].as_str().unwrap_or("main"),
                    "headBranch": r["source"]["branch"]["name"].as_str().unwrap_or_default(),
                    "additions": additions,
                    "deletions": deletions,
                    "changedFiles": files.len(),
                    "createdAt": r["created_on"].as_str().unwrap_or_default(),
                    "commits": commits,
                    "comments": top_comments,
                    "reviews": reviews,
                    "checks": checks,
                    "requestedReviewers": requested_reviewers,
                }
            }))
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let r = svc.http_json(
                repo,
                "GET",
                &azure_url(
                    &root,
                    &format!("{repo_prefix}/pullRequests/{pr_number}"),
                    &[],
                ),
                None,
            )?;
            let pr = azure_pr_json(repo, &r)?;
            let commits_raw = svc
                .http_json(
                    repo,
                    "GET",
                    &azure_url(
                        &root,
                        &format!("{repo_prefix}/pullRequests/{pr_number}/commits"),
                        &[],
                    ),
                    None,
                )
                .unwrap_or_else(|_| json!({ "value": [] }));
            let commits: Vec<Value> = commits_raw["value"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| {
                    let oid = c["commitId"].as_str().unwrap_or_default();
                    let msg = c["comment"].as_str().unwrap_or_default();
                    let headline = msg.lines().next().unwrap_or("");
                    json!({
                        "oid": oid,
                        "abbreviatedOid": &oid[..oid.len().min(7)],
                        "messageHeadline": headline,
                        "messageBody": msg,
                        "authoredDate": c["author"]["date"].as_str().unwrap_or_default(),
                        "author": { "login": c["author"]["name"].as_str().unwrap_or_default() },
                    })
                })
                .collect();
            let threads_val = get_pr_review_threads(svc, repo, pr_number)
                .unwrap_or_else(|_| json!({ "threads": [] }));
            let top_comments: Vec<Value> = threads_val["threads"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|t| t["path"].is_null())
                .filter_map(|t| t["comments"].as_array())
                .flatten()
                .cloned()
                .collect();
            let reviews: Vec<Value> = r["reviewers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|u| {
                    let vote = u["vote"].as_i64().unwrap_or(0);
                    let state = match vote {
                        10 | 5 => "APPROVED",
                        -10 | -5 => "CHANGES_REQUESTED",
                        _ => return None,
                    };
                    let author = azure_author(u);
                    Some(json!({
                        "id": author["login"],
                        "author": author,
                        "state": state,
                        "body": "",
                    }))
                })
                .collect();
            let requested_reviewers: Vec<Value> = r["reviewers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|u| u["vote"].as_i64().unwrap_or(0) == 0)
                .filter_map(|u| azure_reviewer_json(u, None))
                .collect();
            let checks = get_pr_checks_for_pr(svc, repo, pr_number).unwrap_or_default();
            let labels_url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}/labels"),
                &[("api-version", AZURE_PREVIEW_VERSION)],
            );
            let labels = svc
                .http_json(repo, "GET", &labels_url, None)
                .ok()
                .map(|raw| azure_labels(&raw["value"]));
            let files = get_pr_files(svc, repo, pr_number)?;
            let files = files["files"].as_array().cloned().unwrap_or_default();
            let additions: u64 = files.iter().filter_map(|f| f["additions"].as_u64()).sum();
            let deletions: u64 = files.iter().filter_map(|f| f["deletions"].as_u64()).sum();

            let mut details = Map::new();
            details.insert("source".into(), pr["source"].clone());
            details.insert("number".into(), json!(pr_number));
            details.insert("title".into(), pr["title"].clone());
            details.insert(
                "body".into(),
                json!(r["description"].as_str().unwrap_or_default()),
            );
            details.insert("author".into(), azure_author(&r["createdBy"]));
            details.insert("baseBranch".into(), pr["baseBranch"].clone());
            details.insert(
                "headBranch".into(),
                json!(
                    r["sourceRefName"]
                        .as_str()
                        .unwrap_or("")
                        .strip_prefix("refs/heads/")
                        .unwrap_or_default()
                ),
            );
            details.insert(
                "createdAt".into(),
                json!(r["creationDate"].as_str().unwrap_or_default()),
            );
            details.insert("additions".into(), json!(additions));
            details.insert("deletions".into(), json!(deletions));
            details.insert("changedFiles".into(), json!(files.len()));
            details.insert("commits".into(), Value::Array(commits));
            details.insert("comments".into(), Value::Array(top_comments));
            details.insert("reviews".into(), Value::Array(reviews));
            details.insert("checks".into(), Value::Array(checks));
            if let Some(l) = labels {
                details.insert("labels".into(), Value::Array(l));
            }
            details.insert(
                "requestedReviewers".into(),
                Value::Array(requested_reviewers),
            );

            Ok(json!({
                "pr": pr,
                "details": Value::Object(details),
            }))
        }
        _ => Err("get_pr_details called for non-Bitbucket/Azure forge".to_owned()),
    }
}

// ── Write / Mutation operations ───────────────────────────────────────────

pub(super) fn create_pr(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    branch: &str,
    base_branch: &str,
    title: &str,
    body: &str,
    is_draft: bool,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let url = bitbucket_pr_base(&root, repo, None);
            let payload = json!({
                "title": title,
                "description": body,
                "source": { "branch": { "name": branch } },
                "destination": { "branch": { "name": base_branch } },
                "draft": is_draft,
                "close_source_branch": false,
            });
            let created = svc.http_json(repo, "POST", &url, Some(&payload))?;
            Ok(bitbucket_pr_json(repo, &created))
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let url = azure_url(&root, &format!("{repo_prefix}/pullRequests"), &[]);
            let payload = json!({
                "sourceRefName": format!("refs/heads/{branch}"),
                "targetRefName": format!("refs/heads/{base_branch}"),
                "title": title,
                "description": body,
                "isDraft": is_draft,
            });
            let created = svc.http_json(repo, "POST", &url, Some(&payload))?;
            azure_pr_json(repo, &created)
        }
        _ => Err("create_pr called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn edit_pr(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    params: &Value,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let url = bitbucket_pr_base(&root, repo, Some(pr_number));
            let mut body = Map::new();
            if let Some(title) = params["title"].as_str() {
                body.insert("title".into(), json!(title));
            }
            if let Some(desc) = params["body"].as_str() {
                body.insert("description".into(), json!(desc));
            }
            if let Some(base) = params["baseBranch"].as_str() {
                body.insert("destination".into(), json!({ "branch": { "name": base } }));
            }
            svc.http_json(repo, "PUT", &url, Some(&Value::Object(body)))?;
            Ok(Value::Null)
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}"),
                &[],
            );
            let mut body = Map::new();
            if let Some(title) = params["title"].as_str() {
                body.insert("title".into(), json!(title));
            }
            if let Some(desc) = params["body"].as_str() {
                body.insert("description".into(), json!(desc));
            }
            if let Some(base) = params["baseBranch"].as_str() {
                body.insert("targetRefName".into(), json!(format!("refs/heads/{base}")));
            }
            svc.http_json(repo, "PATCH", &url, Some(&Value::Object(body)))?;
            Ok(Value::Null)
        }
        _ => Err("edit_pr called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn post_pr_comment(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    body: &str,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let url = format!(
                "{}/comments",
                bitbucket_pr_base(&root, repo, Some(pr_number))
            );
            let created = svc.http_json(
                repo,
                "POST",
                &url,
                Some(&json!({ "content": { "raw": body } })),
            )?;
            Ok(bitbucket_comment_json(&created))
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}/threads"),
                &[],
            );
            let payload = json!({
                "comments": [{ "parentCommentId": 0, "content": body, "commentType": 1 }],
                "status": 1,
            });
            let created = svc.http_json(repo, "POST", &url, Some(&payload))?;
            let tid = created["id"]
                .as_u64()
                .map(|n| n.to_string())
                .or_else(|| created["id"].as_str().map(str::to_owned))
                .ok_or_else(|| "Invalid Azure comment thread response".to_owned())?;
            let first = created["comments"]
                .as_array()
                .and_then(|arr| arr.first())
                .ok_or_else(|| "Invalid Azure comment thread response".to_owned())?;
            Ok(azure_comment_json(first, &tid))
        }
        _ => Err("post_pr_comment called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn edit_pr_comment(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    comment_id: &str,
    body: &str,
    expected_body: Option<&str>,
) -> Result<Value, String> {
    if repo.forge != ForgeKind::Bitbucket {
        return Err(format!(
            "Comment editing is not supported for {}",
            repo.forge.as_str()
        ));
    }
    let root = svc.api_root(repo);
    let url = format!(
        "{}/comments/{}",
        bitbucket_pr_base(&root, repo, Some(pr_number)),
        url_encode(comment_id)
    );
    if let Some(expected) = expected_body {
        let existing = svc.http_json(repo, "GET", &url, None)?;
        let current_body = existing["content"]["raw"].as_str().unwrap_or_default();
        if current_body == body {
            return Ok(Value::Null);
        }
        if current_body != expected {
            return Err("Comment has changed since it was loaded".to_owned());
        }
    }
    svc.http_json(
        repo,
        "PUT",
        &url,
        Some(&json!({ "content": { "raw": body } })),
    )?;
    Ok(Value::Null)
}

pub(super) fn submit_pr_review(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    decision: &str,
    body: &str,
) -> Result<Value, String> {
    if decision == "comment" {
        post_pr_comment(svc, repo, pr_number, body)?;
        return Ok(Value::Null);
    }
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let action = match decision {
                "approve" => "approve",
                "request-changes" => "request-changes",
                other => return Err(format!("Unsupported review decision: {other}")),
            };
            let url = format!(
                "{}/{action}",
                bitbucket_pr_base(&root, repo, Some(pr_number))
            );
            svc.http_json(repo, "POST", &url, None)?;
            if !body.trim().is_empty() {
                post_pr_comment(svc, repo, pr_number, body).map_err(|e| {
                    format!("Review vote was submitted, but posting summary comment failed: {e}")
                })?;
            }
            Ok(Value::Null)
        }
        ForgeKind::AzureDevOps => {
            let vote = match decision {
                "approve" => 10_i64,
                "request-changes" => -10_i64,
                other => return Err(format!("Unsupported review decision: {other}")),
            };
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let conn_url = azure_url(
                &root,
                "_apis/connectionData",
                &[("api-version", AZURE_PREVIEW_VERSION)],
            );
            let conn = svc.http_json(repo, "GET", &conn_url, None)?;
            let user_id = conn["authenticatedUser"]["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "Azure DevOps connectionData did not return authenticatedUser.id".to_owned()
                })?;
            let reviewer_url = azure_url(
                &root,
                &format!(
                    "{repo_prefix}/pullRequests/{pr_number}/reviewers/{}",
                    url_encode(user_id)
                ),
                &[],
            );
            svc.http_json(
                repo,
                "PUT",
                &reviewer_url,
                Some(&json!({ "id": user_id, "vote": vote })),
            )?;
            if !body.trim().is_empty() {
                post_pr_comment(svc, repo, pr_number, body).map_err(|e| {
                    format!("Review vote was submitted, but posting summary comment failed: {e}")
                })?;
            }
            Ok(Value::Null)
        }
        _ => Err("submit_pr_review called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn submit_pr_review_draft(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    decision: &str,
    body: &str,
    expected_head: &str,
    comments: &[Value],
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let base = bitbucket_pr_base(&root, repo, Some(pr_number));
            let pr = svc.http_json(repo, "GET", &base, None)?;
            let actual_head = pr["source"]["commit"]["hash"].as_str().unwrap_or("");
            if actual_head.is_empty() || !actual_head.eq_ignore_ascii_case(expected_head) {
                return Err("Pull request head commit changed since draft was opened".to_owned());
            }
            let mut wrote = false;
            let inline_res: Result<(), String> = (|| {
                for c in comments {
                    let inline = bitbucket_inline_anchor(c)?;
                    let c_body = c["body"].as_str().unwrap_or_default();
                    let url = format!("{base}/comments");
                    svc.http_json(
                        repo,
                        "POST",
                        &url,
                        Some(&json!({ "content": { "raw": c_body }, "inline": inline })),
                    )?;
                    wrote = true;
                }
                if decision != "comment" {
                    let action = if decision == "approve" {
                        "approve"
                    } else {
                        "request-changes"
                    };
                    svc.http_json(repo, "POST", &format!("{base}/{action}"), None)?;
                    wrote = true;
                }
                if !body.trim().is_empty() {
                    svc.http_json(
                        repo,
                        "POST",
                        &format!("{base}/comments"),
                        Some(&json!({ "content": { "raw": body } })),
                    )?;
                }
                Ok(())
            })();
            inline_res.map_err(|err| {
                if wrote {
                    format!("Draft review partially submitted before failure: {err}")
                } else {
                    err
                }
            })?;
            Ok(Value::Null)
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let pr_url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}"),
                &[],
            );
            let pr = svc.http_json(repo, "GET", &pr_url, None)?;
            let actual_head = pr["lastMergeSourceCommit"]["commitId"]
                .as_str()
                .unwrap_or("");
            if actual_head.is_empty() || !actual_head.eq_ignore_ascii_case(expected_head) {
                return Err("Pull request head commit changed since draft was opened".to_owned());
            }
            let threads_url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}/threads"),
                &[],
            );
            let mut wrote = false;
            let draft_res: Result<(), String> = (|| {
                for c in comments {
                    let ctx = azure_thread_context(c)?;
                    let c_body = c["body"].as_str().unwrap_or_default();
                    let payload = json!({
                        "comments": [{ "parentCommentId": 0, "content": c_body, "commentType": 1 }],
                        "status": 1,
                        "threadContext": ctx,
                    });
                    svc.http_json(repo, "POST", &threads_url, Some(&payload))?;
                    wrote = true;
                }
                if decision != "comment" {
                    submit_pr_review(svc, repo, pr_number, decision, body)?;
                } else if !body.trim().is_empty() {
                    post_pr_comment(svc, repo, pr_number, body)?;
                }
                Ok(())
            })();
            draft_res.map_err(|err| {
                if wrote {
                    format!("Draft review partially submitted before failure: {err}")
                } else {
                    err
                }
            })?;
            Ok(Value::Null)
        }
        _ => Err("submit_pr_review_draft called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn merge_pr(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    method: &str,
    expected_head: Option<&str>,
    admin: bool,
) -> Result<Value, String> {
    if admin {
        return Err(format!(
            "Admin merge is not supported for {}",
            repo.forge.as_str()
        ));
    }
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            if expected_head.is_some() {
                return Err("Expected head SHA check is not supported for bitbucket".to_owned());
            }
            let strategy = match method {
                "merge" => "merge_commit",
                "rebase" => "rebase_merge",
                _ => "squash",
            };
            let url = format!("{}/merge", bitbucket_pr_base(&root, repo, Some(pr_number)));
            svc.http_json(
                repo,
                "POST",
                &url,
                Some(&json!({
                    "merge_strategy": strategy,
                    "close_source_branch": false,
                })),
            )?;
            Ok(Value::Null)
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}"),
                &[],
            );
            let pr = svc.http_json(repo, "GET", &url, None)?;
            let actual = pr["lastMergeSourceCommit"]["commitId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Pull request head commit is missing".to_owned())?;
            if let Some(expected) = expected_head
                && !actual.eq_ignore_ascii_case(expected)
            {
                return Err("Pull request head commit changed".to_owned());
            }
            let strategy = match method {
                "merge" => "noFastForward",
                "rebase" => "rebase",
                _ => "squash",
            };
            svc.http_json(
                repo,
                "PATCH",
                &url,
                Some(&json!({
                    "status": "completed",
                    "lastMergeSourceCommit": { "commitId": actual },
                    "completionOptions": {
                        "mergeStrategy": strategy,
                        "deleteSourceBranch": false,
                        "bypassPolicy": false,
                    }
                })),
            )?;
            Ok(Value::Null)
        }
        _ => Err("merge_pr called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn set_pr_state(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    target_state: &str,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => match target_state {
            "open" => Err("Reopening pull requests is not supported for bitbucket".to_owned()),
            "closed" => {
                let url = format!(
                    "{}/decline",
                    bitbucket_pr_base(&root, repo, Some(pr_number))
                );
                svc.http_json(repo, "POST", &url, Some(&json!({})))?;
                Ok(Value::Null)
            }
            "ready" | "draft" => {
                let url = bitbucket_pr_base(&root, repo, Some(pr_number));
                svc.http_json(
                    repo,
                    "PUT",
                    &url,
                    Some(&json!({ "draft": target_state == "draft" })),
                )?;
                Ok(Value::Null)
            }
            other => Err(format!("Unsupported PR state transition: {other}")),
        },
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let url = azure_url(
                &root,
                &format!("{repo_prefix}/pullRequests/{pr_number}"),
                &[],
            );
            let body = match target_state {
                "ready" => json!({ "isDraft": false }),
                "draft" => json!({ "isDraft": true }),
                "open" => json!({ "status": "active" }),
                "closed" => json!({ "status": "abandoned" }),
                other => return Err(format!("Unsupported PR state transition: {other}")),
            };
            svc.http_json(repo, "PATCH", &url, Some(&body))?;
            Ok(Value::Null)
        }
        _ => Err("set_pr_state called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn list_pr_label_candidates(
    svc: &ForgeService,
    repo: &ResolvedRepo,
) -> Result<Value, String> {
    if repo.forge != ForgeKind::AzureDevOps {
        return Err(format!(
            "Labels are not supported for {}",
            repo.forge.as_str()
        ));
    }
    let root = svc.api_root(repo);
    let (enc_project, _, _, _) = azure_project_and_repo(repo)?;
    let url = azure_url(
        &root,
        &format!("{enc_project}/_apis/wit/tags"),
        &[("api-version", AZURE_PREVIEW_VERSION)],
    );
    let raw = svc.http_json(repo, "GET", &url, None)?;
    let mut labels = azure_labels(&raw["value"]);
    labels.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or("")
            .cmp(b["name"].as_str().unwrap_or(""))
    });
    let truncated = labels.len() > AZURE_LABEL_LIMIT;
    labels.truncate(AZURE_LABEL_LIMIT);
    Ok(json!({ "labels": labels, "truncated": truncated }))
}

pub(super) fn set_pr_labels(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    net_add: &[String],
    net_remove: &[String],
) -> Result<Value, String> {
    if repo.forge != ForgeKind::AzureDevOps {
        return Err(format!(
            "Labels are not supported for {}",
            repo.forge.as_str()
        ));
    }
    let root = svc.api_root(repo);
    let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
    let base_url = azure_url(
        &root,
        &format!("{repo_prefix}/pullRequests/{pr_number}/labels"),
        &[("api-version", AZURE_PREVIEW_VERSION)],
    );
    for name in net_add {
        svc.http_json(repo, "POST", &base_url, Some(&json!({ "name": name })))?;
    }
    for name in net_remove {
        let del_url = azure_url(
            &root,
            &format!(
                "{repo_prefix}/pullRequests/{pr_number}/labels/{}",
                url_encode(name)
            ),
            &[("api-version", AZURE_PREVIEW_VERSION)],
        );
        svc.http_json(repo, "DELETE", &del_url, None)?;
    }
    Ok(Value::Null)
}

pub(super) fn list_pr_reviewer_candidates(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    query: &str,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    let needle = query.trim().to_ascii_lowercase();
    match repo.forge {
        ForgeKind::Bitbucket => {
            let pr = svc.http_json(
                repo,
                "GET",
                &bitbucket_pr_base(&root, repo, Some(pr_number)),
                None,
            )?;
            let owner_uuid = pr["author"]["uuid"].as_str().unwrap_or("");
            let workspace = repo.repository.split('/').next().unwrap_or("");
            let mut next = Some(format!(
                "{root}/workspaces/{}/members?pagelen=100",
                url_encode(workspace)
            ));
            let mut values = Vec::new();
            let mut page_count = 0usize;
            while let Some(url) = next.take()
                && page_count < 3
            {
                let api_origin =
                    url::Url::parse(&root).map_err(|_| "Invalid Bitbucket API root".to_owned())?;
                let page_url = url::Url::parse(&url)
                    .map_err(|_| "Invalid Bitbucket pagination URL".to_owned())?;
                if page_url.origin() != api_origin.origin()
                    || !page_url.username().is_empty()
                    || page_url.password().is_some()
                {
                    return Err("Invalid Bitbucket pagination origin".to_owned());
                }
                let page = svc.http_json(repo, "GET", &url, None)?;
                if let Some(arr) = page["values"].as_array() {
                    values.extend(arr.iter().cloned());
                }
                next = page["next"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                page_count += 1;
            }
            let api_truncated = next.is_some();
            let matches: Vec<Value> = values
                .iter()
                .filter_map(|m| bitbucket_reviewer(&m["user"]))
                .filter(|rev| rev["id"].as_str() != Some(owner_uuid))
                .filter(|rev| {
                    needle.is_empty()
                        || rev["login"]
                            .as_str()
                            .unwrap_or("")
                            .to_ascii_lowercase()
                            .contains(&needle)
                        || rev["name"]
                            .as_str()
                            .unwrap_or("")
                            .to_ascii_lowercase()
                            .contains(&needle)
                })
                .collect();
            let truncated = api_truncated || matches.len() > REVIEWER_CANDIDATE_LIMIT;
            let reviewers: Vec<Value> =
                matches.into_iter().take(REVIEWER_CANDIDATE_LIMIT).collect();
            Ok(json!({ "reviewers": reviewers, "truncated": truncated }))
        }
        ForgeKind::AzureDevOps => {
            let (enc_project, _, _, _) = azure_project_and_repo(repo)?;
            let project_path = format!("_apis/projects/{enc_project}");
            let project =
                svc.http_json(repo, "GET", &azure_url(&root, &project_path, &[]), None)?;
            let team_top = AZURE_TEAM_LIMIT.to_string();
            let teams = svc.http_json(
                repo,
                "GET",
                &azure_url(
                    &root,
                    &format!("{project_path}/teams"),
                    &[("$top", &team_top)],
                ),
                None,
            )?;
            let default_team_id = project["defaultTeam"]["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Azure project missing defaultTeam.id".to_owned())?;
            let member_top = AZURE_MEMBER_LIMIT.to_string();
            let members = svc.http_json(
                repo,
                "GET",
                &azure_url(
                    &root,
                    &format!(
                        "{project_path}/teams/{}/members",
                        url_encode(default_team_id)
                    ),
                    &[("$top", &member_top)],
                ),
                None,
            )?;
            let member_rows = members["value"].as_array().cloned().unwrap_or_default();
            let team_rows = teams["value"].as_array().cloned().unwrap_or_default();
            let mut seen = BTreeSet::new();
            let mut candidates = Vec::new();
            for m in &member_rows {
                let ident = &m["identity"];
                let matches = needle.is_empty()
                    || ident["displayName"]
                        .as_str()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .contains(&needle)
                    || ident["uniqueName"]
                        .as_str()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .contains(&needle);
                if matches
                    && let Some(rev) = azure_reviewer_json(ident, Some(false))
                    && let Some(id) = rev["id"].as_str()
                    && seen.insert(id.to_owned())
                {
                    candidates.push(rev);
                }
            }
            for t in &team_rows {
                let matches = needle.is_empty()
                    || t["name"]
                        .as_str()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .contains(&needle);
                if matches
                    && let Some(rev) = azure_reviewer_json(t, Some(true))
                    && let Some(id) = rev["id"].as_str()
                    && seen.insert(id.to_owned())
                {
                    candidates.push(rev);
                }
            }
            let truncated = candidates.len() > REVIEWER_CANDIDATE_LIMIT
                || member_rows.len() >= AZURE_MEMBER_LIMIT
                || team_rows.len() >= AZURE_TEAM_LIMIT;
            candidates.truncate(REVIEWER_CANDIDATE_LIMIT);
            Ok(json!({ "reviewers": candidates, "truncated": truncated }))
        }
        _ => Err("list_pr_reviewer_candidates called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn request_pr_reviewers(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    params: &Value,
) -> Result<Value, String> {
    let (net_add, net_remove) = net_reviewer_changes(params);
    if net_add.is_empty() && net_remove.is_empty() {
        return Ok(Value::Null);
    }
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            if net_add.iter().any(|(_, t)| *t) || net_remove.iter().any(|(_, t)| *t) {
                return Err("Team reviewer requests are not supported for bitbucket".to_owned());
            }
            let pr_url = bitbucket_pr_base(&root, repo, Some(pr_number));
            let pr = svc.http_json(repo, "GET", &pr_url, None)?;
            let mut ids: BTreeSet<String> = pr["reviewers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|u| {
                    u["uuid"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                })
                .collect();
            for (id, _) in net_add {
                ids.insert(id);
            }
            for (id, _) in net_remove {
                ids.remove(&id);
            }
            let reviewers: Vec<Value> = ids
                .into_iter()
                .map(|uuid| json!({ "uuid": uuid }))
                .collect();
            svc.http_json(
                repo,
                "PUT",
                &pr_url,
                Some(&json!({
                    "title": pr["title"].as_str().unwrap_or_default(),
                    "reviewers": reviewers,
                })),
            )?;
            Ok(Value::Null)
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, repo_prefix) = azure_project_and_repo(repo)?;
            let reviewers_base = format!("{repo_prefix}/pullRequests/{pr_number}/reviewers");
            if !net_add.is_empty() {
                let body: Vec<Value> = net_add
                    .into_iter()
                    .map(|(id, _)| json!({ "id": id }))
                    .collect();
                let url = azure_url(&root, &reviewers_base, &[]);
                svc.http_json(repo, "POST", &url, Some(&Value::Array(body)))?;
            }
            for (id, _) in net_remove {
                let del_url =
                    azure_url(&root, &format!("{reviewers_base}/{}", url_encode(&id)), &[]);
                svc.http_json(repo, "DELETE", &del_url, None)?;
            }
            Ok(Value::Null)
        }
        _ => Err("request_pr_reviewers called for non-Bitbucket/Azure forge".to_owned()),
    }
}

pub(super) fn get_pr_commit_diff(
    svc: &ForgeService,
    repo: &ResolvedRepo,
    pr_number: u64,
    commit: &str,
) -> Result<Value, String> {
    let root = svc.api_root(repo);
    match repo.forge {
        ForgeKind::Bitbucket => {
            let commits_url = format!(
                "{}/commits?pagelen=100",
                bitbucket_pr_base(&root, repo, Some(pr_number))
            );
            let commits_raw = svc.http_json(repo, "GET", &commits_url, None)?;
            let wanted = commit.to_ascii_lowercase();
            let matches: Vec<String> = commits_raw["values"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c["hash"].as_str())
                .filter(|hash| hash.to_ascii_lowercase().starts_with(&wanted))
                .map(str::to_owned)
                .collect();
            if matches.len() != 1 {
                return Err(
                    "Commit does not uniquely match a commit in this pull request".to_owned(),
                );
            }
            let diff_url = format!(
                "{root}/repositories/{}/diff/{}",
                encode_repo_segments(&repo.repository),
                url_encode(&matches[0])
            );
            let diff = svc.http_text(repo, &diff_url)?;
            Ok(json!({ "diff": diff }))
        }
        ForgeKind::AzureDevOps => {
            let (_, _, _, prefix) = azure_project_and_repo(repo)?;
            let raw = svc.http_json(
                repo,
                "GET",
                &azure_url(
                    &root,
                    &format!("{prefix}/commits/{}", url_encode(commit)),
                    &[],
                ),
                None,
            )?;
            let parent = raw["parents"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or("Azure commit parent is unavailable.")?;
            Ok(json!({ "diff": azure_patches(svc, repo, parent, commit)?.1 }))
        }
        _ => Err("get_pr_commit_diff called for non-Bitbucket/Azure forge".to_owned()),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::events::EventBus;
    use std::collections::VecDeque;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::thread;

    #[derive(Clone, Debug)]
    struct RecordedRequest {
        method: String,
        target: String,
        head: String,
        body: String,
    }

    struct MockHttpServer {
        base_url: String,
        addr: std::net::SocketAddr,
        stop: Arc<std::sync::atomic::AtomicBool>,
        recorded: Arc<Mutex<Vec<RecordedRequest>>>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockHttpServer {
        fn start(responses: Vec<(u16, Value)>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
            let addr = listener.local_addr().expect("addr");
            let base_url = format!("http://{addr}");
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop_clone = Arc::clone(&stop);
            let recorded = Arc::new(Mutex::new(Vec::new()));
            let recorded_clone = Arc::clone(&recorded);
            let mut queue: VecDeque<(u16, Value)> = responses.into_iter().collect();

            let handle = thread::spawn(move || {
                while let Some((status, json_body)) = queue.pop_front() {
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    if stop_clone.load(std::sync::atomic::Ordering::Acquire) {
                        break;
                    }
                    let mut buf = Vec::new();
                    let mut tmp = [0_u8; 4096];
                    let mut header_end = None;
                    let mut content_length = 0usize;
                    loop {
                        let n = stream.read(&mut tmp).expect("read");
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if header_end.is_none()
                            && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                        {
                            let end = pos + 4;
                            header_end = Some(end);
                            let head_str = String::from_utf8_lossy(&buf[..end]);
                            for line in head_str.lines() {
                                if let Some((k, v)) = line.split_once(':')
                                    && k.eq_ignore_ascii_case("content-length")
                                {
                                    content_length = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                        if let Some(end) = header_end
                            && buf.len() >= end + content_length
                        {
                            break;
                        }
                    }
                    let end = header_end.unwrap_or(buf.len());
                    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
                    // Closing with a chunked body unread would reset the connection.
                    assert!(!head.to_ascii_lowercase().contains("transfer-encoding"));
                    let first_line = head.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("").to_owned();
                    let target = parts.next().unwrap_or("").to_owned();
                    let body =
                        String::from_utf8_lossy(&buf[end..buf.len().min(end + content_length)])
                            .into_owned();
                    recorded_clone.lock().unwrap().push(RecordedRequest {
                        method,
                        target,
                        head: head.to_ascii_lowercase(),
                        body,
                    });

                    let payload = serde_json::to_vec(&json_body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    stream.write_all(resp.as_bytes()).unwrap();
                    stream.write_all(&payload).unwrap();
                    let _ = stream.flush();
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                }
            });

            Self {
                base_url,
                addr,
                stop,
                recorded,
                handle: Some(handle),
            }
        }

        fn requests(&self) -> Vec<RecordedRequest> {
            self.recorded.lock().unwrap().clone()
        }
    }

    impl Drop for MockHttpServer {
        fn drop(&mut self) {
            self.stop.store(true, std::sync::atomic::Ordering::Release);
            let _ = std::net::TcpStream::connect(self.addr);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn test_repo(forge: ForgeKind, host: &str, repository: &str) -> ResolvedRepo {
        ResolvedRepo {
            forge,
            host: host.to_owned(),
            repository: repository.to_owned(),
            remote: "origin".to_owned(),
            account: None,
            capabilities: forge.capabilities_json(true),
            place: Place::Host(PathBuf::from(".")),
            gh_env: Vec::new(),
        }
    }

    #[test]
    fn bitbucket_rejects_cross_origin_pagination() {
        let dir = tempfile::tempdir().unwrap();
        let other = MockHttpServer::start(vec![]);
        let mock = MockHttpServer::start(vec![
            (200, json!({ "author": { "uuid": "{author}" } })),
            (
                200,
                json!({ "values": [], "next": format!("{}/members", other.base_url) }),
            ),
        ]);
        let svc = ForgeService::new_with_api_override(
            dir.path().to_path_buf(),
            Arc::new(EventBus::new()),
            mock.base_url.clone(),
            "Bearer test-bb".to_owned(),
        );
        let repo = test_repo(
            ForgeKind::Bitbucket,
            "https://bitbucket.org",
            "workspace/repo",
        );
        let result = list_pr_reviewer_candidates(&svc, &repo, 42, "");
        assert_eq!(result.unwrap_err(), "Invalid Bitbucket pagination origin");
        assert_eq!(mock.requests().len(), 2);
    }

    #[test]
    fn azure_patch_flights_share_only_in_progress_results() {
        let flights = Arc::new(AzurePatchFlights::default());
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let owner = {
            let flights = Arc::clone(&flights);
            std::thread::spawn(move || {
                flights.run("range".into(), || {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok((vec![], "patch".into()))
                })
            })
        };
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let waiter = {
            let flights = Arc::clone(&flights);
            std::thread::spawn(move || {
                flights.run("range".into(), || Err("unexpected computation".into()))
            })
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let pending = flights.pending.lock().unwrap();
            if pending
                .get("range")
                .is_some_and(|flight| Arc::strong_count(flight) >= 3)
            {
                break;
            }
            drop(pending);
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
        let other = flights
            .run("other".into(), || Ok((vec![], "other".into())))
            .unwrap();
        assert_eq!(other.1, "other");
        release_tx.send(()).unwrap();
        let first = owner.join().unwrap().unwrap();
        let second = waiter.join().unwrap().unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert!(
            flights
                .run("range".into(), || Err("failed".into()))
                .is_err()
        );
        let fresh = flights
            .run("range".into(), || Ok((vec![], "fresh".into())))
            .unwrap();
        assert_eq!(fresh.1, "fresh");
    }

    #[test]
    fn azure_wsl_unc_location_preserves_distro_and_linux_path() {
        assert_eq!(
            azure_wsl_location(Path::new(r"\\wsl.localhost\Ubuntu\home\me\repo")),
            Some(("Ubuntu".into(), "/home/me/repo".into()))
        );
        assert_eq!(
            azure_wsl_location(Path::new(r"\\wsl$\Debian")),
            Some(("Debian".into(), "/".into()))
        );
        assert!(azure_wsl_location(Path::new(r"\\server\share\repo")).is_none());
    }

    #[test]
    fn azure_patch_does_not_depend_on_the_project_gitdir() {
        let project = tempfile::tempdir().unwrap();
        fs::write(
            project.path().join(".git"),
            "gitdir: unavailable/other-os\n",
        )
        .unwrap();
        let patch =
            azure_patch(project.path(), "a.ts", "a.ts", Some("old\n"), Some("new\n")).unwrap();
        assert!(patch.contains("-old\n+new\n"));
    }

    #[test]
    fn azure_patches_preserve_file_headers_and_hunks() {
        assert!(
            azure_patch(Path::new("."), "empty.txt", "empty.txt", None, Some(""))
                .unwrap()
                .contains("new file mode 100644\n")
        );
        assert!(
            azure_patch(Path::new("."), "empty.txt", "empty.txt", Some(""), None)
                .unwrap()
                .contains("deleted file mode 100644\n")
        );
        assert!(
            azure_patch(
                Path::new("."),
                "new name.txt",
                "old name.txt",
                Some("same\n"),
                Some("same\n")
            )
            .unwrap()
            .contains("rename from \"old name.txt\"\nrename to \"new name.txt\"\n")
        );
        let patch =
            azure_patch(Path::new("."), "a.ts", "a.ts", Some("old\n"), Some("new\n")).unwrap();
        assert!(patch.contains("--- \"a/a.ts\"\n+++ \"b/a.ts\"\n@@ "));
        assert!(patch.contains("-old\n+new\n"));
        assert_eq!(
            azure_patch(Path::new("."), "a.ts", "a.ts", Some("same"), Some("same")).unwrap(),
            ""
        );
    }

    #[test]
    fn azure_pr_and_commit_diffs_fetch_common_and_head_contents() {
        let dir = tempfile::tempdir().unwrap();
        let pr = json!({"lastMergeTargetCommit":{"commitId":"base"}, "lastMergeSourceCommit":{"commitId":"head"}});
        let changes = json!({"commonCommit":"common", "allChangesIncluded":true,
            "changes":[{"item":{"path":"/a.ts"},"changeType":"edit"}]});
        let mock = MockHttpServer::start(vec![
            (200, pr),
            (200, changes.clone()),
            (200, json!({"content":"old\n"})),
            (200, json!({"content":"new\n"})),
            (200, json!({"parents":["base"]})),
            (200, changes),
            (200, json!({"content":"old\n"})),
            (200, json!({"content":"new\n"})),
        ]);
        let svc = ForgeService::new_with_api_override(
            dir.path().to_path_buf(),
            Arc::new(EventBus::new()),
            mock.base_url.clone(),
            "Bearer test-az".to_owned(),
        );
        let repo = test_repo(
            ForgeKind::AzureDevOps,
            "https://dev.azure.com/org",
            "project/repo",
        );
        let pr = get_pr_diff(&svc, &repo, 42).unwrap();
        let commit = get_pr_commit_diff(&svc, &repo, 42, "abcdef0").unwrap();
        assert_eq!(pr, commit);
        assert!(pr["diff"].as_str().unwrap().contains("-old\n+new\n"));
        let requests = mock.requests();
        assert_eq!(requests.len(), 8);
        assert!(
            requests[2]
                .target
                .contains("versionDescriptor.version=common")
        );
        assert!(
            requests[3]
                .target
                .contains("versionDescriptor.version=head")
        );
        assert!(requests[4].target.contains("/commits/abcdef0"));
    }

    #[test]
    fn bitbucket_mutations_and_draft_review_hit_correct_endpoints() {
        let dir = tempfile::tempdir().unwrap();
        let mock = MockHttpServer::start(vec![
            // 1. create_pr
            (
                200,
                json!({
                    "id": 42,
                    "title": "Feat BB",
                    "state": "OPEN",
                    "draft": true,
                    "source": { "branch": { "name": "feat" }, "commit": { "hash": "abc1234" } },
                    "destination": { "branch": { "name": "main" } },
                    "links": { "html": { "href": "https://bitbucket.org/acme/web/pull-requests/42" } },
                    "updated_on": "2026-01-01T00:00:00Z",
                    "author": { "uuid": "{u1}" }
                }),
            ),
            // 2. edit_pr
            (200, json!({ "id": 42 })),
            // 3. post_pr_comment
            (
                200,
                json!({
                    "id": 99,
                    "user": { "uuid": "{u1}" },
                    "content": { "raw": "hello" },
                    "created_on": "2026-01-01T00:00:00Z",
                    "links": { "html": { "href": "https://bitbucket.org/c/99" } }
                }),
            ),
            // 4. edit_pr_comment (GET check + PUT)
            (200, json!({ "id": 99, "content": { "raw": "hello" } })),
            (200, json!({ "id": 99, "content": { "raw": "updated" } })),
            // 5. submit_pr_review (approve + summary)
            (200, json!({})),
            (
                200,
                json!({ "id": 100, "user": { "uuid": "{u1}" }, "content": { "raw": "lgtm" }, "created_on": "" }),
            ),
            // 6. submit_pr_review_draft (GET PR + inline comment + request-changes + summary)
            (
                200,
                json!({ "id": 42, "source": { "commit": { "hash": "abc1234" } } }),
            ),
            (200, json!({ "id": 101 })),
            (200, json!({})),
            (200, json!({ "id": 102 })),
            // 7. request_pr_reviewers (GET PR + PUT PR)
            (
                200,
                json!({ "id": 42, "title": "Feat BB", "reviewers": [{ "uuid": "{old}" }, { "uuid": "{keep}" }] }),
            ),
            (200, json!({ "id": 42 })),
            // 8. set_pr_state (ready + closed/decline)
            (200, json!({ "id": 42 })),
            (200, json!({ "id": 42 })),
            // 9. merge_pr
            (200, json!({ "id": 42, "state": "MERGED" })),
        ]);

        let svc = ForgeService::new_with_api_override(
            dir.path().to_path_buf(),
            Arc::new(EventBus::new()),
            mock.base_url.clone(),
            "Bearer test-bb".to_owned(),
        );
        let repo = test_repo(
            ForgeKind::Bitbucket,
            "https://bitbucket.org",
            "acme team/web app",
        );

        let created = create_pr(&svc, &repo, "feat", "main", "Feat BB", "body", true).unwrap();
        assert_eq!(created["number"], 42);
        assert_eq!(created["isDraft"], true);

        edit_pr(
            &svc,
            &repo,
            42,
            &json!({ "title": "New", "baseBranch": "develop" }),
        )
        .unwrap();

        let posted = post_pr_comment(&svc, &repo, 42, "hello").unwrap();
        assert_eq!(posted["id"], "99");

        edit_pr_comment(&svc, &repo, 42, "99", "updated", Some("hello")).unwrap();

        submit_pr_review(&svc, &repo, 42, "approve", "lgtm").unwrap();

        submit_pr_review_draft(
            &svc,
            &repo,
            42,
            "request-changes",
            "needs work",
            "ABC1234",
            &[json!({ "path": "src/a.rs", "side": "LEFT", "line": 12, "startLine": 10, "body": "fix" })],
        )
        .unwrap();

        request_pr_reviewers(
            &svc,
            &repo,
            42,
            &json!({
                "add": [{ "id": "{new}" }, { "id": "{both}" }],
                "remove": [{ "id": "{old}" }, { "id": "{both}" }]
            }),
        )
        .unwrap();

        set_pr_state(&svc, &repo, 42, "ready").unwrap();
        set_pr_state(&svc, &repo, 42, "closed").unwrap();
        assert!(set_pr_state(&svc, &repo, 42, "open").is_err());

        assert!(merge_pr(&svc, &repo, 42, "squash", Some("abc1234"), false).is_err());
        merge_pr(&svc, &repo, 42, "rebase", None, false).unwrap();

        assert!(set_pr_labels(&svc, &repo, 42, &["bug".into()], &[]).is_err());

        let reqs = mock.requests();
        assert_eq!(reqs.len(), 16);
        // An action without a body still states its length.
        assert!(reqs[5].target.ends_with("/pullrequests/42/approve"));
        assert!(reqs[5].head.contains("content-length: 0\r\n"));
        assert!(
            reqs.iter()
                .all(|request| !request.head.contains("transfer-encoding"))
        );
        assert_eq!(reqs[0].method, "POST");
        assert!(
            reqs[0]
                .target
                .starts_with("/repositories/acme%20team/web%20app/pullrequests")
        );
        let create_body: Value = serde_json::from_str(&reqs[0].body).unwrap();
        assert_eq!(create_body["draft"], true);
        assert_eq!(create_body["source"]["branch"]["name"], "feat");

        // edit_pr uses PUT with destination.branch.name
        assert_eq!(reqs[1].method, "PUT");
        let edit_body: Value = serde_json::from_str(&reqs[1].body).unwrap();
        assert_eq!(edit_body["destination"]["branch"]["name"], "develop");

        // edit_pr_comment uses PUT on comment id
        assert_eq!(reqs[4].method, "PUT");
        assert!(reqs[4].target.ends_with("/pullrequests/42/comments/99"));

        // draft inline uses Bitbucket from/start_from for LEFT
        let inline_body: Value = serde_json::from_str(&reqs[8].body).unwrap();
        assert_eq!(inline_body["inline"]["from"], 12);
        assert_eq!(inline_body["inline"]["start_from"], 10);

        // reviewers deduplicated {both}, added {new}, kept {keep}, removed {old}
        let rev_body: Value = serde_json::from_str(&reqs[12].body).unwrap();
        assert_eq!(
            rev_body["reviewers"],
            json!([{ "uuid": "{keep}" }, { "uuid": "{new}" }])
        );

        // decline & merge
        assert!(reqs[14].target.ends_with("/pullrequests/42/decline"));
        assert!(reqs[15].target.ends_with("/pullrequests/42/merge"));
        let merge_body: Value = serde_json::from_str(&reqs[15].body).unwrap();
        assert_eq!(merge_body["merge_strategy"], "rebase_merge");
    }

    #[test]
    fn azure_devops_mutations_labels_reviewers_and_expected_head_merge() {
        let dir = tempfile::tempdir().unwrap();
        let mock = MockHttpServer::start(vec![
            // 1. create_pr
            (
                200,
                json!({
                    "pullRequestId": 77,
                    "title": "Azure PR",
                    "status": "active",
                    "isDraft": false,
                    "sourceRefName": "refs/heads/feat",
                    "targetRefName": "refs/heads/main",
                    "lastMergeSourceCommit": { "commitId": "deadbeef" },
                    "creationDate": "2026-01-01T00:00:00Z",
                    "createdBy": { "id": "user-1" }
                }),
            ),
            // 2. edit_pr
            (200, json!({ "pullRequestId": 77 })),
            // 3. submit_pr_review (connectionData + PUT reviewer + comment thread)
            (200, json!({ "authenticatedUser": { "id": "me-guid" } })),
            (200, json!({ "id": "me-guid", "vote": 10 })),
            (
                200,
                json!({
                    "id": 501,
                    "comments": [{ "id": 1, "author": { "id": "me-guid" }, "content": "ship it", "publishedDate": "2026-01-01T00:00:00Z" }]
                }),
            ),
            // 6. submit_pr_review_draft (GET PR + inline thread + comment thread)
            (
                200,
                json!({ "pullRequestId": 77, "lastMergeSourceCommit": { "commitId": "deadbeef" } }),
            ),
            (200, json!({ "id": 502 })),
            (
                200,
                json!({
                    "id": 503,
                    "comments": [{ "id": 1, "author": { "id": "me-guid" }, "content": "summary", "publishedDate": "" }]
                }),
            ),
            // 9. set_pr_labels (POST add + DELETE remove)
            (200, json!({ "name": "urgent" })),
            (200, json!({})),
            // 11. request_pr_reviewers (POST bulk + DELETE one)
            (200, json!({ "value": [] })),
            (200, json!({})),
            // 13. set_pr_state (open)
            (200, json!({ "pullRequestId": 77 })),
            // 14. merge_pr (GET PR + PATCH complete)
            (
                200,
                json!({ "pullRequestId": 77, "lastMergeSourceCommit": { "commitId": "deadbeef" } }),
            ),
            (200, json!({ "pullRequestId": 77, "status": "completed" })),
        ]);

        let svc = ForgeService::new_with_api_override(
            dir.path().to_path_buf(),
            Arc::new(EventBus::new()),
            mock.base_url.clone(),
            "Bearer test-az".to_owned(),
        );
        let repo = test_repo(
            ForgeKind::AzureDevOps,
            "https://dev.azure.com/myorg",
            "My Project/My Repo",
        );

        let created = create_pr(&svc, &repo, "feat", "main", "Azure PR", "desc", false).unwrap();
        assert_eq!(created["number"], 77);
        assert_eq!(
            created["url"],
            "https://dev.azure.com/myorg/My%20Project/_git/My%20Repo/pullrequest/77"
        );

        edit_pr(
            &svc,
            &repo,
            77,
            &json!({ "title": "Renamed", "baseBranch": "release" }),
        )
        .unwrap();

        submit_pr_review(&svc, &repo, 77, "approve", "ship it").unwrap();

        submit_pr_review_draft(
            &svc,
            &repo,
            77,
            "comment",
            "summary",
            "deadbeef",
            &[json!({ "path": "src/main.rs", "side": "RIGHT", "line": 8, "body": "nit" })],
        )
        .unwrap();

        set_pr_labels(&svc, &repo, 77, &["urgent".into()], &["stale".into()]).unwrap();

        request_pr_reviewers(
            &svc,
            &repo,
            77,
            &json!({
                "add": [{ "id": "rev-1", "team": true }],
                "remove": [{ "id": "rev-2" }]
            }),
        )
        .unwrap();

        set_pr_state(&svc, &repo, 77, "open").unwrap();

        merge_pr(&svc, &repo, 77, "squash", Some("DEADBEEF"), false).unwrap();

        assert!(edit_pr_comment(&svc, &repo, 77, "501:1", "edited", None).is_err());

        let reqs = mock.requests();
        assert_eq!(reqs.len(), 15);
        assert!(reqs[0].target.starts_with(
            "/My%20Project/_apis/git/repositories/My%20Repo/pullRequests?api-version=7.1"
        ));
        assert_eq!(reqs[1].method, "PATCH");
        let edit_body: Value = serde_json::from_str(&reqs[1].body).unwrap();
        assert_eq!(edit_body["targetRefName"], "refs/heads/release");

        // connectionData + PUT reviewer vote
        assert!(reqs[2].target.contains("_apis/connectionData"));
        assert_eq!(reqs[3].method, "PUT");
        assert!(reqs[3].target.contains("/reviewers/me-guid"));
        assert_eq!(
            serde_json::from_str::<Value>(&reqs[3].body).unwrap()["vote"],
            10
        );

        // inline draft uses rightFileStart/rightFileEnd with leading slash filePath
        let inline_body: Value = serde_json::from_str(&reqs[6].body).unwrap();
        assert_eq!(inline_body["threadContext"]["filePath"], "/src/main.rs");
        assert_eq!(inline_body["threadContext"]["rightFileStart"]["line"], 8);

        // labels use preview version
        assert!(reqs[8].target.contains("/labels?"));
        assert!(reqs[8].target.contains("7.1-preview.1"));
        assert_eq!(reqs[9].method, "DELETE");
        assert!(reqs[9].target.contains("/labels/stale"));

        // set_pr_state("open") maps to active
        assert_eq!(
            serde_json::from_str::<Value>(&reqs[12].body).unwrap()["status"],
            "active"
        );

        // merge uses PATCH with status=completed & completionOptions.mergeStrategy=squash
        assert_eq!(reqs[14].method, "PATCH");
        let merge_body: Value = serde_json::from_str(&reqs[14].body).unwrap();
        assert_eq!(merge_body["status"], "completed");
        assert_eq!(merge_body["completionOptions"]["mergeStrategy"], "squash");
        assert_eq!(merge_body["lastMergeSourceCommit"]["commitId"], "deadbeef");
    }
}
