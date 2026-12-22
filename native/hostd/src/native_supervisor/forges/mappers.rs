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
        obj.insert(
            "source".into(),
            r.to_pr_source_json(raw["isCrossRepository"] == false),
        );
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
    if let Some(status) = checks_status(&raw["statusCheckRollup"]) {
        obj.insert("checksStatus".into(), json!(status));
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

/// One status for a `statusCheckRollup` of check runs and commit statuses. A
/// failure wins over later successes; otherwise it is pending until all finish.
fn checks_status(rollup: &Value) -> Option<&'static str> {
    let entries = rollup.as_array().filter(|entries| !entries.is_empty())?;
    let mut pending = false;
    for entry in entries {
        let upper = |key: &str| entry[key].as_str().unwrap_or_default().to_ascii_uppercase();
        match upper("state").as_str() {
            "ERROR" | "FAILURE" => return Some("FAILURE"),
            "PENDING" | "EXPECTED" => {
                pending = true;
                continue;
            }
            _ => {}
        }
        if matches!(
            upper("conclusion").as_str(),
            "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
        ) {
            return Some("FAILURE");
        }
        let status = upper("status");
        pending |= !status.is_empty() && status != "COMPLETED";
    }
    Some(if pending { "PENDING" } else { "SUCCESS" })
}

/// `raw[keys]` as a string that says something.
fn text<'a>(raw: &'a Value, key: &str) -> Option<&'a str> {
    raw[key].as_str().filter(|value| !value.is_empty())
}

/// An object of `fields`, without the ones that have no value.
fn object_of<const N: usize>(fields: [(&str, Option<Value>); N]) -> Value {
    Value::Object(
        fields
            .into_iter()
            .filter_map(|(key, value)| Some((key.to_owned(), value?)))
            .collect(),
    )
}

pub(super) fn map_author(raw: &Value) -> Option<Value> {
    let login = text(raw, "login")?;
    Some(object_of([
        ("login", Some(json!(login))),
        ("avatarUrl", text(raw, "avatarUrl").map(Value::from)),
    ]))
}

pub(super) fn map_label(raw: &Value) -> Option<Value> {
    let name = text(raw, "name")?;
    let color = text(raw, "color").map(|color| color.trim_start_matches('#').to_ascii_lowercase());
    Some(object_of([
        ("name", Some(json!(name))),
        ("color", color.map(Value::from)),
        ("description", text(raw, "description").map(Value::from)),
    ]))
}

/// A user or bot by login, or a team by slug.
pub(super) fn map_reviewer(raw: &Value) -> Option<Value> {
    let team = raw["__typename"] == "Team";
    let login = if team {
        text(raw, "combinedSlug").or_else(|| text(raw, "slug"))?
    } else {
        text(raw, "login")?
    };
    let name = text(raw, "teamName").or_else(|| text(raw, "name"));
    let avatar = text(raw, "teamAvatarUrl").or_else(|| text(raw, "avatarUrl"));
    Some(object_of([
        ("id", Some(json!(login))),
        ("login", Some(json!(login))),
        ("name", name.map(Value::from)),
        ("avatarUrl", avatar.map(Value::from)),
        ("team", team.then_some(Value::Bool(true))),
    ]))
}

pub(super) fn map_comment(raw: &Value) -> Option<Value> {
    Some(object_of([
        ("id", Some(json!(text(raw, "id")?))),
        ("author", Some(map_author(&raw["author"])?)),
        (
            "body",
            Some(json!(raw["body"].as_str().unwrap_or_default())),
        ),
        (
            "createdAt",
            Some(json!(raw["createdAt"].as_str().unwrap_or_default())),
        ),
        ("url", text(raw, "url").map(Value::from)),
    ]))
}

fn map_review(raw: &Value) -> Option<Value> {
    let state = text(raw, "state").unwrap_or_default().to_ascii_uppercase();
    let state = match state.as_str() {
        "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED" | "PENDING" => state.as_str(),
        _ => "COMMENTED",
    };
    Some(object_of([
        ("id", Some(json!(text(raw, "id")?))),
        ("author", Some(map_author(&raw["author"])?)),
        ("state", Some(json!(state))),
        (
            "body",
            Some(json!(raw["body"].as_str().unwrap_or_default())),
        ),
        ("submittedAt", text(raw, "submittedAt").map(Value::from)),
        ("url", text(raw, "url").map(Value::from)),
    ]))
}

fn map_commit(raw: &Value) -> Option<Value> {
    let oid = text(raw, "oid")?;
    Some(object_of([
        ("oid", Some(json!(oid))),
        ("abbreviatedOid", Some(json!(oid.get(..7).unwrap_or(oid)))),
        (
            "messageHeadline",
            Some(json!(raw["messageHeadline"].as_str().unwrap_or_default())),
        ),
        ("messageBody", text(raw, "messageBody").map(Value::from)),
        (
            "authoredDate",
            Some(json!(raw["authoredDate"].as_str().unwrap_or_default())),
        ),
        ("author", map_author(&raw["authors"][0])),
    ]))
}

/// A `statusCheckRollup` entry: a check run or a commit status.
fn map_status_check(raw: &Value) -> Option<Value> {
    let name = text(raw, "name").or_else(|| text(raw, "context"))?;
    let state = raw["status"].as_str().or_else(|| raw["state"].as_str());
    let url = text(raw, "detailsUrl").or_else(|| text(raw, "targetUrl"));
    Some(object_of([
        ("name", Some(json!(name))),
        ("state", Some(json!(state.unwrap_or_default()))),
        (
            "conclusion",
            Some(json!(raw["conclusion"].as_str().unwrap_or_default())),
        ),
        ("url", url.map(Value::from)),
        ("workflowName", text(raw, "workflowName").map(Value::from)),
        ("startedAt", text(raw, "startedAt").map(Value::from)),
        ("completedAt", text(raw, "completedAt").map(Value::from)),
    ]))
}

pub(super) fn map_list(raw: &Value, map: impl Fn(&Value) -> Option<Value>) -> Vec<Value> {
    raw.as_array()
        .map(|items| items.iter().filter_map(map).collect())
        .unwrap_or_default()
}

pub(super) fn map_gh_pr_details(raw: &Value, repo: &ResolvedRepo) -> Value {
    let count = |key: &str| Some(json!(raw[key].as_i64().unwrap_or(0)));
    let required = |key: &str| Some(json!(raw[key].as_str().unwrap_or_default()));
    let optional = |key: &str| Some(json!(text(raw, key)));
    object_of([
        (
            "source",
            Some(repo.to_pr_source_json(raw["isCrossRepository"] == false)),
        ),
        ("number", Some(json!(raw["number"].as_u64().unwrap_or(0)))),
        ("title", required("title")),
        ("body", required("body")),
        ("author", map_author(&raw["author"])),
        ("baseBranch", required("baseRefName")),
        ("headBranch", required("headRefName")),
        ("additions", count("additions")),
        ("deletions", count("deletions")),
        ("changedFiles", count("changedFiles")),
        ("createdAt", text(raw, "createdAt").map(Value::from)),
        ("mergedAt", optional("mergedAt")),
        ("mergedBy", Some(json!(map_author(&raw["mergedBy"])))),
        ("closedAt", optional("closedAt")),
        (
            "commits",
            Some(Value::Array(map_list(&raw["commits"], map_commit))),
        ),
        (
            "comments",
            Some(Value::Array(map_list(&raw["comments"], map_comment))),
        ),
        (
            "reviews",
            Some(Value::Array(map_list(&raw["reviews"], map_review))),
        ),
        (
            "checks",
            Some(Value::Array(map_list(
                &raw["statusCheckRollup"],
                map_status_check,
            ))),
        ),
        (
            "labels",
            raw["labels"]
                .is_array()
                .then(|| Value::Array(map_list(&raw["labels"], map_label))),
        ),
        (
            "requestedReviewers",
            raw["reviewRequests"]
                .is_array()
                .then(|| Value::Array(map_list(&raw["reviewRequests"], map_reviewer))),
        ),
    ])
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
