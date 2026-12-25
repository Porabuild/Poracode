//! GitHub review state that `gh pr view` cannot serve on its own: threads,
//! reactions, the timeline, merge queue membership and pending checks.

use super::*;

const PR_DETAIL_FIELDS: &str = "number,url,state,title,body,author,baseRefName,headRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,isCrossRepository,additions,deletions,changedFiles,createdAt,mergedAt,mergedBy,closedAt,commits,comments,reviews,labels,reviewRequests";

const METADATA_QUERY: &str = r#"query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      baseRefName headRefOid isMergeQueueEnabled isInMergeQueue
      mergeQueueEntry { state position estimatedTimeToMerge }
      latestCommit: commits(last: 1) { nodes { commit { committedDate } } }
      reactionGroups { ...reactions }
      comments(last: 100) { nodes { id reactionGroups { ...reactions } } }
      mergeQueueEvents: timelineItems(last: 10, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes {
          __typename
          ... on AddedToMergeQueueEvent { id createdAt enqueuer { ...actor } actor { ...actor } }
          ... on RemovedFromMergeQueueEvent { id createdAt actor { ...actor } reason }
        }
      }
      timelineItems(last: 100, itemTypes: [CLOSED_EVENT, REOPENED_EVENT, MERGED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, LABELED_EVENT, UNLABELED_EVENT, REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, BASE_REF_CHANGED_EVENT, RENAMED_TITLE_EVENT, ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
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
          ... on AddedToMergeQueueEvent { id createdAt enqueuer { ...actor } actor { ...actor } }
          ... on RemovedFromMergeQueueEvent { id createdAt actor { ...actor } reason }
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

const METADATA_QUERY_LEGACY: &str = r#"query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      baseRefName headRefOid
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

const QUEUE_STATE_QUERY: &str = r#"query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id headRefOid isMergeQueueEnabled isInMergeQueue
      mergeQueueEntry { state position estimatedTimeToMerge }
    }
  }
}"#;

const OPEN_PRS_QUEUE_QUERY: &str = r#"query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number headRefOid isMergeQueueEnabled isInMergeQueue
        mergeQueueEntry { state position estimatedTimeToMerge }
      }
    }
  }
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

pub(super) use super::http::RESPONSE_INVALID;

pub(super) fn normalize_merge_queue_state(raw: &str) -> String {
    match raw.trim().to_ascii_uppercase().as_str() {
        "QUEUED" => "queued".to_owned(),
        "AWAITING_CHECKS" => "awaiting-checks".to_owned(),
        "MERGEABLE" => "mergeable".to_owned(),
        "UNMERGEABLE" => "unmergeable".to_owned(),
        "LOCKED" => "locked".to_owned(),
        other => other.to_ascii_lowercase().replace('_', "-"),
    }
}

pub(super) fn normalize_removal_reason(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(match trimmed.to_ascii_uppercase().as_str() {
        "MERGE_CONFLICT" => "merge-conflict".to_owned(),
        "CHECKS_FAILED" => "checks-failed".to_owned(),
        "MANUAL" => "manual".to_owned(),
        "STALE" => "stale".to_owned(),
        other => other.to_ascii_lowercase().replace('_', "-"),
    })
}

fn map_merge_queue_entry(raw: &Value) -> Option<Value> {
    let state = raw["state"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(normalize_merge_queue_state)?;
    let mut entry = Map::new();
    entry.insert("state".into(), Value::String(state));
    if let Some(position) = raw["position"].as_u64() {
        entry.insert("position".into(), Value::from(position));
    }
    if let Some(eta) = raw["estimatedTimeToMerge"].as_u64() {
        entry.insert("estimatedTimeToMerge".into(), Value::from(eta));
    }
    Some(Value::Object(entry))
}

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

fn is_graphql_schema_rejection(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("doesn't exist on type")
        || lower.contains("does not exist on type")
        || lower.contains("unknown argument")
        || lower.contains("mergequeue")
        || lower.contains("removed_from_merge_queue")
        || lower.contains("added_to_merge_queue")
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
        self.run_gh_invocation(repo, &invocation)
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
        let output = self.run_gh_invocation(repo, &invocation)?;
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
        let vars = [
            ("-F", "owner={owner}"),
            ("-F", "name={repo}"),
            ("-F", number_variable.as_str()),
        ];
        let query = METADATA_QUERY;
        let metadata = match self.graphql(repo, query, &vars) {
            Ok(text) => Some(text),
            Err(error) if is_graphql_schema_rejection(&error) => {
                self.graphql(repo, METADATA_QUERY_LEGACY, &vars).ok()
            }
            Err(_) => None,
        };
        let parsed = metadata
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|value| {
                if query == METADATA_QUERY
                    && value.get("errors").is_some_and(|e| e.is_array())
                    && value["data"]["repository"]["pullRequest"].is_null()
                {
                    let fallback = self.graphql(repo, METADATA_QUERY_LEGACY, &vars).ok()?;
                    serde_json::from_str::<Value>(&fallback).ok()
                } else {
                    Some(value)
                }
            });
        if let Some(metadata) = parsed {
            apply_metadata(&mut result, &metadata["data"]["repository"]["pullRequest"]);
        }
        Ok(result)
    }

    /// The merge queue state of the repository's open reviews.
    pub(super) fn gh_open_pr_queue(&self, repo: &ResolvedRepo) -> Result<String, String> {
        self.graphql(
            repo,
            OPEN_PRS_QUEUE_QUERY,
            &[("-F", "owner={owner}"), ("-F", "name={repo}")],
        )
    }

    /// `loaded` is [`Self::gh_open_pr_queue`]'s answer when it was asked already.
    pub(super) fn gh_enrich_open_pr_merge_queue(
        &self,
        repo: &ResolvedRepo,
        summaries: &mut [Value],
        branch_scoped: bool,
        loaded: Option<Result<String, String>>,
    ) {
        if repo.forge != ForgeKind::GitHub {
            return;
        }
        let open_numbers: Vec<u64> = summaries
            .iter()
            .filter(|s| matches!(s["pr"]["state"].as_str(), Some("open" | "draft")))
            .filter_map(|s| s["pr"]["number"].as_u64())
            .take(100)
            .collect();
        if open_numbers.is_empty() {
            return;
        }
        let raw = if let Some(loaded) = loaded {
            loaded
        } else if branch_scoped && open_numbers.len() <= 20 {
            let mut fields = String::new();
            for (idx, num) in open_numbers.iter().enumerate() {
                fields.push_str(&format!(
                    " pr_{idx}: pullRequest(number: {num}) {{ number headRefOid isMergeQueueEnabled isInMergeQueue mergeQueueEntry {{ state position estimatedTimeToMerge }} }}"
                ));
            }
            let query = format!(
                "query($owner: String!, $name: String!) {{ repository(owner: $owner, name: $name) {{{fields} }} }}"
            );
            self.graphql(
                repo,
                &query,
                &[("-F", "owner={owner}"), ("-F", "name={repo}")],
            )
        } else {
            self.gh_open_pr_queue(repo)
        };
        let Ok(text) = raw else {
            return;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
            return;
        };
        let repo_node = &parsed["data"]["repository"];
        let mut by_number: HashMap<u64, &Value> = HashMap::new();
        if let Some(nodes) = repo_node["pullRequests"]["nodes"].as_array() {
            for node in nodes {
                if let Some(num) = node["number"].as_u64() {
                    by_number.insert(num, node);
                }
            }
        } else if let Some(obj) = repo_node.as_object() {
            for node in obj.values() {
                if let Some(num) = node["number"].as_u64() {
                    by_number.insert(num, node);
                }
            }
        }
        for summary in summaries {
            let Some(num) = summary["pr"]["number"].as_u64() else {
                continue;
            };
            let Some(node) = by_number.get(&num) else {
                continue;
            };
            if let Some(expected_sha) = summary["pr"]["headSha"].as_str()
                && let Some(node_sha) = node["headRefOid"].as_str()
                && !expected_sha.is_empty()
                && !node_sha.is_empty()
                && expected_sha != node_sha
            {
                continue;
            }
            if let Some(enabled) = node["isMergeQueueEnabled"].as_bool() {
                summary["pr"]["isMergeQueueEnabled"] = json!(enabled);
            }
            if let Some(queued) = node["isInMergeQueue"].as_bool() {
                summary["pr"]["isInMergeQueue"] = json!(queued);
                if queued && let Some(entry) = map_merge_queue_entry(&node["mergeQueueEntry"]) {
                    summary["pr"]["mergeQueue"] = entry;
                }
            }
        }
    }

    pub(super) fn gh_pr_queue_state(
        &self,
        repo: &ResolvedRepo,
        number: u64,
    ) -> Result<Value, String> {
        let number_var = format!("number={number}");
        let out = self.graphql(
            repo,
            QUEUE_STATE_QUERY,
            &[
                ("-F", "owner={owner}"),
                ("-F", "name={repo}"),
                ("-F", &number_var),
            ],
        )?;
        let parsed: Value = serde_json::from_str(&out).map_err(|_| RESPONSE_INVALID.to_owned())?;
        let pr = &parsed["data"]["repository"]["pullRequest"];
        if !pr.is_object() {
            return Err("Could not read pull request merge queue state.".to_owned());
        }
        Ok(pr.clone())
    }

    pub(super) fn gh_enqueue_pr(
        &self,
        repo: &ResolvedRepo,
        number: u64,
        expected_head_sha: Option<&str>,
    ) -> Result<Value, String> {
        let state = self.gh_pr_queue_state(repo, number)?;
        let live_head = state["headRefOid"].as_str();
        if let Some(expected) = expected_head_sha
            && live_head != Some(expected)
        {
            return Err(super::review::HEAD_CHANGED.to_owned());
        }
        if state["isInMergeQueue"] == true {
            return Ok(Value::Null);
        }
        let pr_id = state["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "Pull request node id is unavailable.".to_owned())?;
        let id_var = format!("id={pr_id}");
        if let Some(expected) = expected_head_sha {
            let head_var = format!("head={expected}");
            let query = "mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { state position estimatedTimeToMerge } } }";
            self.graphql(repo, query, &[("-f", &id_var), ("-f", &head_var)])?;
        } else {
            let query = "mutation($id: ID!) { enqueuePullRequest(input: { pullRequestId: $id }) { mergeQueueEntry { state position estimatedTimeToMerge } } }";
            self.graphql(repo, query, &[("-f", &id_var)])?;
        }
        Ok(Value::Null)
    }

    pub(super) fn gh_dequeue_pr(&self, repo: &ResolvedRepo, number: u64) -> Result<Value, String> {
        let state = self.gh_pr_queue_state(repo, number)?;
        if state["isInMergeQueue"] != true {
            return Ok(Value::Null);
        }
        let pr_id = state["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "Pull request node id is unavailable.".to_owned())?;
        let id_var = format!("id={pr_id}");
        let query = "mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { id } } }";
        self.graphql(repo, query, &[("-f", &id_var)])?;
        Ok(Value::Null)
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
            None => match self.run_gh_invocation(repo, &invocation) {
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
        self.run_gh_invocation(repo, &invocation).map(drop)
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
    let mut actor_override: Option<Value> = None;
    let mut body_text: Option<String> = None;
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
        "AddedToMergeQueueEvent" => {
            actor_override = map_author(&raw["enqueuer"]);
            ("queued", None, None)
        }
        "RemovedFromMergeQueueEvent" => {
            body_text = raw["reason"].as_str().and_then(normalize_removal_reason);
            ("dequeued", None, None)
        }
        _ => return None,
    };
    let mut event = json!({
        "id": text(&raw["id"])?,
        "createdAt": text(&raw["createdAt"])?,
        "kind": kind,
    });
    for (key, value) in [
        (
            "actor",
            actor_override.or_else(|| map_author(&raw["actor"])),
        ),
        ("label", map_label(&raw["label"])),
        ("reviewer", map_reviewer(&raw["requestedReviewer"])),
        ("fromRef", from.map(Value::from)),
        ("toRef", to.map(Value::from)),
        ("text", body_text.map(Value::from)),
    ] {
        if let Some(value) = value {
            event[key] = value;
        }
    }
    Some(event)
}

fn detect_merge_queue_removal(metadata: &Value) -> Option<Value> {
    let nodes = metadata["mergeQueueEvents"]["nodes"]
        .as_array()
        .or_else(|| metadata["timelineItems"]["nodes"].as_array())?;
    let mut latest_added: Option<&str> = None;
    let mut latest_removed: Option<(&str, &Value)> = None;
    let mut latest_force_push: Option<&str> = None;
    for node in nodes {
        let Some(created_at) = node["createdAt"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        match node["__typename"].as_str() {
            Some("AddedToMergeQueueEvent") => {
                if latest_added.is_none_or(|prev| created_at > prev) {
                    latest_added = Some(created_at);
                }
            }
            Some("RemovedFromMergeQueueEvent")
                if latest_removed.is_none_or(|(prev, _)| created_at >= prev) =>
            {
                latest_removed = Some((created_at, node));
            }
            _ => {}
        }
    }
    if let Some(timeline_nodes) = metadata["timelineItems"]["nodes"].as_array() {
        for node in timeline_nodes {
            if node["__typename"].as_str() == Some("HeadRefForcePushedEvent")
                && let Some(created_at) = node["createdAt"].as_str().filter(|s| !s.is_empty())
                && latest_force_push.is_none_or(|prev| created_at > prev)
            {
                latest_force_push = Some(created_at);
            }
        }
    }
    let (removed_at, node) = latest_removed?;
    if latest_added.is_some_and(|added_at| added_at >= removed_at) {
        return None;
    }
    let latest_commit_at = metadata["latestCommit"]["nodes"][0]["commit"]["committedDate"]
        .as_str()
        .filter(|s| !s.is_empty());
    if latest_commit_at.is_some_and(|committed_at| committed_at > removed_at) {
        return None;
    }
    if latest_force_push.is_some_and(|pushed_at| pushed_at > removed_at) {
        return None;
    }
    let id = node["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("dequeued:{removed_at}"));
    let reason = node["reason"].as_str().and_then(normalize_removal_reason);
    let mut removal = Map::new();
    removal.insert("id".into(), Value::String(id));
    removal.insert("removedAt".into(), Value::String(removed_at.to_owned()));
    removal.insert("reason".into(), reason.map_or(Value::Null, Value::String));
    Some(Value::Object(removal))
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
        result["pr"]["isMergeQueueEnabled"] = json!(enabled);
        result["pr"]["isInMergeQueue"] = json!(queued);
        result["details"]["isMergeQueueEnabled"] = json!(enabled);
        result["details"]["isInMergeQueue"] = json!(queued);
        if queued && let Some(entry) = map_merge_queue_entry(&metadata["mergeQueueEntry"]) {
            result["mergeQueue"] = entry.clone();
            result["pr"]["mergeQueue"] = entry.clone();
            result["details"]["mergeQueue"] = entry;
        } else if !queued
            && result["pr"]["state"] == "open"
            && let Some(removal) = detect_merge_queue_removal(metadata)
        {
            result["mergeQueueRemoval"] = removal.clone();
            result["details"]["mergeQueueRemoval"] = removal;
        }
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
