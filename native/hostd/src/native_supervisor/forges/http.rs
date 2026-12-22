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
        let vars = self.runtime.environment(&repo.place);
        let var = |name: &str| vars.get(name).cloned();
        let token = match repo.forge {
            ForgeKind::GitLab => var("GITLAB_TOKEN")
                .or_else(|| var("GITLAB_ACCESS_TOKEN"))
                .or_else(|| var("GLAB_TOKEN")),
            ForgeKind::Forgejo => var("FORGEJO_TOKEN"),
            ForgeKind::Gitea => var("GITEA_TOKEN"),
            ForgeKind::GitCafe => var("CAFE_TOKEN"),
            ForgeKind::Bitbucket => {
                if let Some(tok) = var("BITBUCKET_ACCESS_TOKEN") {
                    return Ok(Some(format!("Bearer {tok}")));
                }
                if let (Some(email), Some(api_tok)) =
                    (var("BITBUCKET_EMAIL"), var("BITBUCKET_API_TOKEN"))
                {
                    let encoded = base64::engine::general_purpose::STANDARD
                        .encode(format!("{email}:{api_tok}"));
                    return Ok(Some(format!("Basic {encoded}")));
                }
                None
            }
            ForgeKind::AzureDevOps => {
                if let Some(pat) = var("AZURE_DEVOPS_EXT_PAT") {
                    let org_ok = var("AZURE_DEVOPS_ORG_SERVICE_URL")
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
                return crate::native_supervisor::forges_bitbucket_azure::azure_cli_access_token(
                    self,
                    &repo.place,
                )
                .map(Some);
            }
            ForgeKind::GitHub => var("GH_TOKEN").or_else(|| var("GITHUB_TOKEN")),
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
        let mut request = self.api_request(repo, method, url)?;
        request
            .headers
            .insert("Accept".to_owned(), "application/json".to_owned());
        if let Some(body) = body {
            request
                .headers
                .insert("Content-Type".to_owned(), "application/json".to_owned());
            request.body = Some(body.to_string());
        }
        let raw = self.send(&repo.place, request)?;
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
        let request = self.api_request(repo, "GET", url)?;
        let raw = self.send(&repo.place, request)?;
        Ok(String::from_utf8_lossy(&raw).into_owned())
    }

    fn api_request(
        &self,
        repo: &ResolvedRepo,
        method: &str,
        url: &str,
    ) -> Result<HttpRequest, String> {
        let mut request = HttpRequest {
            url: url.to_owned(),
            method: method.to_owned(),
            headers: BTreeMap::new(),
            body: None,
        };
        if let Some(auth) = self.api_auth_header(repo)? {
            request.headers.insert("Authorization".to_owned(), auth);
        }
        Ok(request)
    }

    /// The response body of a successful request, sent from the project's machine
    /// so that its DNS, certificates and proxy apply.
    fn send(&self, place: &Place, request: HttpRequest) -> Result<Vec<u8>, String> {
        let (status, body) = match place {
            Place::Host(_) => self.send_from_host(request)?,
            Place::Wsl { .. } => self.send_from_distro(place, &request)?,
        };
        if status >= 400 {
            return Err(format!("Forge HTTP {status}"));
        }
        Ok(body)
    }

    fn send_from_host(&self, request: HttpRequest) -> Result<(u16, Vec<u8>), String> {
        let mut builder = ureq::http::Request::builder()
            .method(request.method.as_str())
            .uri(&request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        let response = if let Some(body) = request.body {
            let message = builder.body(body.into_bytes()).map_err(|e| e.to_string())?;
            self.http_agent.run(message).map_err(|e| e.to_string())?
        } else {
            let message = builder.body(()).map_err(|e| e.to_string())?;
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
        Ok((status, raw))
    }

    /// The packaged helper takes the request, credential included, on stdin.
    fn send_from_distro(
        &self,
        place: &Place,
        request: &HttpRequest,
    ) -> Result<(u16, Vec<u8>), String> {
        let helpers = forge_http_helpers()
            .ok_or_else(|| "The WSL source host helper is not installed.".to_owned())?;
        let mut invocation = Invocation::new("/bin/sh", &["-c", WSL_HTTP_START, "sh"]);
        invocation.args.extend(helpers);
        invocation.input = serde_json::to_vec(request).map_err(|e| e.to_string())?;
        invocation.timeout = TOOL_TIMEOUT + Duration::from_secs(5);
        let output = self.run_tool(place, &invocation)?;
        let reply: Value =
            serde_json::from_str(&output).map_err(|_| "Source host request failed.".to_owned())?;
        let failed = || "Source host request failed. Check its connection and login.".to_owned();
        if reply["ok"] != true {
            return Err(failed());
        }
        let status = reply["status"]
            .as_u64()
            .and_then(|status| u16::try_from(status).ok())
            .ok_or_else(failed)?;
        let body = base64::engine::general_purpose::STANDARD
            .decode(reply["bodyBase64"].as_str().unwrap_or_default())
            .map_err(|_| failed())?;
        Ok((status, body))
    }
}

/// The request shape of `poracode-forge-http`.
#[derive(Serialize)]
struct HttpRequest {
    url: String,
    method: String,
    headers: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<String>,
}

const WSL_HTTP_START: &str = r#"case "$(uname -m)" in
x86_64) helper=$1 ;;
aarch64|arm64) helper=$2 ;;
*) exit 1 ;;
esac
exec "$(wslpath -a -u "$helper")" --forge-http-stdio"#;

/// The Linux helpers for x64 and arm64, as Windows paths.
fn forge_http_helpers() -> Option<[String; 2]> {
    let base = env::var_os("PORACODE_WSL_HELPERS_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            let exe = env::current_exe().ok()?;
            crate::packaged_assets::helpers_dir(Some(&exe), None)
                .or_else(|| Some(exe.parent()?.join("resources/wsl-helpers")))
        })?;
    let helpers = ["linux-x64", "linux-arm64"].map(|target| {
        base.join("forge-http")
            .join(target)
            .join("poracode-forge-http")
    });
    helpers
        .iter()
        .any(|helper| helper.is_file())
        .then(|| helpers.map(|helper| helper.to_string_lossy().into_owned()))
}
