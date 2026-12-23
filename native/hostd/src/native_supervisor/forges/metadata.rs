use super::*;

impl ForgeService {
    pub(super) fn list_pr_label_candidates(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if let Some(adapter) = self.review_adapter(&repo) {
            require_capability(&repo, "labels")?;
            return adapter.label_candidates();
        }
        if repo.forge == ForgeKind::AzureDevOps {
            return crate::native_supervisor::forges_bitbucket_azure::list_pr_label_candidates(
                self, &repo,
            );
        }
        if repo.forge == ForgeKind::Bitbucket {
            return Err("Labels are not supported for bitbucket".to_owned());
        }
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        let out = self.run_gh(
            &repo,
            &[
                "api",
                &format!("repos/{}/labels?per_page=100", repo.repository),
            ],
        )?;
        let raw: Vec<Value> = serde_json::from_str(&out).unwrap_or_default();
        let truncated = raw.len() >= 100;
        let labels: Vec<Value> = raw
            .into_iter()
            .filter_map(|l| {
                let name = l["name"].as_str()?.to_owned();
                let color = l["color"]
                    .as_str()
                    .map(|c| c.trim_start_matches('#').to_ascii_lowercase());
                let desc = l["description"].as_str().filter(|d| !d.is_empty());
                let mut obj = Map::new();
                obj.insert("name".into(), json!(name));
                if let Some(c) = color {
                    obj.insert("color".into(), json!(c));
                }
                if let Some(d) = desc {
                    obj.insert("description".into(), json!(d));
                }
                Some(Value::Object(obj))
            })
            .collect();
        Ok(json!({ "labels": labels, "truncated": truncated }))
    }

    pub(super) fn set_pr_labels(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let add: Vec<String> = params["add"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| {
                        v.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let remove: Vec<String> = params["remove"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| {
                        v.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let add_set: BTreeSet<String> = add.iter().cloned().collect();
        let remove_set: BTreeSet<String> = remove.iter().cloned().collect();
        let net_add: Vec<String> = add_set.difference(&remove_set).cloned().collect();
        let net_remove: Vec<String> = remove_set.difference(&add_set).cloned().collect();
        if self.review_adapter(&repo).is_some() {
            require_capability(&repo, "labels")?;
        }
        if net_add.is_empty() && net_remove.is_empty() {
            return Ok(Value::Null);
        }
        if let Some(adapter) = self.review_adapter(&repo) {
            adapter.set_labels(pr_number, &net_add, &net_remove)?;
            return Ok(Value::Null);
        }
        if repo.forge == ForgeKind::AzureDevOps {
            return crate::native_supervisor::forges_bitbucket_azure::set_pr_labels(
                self,
                &repo,
                pr_number,
                &net_add,
                &net_remove,
            );
        }
        if repo.forge == ForgeKind::Bitbucket {
            return Err("Labels are not supported for bitbucket".to_owned());
        }
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        let num_str = pr_number.to_string();
        let mut args: Vec<String> = vec!["pr".into(), "edit".into(), num_str];
        for label in &net_add {
            args.push("--add-label".into());
            args.push(label.clone());
        }
        for label in &net_remove {
            args.push("--remove-label".into());
            args.push(label.clone());
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh(&repo, &refs)?;
        Ok(Value::Null)
    }

    pub(super) fn list_pr_reviewer_candidates(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            let pr_number = params["prNumber"].as_u64().unwrap_or(0);
            let query = params["query"].as_str().unwrap_or("");
            return crate::native_supervisor::forges_bitbucket_azure::list_pr_reviewer_candidates(
                self, &repo, pr_number, query,
            );
        }
        if let Some(adapter) = self.review_adapter(&repo) {
            require_capability(&repo, "reviewRequests")?;
            let query = params["query"]
                .as_str()
                .map(str::trim)
                .filter(|query| !query.is_empty());
            let number = params["prNumber"]
                .as_u64()
                .ok_or_else(|| "prNumber is required".to_owned())?;
            return adapter.reviewer_candidates(number, query);
        }
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        let query = params["query"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let out = self
            .run_gh(
                &repo,
                &[
                    "api",
                    &format!("repos/{}/collaborators?per_page=100", repo.repository),
                ],
            )
            .unwrap_or_else(|_| "[]".to_owned());
        let raw: Vec<Value> = serde_json::from_str(&out).unwrap_or_default();
        let truncated = raw.len() >= 100;
        let reviewers: Vec<Value> = raw
            .into_iter()
            .filter_map(|u| {
                let login = u["login"].as_str()?.to_owned();
                if !query.is_empty() && !login.to_ascii_lowercase().contains(&query) {
                    return None;
                }
                let mut obj = Map::new();
                obj.insert("id".into(), json!(login));
                obj.insert("login".into(), json!(login));
                if let Some(avatar) = u["avatar_url"].as_str() {
                    obj.insert("avatarUrl".into(), json!(avatar));
                }
                Some(Value::Object(obj))
            })
            .collect();
        Ok(json!({ "reviewers": reviewers, "truncated": truncated }))
    }

    pub(super) fn request_pr_reviewers(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return crate::native_supervisor::forges_bitbucket_azure::request_pr_reviewers(
                self, &repo, pr_number, params,
            );
        }
        if let Some(adapter) = self.review_adapter(&repo) {
            require_capability(&repo, "reviewRequests")?;
            let (add, remove) = net_reviewers(params);
            if !add.is_empty() || !remove.is_empty() {
                adapter.request_reviewers(pr_number, &add, &remove)?;
            }
            return Ok(Value::Null);
        }
        let add: Vec<String> = params["add"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v["id"].as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let remove: Vec<String> = params["remove"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v["id"].as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        if add.is_empty() && remove.is_empty() {
            return Ok(Value::Null);
        }
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        let num_str = pr_number.to_string();
        let mut args: Vec<String> = vec!["pr".into(), "edit".into(), num_str];
        for r in &add {
            args.push("--add-reviewer".into());
            args.push(r.clone());
        }
        for r in &remove {
            args.push("--remove-reviewer".into());
            args.push(r.clone());
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh(&repo, &refs)?;
        Ok(Value::Null)
    }

    pub(super) fn get_pr_commit_diff(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let commit = params["commit"]
            .as_str()
            .ok_or_else(|| "commit is required".to_owned())?;
        if !commit.chars().all(|c| c.is_ascii_hexdigit()) || commit.len() < 7 || commit.len() > 64 {
            return Err("Invalid commit SHA".to_owned());
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            let pr_number = params["prNumber"]
                .as_u64()
                .ok_or_else(|| "prNumber is required".to_owned())?;
            return crate::native_supervisor::forges_bitbucket_azure::get_pr_commit_diff(
                self, &repo, pr_number, commit,
            );
        }
        require_capability(&repo, "commitDiffs")?;
        if let Some(adapter) = self.review_adapter(&repo) {
            let number = params["prNumber"]
                .as_u64()
                .ok_or_else(|| "prNumber is required".to_owned())?;
            // Only commits the review lists, as below.
            let listed = adapter.details(number)?;
            let wanted = commit.to_ascii_lowercase();
            let mut matches = review::rows(&listed["details"]["commits"])
                .iter()
                .filter_map(|commit| commit["oid"].as_str())
                .filter(|oid| oid.to_ascii_lowercase().starts_with(&wanted));
            let (Some(commit), None) = (matches.next(), matches.next()) else {
                return Err("This commit is not part of the pull request.".to_owned());
            };
            return Ok(json!({ "diff": adapter.commit_diff(number, commit)? }));
        }
        // Only commits the review lists: another SHA could reach history it never showed.
        let number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?
            .to_string();
        let listed = self.run_gh(
            &repo,
            &[
                "pr",
                "view",
                &number,
                "--json",
                "commits",
                "--jq",
                ".commits[].oid",
            ],
        )?;
        let wanted = commit.to_ascii_lowercase();
        let mut matches = listed
            .lines()
            .filter(|oid| oid.to_ascii_lowercase().starts_with(&wanted));
        let (Some(commit), None) = (matches.next(), matches.next()) else {
            return Err("This commit is not part of the pull request.".to_owned());
        };
        let diff = self.run_gh(
            &repo,
            &[
                "api",
                "-H",
                "Accept: application/vnd.github.diff",
                &format!("repos/{}/commits/{commit}", repo.repository),
            ],
        )?;
        Ok(json!({ "diff": diff }))
    }

    pub(super) fn set_pr_reaction(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            return Err(format!(
                "Reactions are not supported for {}",
                repo.forge.as_str()
            ));
        }
        if repo.forge != ForgeKind::GitHub && self.review_adapter(&repo).is_none() {
            return Err(unsupported(&repo));
        }
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let content = params["content"]
            .as_str()
            .ok_or_else(|| "content is required".to_owned())?;
        let reacted = params["reacted"]
            .as_bool()
            .ok_or_else(|| "reacted is required".to_owned())?;
        if let Some(adapter) = self.review_adapter(&repo) {
            capability_lists(&repo, "reactions", content)?;
            adapter.react(pr_number, params["subjectId"].as_str(), content, reacted)?;
            return Ok(Value::Null);
        }
        self.gh_react(
            &repo,
            pr_number,
            params["subjectId"].as_str(),
            content,
            reacted,
        )?;
        Ok(Value::Null)
    }

    pub(super) fn submit_pr_review_draft(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let decision = params["decision"]
            .as_str()
            .ok_or_else(|| "decision is required".to_owned())?;
        let body = params["body"].as_str().unwrap_or("");
        let expected_head = params["expectedHeadSha"]
            .as_str()
            .ok_or_else(|| "expectedHeadSha is required".to_owned())?;
        if decision == "request-changes" && body.trim().is_empty() {
            return Err("Body is required for request-changes".to_owned());
        }
        if matches!(repo.forge, ForgeKind::Bitbucket | ForgeKind::AzureDevOps) {
            let comments = params["comments"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            return crate::native_supervisor::forges_bitbucket_azure::submit_pr_review_draft(
                self,
                &repo,
                pr_number,
                decision,
                body,
                expected_head,
                comments,
            );
        }
        if let Some(adapter) = self.review_adapter(&repo) {
            require_capability(&repo, "reviewDrafts")?;
            capability_lists(&repo, "reviewDecisions", decision)?;
            let head = adapter.details(pr_number)?["pr"]["headSha"].take();
            let Some(head) = head
                .as_str()
                .filter(|head| head.eq_ignore_ascii_case(expected_head))
            else {
                return Err(review::REVIEW_HEAD_CHANGED.to_owned());
            };
            // A range of one line is that line.
            let comments: Vec<Value> = review::rows(&params["comments"])
                .iter()
                .cloned()
                .map(|mut comment| {
                    if comment["startLine"].as_u64() >= comment["line"].as_u64()
                        && let Some(fields) = comment.as_object_mut()
                    {
                        fields.remove("startLine");
                    }
                    comment
                })
                .collect();
            adapter.submit_draft(
                pr_number,
                &review::ReviewDraft {
                    decision,
                    body,
                    head_sha: head,
                    comments: &comments,
                },
            )?;
            return Ok(Value::Null);
        }
        if repo.forge != ForgeKind::GitHub {
            return Err(unsupported(&repo));
        }
        let number = pr_number.to_string();
        let head = self.run_gh(
            &repo,
            &[
                "pr",
                "view",
                &number,
                "--json",
                "headRefOid",
                "--jq",
                ".headRefOid",
            ],
        )?;
        if !head.trim().eq_ignore_ascii_case(expected_head) {
            return Err("The pull request changed after these line comments were drafted. Refresh and check them before submitting.".to_owned());
        }
        let event = match decision {
            "approve" => "APPROVE",
            "request-changes" => "REQUEST_CHANGES",
            _ => "COMMENT",
        };
        let comments: Vec<Value> = params["comments"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|c| {
                        let path = c["path"].as_str()?;
                        let side = c["side"].as_str().unwrap_or("RIGHT");
                        let line = c["line"].as_u64()?;
                        let comment_body = c["body"].as_str()?;
                        let mut obj = Map::new();
                        obj.insert("path".into(), json!(path));
                        obj.insert("side".into(), json!(side));
                        obj.insert("line".into(), json!(line));
                        obj.insert("body".into(), json!(comment_body));
                        if let Some(start_line) = c["startLine"].as_u64()
                            && start_line < line
                        {
                            obj.insert("start_line".into(), json!(start_line));
                            obj.insert("start_side".into(), json!(side));
                        }
                        Some(Value::Object(obj))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let payload = json!({
            "commit_id": expected_head,
            "body": body,
            "event": event,
            "comments": comments,
        })
        .to_string();
        self.run_gh_with_input(
            &repo,
            &[
                "api",
                "-X",
                "POST",
                &format!("repos/{}/pulls/{pr_number}/reviews", repo.repository),
                "--input",
                "-",
            ],
            payload.as_bytes(),
        )?;
        Ok(Value::Null)
    }

    // ── Non-GitHub REST Forge API helpers ──────────────────────────────
}

/// The reviewers to add and remove; one named in both lists stays as it is.
fn net_reviewers(params: &Value) -> (Vec<Value>, Vec<Value>) {
    let key = |reviewer: &Value| (reviewer["team"] == true, reviewer["id"].to_string());
    let side = |name: &str| {
        review::rows(&params[name])
            .iter()
            .map(|reviewer| (key(reviewer), reviewer.clone()))
            .collect::<BTreeMap<_, _>>()
    };
    let (add, remove) = (side("add"), side("remove"));
    let only = |of: &BTreeMap<(bool, String), Value>, not: &BTreeMap<(bool, String), Value>| {
        of.iter()
            .filter(|(key, _)| !not.contains_key(key))
            .map(|(_, reviewer)| reviewer.clone())
            .collect()
    };
    (only(&add, &remove), only(&remove, &add))
}
