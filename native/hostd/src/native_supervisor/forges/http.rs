use super::*;

/// Redirects followed for one read.
const MAX_REDIRECTS: usize = 3;
/// Pages read from one list before it is reported as incomplete.
const MAX_PAGES: usize = 100;
const PAGINATION: &str = "Source host pagination did not complete. Narrow the review query.";
const OUTSIDE_API: &str = "The source host returned a link outside the selected API.";
pub(super) const REQUEST_FAILED: &str =
    "Source host request failed. Check its connection and login.";
pub(super) const RESPONSE_INVALID: &str = "The source host returned an invalid response. Update the integration or open the review on its source host.";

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

    pub(in crate::native_supervisor) fn http_json(
        &self,
        repo: &ResolvedRepo,
        method: &str,
        url: &str,
        body: Option<&Value>,
    ) -> Result<Value, String> {
        Ok(self.json_reply(repo, method, url, body)?.1)
    }

    /// Every row of a paged list. `field` names the array inside each page, for
    /// hosts that wrap it.
    pub(in crate::native_supervisor) fn http_list(
        &self,
        repo: &ResolvedRepo,
        url: &str,
        field: Option<&str>,
    ) -> Result<Vec<Value>, String> {
        let mut rows = Vec::new();
        let mut visited = BTreeSet::new();
        let mut next = Some(url.to_owned());
        while let Some(url) = next.take() {
            if visited.len() >= MAX_PAGES || !visited.insert(url.clone()) {
                return Err(PAGINATION.to_owned());
            }
            let (headers, mut page) = self.json_reply(repo, "GET", &url, None)?;
            next = self.next_page(repo, &url, field, &headers, &page)?;
            let page = match field {
                Some(field) => page[field].take(),
                None => page,
            };
            if let Value::Array(page) = page {
                rows.extend(page);
            }
        }
        Ok(rows)
    }

    /// Up to `pages` pages of a list whose older rows nothing needs.
    pub(in crate::native_supervisor) fn http_first_pages(
        &self,
        repo: &ResolvedRepo,
        url: &str,
        field: &str,
        pages: usize,
    ) -> Result<Vec<Value>, String> {
        let mut rows = Vec::new();
        let mut next = Some(url.to_owned());
        for _ in 0..pages {
            let Some(url) = next.take() else {
                break;
            };
            let (headers, mut page) = self.json_reply(repo, "GET", &url, None)?;
            next = self.next_page(repo, &url, Some(field), &headers, &page)?;
            if let Value::Array(page) = page[field].take() {
                rows.extend(page);
            }
        }
        Ok(rows)
    }

    /// Where the list goes on, in whichever way the host says so.
    fn next_page(
        &self,
        repo: &ResolvedRepo,
        url: &str,
        field: Option<&str>,
        headers: &BTreeMap<String, String>,
        page: &Value,
    ) -> Result<Option<String>, String> {
        let body_next = page["next"].as_str().filter(|next| !next.is_empty());
        let with_query = |name: &str, value: &str| {
            let mut next = url::Url::parse(url).map_err(|_| RESPONSE_INVALID.to_owned())?;
            let kept: Vec<(String, String)> = next
                .query_pairs()
                .filter(|(key, _)| key != name)
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect();
            next.query_pairs_mut()
                .clear()
                .extend_pairs(kept)
                .append_pair(name, value);
            Ok::<_, String>(next.to_string())
        };
        let link = if let Some(link) = headers.get("link").and_then(|links| next_link(links)) {
            link.to_owned()
        } else if field == Some("values")
            && let Some(link) = body_next
        {
            link.to_owned()
        } else if field == Some("items")
            && let Some(cursor) = body_next
        {
            with_query("after", cursor)?
        } else if let Some(token) = headers.get("x-ms-continuationtoken") {
            with_query("continuationToken", token)?
        } else {
            return Ok(None);
        };
        self.api_link(repo, url, &link).map(Some)
    }

    fn json_reply(
        &self,
        repo: &ResolvedRepo,
        method: &str,
        url: &str,
        body: Option<&Value>,
    ) -> Result<(BTreeMap<String, String>, Value), String> {
        let mut request = self.api_request(repo, method, url)?;
        request
            .headers
            .insert("Accept".to_owned(), "application/json".to_owned());
        if let Some(body) = body {
            request
                .headers
                .insert("Content-Type".to_owned(), "application/json".to_owned());
            request.body = Some(body.to_string());
        } else if matches!(method, "POST" | "PUT" | "PATCH") {
            // Without one the client sends an empty chunked body, which some
            // servers refuse. This sends `Content-Length: 0`.
            request.body = Some(String::new());
        }
        let reply = self.fetch(repo, request)?;
        let value = if reply.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&reply.body).map_err(|_| RESPONSE_INVALID.to_owned())?
        };
        Ok((reply.headers, value))
    }

    pub(in crate::native_supervisor) fn http_text(
        &self,
        repo: &ResolvedRepo,
        url: &str,
    ) -> Result<String, String> {
        let request = self.api_request(repo, "GET", url)?;
        let raw = self.fetch(repo, request)?.body;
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

    /// `link` as a source host sent it, resolved against the request it
    /// answered. Only links under the API root are followed, because requests
    /// for them carry the credential.
    fn api_link(&self, repo: &ResolvedRepo, from: &str, link: &str) -> Result<String, String> {
        let invalid = |_| RESPONSE_INVALID.to_owned();
        let root = url::Url::parse(&self.api_root(repo)).map_err(invalid)?;
        let target = url::Url::parse(from)
            .and_then(|from| from.join(link))
            .map_err(invalid)?;
        let under = format!("{}/", root.path().trim_end_matches('/'));
        if target.origin() != root.origin()
            || !target.path().starts_with(&under)
            || !target.username().is_empty()
            || target.password().is_some()
        {
            return Err(OUTSIDE_API.to_owned());
        }
        Ok(target.into())
    }

    /// The reply to a successful request. Reads follow redirects within the
    /// API; a redirected write is not repeated.
    fn fetch(&self, repo: &ResolvedRepo, mut request: HttpRequest) -> Result<HttpReply, String> {
        for _ in 0..=MAX_REDIRECTS {
            let reply = self.send(&repo.place, &request)?;
            if request.method == "GET"
                && matches!(reply.status, 301 | 302 | 307 | 308)
                && let Some(location) = reply.headers.get("location")
            {
                request.url = self.api_link(repo, &request.url, location)?;
                continue;
            }
            if !(200..300).contains(&reply.status) {
                let host = url::Url::parse(&request.url)
                    .ok()
                    .and_then(|url| {
                        let name = url.host_str()?;
                        Some(match url.port() {
                            Some(port) => format!("{name}:{port}"),
                            None => name.to_owned(),
                        })
                    })
                    .unwrap_or_default();
                return Err(format!(
                    "Source host {host} returned HTTP {}.",
                    reply.status
                ));
            }
            return Ok(reply);
        }
        Err(RESPONSE_INVALID.to_owned())
    }

    /// Sends from the project's machine so that its DNS, certificates and
    /// proxy apply.
    fn send(&self, place: &Place, request: &HttpRequest) -> Result<HttpReply, String> {
        match place {
            Place::Host(_) => self.send_from_host(request),
            Place::Wsl { .. } => self.send_from_distro(place, request),
        }
    }

    fn send_from_host(&self, request: &HttpRequest) -> Result<HttpReply, String> {
        let mut builder = ureq::http::Request::builder()
            .method(request.method.as_str())
            .uri(&request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        let response = if let Some(body) = &request.body {
            let message = builder
                .body(body.clone().into_bytes())
                .map_err(|e| e.to_string())?;
            self.http_agent.run(message).map_err(|e| e.to_string())?
        } else {
            let message = builder.body(()).map_err(|e| e.to_string())?;
            self.http_agent.run(message).map_err(|e| e.to_string())?
        };
        let status = response.status().as_u16();
        let mut headers = BTreeMap::<String, String>::new();
        for (name, value) in response.headers() {
            let Ok(value) = value.to_str() else { continue };
            headers
                .entry(name.as_str().to_owned())
                .and_modify(|all| {
                    all.push_str(", ");
                    all.push_str(value);
                })
                .or_insert_with(|| value.to_owned());
        }
        let mut body = Vec::new();
        response
            .into_body()
            .as_reader()
            .take((MAX_HTTP_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut body)
            .map_err(|e| e.to_string())?;
        if body.len() > MAX_HTTP_RESPONSE_BYTES {
            return Err(REQUEST_FAILED.to_owned());
        }
        Ok(HttpReply {
            status,
            headers,
            body,
        })
    }

    /// The packaged helper takes the request, credential included, on stdin.
    fn send_from_distro(&self, place: &Place, request: &HttpRequest) -> Result<HttpReply, String> {
        let helpers = self
            .wsl_http_helpers
            .clone()
            .ok_or_else(|| "The WSL source host helper is not installed.".to_owned())?;
        let mut invocation = Invocation::new("/bin/sh", &["-c", WSL_HTTP_START, "sh"]);
        invocation.args.extend(helpers);
        invocation.input = serde_json::to_vec(request).map_err(|e| e.to_string())?;
        invocation.timeout = TOOL_TIMEOUT + Duration::from_secs(5);
        let failed = || REQUEST_FAILED.to_owned();
        // What the shell or the helper printed is not for the client.
        let output = self.run_tool(place, &invocation).map_err(|_| failed())?;
        let reply: Value = serde_json::from_str(&output).map_err(|_| failed())?;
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
        let headers = reply["headers"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
            .collect();
        Ok(HttpReply {
            status,
            headers,
            body,
        })
    }
}

/// The `rel="next"` target of a `Link` header. Targets may contain commas.
fn next_link(links: &str) -> Option<&str> {
    links.split('<').skip(1).find_map(|entry| {
        let (target, parameters) = entry.split_once('>')?;
        parameters
            .split([';', ','])
            .any(|parameter| {
                let parameter = parameter.trim();
                parameter.eq_ignore_ascii_case("rel=\"next\"")
                    || parameter.eq_ignore_ascii_case("rel=next")
            })
            .then_some(target)
    })
}

struct HttpReply {
    status: u16,
    /// Names in lowercase; repeated headers are joined with commas.
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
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
pub(super) fn forge_http_helpers() -> Option<[String; 2]> {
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
