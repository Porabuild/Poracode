use super::*;

const FILES_QUERY: &str = r#"query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $endCursor) {
        nodes { path additions deletions }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}"#;

impl ForgeService {
    pub(super) fn create_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let branch = params["branch"]
            .as_str()
            .ok_or_else(|| "branch is required".to_owned())?;
        let base_branch = params["baseBranch"]
            .as_str()
            .ok_or_else(|| "baseBranch is required".to_owned())?;
        let title = params["title"]
            .as_str()
            .ok_or_else(|| "title is required".to_owned())?;
        let body = params["body"].as_str().unwrap_or("");
        let is_draft = params["isDraft"].as_bool().unwrap_or(false);

        if is_draft {
            require_capability(&repo, "draft")?;
        }
        if repo.forge != ForgeKind::GitHub {
            return self.api_create_pr(&repo, branch, base_branch, title, body, is_draft);
        }

        // The description goes through stdin: command lines are short and visible.
        let head = self.gh_head_ref(&repo, branch);
        let mut args = vec![
            "pr",
            "create",
            "--head",
            &head,
            "--base",
            base_branch,
            "--title",
            title,
            "--body-file",
            "-",
        ];
        if is_draft {
            args.push("--draft");
        }
        let url_out = self.run_gh_with_input(&repo, &args, body.as_bytes())?;
        let pr_url = url_out.trim();
        let pr_num = pr_url
            .rsplit('/')
            .next()
            .and_then(|s| s.parse::<u64>().ok());
        if let Some(num) = pr_num
            && let Some(created) = self.created_pr(&repo, num)?
        {
            return Ok(created);
        }
        Ok(json!({
            "source": repo.to_repository_json(),
            "number": pr_num.unwrap_or(1),
            "state": if is_draft { "draft" } else { "open" },
            "title": title,
            "url": pr_url,
            "baseBranch": base_branch,
            "isDraft": is_draft,
            "updatedAt": iso_now(),
        }))
    }

    /// Reads the pull request just opened. CI has seldom queued its checks yet,
    /// so none means still to come, not that there are none.
    fn created_pr(&self, repo: &ResolvedRepo, number: u64) -> Result<Option<Value>, String> {
        let view = self.run_gh(
            repo,
            &[
                "pr",
                "view",
                &number.to_string(),
                "--json",
                "number,url,state,title,baseRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,author,isCrossRepository",
            ],
        )?;
        let Ok(raw) = serde_json::from_str::<Value>(&view) else {
            return Ok(None);
        };
        let mut created = map_gh_pr_data(&raw, Some(repo), None);
        if created["state"] == "open" && raw["isDraft"] != true && created["checksStatus"].is_null()
        {
            created["checksStatus"] = json!("PENDING");
        }
        Ok(Some(created))
    }

    pub(super) fn get_pr_for_branch(&self, params: &Value) -> Result<Value, String> {
        let Some(repo) = self.resolve_repo_to_read(params)? else {
            return Ok(Value::Null);
        };
        let branch = params["branch"]
            .as_str()
            .ok_or_else(|| "branch is required".to_owned())?;
        let summaries = self.fetch_pr_summaries(&repo, "all", Some(branch))?;
        let latest = summaries
            .into_iter()
            .max_by_key(|s| s["pr"]["number"].as_u64().unwrap_or(0));
        Ok(latest.map(|s| s["pr"].clone()).unwrap_or(Value::Null))
    }

    /// [`Self::get_pr_for_branch`] for a caller that cannot wait for a slow
    /// source host. The lookup ends by its own tool timeouts.
    pub(in crate::native_supervisor) fn get_pr_for_branch_within(
        self: &Arc<Self>,
        params: &Value,
        limit: Duration,
    ) -> Result<Value, String> {
        let (send, receive) = std::sync::mpsc::channel();
        let (service, params) = (Arc::clone(self), params.clone());
        std::thread::Builder::new()
            .name("pr-lookup".to_owned())
            .spawn(move || {
                let _ = send.send(service.get_pr_for_branch(&params));
            })
            .map_err(|error| error.to_string())?;
        receive
            .recv_timeout(limit)
            .map_err(|_| "The source host did not answer in time.".to_owned())?
    }

    pub(super) fn list_prs(&self, params: &Value) -> Result<Value, String> {
        let repo = match self.resolve_repo_to_read(params) {
            Ok(Some(repo)) => repo,
            // A background read: without a usable `gh` there is nothing to show.
            Err(error) if !is_gh_unavailable(&error) => return Err(error),
            _ => return Ok(json!({ "prs": {} })),
        };
        let summaries = match self.fetch_pr_summaries(&repo, "all", None) {
            Ok(summaries) => summaries,
            // A background read: without a usable `gh` there is nothing to show.
            Err(error) if is_gh_unavailable(&error) => Vec::new(),
            Err(error) => return Err(error),
        };
        let mut prs: Map<String, Value> = Map::new();
        for item in summaries {
            let head = item["headBranch"].as_str().unwrap_or_default().to_owned();
            if head.is_empty() {
                continue;
            }
            let num = item["pr"]["number"].as_u64().unwrap_or(0);
            let replace = prs
                .get(&head)
                .and_then(|existing| existing["number"].as_u64())
                .is_none_or(|prev| num > prev);
            if replace {
                prs.insert(head, item["pr"].clone());
            }
        }
        Ok(json!({ "prs": prs }))
    }

    pub(super) fn list_pull_requests(&self, params: &Value, state: &str) -> Result<Value, String> {
        let Some(repo) = self.resolve_repo_to_read(params)? else {
            return Ok(json!({ "pullRequests": [] }));
        };
        let pull_requests = self.fetch_pr_summaries(&repo, state, None)?;
        let mut obj = Map::new();
        obj.insert("pullRequests".into(), Value::Array(pull_requests));
        if let Some(acc) = &repo.account {
            obj.insert("viewerLogin".into(), json!(acc.login));
        }
        Ok(Value::Object(obj))
    }

    /// Callers that ask for the same thing while a poll runs share its answer.
    pub(super) fn poll_pull_requests(&self, params: &Value) -> Result<Value, String> {
        let scope = project_location_key(params.get("projectLocation").unwrap_or(&Value::Null));
        let key = format!("{scope}\0{}\0{}", params["branch"], params["state"]);
        let flight = Arc::clone(
            self.poll_flights
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .entry(key.clone())
                .or_default(),
        );
        let result = flight
            .get_or_init(|| self.poll_once(&scope, params))
            .clone();
        let mut flights = self.poll_flights.lock().unwrap_or_else(|p| p.into_inner());
        if flights
            .get(&key)
            .is_some_and(|current| Arc::ptr_eq(current, &flight))
        {
            flights.remove(&key);
        }
        result
    }

    fn poll_once(&self, scope: &str, params: &Value) -> Result<Value, String> {
        let retry = params["retry"].as_bool().unwrap_or(false);
        if retry && let Ok(place) = Place::from_location(&params["projectLocation"]) {
            self.forget_gh_choice(&place);
        }
        if !retry
            && let Ok(guard) = self.polling_problems.lock()
            && let Some(entry) = guard.get(scope)
            && now_ms() < entry.retry_at_ms
        {
            return Ok(json!({ "status": "blocked", "problem": entry.problem }));
        }
        match self.read_poll(params) {
            Ok(ready) => {
                if let Ok(mut guard) = self.polling_problems.lock() {
                    guard.remove(scope);
                }
                Ok(ready)
            }
            // Only a login or a `gh` that cannot be used will fail every poll alike.
            Err(error) if is_gh_unavailable(&error) || is_account_unavailable(&error) => {
                Ok(self.record_poll_problem(scope, params, &error))
            }
            Err(error) => Err(error),
        }
    }

    fn read_poll(&self, params: &Value) -> Result<Value, String> {
        let Some(repo) = self.resolve_repo_to_read(params)? else {
            return Ok(json!({ "status": "ready", "prs": {}, "pullRequests": [] }));
        };
        let state = params["state"].as_str().unwrap_or("all");
        let pull_requests = self.fetch_pr_summaries(&repo, state, params["branch"].as_str())?;
        let mut prs: Map<String, Value> = Map::new();
        for item in &pull_requests {
            let head = item["headBranch"].as_str().unwrap_or_default().to_owned();
            if head.is_empty() {
                continue;
            }
            let num = item["pr"]["number"].as_u64().unwrap_or(0);
            let replace = prs
                .get(&head)
                .and_then(|existing| existing["number"].as_u64())
                .is_none_or(|prev| num > prev);
            if replace {
                prs.insert(head, item["pr"].clone());
            }
        }
        let mut result = json!({
            "status": "ready",
            "prs": prs,
            "pullRequests": pull_requests,
        });
        if let Some(account) = &repo.account {
            result["viewerLogin"] = json!(account.login);
        }
        Ok(result)
    }

    pub(super) fn record_poll_problem(&self, scope: &str, params: &Value, err: &str) -> Value {
        let lower = err.to_ascii_lowercase();
        let kind = if lower.contains("auth") || lower.contains("token") || lower.contains("login") {
            "authentication"
        } else {
            "unavailable"
        };
        let execution_host = Place::from_location(&params["projectLocation"])
            .map_or_else(|_| "localhost".to_owned(), |place| place.label());
        let mut guard = self
            .polling_problems
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let attempts = guard.get(scope).map_or(1, |e| e.attempts.saturating_add(1));
        let delay_secs = (POLL_BACKOFF_BASE_SECS * (1u64 << (attempts.saturating_sub(1).min(4))))
            .min(POLL_BACKOFF_MAX_SECS);
        let retry_at_ms = now_ms() + u128::from(delay_secs) * 1000;
        let retry_at = iso_from_ms(retry_at_ms);
        let problem = json!({
            "kind": kind,
            "executionHost": execution_host,
            "retryAt": retry_at,
        });
        guard.insert(
            scope.to_owned(),
            PollingProblemEntry {
                problem: problem.clone(),
                attempts,
                retry_at_ms,
            },
        );
        json!({ "status": "blocked", "problem": problem })
    }

    pub(super) fn fetch_pr_summaries(
        &self,
        repo: &ResolvedRepo,
        state: &str,
        branch: Option<&str>,
    ) -> Result<Vec<Value>, String> {
        if repo.forge != ForgeKind::GitHub {
            return self.api_list_prs(repo, state, branch);
        }
        let limit = match (branch, state) {
            (Some(_), _) => "20",
            (None, "open") => "1000",
            _ => "100",
        };
        let fields = if matches!(state, "closed" | "merged") {
            "number,headRefName,headRefOid,url,state,title,baseRefName,isDraft,reviewDecision,updatedAt,isCrossRepository,author,additions,deletions,reviewRequests,labels"
        } else {
            "number,headRefName,headRefOid,url,state,title,baseRefName,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,isCrossRepository,author,additions,deletions,reviewRequests,labels"
        };
        let mut args = vec![
            "pr", "list", "--state", state, "--limit", limit, "--json", fields,
        ];
        // `gh` counts merged reviews as closed ones.
        if state == "closed" {
            args.extend(["--search", "is:unmerged"]);
        }
        if let Some(b) = branch {
            args.push("--head");
            args.push(b);
        }
        // Someone waits for the open list, so its queue states load beside it.
        // Other lists only ask once they know a review is open.
        let (stdout, queue) = if branch.is_none() && state == "open" {
            std::thread::scope(|scope| {
                let queue = scope.spawn(|| self.gh_open_pr_queue(repo));
                let listed = self.run_gh(repo, &args);
                (listed, queue.join().ok())
            })
        } else {
            (self.run_gh(repo, &args), None)
        };
        let stdout = stdout?;
        let raw_rows: Vec<Value> = if stdout.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&stdout).map_err(|e| format!("Invalid gh pr list JSON: {e}"))?
        };
        let viewer_login = repo.account.as_ref().map(|a| a.login.as_str());
        let mut summaries: Vec<Value> = raw_rows
            .into_iter()
            .map(|row| map_gh_pr_summary(&row, repo, viewer_login))
            .collect();
        if !matches!(state, "closed" | "merged") {
            self.gh_enrich_open_pr_merge_queue(repo, &mut summaries, branch.is_some(), queue);
        }
        Ok(summaries)
    }

    pub(super) fn enqueue_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        require_capability(&repo, "mergeQueue")?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let expected_head = params["expectedHeadSha"].as_str();
        self.gh_enqueue_pr(&repo, pr_number, expected_head)
    }

    pub(super) fn dequeue_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        require_capability(&repo, "mergeQueue")?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        self.gh_dequeue_pr(&repo, pr_number)
    }

    pub(super) fn merge_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let method = params["method"].as_str().unwrap_or("merge");
        let admin = params["admin"].as_bool().unwrap_or(false);
        let expected_head = params["expectedHeadSha"].as_str();

        if repo.forge != ForgeKind::GitHub {
            if admin {
                return Err(unsupported(&repo));
            }
            capability_lists(&repo, "mergeMethods", method)?;
            if expected_head.is_some() {
                require_capability(&repo, "expectedHeadMerge")?;
            }
            return self.api_merge_pr(&repo, pr_number, method, expected_head, admin);
        }

        if !admin && let Ok(queue_state) = self.gh_pr_queue_state(&repo, pr_number) {
            if let Some(expected) = expected_head
                && let Some(live) = queue_state["headRefOid"].as_str()
                && !live.is_empty()
                && live != expected
            {
                return Err(
                    "The pull request head changed or is unavailable. Refresh and review it before merging."
                        .to_owned(),
                );
            }
            if queue_state["isInMergeQueue"] == true {
                return Ok(Value::Null);
            }
            if queue_state["isMergeQueueEnabled"] == true {
                return self.gh_enqueue_pr(&repo, pr_number, expected_head);
            }
        }

        let num_str = pr_number.to_string();
        let method_flag = merge_flag(method)?;
        let mut args = vec!["pr", "merge", &num_str, method_flag];
        if admin {
            args.push("--admin");
        }
        if let Some(sha) = expected_head {
            args.push("--match-head-commit");
            args.push(sha);
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    pub(super) fn set_pr_state(&self, params: &Value, target_state: &str) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        match target_state {
            "open" => require_capability(&repo, "reopen")?,
            "ready" | "draft" => require_capability(&repo, "draft")?,
            _ => {}
        }
        if repo.forge != ForgeKind::GitHub {
            return self.api_set_pr_state(&repo, pr_number, target_state);
        }
        let num_str = pr_number.to_string();
        match target_state {
            "closed" => {
                self.run_gh(&repo, &["pr", "close", &num_str])?;
            }
            "open" => {
                self.run_gh(&repo, &["pr", "reopen", &num_str])?;
            }
            "ready" => {
                self.run_gh(&repo, &["pr", "ready", &num_str])?;
            }
            "draft" => {
                self.run_gh(&repo, &["pr", "ready", &num_str, "--undo"])?;
            }
            _ => return Err(format!("Unsupported PR state transition: {target_state}")),
        }
        Ok(Value::Null)
    }

    pub(super) fn update_pr_branch(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let rebase = params["rebase"].as_bool().unwrap_or(false);
        if repo.forge != ForgeKind::GitHub {
            require_capability(
                &repo,
                if rebase {
                    "rebaseBranch"
                } else {
                    "updateBranch"
                },
            )?;
            return self.api_update_pr_branch(&repo, pr_number, rebase);
        }
        let num_str = pr_number.to_string();
        let mut args = vec!["pr", "update-branch", &num_str];
        if rebase {
            args.push("--rebase");
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    pub(super) fn get_pr_checks(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let branch = params["branch"]
            .as_str()
            .ok_or_else(|| "branch is required".to_owned())?;
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::get_pr_checks(
                self, &repo, branch,
            );
        }
        if let Some(adapter) = self.review_adapter(&repo) {
            let latest = adapter
                .list("all", Some(branch))?
                .iter()
                .filter_map(|summary| summary["pr"]["number"].as_u64())
                .max();
            let checks = match latest {
                Some(number) => adapter.checks(number)?,
                None => Vec::new(),
            };
            return Ok(json!({ "checks": checks }));
        }
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        self.gh_pr_checks(&repo, branch)
    }

    pub(super) fn get_pr_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        self.pr_files(&repo, pr_number)
    }

    pub(super) fn pr_files(&self, repo: &ResolvedRepo, pr_number: u64) -> Result<Value, String> {
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_files(repo, pr_number);
        }
        // `gh pr view --json files` stops at the first hundred.
        let pages = self.graphql_pages(
            repo,
            FILES_QUERY,
            pr_number,
            ".data.repository.pullRequest.files.nodes",
        )?;
        // A missing pull request reads as null, which is not a list of no files.
        if pages.is_empty() || !pages.iter().all(Value::is_array) {
            return Err(github::RESPONSE_INVALID.to_owned());
        }
        let files: Vec<Value> = pages
            .iter()
            .filter_map(Value::as_array)
            .flatten()
            .map(|file| {
                json!({
                    "path": file["path"].as_str().unwrap_or_default(),
                    "additions": file["additions"].as_i64().unwrap_or(0),
                    "deletions": file["deletions"].as_i64().unwrap_or(0),
                })
            })
            .collect();
        Ok(json!({ "files": files }))
    }

    pub(super) fn get_pr_diff(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        self.pr_diff(&repo, pr_number)
    }

    pub(super) fn pr_diff(&self, repo: &ResolvedRepo, pr_number: u64) -> Result<Value, String> {
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_diff(repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let diff = self.run_gh(repo, &["pr", "diff", &num_str])?;
        // Replacing bytes that are not UTF-8 can grow past the capture limit.
        if diff.len() > MAX_DIFF_BYTES {
            return Err("gh: Command output exceeded limit".to_owned());
        }
        Ok(json!({ "diff": diff }))
    }

    pub(super) fn get_pr_details(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        self.pr_details(&repo, pr_number)
    }

    pub(super) fn pr_details(&self, repo: &ResolvedRepo, pr_number: u64) -> Result<Value, String> {
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_details(repo, pr_number);
        }
        self.gh_pr_details(repo, pr_number)
    }

    pub(super) fn get_pr_review_comments(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        self.pr_review_threads(&repo, pr_number)
    }

    pub(super) fn pr_review_threads(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_review_threads(repo, pr_number);
        }
        self.gh_review_threads(repo, pr_number)
    }

    pub(super) fn post_pr_comment(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let body = params["body"]
            .as_str()
            .filter(|b| !b.trim().is_empty())
            .ok_or_else(|| "A review or comment body is required.".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_post_pr_comment(&repo, pr_number, body);
        }
        let num_str = pr_number.to_string();
        let payload = json!({ "body": body }).to_string();
        let out = self.run_gh_with_input(
            &repo,
            &[
                "api",
                "-X",
                "POST",
                &format!("repos/{}/issues/{num_str}/comments", repo.repository),
                "--input",
                "-",
            ],
            payload.as_bytes(),
        )?;
        let c: Value = serde_json::from_str(&out).unwrap_or_else(|_| json!({}));
        let mut author = json!({ "login": c["user"]["login"].as_str().unwrap_or("viewer") });
        if let Some(avatar) = c["user"]["avatar_url"].as_str() {
            author["avatarUrl"] = json!(avatar);
        }
        let mut comment = json!({
            // The node id is what threads, edits and reactions use.
            "id": c["node_id"].as_str().unwrap_or_default(),
            "author": author,
            "body": c["body"].as_str().unwrap_or(body),
            "createdAt": c["created_at"].as_str().unwrap_or(&iso_now()),
        });
        if let Some(url) = c["html_url"].as_str() {
            comment["url"] = json!(url);
        }
        Ok(comment)
    }

    pub(super) fn submit_pr_review(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let decision = params["decision"]
            .as_str()
            .ok_or_else(|| "decision is required".to_owned())?;
        let body = params["body"].as_str().unwrap_or("");
        if decision != "approve" && body.trim().is_empty() {
            return Err("A review or comment body is required.".to_owned());
        }
        if repo.forge != ForgeKind::GitHub {
            capability_lists(&repo, "reviewDecisions", decision)?;
            return self.api_submit_pr_review(&repo, pr_number, decision, body);
        }
        let num_str = pr_number.to_string();
        let flag = match decision {
            "approve" => "--approve",
            "request-changes" => "--request-changes",
            _ => "--comment",
        };
        let mut args = vec!["pr", "review", &num_str, flag];
        if !body.is_empty() {
            args.extend(["--body-file", "-"]);
        }
        self.run_gh_with_input(&repo, &args, body.as_bytes())?;
        Ok(Value::Null)
    }

    pub(super) fn set_pr_auto_merge(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        let pr_num = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let pr_number = pr_num.to_string();
        let enabled = params["enabled"]
            .as_bool()
            .ok_or_else(|| "enabled is required".to_owned())?;
        if !enabled
            && self
                .gh_pr_queue_state(&repo, pr_num)
                .is_ok_and(|state| state["isInMergeQueue"] == true)
        {
            return self.gh_dequeue_pr(&repo, pr_num);
        }
        let method_flag = params["method"]
            .as_str()
            .filter(|_| enabled)
            .map(merge_flag)
            .transpose()?;
        let toggle = if enabled { "--auto" } else { "--disable-auto" };
        let mut args = vec!["pr", "merge", &pr_number, toggle];
        args.extend(method_flag);
        if let Some(sha) = params["expectedHeadSha"].as_str() {
            args.extend(["--match-head-commit", sha]);
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    pub(super) fn edit_pr(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_edit_pr(&repo, pr_number, params);
        }
        let num_str = pr_number.to_string();
        let mut args: Vec<String> = vec!["pr".into(), "edit".into(), num_str];
        if let Some(title) = params["title"].as_str() {
            args.push("--title".into());
            args.push(title.into());
        }
        let body = params["body"].as_str();
        if body.is_some() {
            args.push("--body-file".into());
            args.push("-".into());
        }
        if let Some(base) = params["baseBranch"].as_str() {
            args.push("--base".into());
            args.push(base.into());
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh_with_input(&repo, &refs, body.unwrap_or_default().as_bytes())?;
        Ok(Value::Null)
    }

    pub(super) fn edit_pr_comment(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let comment_id = params["commentId"]
            .as_str()
            .ok_or_else(|| "commentId is required".to_owned())?;
        let body = params["body"]
            .as_str()
            .filter(|b| !b.trim().is_empty())
            .ok_or_else(|| "A review or comment body is required.".to_owned())?;
        if repo.forge == ForgeKind::Bitbucket {
            let pr_number = params["prNumber"]
                .as_u64()
                .ok_or_else(|| "prNumber is required".to_owned())?;
            let expected_body = params["expectedBody"].as_str();
            return crate::native_supervisor::forges_bitbucket_azure::edit_pr_comment(
                self,
                &repo,
                pr_number,
                comment_id,
                body,
                expected_body,
            );
        }
        let thread = params["threadId"].as_str();
        let adapter = self.review_adapter(&repo);
        if adapter.is_some() {
            let kind = if thread.is_some() {
                "inline"
            } else {
                "conversation"
            };
            capability_lists(&repo, "commentEditing", kind)?;
        } else if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        let expected_body = params["expectedBody"]
            .as_str()
            .ok_or_else(|| "expectedBody is required".to_owned())?;
        let comments = match thread {
            Some(thread) => self.get_pr_review_comments(params)?["threads"]
                .as_array()
                .and_then(|threads| threads.iter().find(|t| t["id"] == thread))
                .map(|thread| thread["comments"].clone()),
            None => Some(self.get_pr_details(params)?["details"]["comments"].take()),
        };
        let comment = comments
            .as_ref()
            .and_then(Value::as_array)
            .and_then(|comments| comments.iter().find(|c| c["id"] == comment_id));
        let mine = repo.account.as_ref().map(|account| account.login.as_str());
        let Some(comment) = comment.filter(|comment| {
            comment["author"]["login"]
                .as_str()
                .zip(mine)
                .is_some_and(|(author, mine)| author.eq_ignore_ascii_case(mine))
        }) else {
            return Err("Only your own comments on this pull request can be edited.".to_owned());
        };
        // A retry after a lost response finds its own edit already applied.
        if comment["body"] == body {
            return Ok(Value::Null);
        }
        if comment["body"] != expected_body {
            return Err(
                "This comment changed while you were editing it. Refresh before saving.".to_owned(),
            );
        }
        match adapter {
            Some(adapter) => {
                let number = params["prNumber"]
                    .as_u64()
                    .ok_or_else(|| "prNumber is required".to_owned())?;
                adapter.edit_comment(number, comment_id, body, expected_body)?;
            }
            None => self.gh_edit_comment(&repo, comment_id, body, thread.is_some())?,
        }
        Ok(Value::Null)
    }
}
