use super::*;

impl ForgeService {
    pub(super) fn gh_list_workflows(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let out = self.run_gh(
            &repo,
            &[
                "workflow",
                "list",
                "--limit",
                "100",
                "--json",
                "id,name,path,state",
            ],
        )?;
        let raw: Vec<Value> = if out.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&out).unwrap_or_default()
        };
        let workflows: Vec<Value> = raw
            .into_iter()
            .map(|w| {
                json!({
                    "id": w["id"].as_i64().unwrap_or(0),
                    "name": w["name"].as_str().unwrap_or_default(),
                    "path": w["path"].as_str().unwrap_or_default(),
                    "state": w["state"].as_str().unwrap_or("active"),
                })
            })
            .collect();
        let mut res = Map::new();
        res.insert("workflows".into(), Value::Array(workflows));
        if !repo.gh_env.is_empty()
            && let Some(account) = &repo.account
        {
            res.insert(
                "account".into(),
                json!({ "host": repo.host_header(), "login": account.login }),
            );
        }
        Ok(Value::Object(res))
    }

    pub(super) fn gh_list_workflow_runs(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let wf_id = params["workflowId"].as_u64().map(|n| n.to_string());
        let fields = "attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,number,startedAt,status,updatedAt,url,workflowDatabaseId,workflowName";
        let mut args = vec!["run", "list", "--limit", "50", "--json", fields];
        if let Some(id) = wf_id.as_deref() {
            args.push("--workflow");
            args.push(id);
        }
        let out = self.run_gh(&repo, &args)?;
        let raw: Vec<Value> = if out.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&out).unwrap_or_default()
        };
        let runs: Vec<Value> = raw.into_iter().map(|r| map_gh_workflow_run(&r)).collect();
        Ok(json!({ "runs": runs }))
    }

    pub(super) fn gh_get_workflow_definition(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let workflow_id = params["workflowId"]
            .as_u64()
            .ok_or_else(|| "workflowId is required".to_owned())?;
        let wf_id_str = workflow_id.to_string();
        let wf_json = self.run_gh(
            &repo,
            &[
                "api",
                &format!("repos/{}/actions/workflows/{wf_id_str}", repo.repository),
            ],
        )?;
        let wf: Value = serde_json::from_str(&wf_json).unwrap_or_else(|_| json!({}));
        let path = wf["path"].as_str().unwrap_or_default();
        // The repository's default branch, which need not be the one checked out.
        let default_branch = self
            .run_gh(
                &repo,
                &[
                    "api",
                    &format!("repos/{}", repo.repository),
                    "--jq",
                    ".default_branch",
                ],
            )?
            .trim()
            .to_owned();
        let ref_name = params["ref"].as_str().unwrap_or(&default_branch).to_owned();
        let yaml_text = if !path.is_empty() {
            let content_json = self
                .run_gh(
                    &repo,
                    &[
                        "api",
                        &format!(
                            "repos/{}/contents/{}?ref={}",
                            repo.repository,
                            path,
                            url_encode(&ref_name)
                        ),
                    ],
                )
                .unwrap_or_default();
            serde_json::from_str::<Value>(&content_json)
                .ok()
                .and_then(|v| v["content"].as_str().map(str::to_owned))
                .and_then(|b64| {
                    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
                    base64::engine::general_purpose::STANDARD.decode(clean).ok()
                })
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let dispatchable = yaml_text.contains("workflow_dispatch");
        let triggers = if dispatchable {
            vec!["workflow_dispatch"]
        } else {
            Vec::new()
        };
        Ok(json!({
            "definition": {
                "workflowId": workflow_id,
                "ref": ref_name,
                "defaultBranch": default_branch,
                "dispatchable": dispatchable,
                "triggers": triggers,
                "inputs": [],
            }
        }))
    }

    pub(super) fn gh_get_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        let fields = "attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,number,startedAt,status,updatedAt,url,workflowDatabaseId,workflowName,jobs";
        let out = self.run_gh(&repo, &["run", "view", &run_id, "--json", fields])?;
        let raw: Value =
            serde_json::from_str(&out).map_err(|e| format!("Invalid run JSON: {e}"))?;
        Ok(json!({ "run": map_gh_workflow_run(&raw) }))
    }

    pub(super) fn gh_get_workflow_run_log(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        let job_id = params["jobId"].as_u64().map(|j| j.to_string());
        let failed_only = params["failedOnly"].as_bool().unwrap_or(true);
        let max_chars = params["maxChars"]
            .as_u64()
            .map(|v| (v as usize).clamp(1_000, MAX_RUN_LOG_CHARS))
            .unwrap_or(DEFAULT_RUN_LOG_MAX_CHARS);

        let mut args = vec!["run", "view", &run_id];
        if let Some(j) = job_id.as_deref() {
            args.push("--job");
            args.push(j);
        }
        if failed_only {
            args.push("--log-failed");
        } else {
            args.push("--log");
        }
        let log = self.run_gh(&repo, &args)?;
        let total_chars = log.chars().count();
        let truncated = total_chars > max_chars;
        let final_log = if truncated {
            let skip = total_chars - max_chars;
            log.chars().skip(skip).collect()
        } else {
            log
        };
        Ok(json!({
            "log": final_log,
            "truncated": truncated,
            "totalChars": total_chars,
        }))
    }

    pub(super) fn gh_dispatch_workflow(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let workflow_id = params["workflowId"]
            .as_u64()
            .ok_or_else(|| "workflowId is required".to_owned())?
            .to_string();
        let mut args: Vec<String> = vec!["workflow".into(), "run".into(), workflow_id];
        if let Some(r) = params["ref"].as_str() {
            args.push("--ref".into());
            args.push(r.into());
        }
        if let Some(inputs) = params["inputs"].as_object() {
            for (k, v) in inputs {
                if let Some(val) = v.as_str() {
                    args.push("-f".into());
                    args.push(format!("{k}={val}"));
                }
            }
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_gh(&repo, &arg_refs)?;
        Ok(Value::Null)
    }

    pub(super) fn gh_rerun_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        let failed_only = params["failedOnly"].as_bool().unwrap_or(false);
        let mut args = vec!["run", "rerun", &run_id];
        if failed_only {
            args.push("--failed");
        }
        self.run_gh(&repo, &args)?;
        Ok(Value::Null)
    }

    pub(super) fn gh_cancel_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        self.run_gh(&repo, &["run", "cancel", &run_id])?;
        Ok(Value::Null)
    }

    pub(super) fn gh_delete_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.actions_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        self.run_gh(
            &repo,
            &[
                "api",
                "-X",
                "DELETE",
                &format!("repos/{}/actions/runs/{run_id}", repo.repository),
            ],
        )?;
        Ok(Value::Null)
    }
}
