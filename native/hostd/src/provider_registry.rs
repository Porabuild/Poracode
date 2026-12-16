//! Bounded public registry/version fetches used by supervisor agent metadata.
//!
//! Requests select a compiled endpoint or one of the explicitly approved
//! public version URLs. There is no URL parameter for registry operations,
//! and no request headers or credentials are accepted from the caller.

use std::io::{self, Read, Write};
use std::time::Duration;

use base64::Engine;
use poracode_forge_http::tls_config;
use serde::{Deserialize, Serialize};
use url::Url;

const MAX_REQUEST_BYTES: usize = 8 * 1024;
const MAX_REGISTRY_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_VERSION_RESPONSE_BYTES: usize = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_REDIRECTS: usize = 5;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RegistryRequest {
    source: String,
    #[serde(default)]
    target: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RegistryResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'static str>,
}

struct Endpoint {
    url: String,
    accept: &'static str,
    max_bytes: usize,
    redirect_hosts: Vec<&'static str>,
}

/// Serve one bounded JSON request from stdin and write one bounded JSON reply.
pub fn serve() -> Result<(), String> {
    let mut input = Vec::with_capacity(1024);
    io::stdin()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .map_err(|error| format!("read provider registry request: {error}"))?;
    let result = if input.len() > MAX_REQUEST_BYTES {
        error_reply("request-too-large")
    } else {
        match serde_json::from_slice::<RegistryRequest>(&input) {
            Ok(request) => fetch(&request).unwrap_or_else(|_| error_reply("request-failed")),
            Err(_) => error_reply("invalid-request"),
        }
    };
    let mut output = serde_json::to_vec(&result)
        .map_err(|error| format!("serialize provider registry reply: {error}"))?;
    output.push(b'\n');
    io::stdout()
        .write_all(&output)
        .and_then(|()| io::stdout().flush())
        .map_err(|error| format!("write provider registry reply: {error}"))
}

fn error_reply(error: &'static str) -> RegistryResponse {
    RegistryResponse {
        ok: false,
        status: None,
        body_base64: None,
        error: Some(error),
    }
}

fn fetch(request: &RegistryRequest) -> Result<RegistryResponse, String> {
    let endpoint = resolve_endpoint(request)?;
    let mut current = Url::parse(&endpoint.url).map_err(|error| error.to_string())?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .max_idle_connections(0)
        .user_agent("")
        .accept("")
        .tls_config(tls_config()?)
        .timeout_global(Some(REQUEST_TIMEOUT))
        .build()
        .into();

    for redirect_count in 0..=MAX_REDIRECTS {
        validate_https_url(&current, &endpoint.redirect_hosts)?;
        let response = agent
            .get(current.as_str())
            .header("Accept", endpoint.accept)
            .call()
            .map_err(|error| error.to_string())?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(location) = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
            else {
                return Err("redirect is missing Location".into());
            };
            if redirect_count == MAX_REDIRECTS {
                return Err("too many redirects".into());
            }
            let next = current.join(location).map_err(|error| error.to_string())?;
            validate_https_url(&next, &endpoint.redirect_hosts)?;
            current = next;
            continue;
        }

        let mut body = Vec::with_capacity(endpoint.max_bytes.min(64 * 1024));
        let mut response_body = response.into_body();
        response_body
            .as_reader()
            .take((endpoint.max_bytes + 1) as u64)
            .read_to_end(&mut body)
            .map_err(|error| error.to_string())?;
        if body.len() > endpoint.max_bytes {
            return Err("response-too-large".into());
        }
        return Ok(RegistryResponse {
            ok: true,
            status: Some(status),
            body_base64: Some(base64::engine::general_purpose::STANDARD.encode(body)),
            error: None,
        });
    }
    Err("too many redirects".into())
}

fn resolve_endpoint(request: &RegistryRequest) -> Result<Endpoint, String> {
    let no_target = || request.target.is_none();
    let no_url = || request.url.is_none();

    match request.source.as_str() {
        "acp-registry" if no_target() && no_url() => Ok(registry(
            "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
            "application/json",
            vec!["cdn.agentclientprotocol.com"],
        )),
        "npm-latest" if no_url() => {
            let name = validate_npm_package(request.target.as_deref())?;
            Ok(registry(
                format!("https://registry.npmjs.org/{name}/latest"),
                "application/json",
                vec!["registry.npmjs.org"],
            ))
        }
        "npm-versions" if no_url() => {
            let name = validate_npm_package(request.target.as_deref())?;
            Ok(registry(
                format!("https://registry.npmjs.org/{name}"),
                "application/vnd.npm.install-v1+json",
                vec!["registry.npmjs.org"],
            ))
        }
        "homebrew-formula" if no_url() => {
            let formula = validate_homebrew_target(request.target.as_deref())?;
            Ok(registry(
                format!(
                    "https://formulae.brew.sh/api/formula/{}.json",
                    encode_component(formula)
                ),
                "application/json",
                vec!["formulae.brew.sh"],
            ))
        }
        "homebrew-cask" if no_url() => {
            let cask = validate_homebrew_target(request.target.as_deref())?;
            let first = cask.as_bytes()[0].to_ascii_lowercase() as char;
            Ok(text(
                format!(
                    "https://raw.githubusercontent.com/Homebrew/homebrew-cask/HEAD/Casks/{first}/{}.rb",
                    encode_component(cask)
                ),
                vec![
                    "raw.githubusercontent.com",
                    "github.com",
                    "objects.githubusercontent.com",
                ],
            ))
        }
        "agent-version" if request.target.is_none() => {
            let url = request.url.as_deref().ok_or("version URL is required")?;
            let hosts = allowed_version_url(url).ok_or("version URL is not allowlisted")?;
            Ok(Endpoint {
                url: url.to_owned(),
                accept: "text/plain",
                max_bytes: MAX_VERSION_RESPONSE_BYTES,
                redirect_hosts: hosts.to_vec(),
            })
        }
        _ => Err("unsupported provider registry request".into()),
    }
}

fn registry(
    url: impl Into<String>,
    accept: &'static str,
    redirect_hosts: Vec<&'static str>,
) -> Endpoint {
    Endpoint {
        url: url.into(),
        accept,
        max_bytes: MAX_REGISTRY_RESPONSE_BYTES,
        redirect_hosts,
    }
}

fn text(url: impl Into<String>, redirect_hosts: Vec<&'static str>) -> Endpoint {
    Endpoint {
        url: url.into(),
        accept: "text/plain",
        max_bytes: MAX_VERSION_RESPONSE_BYTES,
        redirect_hosts,
    }
}

fn validate_https_url(url: &Url, allowed_hosts: &[&str]) -> Result<(), String> {
    if url.scheme() != "https"
        || url.username() != ""
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
        || !allowed_hosts.contains(&url.host_str().unwrap_or_default())
    {
        return Err("redirect target is not an approved HTTPS host".into());
    }
    Ok(())
}

fn validate_npm_package(target: Option<&str>) -> Result<String, String> {
    let target = target.ok_or("npm package is required")?;
    let valid_parts = if let Some(scoped) = target.strip_prefix('@') {
        scoped.split_once('/').is_some_and(|(scope, name)| {
            !scope.is_empty() && !name.is_empty() && !name.contains('/')
        })
    } else {
        !target.contains('/') && !target.contains('@')
    };
    if target.is_empty()
        || target.len() > 214
        || !target.is_ascii()
        || !valid_parts
        || target.starts_with('.')
        || target.ends_with('.')
        || target.contains("..")
        || target.bytes().any(|byte| {
            !(byte.is_ascii_alphanumeric() || matches!(byte, b'@' | b'/' | b'-' | b'_' | b'.'))
        })
    {
        return Err("invalid npm package".into());
    }
    let mut encoded = String::with_capacity(target.len() + 8);
    for byte in target.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push('%');
            encoded.push_str(&format!("{byte:02X}"));
        }
    }
    Ok(encoded)
}

fn validate_homebrew_target(target: Option<&str>) -> Result<&str, String> {
    let target = target.ok_or("Homebrew target is required")?;
    if target.is_empty()
        || target.len() > 128
        || !target.is_ascii()
        || target == "."
        || target == ".."
        || !target.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'@' | b'+' | b'.' | b'_' | b'-')
        })
    {
        return Err("invalid Homebrew target".into());
    }
    Ok(target)
}

fn encode_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push('%');
            encoded.push_str(&format!("{byte:02X}"));
        }
    }
    encoded
}

fn allowed_version_url(url: &str) -> Option<&'static [&'static str]> {
    match url {
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json" => {
            Some(&["antigravity-cli-auto-updater-974169037036.us-central1.run.app"])
        }
        "https://static.devin.ai/cli/current/manifest.json" => Some(&["static.devin.ai"]),
        "https://releases.fx.sh/latest.txt" => Some(&["releases.fx.sh"]),
        "https://x.ai/cli/stable" | "https://x.ai/cli/unified/latest" => {
            Some(&["x.ai", "storage.googleapis.com"])
        }
        "https://storage.googleapis.com/grok-build-public-artifacts/cli/stable"
        | "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest" => {
            Some(&["storage.googleapis.com"])
        }
        "https://code.kimi.com/kimi-code/latest" => Some(&["code.kimi.com"]),
        "https://registry.npmjs.org/@opencode%2Fcli/latest" => Some(&["registry.npmjs.org"]),
        _ => None,
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn request(source: &str, target: Option<&str>, url: Option<&str>) -> RegistryRequest {
        RegistryRequest {
            source: source.to_owned(),
            target: target.map(str::to_owned),
            url: url.map(str::to_owned),
        }
    }

    #[test]
    fn public_sources_resolve_to_fixed_https_endpoints() {
        assert_eq!(
            resolve_endpoint(&request("acp-registry", None, None))
                .expect("ACP endpoint")
                .url,
            "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"
        );
        assert_eq!(
            resolve_endpoint(&request("npm-latest", Some("@scope/package"), None))
                .expect("npm endpoint")
                .url,
            "https://registry.npmjs.org/%40scope%2Fpackage/latest"
        );
        assert_eq!(
            resolve_endpoint(&request("npm-versions", Some("@cursor/sdk"), None))
                .expect("abbreviated npm endpoint")
                .accept,
            "application/vnd.npm.install-v1+json"
        );
        assert_eq!(
            resolve_endpoint(&request("homebrew-formula", Some("python@3.13"), None))
                .expect("versioned formula endpoint")
                .url,
            "https://formulae.brew.sh/api/formula/python%403.13.json"
        );
        assert_eq!(
            resolve_endpoint(&request("homebrew-cask", Some("devin-cli"), None))
                .expect("cask endpoint")
                .url,
            "https://raw.githubusercontent.com/Homebrew/homebrew-cask/HEAD/Casks/d/devin-cli.rb"
        );
    }

    #[test]
    fn rejects_arbitrary_urls_and_invalid_registry_targets() {
        assert!(
            resolve_endpoint(&request("acp-registry", None, Some("https://evil.test"))).is_err()
        );
        assert!(
            resolve_endpoint(&request(
                "agent-version",
                None,
                Some("https://evil.test/version")
            ))
            .is_err()
        );
        assert!(resolve_endpoint(&request("npm-latest", Some("../private"), None)).is_err());
        assert!(
            resolve_endpoint(&request("homebrew-formula", Some("../../private"), None)).is_err()
        );
    }

    #[test]
    fn validates_redirect_scheme_and_source_specific_host() {
        let hosts = ["registry.npmjs.org"];
        assert!(
            validate_https_url(
                &Url::parse("https://registry.npmjs.org/redirected").expect("valid URL"),
                &hosts,
            )
            .is_ok()
        );
        assert!(
            validate_https_url(
                &Url::parse("http://registry.npmjs.org/redirected").expect("valid URL"),
                &hosts,
            )
            .is_err()
        );
        assert!(
            validate_https_url(
                &Url::parse("https://other.example/redirected").expect("valid URL"),
                &hosts,
            )
            .is_err()
        );
    }
}
