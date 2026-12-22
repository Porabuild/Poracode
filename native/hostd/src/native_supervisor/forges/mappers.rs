use super::*;

pub(super) fn map_gh_pr_data(
    raw: &Value,
    repo: Option<&ResolvedRepo>,
    viewer_login: Option<&str>,
) -> Value {
    let is_draft = raw["isDraft"].as_bool().unwrap_or(false);
    let raw_state = raw["state"].as_str().unwrap_or("OPEN");
    let state = map_pr_state(raw_state, is_draft);
    let author_login = raw["author"]["login"].as_str();
    let viewer_did_author = match (viewer_login, author_login) {
        (Some(v), Some(a)) => Some(v.eq_ignore_ascii_case(a)),
        _ => None,
    };
    let mut obj = Map::new();
    if let Some(r) = repo {
        obj.insert("source".into(), r.to_repository_json());
    }
    obj.insert("number".into(), json!(raw["number"].as_u64().unwrap_or(0)));
    obj.insert("state".into(), json!(state));
    if let Some(sha) = raw["headRefOid"].as_str() {
        obj.insert("headSha".into(), json!(sha));
    }
    if let Some(cross) = raw["isCrossRepository"].as_bool() {
        obj.insert("isCrossRepository".into(), json!(cross));
    }
    obj.insert(
        "title".into(),
        json!(raw["title"].as_str().unwrap_or_default()),
    );
    obj.insert("url".into(), json!(raw["url"].as_str().unwrap_or_default()));
    obj.insert(
        "baseBranch".into(),
        json!(raw["baseRefName"].as_str().unwrap_or("main")),
    );
    obj.insert("isDraft".into(), json!(is_draft));
    if let Some(rd) = raw["reviewDecision"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("reviewDecision".into(), json!(rd));
    }
    if let Some(m) = raw["mergeable"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("mergeable".into(), json!(m));
    }
    if let Some(ms) = raw["mergeStateStatus"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("mergeStateStatus".into(), json!(ms));
    }
    if let Some(vda) = viewer_did_author {
        obj.insert("viewerDidAuthor".into(), json!(vda));
    }
    obj.insert(
        "updatedAt".into(),
        json!(raw["updatedAt"].as_str().unwrap_or_default()),
    );
    Value::Object(obj)
}

pub(super) fn map_gh_pr_summary(
    raw: &Value,
    repo: &ResolvedRepo,
    viewer_login: Option<&str>,
) -> Value {
    let pr = map_gh_pr_data(raw, Some(repo), viewer_login);
    let head_branch = raw["headRefName"].as_str().unwrap_or_default();
    let review_requested = viewer_login.is_some_and(|v| {
        raw["reviewRequests"].as_array().is_some_and(|arr| {
            arr.iter().any(|r| {
                r["login"]
                    .as_str()
                    .is_some_and(|l| l.eq_ignore_ascii_case(v))
            })
        })
    });
    let labels: Option<Vec<Value>> = raw["labels"].as_array().map(|arr| {
        arr.iter()
            .filter_map(|l| {
                l["name"]
                    .as_str()
                    .map(|name| json!({ "name": name, "color": l["color"].as_str() }))
            })
            .collect()
    });
    let mut obj = Map::new();
    obj.insert("pr".into(), pr);
    obj.insert("headBranch".into(), json!(head_branch));
    if let Some(login) = raw["author"]["login"].as_str() {
        obj.insert(
            "author".into(),
            json!({ "login": login, "avatarUrl": raw["author"]["avatarUrl"].as_str() }),
        );
    }
    obj.insert(
        "additions".into(),
        json!(raw["additions"].as_i64().unwrap_or(0)),
    );
    obj.insert(
        "deletions".into(),
        json!(raw["deletions"].as_i64().unwrap_or(0)),
    );
    obj.insert("repository".into(), json!(repo.repository));
    obj.insert("reviewRequested".into(), json!(review_requested));
    if let Some(lbls) = labels {
        obj.insert("labels".into(), Value::Array(lbls));
    }
    Value::Object(obj)
}

pub(super) fn map_gh_pr_details(raw: &Value, repo: &ResolvedRepo) -> Value {
    let commits: Vec<Value> = raw["commits"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    let oid = c["oid"].as_str().unwrap_or_default();
                    let abbrev = &oid[..oid.len().min(7)];
                    json!({
                        "oid": oid,
                        "abbreviatedOid": abbrev,
                        "messageHeadline": c["messageHeadline"].as_str().unwrap_or_default(),
                        "messageBody": c["messageBody"].as_str(),
                        "authoredDate": c["authoredDate"].as_str().unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let comments: Vec<Value> = raw["comments"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    json!({
                        "id": c["id"].as_str().unwrap_or("0"),
                        "author": { "login": c["author"]["login"].as_str().unwrap_or("unknown") },
                        "body": c["body"].as_str().unwrap_or_default(),
                        "createdAt": c["createdAt"].as_str().unwrap_or_default(),
                        "url": c["url"].as_str(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let reviews: Vec<Value> = raw["reviews"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|r| {
                    json!({
                        "id": r["id"].as_str().unwrap_or("0"),
                        "author": { "login": r["author"]["login"].as_str().unwrap_or("unknown") },
                        "state": r["state"].as_str().unwrap_or("COMMENTED"),
                        "body": r["body"].as_str().unwrap_or_default(),
                        "submittedAt": r["submittedAt"].as_str(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "source": repo.to_repository_json(),
        "number": raw["number"].as_u64().unwrap_or(0),
        "title": raw["title"].as_str().unwrap_or_default(),
        "body": raw["body"].as_str().unwrap_or_default(),
        "author": raw["author"].as_object().and_then(|a| a.get("login").and_then(|l| l.as_str()).map(|login| json!({ "login": login }))),
        "baseBranch": raw["baseRefName"].as_str().unwrap_or("main"),
        "headBranch": raw["headRefName"].as_str().unwrap_or_default(),
        "additions": raw["additions"].as_i64().unwrap_or(0),
        "deletions": raw["deletions"].as_i64().unwrap_or(0),
        "changedFiles": raw["changedFiles"].as_i64().unwrap_or(0),
        "createdAt": raw["createdAt"].as_str(),
        "mergedAt": raw["mergedAt"],
        "closedAt": raw["closedAt"],
        "commits": commits,
        "comments": comments,
        "reviews": reviews,
        "checks": [],
    })
}

pub(super) fn map_gh_pr_check(raw: &Value) -> Value {
    let bucket = raw["bucket"].as_str().unwrap_or("").to_ascii_lowercase();
    let raw_state = raw["state"].as_str().unwrap_or("").to_ascii_uppercase();
    let (state, conclusion) = match bucket.as_str() {
        "pass" => ("COMPLETED", "SUCCESS"),
        "fail" => ("COMPLETED", "FAILURE"),
        "cancel" => ("COMPLETED", "CANCELLED"),
        "skipping" => ("COMPLETED", "SKIPPED"),
        "pending" => (
            if matches!(
                raw_state.as_str(),
                "EXPECTED" | "IN_PROGRESS" | "PENDING" | "QUEUED" | "REQUESTED" | "WAITING"
            ) {
                raw_state.as_str()
            } else {
                "PENDING"
            },
            "",
        ),
        _ => (raw_state.as_str(), ""),
    };
    let mut obj = Map::new();
    obj.insert(
        "name".into(),
        json!(raw["name"].as_str().unwrap_or_default()),
    );
    obj.insert("state".into(), json!(state));
    obj.insert("conclusion".into(), json!(conclusion));
    if let Some(url) = raw["link"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("url".into(), json!(url));
    }
    if let Some(wf) = raw["workflow"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("workflowName".into(), json!(wf));
    }
    if let Some(s) = raw["startedAt"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("startedAt".into(), json!(s));
    }
    if let Some(c) = raw["completedAt"].as_str().filter(|s| !s.is_empty()) {
        obj.insert("completedAt".into(), json!(c));
    }
    Value::Object(obj)
}

pub(super) fn map_gh_workflow_run(raw: &Value) -> Value {
    let jobs: Vec<Value> = raw["jobs"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|j| {
                    let steps: Vec<Value> = j["steps"]
                        .as_array()
                        .map(|st| {
                            st.iter()
                                .map(|s| {
                                    json!({
                                        "number": s["number"].as_i64().unwrap_or(0),
                                        "name": s["name"].as_str().unwrap_or_default(),
                                        "status": s["status"].as_str().unwrap_or_default(),
                                        "conclusion": s["conclusion"].as_str().unwrap_or_default(),
                                        "startedAt": s["startedAt"].as_str(),
                                        "completedAt": s["completedAt"].as_str(),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    json!({
                        "id": j["databaseId"].as_i64().or_else(|| j["id"].as_i64()).unwrap_or(0),
                        "name": j["name"].as_str().unwrap_or_default(),
                        "status": j["status"].as_str().unwrap_or_default(),
                        "conclusion": j["conclusion"].as_str().unwrap_or_default(),
                        "startedAt": j["startedAt"].as_str(),
                        "completedAt": j["completedAt"].as_str(),
                        "url": j["url"].as_str(),
                        "steps": steps,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "id": raw["databaseId"].as_i64().unwrap_or(0),
        "workflowId": raw["workflowDatabaseId"].as_i64().unwrap_or(0),
        "workflowName": raw["workflowName"].as_str().unwrap_or_default(),
        "name": raw["name"].as_str().unwrap_or_default(),
        "number": raw["number"].as_i64().unwrap_or(0),
        "attempt": raw["attempt"].as_i64().unwrap_or(1),
        "title": raw["displayTitle"].as_str().unwrap_or_default(),
        "event": raw["event"].as_str().unwrap_or_default(),
        "headBranch": raw["headBranch"].as_str().unwrap_or_default(),
        "headSha": raw["headSha"].as_str().unwrap_or_default(),
        "status": raw["status"].as_str().unwrap_or_default(),
        "conclusion": raw["conclusion"].as_str().unwrap_or_default(),
        "createdAt": raw["createdAt"].as_str().unwrap_or_default(),
        "startedAt": raw["startedAt"].as_str().unwrap_or_default(),
        "updatedAt": raw["updatedAt"].as_str().unwrap_or_default(),
        "url": raw["url"].as_str().unwrap_or_default(),
        "jobs": jobs,
    })
}

pub(super) fn parse_gh_auth_accounts(text: &str) -> Vec<Value> {
    let mut accounts = Vec::new();
    let mut current_host = String::from("github.com");
    let mut current_login: Option<String> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if !line.starts_with(' ')
            && !line.starts_with('\t')
            && !trimmed.is_empty()
            && !trimmed.starts_with("Logged in")
        {
            current_host = trimmed.to_owned();
        }
        if let Some(rest) = trimmed.strip_prefix("✓ Logged in to ")
            && let Some((host, after)) = rest.split_once(" account ")
        {
            current_host = host.trim().to_owned();
            let login = after.split_whitespace().next().unwrap_or("").trim();
            if !login.is_empty() {
                current_login = Some(login.to_owned());
            }
        } else if let Some(rest) = trimmed.strip_prefix("- Active account: ")
            && let Some(login) = current_login.take()
        {
            let active = rest.trim() == "true";
            accounts.push(json!({
                "host": current_host,
                "login": login,
                "active": active,
            }));
        }
    }
    if let Some(login) = current_login {
        accounts.push(json!({
            "host": current_host,
            "login": login,
            "active": true,
        }));
    }
    accounts
}
