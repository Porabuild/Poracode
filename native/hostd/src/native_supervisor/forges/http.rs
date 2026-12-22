use super::*;

impl ForgeService {
    pub(in crate::native_supervisor) fn api_root(&self, repo: &ResolvedRepo) -> String {
        #[cfg(test)]
        if let Some(override_root) = &self.api_root_override {
            return override_root.trim_end_matches('/').to_owned();
        }
        match repo.forge {
            ForgeKind::GitLab => format!("{}/api/v4", repo.host),
            ForgeKind::Gitea | ForgeKind::Forgejo => format!("{}/api/v1", repo.host),
            ForgeKind::Bitbucket => "https://api.bitbucket.org/2.0".to_owned(),
            ForgeKind::GitCafe => format!("{}/api", repo.host),
            ForgeKind::AzureDevOps => repo.host.clone(),
            ForgeKind::GitHub => format!("https://api.{}", repo.host_header()),
        }
    }

    pub(in crate::native_supervisor) fn api_auth_header(
        &self,
        repo: &ResolvedRepo,
    ) -> Result<Option<String>, String> {
        #[cfg(test)]
        if let Some(override_auth) = &self.api_auth_override {
            return Ok(Some(override_auth.clone()));
        }
        let token = match repo.forge {
            ForgeKind::GitLab => env::var("GITLAB_TOKEN")
                .ok()
                .or_else(|| env::var("GITLAB_ACCESS_TOKEN").ok())
                .or_else(|| env::var("GLAB_TOKEN").ok()),
            ForgeKind::Forgejo => env::var("FORGEJO_TOKEN").ok(),
            ForgeKind::Gitea => env::var("GITEA_TOKEN").ok(),
            ForgeKind::GitCafe => env::var("CAFE_TOKEN").ok(),
            ForgeKind::Bitbucket => {
                if let Ok(tok) = env::var("BITBUCKET_ACCESS_TOKEN")
                    && !tok.is_empty()
                {
                    return Ok(Some(format!("Bearer {tok}")));
                }
                if let (Ok(email), Ok(api_tok)) =
                    (env::var("BITBUCKET_EMAIL"), env::var("BITBUCKET_API_TOKEN"))
                {
                    let encoded = base64::engine::general_purpose::STANDARD
                        .encode(format!("{email}:{api_tok}"));
                    return Ok(Some(format!("Basic {encoded}")));
                }
                None
            }
            ForgeKind::AzureDevOps => {
                if let Ok(pat) = env::var("AZURE_DEVOPS_EXT_PAT")
                    && !pat.is_empty()
                {
                    let org_ok = env::var("AZURE_DEVOPS_ORG_SERVICE_URL")
                        .ok()
                        .filter(|s| !s.trim().is_empty())
                        .is_none_or(|org_url| {
                            normalize_forge_host(&org_url).ok().as_deref()
                                == Some(repo.host.as_str())
                        });
                    if org_ok {
                        let encoded =
                            base64::engine::general_purpose::STANDARD.encode(format!(":{pat}"));
                        return Ok(Some(format!("Basic {encoded}")));
                    }
                }
                return crate::native_supervisor::forges_bitbucket_azure::azure_cli_access_token()
                    .map(Some);
            }
            ForgeKind::GitHub => env::var("GH_TOKEN")
                .ok()
                .or_else(|| env::var("GITHUB_TOKEN").ok()),
        };
        Ok(token.filter(|t| !t.is_empty()).map(|t| {
            if matches!(repo.forge, ForgeKind::Gitea | ForgeKind::Forgejo) {
                format!("token {t}")
            } else {
                format!("Bearer {t}")
            }
        }))
    }

    pub(in crate::native_supervisor) fn http_json(
        &self,
        repo: &ResolvedRepo,
        method: &str,
        url: &str,
        body: Option<&Value>,
    ) -> Result<Value, String> {
        let auth = self.api_auth_header(repo)?;
        let mut req = ureq::http::Request::builder().method(method).uri(url);
        req = req.header("Accept", "application/json");
        if let Some(auth_val) = auth {
            req = req.header("Authorization", auth_val);
        }
        let response = if let Some(b) = body {
            req = req.header("Content-Type", "application/json");
            let bytes = serde_json::to_vec(b).map_err(|e| e.to_string())?;
            let message = req.body(bytes).map_err(|e| e.to_string())?;
            self.http_agent.run(message).map_err(|e| e.to_string())?
        } else {
            let message = req.body(()).map_err(|e| e.to_string())?;
            self.http_agent.run(message).map_err(|e| e.to_string())?
        };
        let status = response.status().as_u16();
        let mut raw = Vec::new();
        response
            .into_body()
            .as_reader()
            .take((MAX_HTTP_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        if status >= 400 {
            return Err(format!("Forge HTTP {status}"));
        }
        if raw.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&raw).map_err(|e| format!("Invalid forge JSON: {e}"))
    }

    pub(in crate::native_supervisor) fn http_text(
        &self,
        repo: &ResolvedRepo,
        url: &str,
    ) -> Result<String, String> {
        let auth = self.api_auth_header(repo)?;
        let mut req = ureq::http::Request::builder().method("GET").uri(url);
        if let Some(auth_val) = auth {
            req = req.header("Authorization", auth_val);
        }
        let message = req.body(()).map_err(|e| e.to_string())?;
        let response = self.http_agent.run(message).map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        let mut raw = Vec::new();
        response
            .into_body()
            .as_reader()
            .take((MAX_HTTP_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        if status >= 400 {
            return Err(format!("Forge HTTP {status}"));
        }
        Ok(String::from_utf8_lossy(&raw).into_owned())
    }
}
