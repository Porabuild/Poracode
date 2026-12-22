//! Signing in to a user's HTTP MCP server: protected-resource and
//! authorization-server metadata (RFC 9728, RFC 8414, OpenID Connect), dynamic
//! client registration (RFC 7591) and the PKCE code grant.

use std::io::Read as _;
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use poracode_forge_http::tls_config;
use serde_json::{Value, json};
use url::Url;

const MAX_BODY_BYTES: u64 = 256 * 1024;
const WRONG_ISSUER: &str = "The sign-in response did not match the expected authorization server.";

/// What a server publishes about signing in to it.
#[derive(Clone)]
pub(super) struct Discovery {
    /// The authorization server credentials are bound to.
    pub issuer: String,
    /// `None` when it publishes none, and the default paths are used.
    metadata: Option<Value>,
    pub resource: Option<String>,
    scope: Option<String>,
}

/// A registered client.
#[derive(Clone)]
pub(super) struct Client {
    pub id: String,
    pub secret: Option<String>,
    pub auth_method: Option<String>,
}

impl Client {
    pub fn from_information(information: &Value) -> Option<Self> {
        let text = |field: &str| {
            information[field]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        Some(Self {
            id: text("client_id")?,
            secret: text("client_secret"),
            auth_method: text("token_endpoint_auth_method"),
        })
    }
}

/// The tokens of a successful grant.
pub(super) struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
}

pub(super) struct GrantError {
    pub message: String,
    /// The server no longer knows the client, so it has to be registered again.
    pub client_rejected: bool,
}

impl From<String> for GrantError {
    fn from(message: String) -> Self {
        Self {
            message,
            client_rejected: false,
        }
    }
}

/// Finds the authorization server of an MCP server.
pub(super) fn discover(server: &Url) -> Result<Discovery, String> {
    let resource_metadata = protected_resource(server);
    let issuer = match resource_metadata
        .as_ref()
        .and_then(|metadata| metadata["authorization_servers"][0].as_str())
    {
        Some(url) => Url::parse(url)
            .map_err(|_| "The server names an invalid authorization server.".to_owned())?,
        None => join(server, "/")?,
    };
    let mut discovery = authorization_server(issuer)?;
    if let Some(metadata) = resource_metadata {
        let resource = metadata["resource"]
            .as_str()
            .and_then(|text| Url::parse(text).ok())
            .filter(|resource| covers(resource, server))
            .ok_or_else(|| {
                "The server's protected resource metadata names a different server.".to_owned()
            })?;
        discovery.resource = Some(resource.to_string());
        discovery.scope = strings(&metadata["scopes_supported"])
            .map(|scopes| scopes.join(" "))
            .filter(|scope| !scope.is_empty());
    }
    Ok(discovery)
}

/// The metadata of one authorization server.
pub(super) fn authorization_server(issuer: Url) -> Result<Discovery, String> {
    let origin = issuer.origin().ascii_serialization();
    let path = issuer.path().trim_end_matches('/');
    let mut candidates = vec![
        format!("{origin}/.well-known/oauth-authorization-server{path}"),
        format!("{origin}/.well-known/openid-configuration{path}"),
    ];
    if !path.is_empty() {
        candidates.push(format!("{origin}{path}/.well-known/openid-configuration"));
    }
    let mut metadata = None;
    for url in candidates {
        let Some(document) = get_metadata(&url)? else {
            continue;
        };
        if !document["issuer"]
            .as_str()
            .is_some_and(|named| same_issuer(named, issuer.as_str()))
        {
            return Err("The authorization server metadata names a different issuer.".to_owned());
        }
        metadata = Some(document);
        break;
    }
    Ok(Discovery {
        issuer: issuer.to_string(),
        metadata,
        resource: None,
        scope: None,
    })
}

pub(super) fn same_issuer(left: &str, right: &str) -> bool {
    left.trim_end_matches('/') == right.trim_end_matches('/')
}

impl Discovery {
    fn endpoint(&self, field: &str, default_path: &str) -> Result<Url, String> {
        let url = match &self.metadata {
            Some(metadata) => metadata[field]
                .as_str()
                .and_then(|url| Url::parse(url).ok())
                .ok_or_else(|| format!("The authorization server publishes no {field}."))?,
            None => {
                let issuer = Url::parse(&self.issuer)
                    .map_err(|_| "Invalid authorization server address.".to_owned())?;
                join(&issuer, default_path)?
            }
        };
        if !matches!(url.scheme(), "http" | "https") {
            return Err(format!("The {field} is not a web address."));
        }
        Ok(url)
    }

    pub fn token_endpoint(&self) -> Result<Url, String> {
        let url = self.endpoint("token_endpoint", "/token")?;
        if !is_private_channel(&url) {
            return Err("The token endpoint must use HTTPS.".to_owned());
        }
        Ok(url)
    }

    /// The `iss` a callback must carry, and whether it may be left out.
    pub fn expected_issuer(&self) -> (Option<String>, bool) {
        let metadata = self.metadata.as_ref();
        (
            metadata.and_then(|metadata| metadata["issuer"].as_str().map(str::to_owned)),
            metadata.is_some_and(|metadata| {
                metadata["authorization_response_iss_parameter_supported"] == true
            }),
        )
    }

    fn supported(&self, field: &str) -> Option<Vec<&str>> {
        strings(&self.metadata.as_ref()?[field])
    }

    /// The scope to ask for, with a refresh token where the server offers one.
    fn requested_scope(&self) -> Option<String> {
        let mut scope = self.scope.clone()?;
        if self
            .supported("scopes_supported")
            .is_some_and(|scopes| scopes.contains(&"offline_access"))
            && !scope.split(' ').any(|item| item == "offline_access")
        {
            scope.push_str(" offline_access");
        }
        Some(scope)
    }

    pub fn register(&self, redirect_uri: &str) -> Result<Value, String> {
        if self
            .metadata
            .as_ref()
            .is_some_and(|metadata| metadata["registration_endpoint"].is_null())
        {
            return Err(
                "The authorization server does not support dynamic client registration.".to_owned(),
            );
        }
        let endpoint = self.endpoint("registration_endpoint", "/register")?;
        if !is_private_channel(&endpoint) {
            return Err("The registration endpoint must use HTTPS.".to_owned());
        }
        let mut request = json!({
            "client_name": "Poracode",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        });
        if let Some(scope) = self.requested_scope() {
            request["scope"] = json!(scope);
        }
        let (status, body) = post(
            &endpoint,
            "application/json",
            None,
            request.to_string().into_bytes(),
        )?;
        let information: Value = serde_json::from_slice(&body).unwrap_or_default();
        if !(200..300).contains(&status) || Client::from_information(&information).is_none() {
            return Err(format!(
                "Client registration failed: {}",
                server_message(&information, status)
            ));
        }
        Ok(information)
    }

    pub fn authorization_url(
        &self,
        client: &Client,
        redirect_uri: &str,
        challenge: &str,
        state: &str,
    ) -> Result<String, String> {
        if self
            .supported("response_types_supported")
            .is_some_and(|types| !types.contains(&"code"))
            || self
                .supported("code_challenge_methods_supported")
                .is_some_and(|methods| !methods.contains(&"S256"))
        {
            return Err("The authorization server does not support PKCE sign-in.".to_owned());
        }
        let mut url = self.endpoint("authorization_endpoint", "/authorize")?;
        {
            let mut query = url.query_pairs_mut();
            query
                .append_pair("response_type", "code")
                .append_pair("client_id", &client.id)
                .append_pair("code_challenge", challenge)
                .append_pair("code_challenge_method", "S256")
                .append_pair("redirect_uri", redirect_uri)
                .append_pair("state", state);
            if let Some(scope) = self.requested_scope() {
                query.append_pair("scope", &scope);
                if scope.split(' ').any(|item| item == "offline_access") {
                    query.append_pair("prompt", "consent");
                }
            }
            if let Some(resource) = &self.resource {
                query.append_pair("resource", resource);
            }
        }
        Ok(url.to_string())
    }

    pub fn exchange(
        &self,
        client: &Client,
        code: &str,
        verifier: &str,
        redirect_uri: &str,
    ) -> Result<Tokens, GrantError> {
        let mut params = vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("redirect_uri", redirect_uri),
        ];
        if let Some(resource) = &self.resource {
            params.push(("resource", resource));
        }
        grant(
            &self.token_endpoint()?,
            client,
            self.supported("token_endpoint_auth_methods_supported")
                .as_deref()
                .unwrap_or_default(),
            &params,
        )
    }
}

/// Posts one grant to a token endpoint. Only a usable bearer token succeeds.
pub(super) fn grant(
    endpoint: &Url,
    client: &Client,
    supported: &[&str],
    params: &[(&str, &str)],
) -> Result<Tokens, GrantError> {
    let mut form = form_urlencoded::Serializer::new(String::new());
    form.extend_pairs(params);
    let mut authorization = None;
    match auth_method(client, supported) {
        "client_secret_basic" => {
            let pair = format!("{}:{}", client.id, client.secret.as_deref().unwrap_or(""));
            authorization = Some(format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode(pair)
            ));
        }
        method => {
            form.append_pair("client_id", &client.id);
            if method == "client_secret_post"
                && let Some(secret) = &client.secret
            {
                form.append_pair("client_secret", secret);
            }
        }
    }
    let (status, body) = post(
        endpoint,
        "application/x-www-form-urlencoded",
        authorization.as_deref(),
        form.finish().into_bytes(),
    )?;
    let payload: Value = serde_json::from_slice(&body).unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(GrantError {
            message: format!("Sign-in failed: {}", server_message(&payload, status)),
            client_rejected: matches!(
                payload["error"].as_str(),
                Some("invalid_client" | "unauthorized_client")
            ),
        });
    }
    let access_token = payload["access_token"]
        .as_str()
        .filter(|token| !token.is_empty() && !token.bytes().any(|byte| byte.is_ascii_control()))
        .ok_or_else(|| "The token response has no access token.".to_owned())?;
    if payload["token_type"]
        .as_str()
        .is_some_and(|kind| !kind.eq_ignore_ascii_case("bearer"))
    {
        return Err("The token response is not a bearer token."
            .to_owned()
            .into());
    }
    let expires_in = match &payload["expires_in"] {
        Value::Null => None,
        value => Some(
            value
                .as_u64()
                .or_else(|| value.as_str()?.parse().ok())
                .ok_or_else(|| "The token response has an invalid lifetime.".to_owned())?,
        ),
    };
    Ok(Tokens {
        access_token: access_token.to_owned(),
        refresh_token: payload["refresh_token"]
            .as_str()
            .filter(|token| !token.is_empty())
            .map(str::to_owned),
        expires_in,
        scope: payload["scope"].as_str().map(str::to_owned),
    })
}

fn auth_method<'a>(client: &'a Client, supported: &[&str]) -> &'a str {
    let offers = |method: &str| supported.is_empty() || supported.contains(&method);
    if let Some(method) = client.auth_method.as_deref()
        && matches!(
            method,
            "client_secret_basic" | "client_secret_post" | "none"
        )
        && offers(method)
    {
        return method;
    }
    if client.secret.is_none() {
        "none"
    } else if offers("client_secret_basic") {
        "client_secret_basic"
    } else {
        "client_secret_post"
    }
}

/// HTTPS, or HTTP that never leaves this machine.
pub(super) fn is_private_channel(url: &Url) -> bool {
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(domain)) => domain == "localhost",
        None => false,
    };
    (url.scheme() == "https" || (url.scheme() == "http" && loopback))
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

/// The code of a redirect that belongs to this sign-in. `None` for any other
/// request, which must not end the flow.
pub(super) fn callback_result(
    raw_url: &str,
    state: &str,
    issuer: &(Option<String>, bool),
) -> Option<Result<String, String>> {
    let url = Url::parse(raw_url).ok()?;
    let value = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    if value("state").as_deref() != Some(state) {
        return None;
    }
    // The issuer is checked first, so another server's error text is never shown.
    let (expected, required) = issuer;
    let wrong_issuer = match value("iss") {
        Some(iss) => expected.as_ref().is_some_and(|expected| *expected != iss),
        None => *required,
    };
    if wrong_issuer {
        return Some(Err(WRONG_ISSUER.to_owned()));
    }
    if let Some(error) = value("error_description").or_else(|| value("error")) {
        return Some(Err(display(&error)));
    }
    Some(
        value("code")
            .filter(|code| !code.is_empty())
            .ok_or_else(|| "Authorization code missing from callback.".to_owned()),
    )
}

/// Server text that is safe to show: one line, bounded.
fn display(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(200)
        .collect()
}

fn server_message(payload: &Value, status: u16) -> String {
    payload["error_description"]
        .as_str()
        .or_else(|| payload["error"].as_str())
        .map_or_else(|| format!("HTTP {status}"), display)
}

/// A server with no usable document here has no protected resource metadata.
/// One that cannot be reached fails at the authorization server's.
fn protected_resource(server: &Url) -> Option<Value> {
    let origin = server.origin().ascii_serialization();
    let path = server.path().trim_end_matches('/');
    let root = format!("{origin}/.well-known/oauth-protected-resource");
    let mut url = format!("{root}{path}");
    if let Some(query) = server.query() {
        url = format!("{url}?{query}");
    }
    let found = get_metadata(&url).ok().flatten();
    if found.is_some() || url == root {
        return found;
    }
    get_metadata(&root).ok().flatten()
}

/// A metadata document, or `None` where the server publishes none.
fn get_metadata(url: &str) -> Result<Option<Value>, String> {
    let response = agent()?
        .get(url)
        .config()
        .max_redirects(3)
        .build()
        .header("Accept", "application/json")
        .call()
        .map_err(|error| format!("Could not reach the authorization server: {error}"))?;
    let status = response.status().as_u16();
    if (400..500).contains(&status) || status == 502 {
        return Ok(None);
    }
    if status != 200 {
        return Err(format!("Authorization metadata returned HTTP {status}."));
    }
    let body = read_body(response)?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|_| "Authorization metadata is not valid JSON.".to_owned())
}

/// Credentials are never forwarded through a redirect.
fn post(
    url: &Url,
    content_type: &str,
    authorization: Option<&str>,
    body: Vec<u8>,
) -> Result<(u16, Vec<u8>), String> {
    let mut request = ureq::http::Request::builder()
        .method("POST")
        .uri(url.as_str())
        .header("Content-Type", content_type)
        .header("Accept", "application/json");
    if let Some(authorization) = authorization {
        request = request.header("Authorization", authorization);
    }
    let request = request.body(body).map_err(|error| error.to_string())?;
    let response = agent()?
        .run(request)
        .map_err(|error| format!("Could not reach the authorization server: {error}"))?;
    let status = response.status().as_u16();
    Ok((status, read_body(response)?))
}

/// Built once: loading the trust store is slow. It follows no redirect unless
/// a request asks.
fn agent() -> Result<&'static ureq::Agent, String> {
    static AGENT: OnceLock<Result<ureq::Agent, String>> = OnceLock::new();
    AGENT
        .get_or_init(|| {
            Ok(ureq::Agent::config_builder()
                .proxy(None)
                .max_redirects(0)
                .max_redirects_will_error(false)
                .max_idle_connections(0)
                .http_status_as_error(false)
                .tls_config(tls_config().map_err(|error| error.to_string())?)
                .timeout_global(Some(Duration::from_secs(15)))
                .build()
                .into())
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn read_body(response: ureq::http::Response<ureq::Body>) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    response
        .into_body()
        .as_reader()
        .take(MAX_BODY_BYTES + 1)
        .read_to_end(&mut body)
        .map_err(|error| error.to_string())?;
    if body.len() as u64 > MAX_BODY_BYTES {
        return Err("The authorization server's response is too large.".to_owned());
    }
    Ok(body)
}

fn join(base: &Url, path: &str) -> Result<Url, String> {
    base.join(path)
        .map_err(|_| "Invalid authorization server address.".to_owned())
}

/// Whether `resource` is `server` or a parent path of it on the same origin.
fn covers(resource: &Url, server: &Url) -> bool {
    let slashed = |url: &Url| format!("{}/", url.path().trim_end_matches('/'));
    resource.origin() == server.origin() && slashed(server).starts_with(&slashed(resource))
}

fn strings(value: &Value) -> Option<Vec<&str>> {
    Some(value.as_array()?.iter().filter_map(Value::as_str).collect())
}
