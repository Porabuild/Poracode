use super::*;

/// What a run is read with, besides `attempt`.
const RUN_FIELDS: &str = "conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,number,startedAt,status,updatedAt,url,workflowDatabaseId,workflowName";
/// Repository default branches rarely change; caching avoids a second `gh`
/// subprocess + REST round-trip on every workflow selection.
const DEFAULT_BRANCH_TTL: Duration = Duration::from_secs(5 * 60);

impl ForgeService {
    pub(super) fn gh_list_workflows(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let out = self.run_gh(
            &repo,
            &[
                "workflow",
                "list",
                "--all",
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

    /// A `gh run` read of `fields` and the run's attempt, which an older `gh`
    /// rejects outright.
    fn read_gh_runs(
        &self,
        repo: &ResolvedRepo,
        args: &[&str],
        fields: &str,
    ) -> Result<String, String> {
        let read = |fields: &str| {
            let mut args = args.to_vec();
            args.extend(["--json", fields]);
            self.run_gh(repo, &args)
        };
        let without = || {
            self.gh_without_run_attempt
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        };
        if without().contains(&repo.place) {
            return read(fields);
        }
        match read(&format!("attempt,{fields}")) {
            Err(error) if error.to_ascii_lowercase().contains("unknown json field") => {
                without().push(repo.place.clone());
                read(fields)
            }
            result => result,
        }
    }

    pub(super) fn gh_list_workflow_runs(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let wf_id = params["workflowId"].as_u64().map(|n| n.to_string());
        let mut args = vec!["run", "list", "--limit", "50"];
        if let Some(id) = wf_id.as_deref() {
            args.push("--workflow");
            args.push(id);
        }
        let out = self.read_gh_runs(&repo, &args, RUN_FIELDS)?;
        let raw: Vec<Value> = if out.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&out).unwrap_or_default()
        };
        let runs: Vec<Value> = raw.into_iter().map(|r| map_gh_workflow_run(&r)).collect();
        Ok(json!({ "runs": runs }))
    }

    fn gh_default_branch(&self, repo: &ResolvedRepo) -> Result<String, String> {
        let login = repo.account.as_ref().map_or("", |a| a.login.as_str());
        let key = format!(
            "gh-default-branch\0{:?}\0{login}\0{}\0{}",
            repo.place, repo.host, repo.repository
        );
        if let Some(cached) = self.accounts.get(&key) {
            return Ok(cached);
        }
        // The repository's default branch, which need not be the one checked out.
        let branch = self
            .run_gh(
                repo,
                &[
                    "api",
                    &format!("repos/{}", repo.repository),
                    "--jq",
                    ".default_branch",
                ],
            )?
            .trim()
            .to_owned();
        if !branch.is_empty() {
            self.accounts
                .put_for(key, branch.clone(), DEFAULT_BRANCH_TTL);
        }
        Ok(branch)
    }

    pub(super) fn gh_get_workflow_definition(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let workflow_id = params["workflowId"]
            .as_u64()
            .ok_or_else(|| "workflowId is required".to_owned())?;
        let default_branch = self.gh_default_branch(&repo)?;
        let ref_name = params["ref"]
            .as_str()
            .filter(|r| !r.is_empty())
            .unwrap_or(&default_branch)
            .to_owned();
        let view = self.run_gh(
            &repo,
            &[
                "workflow",
                "view",
                &workflow_id.to_string(),
                "--yaml",
                "--ref",
                &ref_name,
            ],
        );
        let (dispatchable, triggers, inputs) = match view {
            Ok(yaml) => workflow_yaml::parse(&yaml)?,
            // The workflow does not exist on that ref.
            Err(error)
                if error
                    .to_ascii_lowercase()
                    .contains("could not find workflow file") =>
            {
                (false, Vec::new(), Vec::new())
            }
            Err(error) => return Err(error),
        };
        Ok(json!({
            "definition": {
                "workflowId": workflow_id,
                "ref": ref_name,
                "defaultBranch": default_branch,
                "dispatchable": dispatchable,
                "triggers": triggers,
                "inputs": inputs,
            }
        }))
    }

    pub(super) fn gh_get_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        let fields = format!("{RUN_FIELDS},jobs");
        let out = self.read_gh_runs(&repo, &["run", "view", &run_id], &fields)?;
        let raw: Value =
            serde_json::from_str(&out).map_err(|e| format!("Invalid run JSON: {e}"))?;
        Ok(json!({ "run": map_gh_workflow_run(&raw) }))
    }

    pub(super) fn gh_get_workflow_run_log(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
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
        let repo = self.require_repo(params)?;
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
        let repo = self.require_repo(params)?;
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
        let repo = self.require_repo(params)?;
        let run_id = params["runId"]
            .as_u64()
            .ok_or_else(|| "runId is required".to_owned())?
            .to_string();
        self.run_gh(&repo, &["run", "cancel", &run_id])?;
        Ok(Value::Null)
    }

    pub(super) fn gh_delete_workflow_run(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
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
