use super::*;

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

        if repo.forge != ForgeKind::GitHub {
            return self.api_create_pr(&repo, branch, base_branch, title, body, is_draft);
        }

        let mut args = vec![
            "pr",
            "create",
            "--head",
            branch,
            "--base",
            base_branch,
            "--title",
            title,
            "--body",
            body,
        ];
        if is_draft {
            args.push("--draft");
        }
        let url_out = self.run_gh(&repo, &args)?;
        let pr_url = url_out.trim();
        let pr_num = pr_url
            .rsplit('/')
            .next()
            .and_then(|s| s.parse::<u64>().ok());
        if let Some(num) = pr_num {
            let num_str = num.to_string();
            let view = self.run_gh(
                &repo,
                &[
                    "pr",
                    "view",
                    &num_str,
                    "--json",
                    "number,url,state,title,baseRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,author,isCrossRepository",
                ],
            )?;
            if let Ok(raw) = serde_json::from_str::<Value>(&view) {
                return Ok(map_gh_pr_data(&raw, Some(&repo), None));
            }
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

    pub(super) fn get_pr_for_branch(&self, params: &Value) -> Result<Value, String> {
        let Some(repo) = self.resolve_repo(params)? else {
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

    pub(super) fn list_prs(&self, params: &Value) -> Result<Value, String> {
        let Some(repo) = self.resolve_repo(params)? else {
            return Ok(json!({ "prs": {} }));
        };
        let summaries = self.fetch_pr_summaries(&repo, "all", None)?;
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
        let Some(repo) = self.resolve_repo(params)? else {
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

    pub(super) fn poll_pull_requests(&self, params: &Value) -> Result<Value, String> {
        let scope = project_location_key(params.get("projectLocation").unwrap_or(&Value::Null));
        let retry = params["retry"].as_bool().unwrap_or(false);
        let now = now_ms();
        if !retry
            && let Ok(guard) = self.polling_problems.lock()
            && let Some(entry) = guard.get(&scope)
            && now < entry.retry_at_ms
        {
            return Ok(json!({ "status": "blocked", "problem": entry.problem }));
        }

        let state = params["state"].as_str().unwrap_or("all");
        let branch = params["branch"].as_str();
        let repo_opt = match self.resolve_repo(params) {
            Ok(r) => r,
            Err(e) => {
                return Ok(self.record_poll_problem(&scope, params, &e));
            }
        };
        let Some(repo) = repo_opt else {
            return Ok(json!({
                "status": "ready",
                "prs": {},
                "pullRequests": [],
            }));
        };

        match self.fetch_pr_summaries(&repo, state, branch) {
            Ok(pull_requests) => {
                if let Ok(mut guard) = self.polling_problems.lock() {
                    guard.remove(&scope);
                }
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
                self.events.publish(json!({
                    "type": "remote-forge-activity",
                    "repository": repo.repository,
                }));
                let mut obj = Map::new();
                obj.insert("status".into(), json!("ready"));
                obj.insert("prs".into(), Value::Object(prs));
                obj.insert("pullRequests".into(), Value::Array(pull_requests));
                if let Some(acc) = &repo.account {
                    obj.insert("viewerLogin".into(), json!(acc.login));
                }
                Ok(Value::Object(obj))
            }
            Err(err) => Ok(self.record_poll_problem(&scope, params, &err)),
        }
    }

    pub(super) fn record_poll_problem(&self, scope: &str, params: &Value, err: &str) -> Value {
        let lower = err.to_ascii_lowercase();
        let kind = if lower.contains("auth") || lower.contains("token") || lower.contains("login") {
            "authentication"
        } else {
            "unavailable"
        };
        let execution_host = if params["projectLocation"]["kind"].as_str() == Some("wsl") {
            format!(
                "localhost / WSL {}",
                params["projectLocation"]["distro"]
                    .as_str()
                    .unwrap_or("Linux")
            )
        } else {
            "localhost".to_owned()
        };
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
        let limit = if matches!(state, "closed" | "merged") {
            "100"
        } else {
            "1000"
        };
        let fields = if matches!(state, "closed" | "merged") {
            "number,headRefName,headRefOid,url,state,title,baseRefName,isDraft,reviewDecision,updatedAt,isCrossRepository,author,additions,deletions,reviewRequests,labels"
        } else {
            "number,headRefName,headRefOid,url,state,title,baseRefName,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,isCrossRepository,author,additions,deletions,reviewRequests,labels"
        };
        let mut args = vec![
            "pr", "list", "--state", state, "--limit", limit, "--json", fields,
        ];
        if let Some(b) = branch {
            args.push("--head");
            args.push(b);
        }
        let stdout = match self.run_gh(repo, &args) {
            Ok(out) => out,
            Err(err) if is_no_repo_error(&err) => return Ok(Vec::new()),
            Err(err) => return Err(err),
        };
        let raw_rows: Vec<Value> = if stdout.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&stdout).map_err(|e| format!("Invalid gh pr list JSON: {e}"))?
        };
        let viewer_login = repo.account.as_ref().map(|a| a.login.as_str());
        Ok(raw_rows
            .into_iter()
            .map(|row| map_gh_pr_summary(&row, repo, viewer_login))
            .collect())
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
            return self.api_merge_pr(&repo, pr_number, method, expected_head, admin);
        }

        let num_str = pr_number.to_string();
        let method_flag = match method {
            "squash" => "--squash",
            "rebase" => "--rebase",
            _ => "--merge",
        };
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
        if repo.forge != ForgeKind::GitHub {
            return Ok(json!({ "checks": [] }));
        }
        let out = self.run_gh(
            &repo,
            &[
                "pr",
                "checks",
                branch,
                "--json",
                "name,state,bucket,link,startedAt,completedAt,workflow",
            ],
        );
        let raw: Vec<Value> = match out {
            Ok(s) if !s.trim().is_empty() => serde_json::from_str(&s).unwrap_or_default(),
            _ => Vec::new(),
        };
        let checks: Vec<Value> = raw.into_iter().map(|c| map_gh_pr_check(&c)).collect();
        Ok(json!({ "checks": checks }))
    }

    pub(super) fn get_pr_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_files(&repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let out = self.run_gh(&repo, &["pr", "view", &num_str, "--json", "files"])?;
        let parsed: Value = serde_json::from_str(&out).unwrap_or_else(|_| json!({}));
        let files: Vec<Value> = parsed["files"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|f| {
                        json!({
                            "path": f["path"].as_str().unwrap_or_default(),
                            "additions": f["additions"].as_i64().unwrap_or(0),
                            "deletions": f["deletions"].as_i64().unwrap_or(0),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(json!({ "files": files }))
    }

    pub(super) fn get_pr_diff(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_diff(&repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let mut diff = self.run_gh(&repo, &["pr", "diff", &num_str])?;
        if diff.len() > MAX_DIFF_BYTES {
            diff.truncate(MAX_DIFF_BYTES);
        }
        Ok(json!({ "diff": diff }))
    }

    pub(super) fn get_pr_details(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_details(&repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let fields = "number,url,state,title,body,author,baseRefName,headRefName,headRefOid,isDraft,reviewDecision,statusCheckRollup,updatedAt,mergeable,mergeStateStatus,isCrossRepository,additions,deletions,changedFiles,createdAt,mergedAt,mergedBy,closedAt,commits,comments,reviews,labels,reviewRequests";
        let out = self.run_gh(&repo, &["pr", "view", &num_str, "--json", fields])?;
        let raw: Value = serde_json::from_str(&out).map_err(|e| format!("Invalid PR JSON: {e}"))?;
        let pr = map_gh_pr_data(&raw, Some(&repo), None);
        let details = map_gh_pr_details(&raw, &repo);
        Ok(json!({
            "details": details,
            "pr": pr,
        }))
    }

    pub(super) fn get_pr_review_comments(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if repo.forge != ForgeKind::GitHub {
            return self.api_get_pr_review_threads(&repo, pr_number);
        }
        let num_str = pr_number.to_string();
        let out = self
            .run_gh(
                &repo,
                &[
                    "api",
                    &format!("repos/{}/pulls/{num_str}/comments", repo.repository),
                ],
            )
            .unwrap_or_else(|_| "[]".to_owned());
        let raw_comments: Vec<Value> = serde_json::from_str(&out).unwrap_or_default();
        let mut threads_by_root: BTreeMap<String, Value> = BTreeMap::new();
        for c in raw_comments {
            let id = c["id"]
                .as_u64()
                .map(|n| n.to_string())
                .or_else(|| c["id"].as_str().map(str::to_owned))
                .unwrap_or_default();
            let root_id = c["in_reply_to_id"]
                .as_u64()
                .map(|n| n.to_string())
                .unwrap_or_else(|| id.clone());
            let comment = json!({
                "id": id,
                "author": {
                    "login": c["user"]["login"].as_str().unwrap_or("unknown"),
                    "avatarUrl": c["user"]["avatar_url"].as_str(),
                },
                "body": c["body"].as_str().unwrap_or_default(),
                "createdAt": c["created_at"].as_str().unwrap_or_default(),
                "url": c["html_url"].as_str(),
            });
            let entry = threads_by_root.entry(root_id.clone()).or_insert_with(|| {
                let side = match c["side"].as_str() {
                    Some("LEFT") => "LEFT",
                    _ => "RIGHT",
                };
                json!({
                    "id": root_id,
                    "isResolved": false,
                    "isOutdated": c["position"].is_null(),
                    "path": c["path"].as_str(),
                    "line": c["line"].as_i64().or_else(|| c["original_line"].as_i64()),
                    "side": side,
                    "comments": [],
                })
            });
            if let Some(arr) = entry["comments"].as_array_mut() {
                arr.push(comment);
            }
        }
        let threads: Vec<Value> = threads_by_root.into_values().collect();
        let comments: Vec<Value> = threads
            .iter()
            .filter_map(|t| t["comments"].as_array())
            .flatten()
            .cloned()
            .collect();
        Ok(json!({ "comments": comments, "threads": threads }))
    }

    pub(super) fn post_pr_comment(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let body = params["body"]
            .as_str()
            .filter(|b| !b.trim().is_empty())
            .ok_or_else(|| "Comment body is required".to_owned())?;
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
        Ok(json!({
            "id": c["id"].as_u64().map(|n| n.to_string()).unwrap_or_else(|| "0".to_owned()),
            "author": {
                "login": c["user"]["login"].as_str().unwrap_or("viewer"),
                "avatarUrl": c["user"]["avatar_url"].as_str(),
            },
            "body": c["body"].as_str().unwrap_or(body),
            "createdAt": c["created_at"].as_str().unwrap_or(&iso_now()),
            "url": c["html_url"].as_str(),
        }))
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
            return Err("Review body is required for comment or request-changes".to_owned());
        }
        if repo.forge != ForgeKind::GitHub {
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
            args.push("--body");
            args.push(body);
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    pub(super) fn attach_pr_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge != ForgeKind::GitHub {
            return Err("Attaching files is only supported on GitHub".to_owned());
        }
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let attachments = params["attachments"]
            .as_array()
            .ok_or_else(|| "attachments array is required".to_owned())?;
        let canonical_cwd = repo
            .cwd
            .canonicalize()
            .map_err(|e| format!("Cannot resolve repo root: {e}"))?;
        let mut lines = Vec::new();
        for item in attachments {
            let rel_path = item["path"]
                .as_str()
                .ok_or_else(|| "Attachment path is required".to_owned())?;
            if Path::new(rel_path).is_absolute()
                || Path::new(rel_path)
                    .components()
                    .any(|c| matches!(c, Component::ParentDir))
            {
                return Err("Attachment path escapes repository".to_owned());
            }
            let target = canonical_cwd.join(rel_path);
            let canonical_target = target
                .canonicalize()
                .map_err(|e| format!("Attachment not found: {e}"))?;
            if !canonical_target.starts_with(&canonical_cwd) || !canonical_target.is_file() {
                return Err("Attachment path is not a contained regular file".to_owned());
            }
            let alt = item["alt"].as_str().unwrap_or(rel_path);
            lines.push(format!("![{alt}]({rel_path})"));
        }
        let num_str = pr_number.to_string();
        let existing = self
            .run_gh(&repo, &["pr", "view", &num_str, "--json", "body"])
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["body"].as_str().map(str::to_owned))
            .unwrap_or_default();
        let new_body = if existing.trim().is_empty() {
            lines.join("\n")
        } else {
            format!("{existing}\n\n{}", lines.join("\n"))
        };
        self.run_gh(&repo, &["pr", "edit", &num_str, "--body", &new_body])?;
        Ok(Value::Null)
    }

    pub(super) fn set_pr_auto_merge(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if repo.forge != ForgeKind::GitHub {
            return Err("Auto-merge via gh is only supported on GitHub".to_owned());
        }
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let enabled = params["enabled"].as_bool().unwrap_or(false);
        let method = params["method"].as_str().unwrap_or("merge");
        let num_str = pr_number.to_string();
        if enabled {
            let flag = match method {
                "squash" => "--squash",
                "rebase" => "--rebase",
                _ => "--merge",
            };
            self.run_gh(&repo, &["pr", "merge", &num_str, "--auto", flag])?;
        } else {
            self.run_gh(&repo, &["pr", "merge", &num_str, "--disable-auto"])?;
        }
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
        if let Some(body) = params["body"].as_str() {
            args.push("--body".into());
            args.push(body.into());
        }
        if let Some(base) = params["baseBranch"].as_str() {
            args.push("--base".into());
            args.push(base.into());
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh(&repo, &refs)?;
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
            .ok_or_else(|| "body is required".to_owned())?;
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
        if repo.forge != ForgeKind::GitHub {
            return Err("Comment editing is not implemented for this forge".to_owned());
        }
        let endpoint = if params["threadId"].as_str().is_some() {
            format!("repos/{}/pulls/comments/{comment_id}", repo.repository)
        } else {
            format!("repos/{}/issues/comments/{comment_id}", repo.repository)
        };
        let payload = json!({ "body": body }).to_string();
        self.run_gh_with_input(
            &repo,
            &["api", "-X", "PATCH", &endpoint, "--input", "-"],
            payload.as_bytes(),
        )?;
        Ok(Value::Null)
    }
}
