use super::*;

impl ForgeService {
    pub(super) fn gh_check_available(&self, params: &Value) -> Result<Value, String> {
        let repo = self.resolve_repo(params).ok().flatten();
        if let Some(r) = &repo
            && r.forge != ForgeKind::GitHub
        {
            return Ok(json!({ "available": true }));
        }
        let Some(gh) = resolve_binary("gh") else {
            return Ok(json!({ "available": false }));
        };
        let status = crate::native_supervisor::binary_exec::hidden_command(gh)
            .args(["auth", "status"])
            .output()
            .is_ok_and(|o| o.status.success());
        Ok(json!({ "available": status }))
    }

    pub(super) fn gh_list_accounts(&self, _params: &Value) -> Result<Value, String> {
        let Some(gh) = resolve_binary("gh") else {
            return Ok(json!({ "accounts": [] }));
        };
        let output = crate::native_supervisor::binary_exec::hidden_command(gh)
            .args(["auth", "status"])
            .output()
            .map_err(|e| format!("Failed to execute gh auth status: {e}"))?;
        let text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let accounts = parse_gh_auth_accounts(&text);
        Ok(json!({ "accounts": accounts }))
    }

    pub(super) fn gh_list_repos(&self, params: &Value) -> Result<Value, String> {
        let gh = resolve_binary("gh").ok_or_else(|| "gh CLI is not installed".to_owned())?;
        let mut cmd = crate::native_supervisor::binary_exec::hidden_command(gh);
        cmd.args([
            "repo",
            "list",
            "--limit",
            "100",
            "--json",
            "nameWithOwner,owner,name,description,isPrivate,isFork,sshUrl,url,pushedAt",
        ]);
        if let Some(host) = params["account"]["host"].as_str() {
            cmd.env("GH_HOST", host);
        }
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to run gh repo list: {e}"))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
        }
        let raw: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap_or_default();
        let repos: Vec<Value> = raw
            .into_iter()
            .map(|r| {
                let nwo = r["nameWithOwner"].as_str().unwrap_or_default().to_owned();
                let owner = r["owner"]["login"]
                    .as_str()
                    .or_else(|| nwo.split('/').next())
                    .unwrap_or_default()
                    .to_owned();
                let name = r["name"].as_str().unwrap_or_default().to_owned();
                json!({
                    "nameWithOwner": nwo,
                    "owner": owner,
                    "name": name,
                    "description": r["description"].as_str().unwrap_or_default(),
                    "isPrivate": r["isPrivate"].as_bool().unwrap_or(false),
                    "isFork": r["isFork"].as_bool().unwrap_or(false),
                    "sshUrl": r["sshUrl"].as_str().unwrap_or_default(),
                    "httpsUrl": r["url"].as_str().unwrap_or_default(),
                    "pushedAt": r["pushedAt"].as_str().unwrap_or_default(),
                })
            })
            .collect();
        Ok(json!({ "repos": repos }))
    }

    pub(super) fn run_gh(&self, repo: &ResolvedRepo, args: &[&str]) -> Result<String, String> {
        let gh = resolve_binary("gh").ok_or_else(|| "gh CLI is not installed".to_owned())?;
        let mut cmd = crate::native_supervisor::binary_exec::hidden_command(gh);
        cmd.current_dir(&repo.cwd).args(args);
        if repo.forge == ForgeKind::GitHub {
            cmd.env("GH_HOST", repo.host_header());
            cmd.env(
                "GH_REPO",
                format!("{}/{}", repo.host_header(), repo.repository),
            );
        }
        let output = cmd
            .output()
            .map_err(|e| format!("Failed to execute gh: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(if stderr.is_empty() {
                format!("gh exited with status {}", output.status)
            } else {
                stderr
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    pub(super) fn run_gh_with_input(
        &self,
        repo: &ResolvedRepo,
        args: &[&str],
        stdin_bytes: &[u8],
    ) -> Result<String, String> {
        use std::io::Write;
        use std::process::Stdio;
        let gh = resolve_binary("gh").ok_or_else(|| "gh CLI is not installed".to_owned())?;
        let mut cmd = crate::native_supervisor::binary_exec::hidden_command(gh);
        cmd.current_dir(&repo.cwd)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if repo.forge == ForgeKind::GitHub {
            cmd.env("GH_HOST", repo.host_header());
            cmd.env(
                "GH_REPO",
                format!("{}/{}", repo.host_header(), repo.repository),
            );
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn gh: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(stdin_bytes);
        }
        let output = child
            .wait_with_output()
            .map_err(|e| format!("Failed waiting for gh: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(if stderr.is_empty() {
                format!("gh exited with status {}", output.status)
            } else {
                stderr
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
}
