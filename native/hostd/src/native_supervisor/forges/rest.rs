use super::*;

impl ForgeService {
    pub(super) fn api_list_prs(
        &self,
        repo: &ResolvedRepo,
        state: &str,
        branch: Option<&str>,
    ) -> Result<Vec<Value>, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            return adapter.list(state, branch);
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::list_prs(
                self, repo, state, branch,
            );
        }
        let root = self.api_root(repo);
        let url = match repo.forge {
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                // Merged and closed-unmerged requests are both "closed" to the host.
                let g_state = if state == "merged" { "closed" } else { state };
                format!(
                    "{root}/repos/{}/pulls?state={g_state}&sort=recentupdate&limit=100",
                    repo.repository
                )
            }
            ForgeKind::Bitbucket => {
                format!(
                    "{root}/repositories/{}/pullrequests?pagelen=50",
                    repo.repository
                )
            }
            ForgeKind::AzureDevOps => {
                format!(
                    "{root}/_apis/git/repositories/{}/pullrequests?api-version=7.1",
                    repo.repository
                )
            }
            _ => {
                format!("{root}/repos/{}/pulls", repo.repository)
            }
        };
        let rows = self.http_list(repo, &url, None)?;
        Ok(rows
            .into_iter()
            .filter_map(|item| {
                let number = item["iid"]
                    .as_u64()
                    .or_else(|| item["number"].as_u64())
                    .or_else(|| item["id"].as_u64())
                    .or_else(|| item["pullRequestId"].as_u64())?;
                let head_branch = item["source_branch"]
                    .as_str()
                    .or_else(|| item["head"]["ref"].as_str())
                    .or_else(|| item["source"]["branch"]["name"].as_str())
                    .unwrap_or_default()
                    .to_owned();
                if let Some(b) = branch
                    && head_branch != b
                {
                    return None;
                }
                let merged = item["merged"] == true;
                if (state == "merged" && item["merged"] == false) || (state == "closed" && merged) {
                    return None;
                }
                let raw_state = if merged {
                    "merged"
                } else {
                    item["state"].as_str().unwrap_or("open")
                };
                let is_draft = item["draft"].as_bool().unwrap_or(false)
                    || item["work_in_progress"].as_bool().unwrap_or(false)
                    || item["isDraft"].as_bool().unwrap_or(false);
                let mapped_state = map_pr_state(raw_state, is_draft);
                let title = item["title"].as_str().unwrap_or_default();
                let pr_url = item["web_url"]
                    .as_str()
                    .or_else(|| item["html_url"].as_str())
                    .or_else(|| item["links"]["html"]["href"].as_str())
                    .or_else(|| item["url"].as_str())
                    .unwrap_or_default();
                let base_branch = item["target_branch"]
                    .as_str()
                    .or_else(|| item["base"]["ref"].as_str())
                    .or_else(|| item["destination"]["branch"]["name"].as_str())
                    .unwrap_or("main");
                let updated_at = item["updated_at"]
                    .as_str()
                    .or_else(|| item["updated_on"].as_str())
                    .unwrap_or("");
                Some(json!({
                    "pr": {
                        "source": repo.to_repository_json(),
                        "number": number,
                        "state": mapped_state,
                        "title": title,
                        "url": pr_url,
                        "baseBranch": base_branch,
                        "isDraft": is_draft,
                        "updatedAt": updated_at,
                    },
                    "headBranch": head_branch,
                    "additions": 0,
                    "deletions": 0,
                    "repository": repo.repository,
                    "reviewRequested": false,
                }))
            })
            .collect())
    }

    pub(super) fn api_create_pr(
        &self,
        repo: &ResolvedRepo,
        branch: &str,
        base_branch: &str,
        title: &str,
        body: &str,
        is_draft: bool,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            return adapter.create(branch, base_branch, title, body, is_draft);
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::create_pr(
                self,
                repo,
                branch,
                base_branch,
                title,
                body,
                is_draft,
            );
        }
        let root = self.api_root(repo);
        let url = format!("{root}/repos/{}/pulls", repo.repository);
        let payload = json!({
            "head": branch,
            "base": base_branch,
            "title": title,
            "body": body,
        });
        let created = self.http_json(repo, "POST", &url, Some(&payload))?;
        let number = created["number"].as_u64().unwrap_or(1);
        Ok(json!({
            "source": repo.to_repository_json(),
            "number": number,
            "state": if is_draft { "draft" } else { "open" },
            "title": title,
            "url": created["html_url"].as_str().unwrap_or(""),
            "baseBranch": base_branch,
            "isDraft": is_draft,
            "updatedAt": iso_now(),
        }))
    }

    pub(super) fn api_merge_pr(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        method: &str,
        expected_head: Option<&str>,
        admin: bool,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            adapter.merge(pr_number, method, expected_head)?;
            return Ok(Value::Null);
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::merge_pr(
                self,
                repo,
                pr_number,
                method,
                expected_head,
                admin,
            );
        }
        let root = self.api_root(repo);
        match repo.forge {
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let url = format!("{root}/repos/{}/pulls/{pr_number}/merge", repo.repository);
                let mut body = json!({ "Do": method });
                if let Some(sha) = expected_head {
                    body["head_commit_id"] = json!(sha);
                }
                self.http_json(repo, "POST", &url, Some(&body))?;
            }
            _ => return Err("Merge not implemented for this forge".to_owned()),
        }
        Ok(Value::Null)
    }

    pub(super) fn api_set_pr_state(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        state: &str,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            adapter.set_state(pr_number, state)?;
            return Ok(Value::Null);
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::set_pr_state(
                self, repo, pr_number, state,
            );
        }
        let root = self.api_root(repo);
        match repo.forge {
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let url = format!("{root}/repos/{}/pulls/{pr_number}", repo.repository);
                let g_state = match state {
                    "closed" | "open" => state,
                    _ => return Err(unsupported(repo)),
                };
                self.http_json(repo, "PATCH", &url, Some(&json!({ "state": g_state })))?;
            }
            _ => return Err("PR state change not implemented for this forge".to_owned()),
        }
        Ok(Value::Null)
    }

    pub(super) fn api_update_pr_branch(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        rebase: bool,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            adapter.update_branch(pr_number, rebase)?;
            return Ok(Value::Null);
        }
        let root = self.api_root(repo);
        if matches!(repo.forge, ForgeKind::Gitea | ForgeKind::Forgejo) {
            let style = if rebase { "rebase" } else { "merge" };
            let url = format!(
                "{root}/repos/{}/pulls/{pr_number}/update?style={style}",
                repo.repository
            );
            self.http_json(repo, "POST", &url, None)?;
        } else {
            return Err(format!(
                "Updating pull request branch is not supported for {}",
                repo.forge.as_str()
            ));
        }
        Ok(Value::Null)
    }

    pub(super) fn api_get_pr_files(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            return Ok(json!({ "files": adapter.files(pr_number)? }));
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::get_pr_files(
                self, repo, pr_number,
            );
        }
        let root = self.api_root(repo);
        if matches!(repo.forge, ForgeKind::Gitea | ForgeKind::Forgejo) {
            let url = format!("{root}/repos/{}/pulls/{pr_number}/files", repo.repository);
            let files: Vec<Value> = self
                .http_list(repo, &url, None)?
                .iter()
                .map(|f| {
                    json!({
                        "path": f["filename"].as_str().unwrap_or_default(),
                        "additions": f["additions"].as_i64().unwrap_or(0),
                        "deletions": f["deletions"].as_i64().unwrap_or(0),
                    })
                })
                .collect();
            return Ok(json!({ "files": files }));
        }
        Err(unsupported(repo))
    }

    pub(super) fn api_get_pr_diff(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            return Ok(json!({ "diff": adapter.diff(pr_number)? }));
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::get_pr_diff(
                self, repo, pr_number,
            );
        }
        let root = self.api_root(repo);
        let diff = match repo.forge {
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let url = format!("{root}/repos/{}/pulls/{pr_number}.diff", repo.repository);
                self.http_text(repo, &url)?
            }
            _ => return Err(unsupported(repo)),
        };
        Ok(json!({ "diff": diff }))
    }

    pub(super) fn api_get_pr_details(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            return adapter.details(pr_number);
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::get_pr_details(
                self, repo, pr_number,
            );
        }
        let root = self.api_root(repo);
        let url = format!("{root}/repos/{}/pulls/{pr_number}", repo.repository);
        let raw = self.http_json(repo, "GET", &url, None)?;
        let title = raw["title"].as_str().unwrap_or_default();
        let body = raw["body"].as_str().unwrap_or_default();
        let base_branch = raw["base"]["ref"].as_str().unwrap_or("main");
        let head_branch = raw["head"]["ref"].as_str().unwrap_or("");
        Ok(json!({
            "details": {
                "source": repo.to_repository_json(),
                "number": pr_number,
                "title": title,
                "body": body,
                "baseBranch": base_branch,
                "headBranch": head_branch,
                "additions": 0,
                "deletions": 0,
                "changedFiles": 0,
                "commits": [],
                "comments": [],
                "reviews": [],
                "checks": [],
            }
        }))
    }

    pub(super) fn api_get_pr_review_threads(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            let threads = adapter.threads(pr_number)?;
            let comments: Vec<Value> = threads
                .iter()
                .flat_map(|thread| review::rows(&thread["comments"]))
                .cloned()
                .collect();
            return Ok(json!({ "threads": threads, "comments": comments }));
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::get_pr_review_threads(
                self, repo, pr_number,
            );
        }
        Err(unsupported(repo))
    }

    pub(super) fn api_post_pr_comment(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        body: &str,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            return adapter.comment(pr_number, body);
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::post_pr_comment(
                self, repo, pr_number, body,
            );
        }
        let root = self.api_root(repo);
        let url = format!(
            "{root}/repos/{}/issues/{pr_number}/comments",
            repo.repository
        );
        let created = self.http_json(repo, "POST", &url, Some(&json!({ "body": body })))?;
        Ok(json!({
            "id": created["id"].as_u64().map(|n| n.to_string()).unwrap_or_else(|| "0".to_owned()),
            "author": { "login": repo.account.as_ref().map_or("viewer", |a| a.login.as_str()) },
            "body": body,
            "createdAt": iso_now(),
        }))
    }

    pub(super) fn api_submit_pr_review(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        decision: &str,
        body: &str,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            adapter.review(pr_number, decision, body)?;
            return Ok(Value::Null);
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::submit_pr_review(
                self, repo, pr_number, decision, body,
            );
        }
        let root = self.api_root(repo);
        match repo.forge {
            ForgeKind::Gitea | ForgeKind::Forgejo => {
                let url = format!("{root}/repos/{}/pulls/{pr_number}/reviews", repo.repository);
                let event = match decision {
                    "approve" => "APPROVED",
                    "request-changes" => "REQUEST_CHANGES",
                    _ => "COMMENT",
                };
                self.http_json(
                    repo,
                    "POST",
                    &url,
                    Some(&json!({ "event": event, "body": body })),
                )?;
            }
            _ => {
                self.api_post_pr_comment(repo, pr_number, body)?;
            }
        }
        Ok(Value::Null)
    }

    pub(super) fn api_edit_pr(
        &self,
        repo: &ResolvedRepo,
        pr_number: u64,
        params: &Value,
    ) -> Result<Value, String> {
        if let Some(adapter) = self.review_adapter(repo) {
            adapter.edit(
                pr_number,
                params["title"].as_str(),
                params["body"].as_str(),
                params["baseBranch"].as_str(),
            )?;
            return Ok(Value::Null);
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::edit_pr(
                self, repo, pr_number, params,
            );
        }
        let root = self.api_root(repo);
        let url = format!("{root}/repos/{}/pulls/{pr_number}", repo.repository);
        let mut body = Map::new();
        if let Some(title) = params["title"].as_str() {
            body.insert("title".into(), json!(title));
        }
        if let Some(desc) = params["body"].as_str() {
            body.insert("body".into(), json!(desc));
        }
        self.http_json(repo, "PATCH", &url, Some(&Value::Object(body)))?;
        Ok(Value::Null)
    }
}
