//! GitHub review state that `gh pr view` cannot serve on its own: threads,
//! reactions, the timeline, merge queue membership and pending checks.

use super::*;

const PR_DETAIL_FIELDS: &str = "number,url,state,title,body,author,baseRefName,headRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,isCrossRepository,additions,deletions,changedFiles,createdAt,mergedAt,mergedBy,closedAt,commits,comments,reviews,labels,reviewRequests";

const METADATA_QUERY: &str = r#"query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      baseRefName headRefOid isMergeQueueEnabled isInMergeQueue
      reactionGroups { ...reactions }
      comments(last: 100) { nodes { id reactionGroups { ...reactions } } }
      timelineItems(last: 100, itemTypes: [CLOSED_EVENT, REOPENED_EVENT, MERGED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, LABELED_EVENT, UNLABELED_EVENT, REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, BASE_REF_CHANGED_EVENT, RENAMED_TITLE_EVENT]) {
        nodes {
          __typename
          ... on ClosedEvent { id createdAt actor { ...actor } }
          ... on ReopenedEvent { id createdAt actor { ...actor } }
          ... on MergedEvent { id createdAt actor { ...actor } mergeRefName }
          ... on ReadyForReviewEvent { id createdAt actor { ...actor } }
          ... on ConvertToDraftEvent { id createdAt actor { ...actor } }
          ... on LabeledEvent { id createdAt actor { ...actor } label { ...label } }
          ... on UnlabeledEvent { id createdAt actor { ...actor } label { ...label } }
          ... on ReviewRequestedEvent { id createdAt actor { ...actor } requestedReviewer { ...reviewer } }
          ... on ReviewRequestRemovedEvent { id createdAt actor { ...actor } requestedReviewer { ...reviewer } }
          ... on HeadRefForcePushedEvent { id createdAt actor { ...actor } beforeCommit { oid } afterCommit { oid } }
          ... on BaseRefChangedEvent { id createdAt actor { ...actor } previousRefName currentRefName }
          ... on RenamedTitleEvent { id createdAt actor { ...actor } previousTitle currentTitle }
        }
      }
    }
  }
}
fragment reactions on ReactionGroup { content viewerHasReacted reactors { totalCount } }
fragment actor on Actor { login avatarUrl }
fragment label on Label { name color description }
fragment reviewer on RequestedReviewer {
  __typename
  ... on User { login name avatarUrl }
  ... on Team { combinedSlug teamName: name teamAvatarUrl: avatarUrl }
}"#;

const THREADS_QUERY: &str = r#"query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $endCursor) {
        nodes {
          id isResolved isOutdated path line diffSide
          comments(first: 100) { nodes { id author { login avatarUrl } body createdAt url } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}"#;

/// Which review owns a comment a client wants to react to.
const SUBJECT_QUERY: &str = r#"query($owner: String!, $name: String!, $number: Int!, $subject: ID!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
  node(id: $subject) {
    ... on IssueComment { conversationReview: pullRequest { id } }
    ... on PullRequestReviewComment { inlineReview: pullRequest { id } }
  }
}"#;

/// Shared reaction names and GitHub's `ReactionContent`.
const REACTIONS: [(&str, &str); 8] = [
    ("+1", "THUMBS_UP"),
    ("-1", "THUMBS_DOWN"),
    ("laugh", "LAUGH"),
    ("hooray", "HOORAY"),
    ("confused", "CONFUSED"),
    ("heart", "HEART"),
    ("rocket", "ROCKET"),
    ("eyes", "EYES"),
];

const RESPONSE_INVALID: &str = "The source host returned an unreadable response.";

fn graphql_args(query: &str, variables: &[(&str, &str)]) -> Vec<String> {
    let mut args = vec!["api".to_owned(), "graphql".to_owned()];
    for (flag, value) in variables {
        args.push((*flag).to_owned());
        args.push((*value).to_owned());
    }
    args.push("-f".to_owned());
    args.push(format!("query={query}"));
    args
}

impl ForgeService {
    pub(super) fn graphql(
        &self,
        repo: &ResolvedRepo,
        query: &str,
        variables: &[(&str, &str)],
    ) -> Result<String, String> {
        let mut invocation = gh_invocation(repo, &[]);
        invocation.args = graphql_args(query, variables);
        self.run_tool(&repo.place, &invocation)
    }

    /// The values of a paginated query, one for each node `filter` selects.
    pub(super) fn graphql_pages(
        &self,
        repo: &ResolvedRepo,
        query: &str,
        number: u64,
        filter: &str,
    ) -> Result<Vec<Value>, String> {
        let number = format!("number={number}");
        let mut invocation = gh_invocation(repo, &[]);
        invocation.args = graphql_args(
            query,
            &[
                ("-F", "owner={owner}"),
                ("-F", "name={repo}"),
                ("-F", &number),
            ],
        );
        invocation
            .args
            .extend(["--paginate", "--jq", filter].map(str::to_owned));
        let output = self.run_tool(&repo.place, &invocation)?;
        serde_json::Deserializer::from_str(&output)
            .into_iter::<Value>()
            .collect::<Result<_, _>>()
            .map_err(|_| RESPONSE_INVALID.to_owned())
    }

    pub(super) fn gh_pr_details(&self, repo: &ResolvedRepo, number: u64) -> Result<Value, String> {
        let number_arg = number.to_string();
        let out = self.run_gh(
            repo,
            &["pr", "view", &number_arg, "--json", PR_DETAIL_FIELDS],
        )?;
        let raw: Value = serde_json::from_str(&out).map_err(|_| RESPONSE_INVALID.to_owned())?;
        let viewer = repo.account.as_ref().map(|account| account.login.as_str());
        let pr = map_gh_pr_data(&raw, Some(repo), viewer);
        let details = map_gh_pr_details(&raw, repo);
        let mut result = json!({ "pr": pr, "details": details });
        // Reactions and the timeline are extras: the review reads without them.
        let number_variable = format!("number={number}");
        let metadata = self.graphql(
            repo,
            METADATA_QUERY,
            &[
                ("-F", "owner={owner}"),
                ("-F", "name={repo}"),
                ("-F", &number_variable),
            ],
        );
        if let Some(metadata) = metadata
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        {
            apply_metadata(&mut result, &metadata["data"]["repository"]["pullRequest"]);
        }
        Ok(result)
    }

    pub(super) fn gh_review_threads(
        &self,
        repo: &ResolvedRepo,
        number: u64,
    ) -> Result<Value, String> {
        let nodes = self.graphql_pages(
            repo,
            THREADS_QUERY,
            number,
            ".data.repository.pullRequest.reviewThreads.nodes[]",
        )?;
        let threads: Vec<Value> = nodes.iter().filter_map(map_thread).collect();
        let comments: Vec<Value> = threads
            .iter()
            .filter_map(|thread| thread["comments"].as_array())
            .flatten()
            .cloned()
            .collect();
        Ok(json!({ "comments": comments, "threads": threads }))
    }

    /// `gh pr checks` reports unfinished and absent checks by failing.
    pub(super) fn gh_pr_checks(&self, repo: &ResolvedRepo, branch: &str) -> Result<Value, String> {
        const PENDING_EXIT: i32 = 8;
        let invocation = gh_invocation(
            repo,
            &[
                "pr",
                "checks",
                branch,
                "--json",
                "name,state,bucket,link,startedAt,completedAt,workflow",
            ],
        );
        let pending = self
            .runtime
            .run(&repo.place, &invocation)
            .ok()
            .filter(|output| {
                output.code == Some(PENDING_EXIT) && output.stdout.trim_start().starts_with('[')
            });
        let stdout = match pending {
            Some(output) => output.stdout,
            None => match self.run_tool(&repo.place, &invocation) {
                Ok(stdout) => stdout,
                Err(error) if error.contains("no checks reported on the") => {
                    return Ok(json!({ "checks": [] }));
                }
                Err(error) => return Err(error),
            },
        };
        let raw: Vec<Value> =
            serde_json::from_str(&stdout).map_err(|_| RESPONSE_INVALID.to_owned())?;
        let checks: Vec<Value> = raw.iter().map(map_gh_pr_check).collect();
        Ok(json!({ "checks": checks }))
    }

    pub(super) fn gh_edit_comment(
        &self,
        repo: &ResolvedRepo,
        comment_id: &str,
        body: &str,
        inline: bool,
    ) -> Result<(), String> {
        let (operation, id_field) = if inline {
            (
                "updatePullRequestReviewComment",
                "pullRequestReviewCommentId",
            )
        } else {
            ("updateIssueComment", "id")
        };
        let query = format!(
            "mutation($id: ID!, $body: String!) {{ {operation}(input: {{{id_field}: $id, body: $body}}) {{ clientMutationId }} }}"
        );
        // The text goes through stdin: command lines are short and visible.
        let id = format!("id={comment_id}");
        let mut invocation = gh_invocation(repo, &[]);
        invocation.args = graphql_args(&query, &[("-f", &id), ("-F", "body=@-")]);
        invocation.input = body.as_bytes().to_vec();
        self.run_tool(&repo.place, &invocation).map(drop)
    }

    pub(super) fn gh_react(
        &self,
        repo: &ResolvedRepo,
        number: u64,
        subject_id: Option<&str>,
        content: &str,
        reacted: bool,
    ) -> Result<(), String> {
        let content = REACTIONS
            .iter()
            .find(|(shared, _)| *shared == content)
            .map(|(_, github)| format!("content={github}"))
            .ok_or_else(|| "content is invalid".to_owned())?;
        let subject = match subject_id {
            // A comment must belong to this review, not to another one.
            Some(subject) => {
                let (number, variable) = (format!("number={number}"), format!("subject={subject}"));
                let out = self.graphql(
                    repo,
                    SUBJECT_QUERY,
                    &[
                        ("-F", "owner={owner}"),
                        ("-F", "name={repo}"),
                        ("-F", &number),
                        ("-f", &variable),
                    ],
                )?;
                let data = serde_json::from_str::<Value>(&out)
                    .map_err(|_| RESPONSE_INVALID.to_owned())?["data"]
                    .take();
                let review = data["repository"]["pullRequest"]["id"].as_str();
                let node = &data["node"];
                let owner = node["conversationReview"]["id"]
                    .as_str()
                    .or_else(|| node["inlineReview"]["id"].as_str());
                if review.is_none() || review != owner {
                    return Err(RESPONSE_INVALID.to_owned());
                }
                subject.to_owned()
            }
            None => {
                let number = number.to_string();
                let id = self.run_gh(
                    repo,
                    &["pr", "view", &number, "--json", "id", "--jq", ".id"],
                )?;
                id.trim().to_owned()
            }
        };
        let operation = if reacted {
            "addReaction"
        } else {
            "removeReaction"
        };
        let query = format!(
            "mutation($subject: ID!, $content: ReactionContent!) {{ {operation}(input: {{subjectId: $subject, content: $content}}) {{ clientMutationId }} }}"
        );
        let subject = format!("subject={subject}");
        self.graphql(repo, &query, &[("-f", &subject), ("-f", &content)])
            .map(drop)
    }
}

fn map_thread(raw: &Value) -> Option<Value> {
    let id = raw["id"].as_str().filter(|id| !id.is_empty())?;
    let mut thread = json!({
        "id": id,
        "isResolved": raw["isResolved"] == true,
        "isOutdated": raw["isOutdated"] == true,
        "comments": map_list(&raw["comments"]["nodes"], map_comment),
    });
    if let Some(path) = raw["path"].as_str() {
        thread["path"] = json!(path);
    }
    // GitHub clears the line of an outdated thread; a side alone says nothing.
    if let Some(line) = raw["line"].as_u64() {
        thread["line"] = json!(line);
        if matches!(raw["diffSide"].as_str(), Some("LEFT" | "RIGHT")) {
            thread["side"] = raw["diffSide"].clone();
        }
    }
    Some(thread)
}

fn map_reactions(groups: &Value) -> Value {
    Value::Array(map_list(groups, |group| {
        let (shared, _) = REACTIONS
            .iter()
            .find(|(_, github)| group["content"] == *github)?;
        let count = group["reactors"]["totalCount"]
            .as_u64()
            .filter(|n| *n > 0)?;
        Some(json!({
            "content": shared,
            "count": count,
            "viewerReacted": group["viewerHasReacted"] == true,
        }))
    }))
}

fn map_timeline_event(raw: &Value) -> Option<Value> {
    let text = |value: &Value| value.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let (kind, from, to) = match raw["__typename"].as_str()? {
        "ClosedEvent" => ("closed", None, None),
        "ReopenedEvent" => ("reopened", None, None),
        "MergedEvent" => ("merged", None, text(&raw["mergeRefName"])),
        "ReadyForReviewEvent" => ("ready", None, None),
        "ConvertToDraftEvent" => ("draft", None, None),
        "LabeledEvent" => ("labeled", None, None),
        "UnlabeledEvent" => ("unlabeled", None, None),
        "ReviewRequestedEvent" => ("review-requested", None, None),
        "ReviewRequestRemovedEvent" => ("review-request-removed", None, None),
        "HeadRefForcePushedEvent" => (
            "force-pushed",
            text(&raw["beforeCommit"]["oid"]),
            text(&raw["afterCommit"]["oid"]),
        ),
        "BaseRefChangedEvent" => (
            "base-changed",
            text(&raw["previousRefName"]),
            text(&raw["currentRefName"]),
        ),
        // The contract has no title fields, so they ride in the ref ones.
        "RenamedTitleEvent" => (
            "renamed",
            text(&raw["previousTitle"]),
            text(&raw["currentTitle"]),
        ),
        _ => return None,
    };
    let mut event = json!({
        "id": text(&raw["id"])?,
        "createdAt": text(&raw["createdAt"])?,
        "kind": kind,
    });
    for (key, value) in [
        ("actor", map_author(&raw["actor"])),
        ("label", map_label(&raw["label"])),
        ("reviewer", map_reviewer(&raw["requestedReviewer"])),
        ("fromRef", from.map(Value::from)),
        ("toRef", to.map(Value::from)),
    ] {
        if let Some(value) = value {
            event[key] = value;
        }
    }
    Some(event)
}

/// Add what the metadata query knows to a mapped `{pr, details}`.
fn apply_metadata(result: &mut Value, metadata: &Value) {
    // Queue state describes one head on one base.
    if result["pr"]["headSha"].is_string()
        && metadata["headRefOid"] == result["pr"]["headSha"]
        && metadata["baseRefName"] == result["pr"]["baseBranch"]
        && let (Some(enabled), Some(queued)) = (
            metadata["isMergeQueueEnabled"].as_bool(),
            metadata["isInMergeQueue"].as_bool(),
        )
    {
        result["isMergeQueueEnabled"] = json!(enabled);
        result["isInMergeQueue"] = json!(queued);
    }
    let Some(events) = metadata["timelineItems"]["nodes"].as_array() else {
        return;
    };
    if !metadata["reactionGroups"].is_array() {
        return;
    }
    let details = &mut result["details"];
    let reactions: HashMap<&str, Value> = metadata["comments"]["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|node| Some((node["id"].as_str()?, map_reactions(&node["reactionGroups"]))))
        .collect();
    if let Some(comments) = details["comments"].as_array_mut() {
        for comment in comments {
            if let Some(found) = comment["id"].as_str().and_then(|id| reactions.get(id)) {
                comment["reactions"] = found.clone();
            }
        }
    }
    details["reactions"] = map_reactions(&metadata["reactionGroups"]);

    let events: Vec<Value> = events.iter().filter_map(map_timeline_event).collect();
    // A merge is also recorded as a close at the same time.
    let merged_at = events
        .iter()
        .find(|event| event["kind"] == "merged")
        .and_then(|event| event["createdAt"].as_str().map(str::to_owned));
    let mut timeline = Vec::new();
    if let Some(created) = details["createdAt"].as_str() {
        let mut opened = json!({ "id": "opened", "kind": "opened", "createdAt": created });
        if details["author"].is_object() {
            opened["actor"] = details["author"].clone();
        }
        timeline.push(opened);
    }
    timeline.extend(events.into_iter().filter(|event| {
        !(event["kind"] == "closed"
            && merged_at
                .as_deref()
                .is_some_and(|merged| event["createdAt"].as_str() >= Some(merged)))
    }));
    details["timeline"] = Value::Array(timeline);
}
