//! Request decisions shared by managed HTTP adapters.
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Debug)]
enum Segment {
    Literal(String),
    Parameter(String),
}

#[derive(Clone, Debug)]
struct Route {
    id: String,
    segments: Vec<Segment>,
    bearer: Option<Vec<String>>,
    writer: bool,
}

type RouteIndex = HashMap<(String, usize), Vec<Route>>;
/// Dropped together with its owner. A failed re-registration leaves the
/// previously validated index intact.
#[derive(Default)]
pub struct ManagedRoutes {
    routes: Option<RouteIndex>,
    procedures: HashMap<String, String>,
    generation: Option<String>,
}

fn protocol_error() -> Value {
    json!({"error":{"status":409,"code":"protocol_version_mismatch","message":"Remote protocol version mismatch: this operation requires the client's current protocol generation, and the request was not performed. Update the Poracode client and retry."}})
}

impl ManagedRoutes {
    /// Resolve a registry route and admit its bearer on the same private frame.
    /// The launcher supplies scopes once at registration, never from the request.
    pub fn dispatch(
        &mut self,
        root: &std::path::Path,
        op: &str,
        params: &Value,
        auth: &mut crate::managed_auth::ManagedAuth,
    ) -> Result<Value, String> {
        match op {
            "host.route.register" => self.register_routes(params),
            "host.route.procedure" => {
                let Some(scope) = params["procedure"]
                    .as_str()
                    .and_then(|name| self.procedures.get(name))
                else {
                    return Err("Unknown remote procedure".into());
                };
                let result = auth.dispatch(
                    root,
                    "host.auth.authenticate",
                    &json!({"accessToken":params["accessToken"],"scopes":[scope]}),
                )?;
                if result.get("error").is_none() && scope != "session:read" && !self.current(params)
                {
                    return Ok(protocol_error());
                }
                Ok(result)
            }
            "host.route.match" => {
                let security = security_admission(params)?;
                if security["allowed"] != true {
                    return Ok(json!({"route":null,"security":security}));
                }
                let mut matched = self.match_registered(params)?;
                if matched["id"] == "token-exchange" {
                    let mut limit = params["exchangeLimit"].clone();
                    if !limit.is_object() {
                        return Err("Missing token exchange budget".into());
                    }
                    limit["client"] = json!(exchange_client(&params["security"], &limit));
                    matched["rateLimited"] =
                        json!(!auth.exchanges.admit(&limit, std::time::Instant::now())?);
                }
                if let Some(scopes) = matched.get_mut("bearer") {
                    let result = match params.get("accessToken").and_then(Value::as_str) {
                        Some(token) => auth.dispatch(
                            root,
                            "host.auth.authenticate",
                            &json!({"accessToken":token,"scopes":scopes}),
                        )?,
                        None => {
                            json!({"error":{"code":"missing_access_token","message":"Missing access token.","status":401}})
                        }
                    };
                    *scopes = result;
                }
                if matched["writer"] == true
                    && matched["bearer"]["sessionId"].is_string()
                    && !self.current(params)
                {
                    matched["bearer"] = protocol_error();
                }
                Ok(json!({"route":matched,"security":security}))
            }
            "host.route.target" => {
                let mut target = parse_request_target(params)?;
                target["security"] = security_admission(params)?;
                if target["kind"] == "primary"
                    && params["method"] == "UPGRADE"
                    && params["allowPrimary"] == true
                    && target["security"]["allowed"] == true
                {
                    let raw = target["rawQuery"].take();
                    target["socket"] = auth.admit_socket(
                        root,
                        raw.as_str().unwrap_or_default(),
                        target["security"]["directLoopbackPeer"] == true,
                    )?;
                }
                Ok(target)
            }
            other => Err(format!("unsupported managed route operation: {other}")),
        }
    }

    fn current(&self, params: &Value) -> bool {
        self.generation
            .as_deref()
            .is_some_and(|expected| params["generation"].as_str() == Some(expected))
    }
    fn register_routes(&mut self, params: &Value) -> Result<Value, String> {
        let routes = params
            .get("routes")
            .and_then(Value::as_array)
            .ok_or_else(|| "route manifest is required".to_owned())?;
        let generation = params["generation"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let procedures: HashMap<String, String> = match params.get("procedures") {
            Some(value) => {
                serde_json::from_value(value.clone()).map_err(|_| "Invalid procedure manifest")?
            }
            None => HashMap::new(),
        };
        if !procedures.is_empty()
            && (generation.is_none()
                || procedures
                    .values()
                    .any(|scope| !crate::auth::ALL_SCOPES.contains(&scope.as_str())))
        {
            return Err("Invalid procedure admission policy".into());
        }
        let mut ids = std::collections::HashSet::new();
        let mut index = RouteIndex::new();
        for route in routes {
            let (Some(id), Some(method), Some(path)) = (
                route.get("id").and_then(Value::as_str),
                route.get("method").and_then(Value::as_str),
                route.get("path").and_then(Value::as_str),
            ) else {
                return Err("invalid managed route manifest entry".into());
            };
            if id.is_empty()
                || !ids.insert(id.to_owned())
                || method.is_empty()
                || !path.starts_with('/')
            {
                return Err("invalid managed route manifest entry".into());
            }
            let writer = match route.get("writer") {
                None => false,
                Some(Value::Bool(value)) => *value,
                _ => return Err("Invalid writer flag".into()),
            };
            if writer && (generation.is_none() || !route["bearer"].is_array()) {
                return Err("Missing writer admission policy".into());
            }
            let mut segments = Vec::new();
            for segment in path.split('/') {
                if segment.starts_with('{') && segment.ends_with('}') {
                    let name = &segment[1..segment.len() - 1];
                    if !valid_parameter_name(name) {
                        return Err("invalid route parameter name".into());
                    }
                    segments.push(Segment::Parameter(name.to_owned()));
                } else {
                    if segment.contains(['{', '}']) {
                        return Err("invalid route template segment".into());
                    }
                    segments.push(Segment::Literal(segment.to_owned()));
                }
            }
            index
                .entry((method.to_owned(), segments.len()))
                .or_default()
                .push(Route {
                    id: id.to_owned(),
                    writer,
                    bearer: route
                        .get("bearer")
                        .map(|v| serde_json::from_value::<Vec<String>>(v.clone()))
                        .transpose()
                        .map_err(|_| "invalid bearer scopes".to_owned())?,
                    segments,
                });
        }
        self.routes = Some(index);
        self.generation = generation;
        self.procedures = procedures;
        Ok(json!({"registered":routes.len()}))
    }

    fn match_registered(&self, params: &Value) -> Result<Value, String> {
        let method = params
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| "route method is required".to_owned())?;
        let path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "route path is required".to_owned())?;
        if !path.starts_with('/') || path.contains(['?', '#']) {
            return Err("route path must be an absolute pathname without query or fragment".into());
        }
        let parts: Vec<_> = path.split('/').collect();
        let index = self
            .routes
            .as_ref()
            .ok_or("managed route manifest is not registered")?;
        let Some(candidates) = index.get(&(method.to_owned(), parts.len())) else {
            return Ok(Value::Null);
        };
        // The registry orders literal exceptions before broader parameter routes.
        for route in candidates {
            let mut values = serde_json::Map::new();
            let same = route
                .segments
                .iter()
                .zip(&parts)
                .all(|(expected, actual)| match expected {
                    Segment::Literal(literal) => literal == actual,
                    Segment::Parameter(name) if !actual.is_empty() => {
                        values.insert(name.clone(), Value::String((*actual).to_owned()));
                        true
                    }
                    Segment::Parameter(_) => false,
                });
            if same {
                let mut result = json!({"id":route.id,"params":values});
                if route.writer {
                    result["writer"] = json!(true);
                }
                if let Some(scopes) = &route.bearer {
                    result["bearer"] = json!(scopes);
                }
                return Ok(result);
            }
        }
        Ok(Value::Null)
    }
}

fn valid_parameter_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric())
}

/// Parse only the raw HTTP or WebSocket request target. No URL normalization or
/// decoding is allowed before the environment traversal guard runs.
fn parse_request_target(params: &Value) -> Result<Value, String> {
    let target = params
        .get("target")
        .and_then(Value::as_str)
        .ok_or_else(|| "request target is required".to_owned())?;
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path == "/ws" {
        return Ok(json!({"kind":"primary","rawQuery":query}));
    }
    let prefix = "/api/environments/";
    if !path.starts_with(prefix) {
        return Ok(json!({"kind":"other"}));
    }
    let after = &path[prefix.len()..];
    let Some((id, rest)) = after.split_once('/') else {
        return Ok(json!({"kind":"other"}));
    };
    if id.is_empty() {
        return Ok(json!({"kind":"other"}));
    }
    let (first, child) = rest.split_once('/').unwrap_or((rest, ""));
    if first != "proxy" {
        if first == "." || first == ".." || contains_encoded_separator_or_dot(first) {
            return Ok(json!({"kind":"invalid","reason":"shape"}));
        }
        return Ok(json!({"kind":"other"}));
    }
    if !valid_environment_id(id) {
        return Ok(json!({"kind":"invalid","reason":"shape"}));
    }
    let raw_child_path = if child.is_empty() {
        "/".to_owned()
    } else {
        format!("/{child}")
    };
    if unsafe_child_path(&raw_child_path) {
        return Ok(json!({"kind":"invalid","reason":"traversal"}));
    }
    Ok(json!({"kind":"match","environmentId":id,"rawChildPath":raw_child_path,"rawQuery":query}))
}

fn valid_environment_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '-'))
}

fn contains_encoded_separator_or_dot(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    lower.contains("%2f") || lower.contains("%5c") || lower.contains("%2e")
}

fn unsafe_child_path(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    if !path.starts_with('/') || path.starts_with("//") {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    if lower.contains('\\') || lower.contains("%2f") || lower.contains("%5c") {
        return true;
    }
    // The wire contract recognizes controls at exactly one or two
    // encoding layers. Other encoded percent signs remain literal data.
    let bytes = lower.as_bytes();
    let control = |pair: &[u8]| {
        matches!(pair,[b'0' | b'1', x, ..] if x.is_ascii_hexdigit()) || pair.starts_with(b"7f")
    };
    for (i, &byte) in bytes.iter().enumerate() {
        if byte.is_ascii_control() {
            return true;
        }
        if byte == b'%' {
            let tail = &bytes[i + 1..];
            if control(tail) || tail.strip_prefix(b"25").is_some_and(control) {
                return true;
            }
        }
    }
    lower
        .split('/')
        .any(|segment| matches!(segment.replace("%2e", ".").as_str(), "." | ".."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn manifest() -> Value {
        json!({"routes":[
            {"id":"health","method":"GET","path":"/healthz"},
            {"id":"thread","method":"GET","path":"/api/threads/{threadId}/history"},
            {"id":"delete","method":"DELETE","path":"/api/threads/{threadId}"}
        ]})
    }

    #[test]
    fn checks_registered_generation_after_authorization() -> Result<(), String> {
        let root = tempdir().map_err(|e| e.to_string())?;
        let mut routes = ManagedRoutes::default();
        let mut auth = crate::managed_auth::ManagedAuth::default();
        let issued = auth.dispatch(root.path(), "host.auth.startupInvitation", &json!({}))?;
        let exchanged = auth.dispatch(
            root.path(),
            "host.auth.exchangePairing",
            &json!({"credential":issued["credential"]}),
        )?;
        let token = &exchanged["reply"]["accessToken"];
        assert!(token.is_string());
        routes.register_routes(&json!({"generation":"17","procedures":{"read":"session:read","write":"projects:manage"},
            "routes":[{"id":"write","writer":true,"bearer":["projects:manage"],"method":"POST","path":"/write"}]}))?;
        let mut request = json!({"path":"/write","method":"POST","security":{"host":"localhost"},"procedure":"write"});
        assert_eq!(
            routes.dispatch(root.path(), "host.route.match", &request, &mut auth)?["route"]["bearer"]
                ["error"]["status"],
            401
        );
        request["accessToken"] = token.clone();
        for generation in [
            Value::Null,
            json!("17, 17"),
            json!("16"),
            json!(17),
            json!("18"),
        ] {
            request["generation"] = generation;
            assert_eq!(
                routes.dispatch(root.path(), "host.route.match", &request, &mut auth)?["route"]["bearer"]
                    ["error"]["status"],
                409
            );
            assert_eq!(
                routes.dispatch(root.path(), "host.route.procedure", &request, &mut auth)?["error"]
                    ["status"],
                409
            );
        }
        request["procedure"] = json!("read");
        assert!(
            routes.dispatch(root.path(), "host.route.procedure", &request, &mut auth)?["sessionId"]
                .is_string()
        );
        request["generation"] = json!("17");
        assert!(routes.dispatch(root.path(),"host.route.match",&request,&mut auth)?["route"]["bearer"]["sessionId"].is_string());
        Ok(())
    }
    #[test]
    fn protected_routes_require_registered_scopes() -> Result<(), String> {
        let root = tempdir().map_err(|e| e.to_string())?;
        let mut routes = ManagedRoutes::default();
        let mut auth = crate::managed_auth::ManagedAuth::default();
        routes.register_routes(&json!({"routes":[{"id":"read","method":"GET","path":"/read","bearer":["session:read"]}]}),
        )?;
        let mut request =
            json!({"method":"GET","path":"/read","bearer":[],"security":{"host":"localhost"}});
        let mut check = |params: &Value, auth: &mut crate::managed_auth::ManagedAuth| {
            routes.dispatch(root.path(), "host.route.match", params, auth)
        };
        assert_eq!(
            check(&request, &mut auth)?["route"]["bearer"]["error"]["status"],
            401
        );
        request["accessToken"] = json!("unknown");
        assert_eq!(
            check(&request, &mut auth)?["route"]["bearer"]["error"]["code"],
            "invalid_access_token"
        );
        Ok(())
    }

    #[test]
    fn registers_and_matches_by_method_and_segment_count() -> Result<(), String> {
        let mut routes = ManagedRoutes::default();
        routes.register_routes(&manifest())?;
        let result = routes
            .match_registered(&json!({"method":"GET","path":"/api/threads/t%2F1/history"}))?;
        assert_eq!(result, json!({"id":"thread","params":{"threadId":"t%2F1"}}));
        assert_eq!(
            routes.match_registered(&json!({"method":"DELETE","path":"/api/threads/t%2F1"}))?["id"],
            "delete"
        );
        assert!(
            routes
                .match_registered(&json!({"method":"POST","path":"/api/threads/t/history"}))?
                .is_null()
        );
        assert!(
            routes
                .match_registered(&json!({"method":"GET","path":"/healthz/"}))?
                .is_null()
        );
        Ok(())
    }

    #[test]
    fn parses_primary_and_environment_upgrade_targets_without_normalizing() -> Result<(), String> {
        let parse = |target: &str| parse_request_target(&json!({"target":target}));
        assert_eq!(
            parse("/ws?ticket=t")?,
            json!({"kind":"primary","rawQuery":"ticket=t"})
        );
        assert_eq!(
            parse("/api/environments/env-1/proxy/ws?x=1")?,
            json!({"kind":"match","environmentId":"env-1","rawChildPath":"/ws","rawQuery":"x=1"})
        );
        for suffix in [
            "a/%2e%2e/b",
            "a/.%2E",
            "%250a",
            "%251f",
            "%257F",
            "%00",
            "a%2Fb",
            "a%5Cb",
            "/absolute",
        ] {
            assert_eq!(
                parse(&format!("/api/environments/env/proxy/{suffix}"))?["kind"],
                "invalid"
            );
        }
        assert_eq!(parse("/api/environments/env/proxy/%2525")?["kind"], "match");
        assert_eq!(parse("/ws/../ws")?["kind"], "other");
        assert_eq!(parse("/api/environments/%2f/proxy/ws")?["kind"], "invalid");
        Ok(())
    }

    #[test]
    fn refuses_invalid_or_duplicate_manifest_entries() -> Result<(), String> {
        let mut routes = ManagedRoutes::default();
        assert!(
            routes
                .register_routes(&json!({"routes":[
                    {"id":"x","method":"GET","path":"/x"},
                    {"id":"x","method":"POST","path":"/y"}
                ]}))
                .is_err()
        );
        assert!(
            routes
                .register_routes(&json!({"routes":[
                    {"id":"x","method":"GET","path":"/{bad-name}"}
                ]}))
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn first_registered_route_takes_precedence() -> Result<(), String> {
        let mut routes = ManagedRoutes::default();
        routes.register_routes(&json!({"routes":[
            {"id":"list","method":"GET","path":"/threads/all","bearer":["session:read"]},
            {"id":"get","method":"GET","path":"/threads/{id}"}
        ]}))?;
        let matched = routes.match_registered(&json!({"method":"GET","path":"/threads/all"}))?;
        assert_eq!(matched["id"], "list");
        assert_eq!(matched["bearer"], json!(["session:read"]));
        Ok(())
    }

    #[test]
    fn invalid_request_paths_are_refused() -> Result<(), String> {
        let mut routes = ManagedRoutes::default();
        routes.register_routes(&manifest())?;
        assert!(
            routes
                .match_registered(&json!({"method":"GET","path":"healthz"}))
                .is_err()
        );
        assert!(
            routes
                .match_registered(&json!({"method":"GET","path":"/healthz?q=1"}))
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn rejected_primary_target_does_not_consume_websocket_ticket() -> Result<(), String> {
        let root = tempdir().map_err(|e| e.to_string())?;
        let mut routes = ManagedRoutes::default();
        let mut auth = crate::managed_auth::ManagedAuth::default();
        let invitation = auth.dispatch(root.path(), "host.auth.startupInvitation", &json!({}))?;
        let exchanged = auth.dispatch(
            root.path(),
            "host.auth.exchangePairing",
            &json!({"credential": invitation["credential"], "scopes":["session:read"]}),
        )?;
        let access_token = &exchanged["reply"]["accessToken"];
        let ticket = auth.dispatch(
            root.path(),
            "host.auth.issueWebSocketTicket",
            &json!({"accessToken":access_token}),
        )?["ticket"]
            .clone();

        let allowed_policy = json!({
            "origin":"https://good.example",
            "canonicalOrigin":"https://good.example",
            "allowedOrigins":["https://good.example"],
            "host":"good.example:443",
            "hostnames":["good.example"],
            "hostnamePorts":{"good.example":[443]},
            "peer":"192.0.2.10",
            "peerPresent":true,
            "trustedProxies":[]
        });
        let denied_policies = [
            json!({"security":{
                "origin":"https://evil.example",
                "canonicalOrigin":"https://evil.example",
                "allowedOrigins":["https://good.example"],
                "host":"good.example:443",
                "hostnames":["good.example"],
                "hostnamePorts":{"good.example":[443]},
                "peer":"192.0.2.10","peerPresent":true,"trustedProxies":[]
            }}),
            json!({"security":{
                "origin":"https://good.example",
                "canonicalOrigin":"https://good.example",
                "allowedOrigins":["https://good.example"],
                "host":"evil.example:443",
                "hostnames":["good.example"],
                "hostnamePorts":{"good.example":[443]},
                "peer":"192.0.2.10","peerPresent":true,"trustedProxies":[]
            }}),
        ];
        for denied in denied_policies {
            let mut request = denied;
            request["target"] = json!(format!(
                "/ws?ticket={}",
                ticket.as_str().unwrap_or_default()
            ));
            request["method"] = json!("UPGRADE");
            request["allowPrimary"] = json!(true);
            let reply = routes.dispatch(root.path(), "host.route.target", &request, &mut auth)?;
            assert_eq!(reply["security"]["allowed"], false);
            assert!(reply.get("socket").is_none());
        }

        // Disallowing primary (reserved env header) or non-UPGRADE method also preserves the ticket.
        for (method, allow_primary) in [("UPGRADE", false), ("GET", true)] {
            let reply = routes.dispatch(
                root.path(),
                "host.route.target",
                &json!({
                    "target": format!("/ws?ticket={}", ticket.as_str().unwrap_or_default()),
                    "method": method,
                    "allowPrimary": allow_primary,
                    "security": allowed_policy,
                }),
                &mut auth,
            )?;
            assert_eq!(reply["security"]["allowed"], true);
            assert!(reply.get("socket").is_none());
        }

        let request = json!({
            "target":format!("/ws?ticket={}",ticket.as_str().unwrap_or_default()),
            "method":"UPGRADE",
            "allowPrimary":true,
            "security":allowed_policy
        });
        let reply = routes.dispatch(root.path(), "host.route.target", &request, &mut auth)?;
        assert_eq!(reply["security"]["allowed"], true);
        assert!(reply["socket"]["sessionId"].is_string());
        Ok(())
    }

    #[test]
    fn rejected_host_or_origin_does_not_burn_token_exchange_rate_limit() -> Result<(), String> {
        let root = tempdir().map_err(|e| e.to_string())?;
        let mut routes = ManagedRoutes::default();
        let mut auth = crate::managed_auth::ManagedAuth::default();
        routes.register_routes(&json!({"routes":[
            {"id":"token-exchange","method":"POST","path":"/oauth/token"}
        ]}))?;
        let exchange_limit = json!({"forwardedFor":"","windowMs":60_000,"maxAttempts":1});
        for denied_security in [
            json!({
                "origin":"https://evil.example",
                "canonicalOrigin":"https://evil.example",
                "allowedOrigins":["https://good.example"],
                "host":"good.example:443",
                "hostnames":["good.example"],
                "hostnamePorts":{"good.example":[443]},
                "peer":"192.0.2.25",
                "peerPresent":true,
                "trustedProxies":[]
            }),
            json!({
                "origin":"https://good.example",
                "canonicalOrigin":"https://good.example",
                "allowedOrigins":["https://good.example"],
                "host":"evil.example:443",
                "hostnames":["good.example"],
                "hostnamePorts":{"good.example":[443]},
                "peer":"192.0.2.25",
                "peerPresent":true,
                "trustedProxies":[]
            }),
        ] {
            let reply = routes.dispatch(
                root.path(),
                "host.route.match",
                &json!({
                    "method":"POST",
                    "path":"/oauth/token",
                    "security":denied_security,
                    "exchangeLimit":exchange_limit,
                }),
                &mut auth,
            )?;
            assert_eq!(reply["security"]["allowed"], false);
            assert!(reply["route"].is_null());
        }
        let admitted = routes.dispatch(
            root.path(),
            "host.route.match",
            &json!({
                "method":"POST",
                "path":"/oauth/token",
                "security":{
                    "origin":"https://good.example",
                    "canonicalOrigin":"https://good.example",
                    "allowedOrigins":["https://good.example"],
                    "host":"good.example:443",
                    "hostnames":["good.example"],
                    "hostnamePorts":{"good.example":[443]},
                    "peer":"192.0.2.25",
                    "peerPresent":true,
                    "trustedProxies":[]
                },
                "exchangeLimit":exchange_limit,
            }),
            &mut auth,
        )?;
        assert_eq!(admitted["security"]["allowed"], true);
        assert_eq!(admitted["route"]["rateLimited"], false);
        Ok(())
    }

    #[test]
    fn admits_file_origin_websocket_upgrades_without_granting_loopback_to_remote_peers()
    -> Result<(), String> {
        let root = tempdir().map_err(|e| e.to_string())?;
        let mut routes = ManagedRoutes::default();
        let mut auth = crate::managed_auth::ManagedAuth::default();
        let invitation = auth.dispatch(root.path(), "host.auth.startupInvitation", &json!({}))?;
        let exchanged = auth.dispatch(
            root.path(),
            "host.auth.exchangePairing",
            &json!({"credential": invitation["credential"], "scopes":["session:read"]}),
        )?;
        let access_token = &exchanged["reply"]["accessToken"];

        let issue_ticket = |auth: &mut crate::managed_auth::ManagedAuth| -> Result<String, String> {
            Ok(auth.dispatch(
                root.path(),
                "host.auth.issueWebSocketTicket",
                &json!({"accessToken": access_token}),
            )?["ticket"]
                .as_str()
                .ok_or("missing ticket")?
                .to_owned())
        };

        let loopback_ticket = issue_ticket(&mut auth)?;
        let loopback_reply = routes.dispatch(
            root.path(),
            "host.route.target",
            &json!({
                "target": format!("/ws?ticket={loopback_ticket}&desktopInternal=1"),
                "method": "UPGRADE",
                "allowPrimary": true,
                "security": {
                    "origin": "file://",
                    "canonicalOrigin": null,
                    "allowedOrigins": [],
                    "host": "127.0.0.1:4123",
                    "localPort": 4123,
                    "peer": "127.0.0.1",
                    "peerPresent": true,
                    "trustedProxies": []
                }
            }),
            &mut auth,
        )?;
        assert_eq!(loopback_reply["security"]["allowed"], true);
        assert_eq!(loopback_reply["security"]["originAllowed"], true);
        assert_eq!(loopback_reply["security"]["corsOrigin"], Value::Null);
        assert_eq!(loopback_reply["security"]["directLoopbackPeer"], true);
        assert!(loopback_reply["socket"]["sessionId"].is_string());
        assert_eq!(
            loopback_reply["socket"]["capabilities"]["desktopInternal"],
            true
        );

        let remote_ticket = issue_ticket(&mut auth)?;
        let remote_reply = routes.dispatch(
            root.path(),
            "host.route.target",
            &json!({
                "target": format!("/ws?ticket={remote_ticket}&desktopInternal=1"),
                "method": "UPGRADE",
                "allowPrimary": true,
                "security": {
                    "origin": "file://",
                    "canonicalOrigin": null,
                    "allowedOrigins": [],
                    "host": "good.example:443",
                    "hostnames": ["good.example"],
                    "hostnamePorts": {"good.example": [443]},
                    "peer": "192.0.2.10",
                    "peerPresent": true,
                    "trustedProxies": []
                }
            }),
            &mut auth,
        )?;
        assert_eq!(remote_reply["security"]["allowed"], true);
        assert_eq!(remote_reply["security"]["originAllowed"], true);
        assert_eq!(remote_reply["security"]["corsOrigin"], Value::Null);
        assert_eq!(remote_reply["security"]["directLoopbackPeer"], false);
        assert!(remote_reply["socket"]["sessionId"].is_string());
        assert_eq!(
            remote_reply["socket"]["capabilities"]["desktopInternal"],
            false
        );
        Ok(())
    }
}

/// Evaluate the listener's browser-facing host, origin and direct-peer gates.
/// Inputs are captured by the TS transport from headers/socket and server config.
fn security_admission(params: &Value) -> Result<Value, String> {
    let policy = params
        .get("security")
        .ok_or("security policy is required")?;
    let peer = policy.get("peer").and_then(Value::as_str).unwrap_or("");
    let direct_loopback = policy["peerPresent"] == true
        && loopback_peer(peer)
        && !policy
            .get("relayHop")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        && !policy
            .get("forwardingHeaders")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        && !trusted_peer(peer, policy.get("trustedProxies").and_then(Value::as_array));
    let raw = policy.get("origin").and_then(Value::as_str).unwrap_or("");
    let mut cors_origin = None;
    let origin_allowed = if raw.is_empty() {
        true
    } else if params["method"] == "UPGRADE" && raw.trim().eq_ignore_ascii_case("file://") {
        // Packaged Electron renderers loaded via `window.loadFile` omit `Origin`
        // on `fetch()` but Chromium always sends `Origin: file://` on WebSocket
        // upgrades (both co-located loopback and paired remote hosts). Keep
        // `cors_origin` unset and keep HTTP requests with `Origin: file://`
        // blocked; WebSocket upgrades still require a short-lived one-use ticket.
        true
    } else if policy
        .get("chromeExtensionOrigin")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && direct_loopback
    {
        cors_origin = Some(raw.to_owned());
        true
    } else if let Some(origin) = normalize_origin(raw) {
        let exact = policy
            .get("allowedOrigins")
            .and_then(Value::as_array)
            .is_some_and(|xs| xs.iter().filter_map(Value::as_str).any(|x| x == origin));
        let loopback = (origin.starts_with("http://") || origin.starts_with("https://"))
            && origin_host(&origin).is_some_and(is_loopback_origin_host);
        if exact || loopback {
            cors_origin = Some(origin.to_owned());
            true
        } else {
            false
        }
    } else {
        false
    };
    let host_allowed = params["method"] == "OPTIONS"
        || allowed_host(
            policy.get("host").and_then(Value::as_str).unwrap_or(""),
            policy,
        );
    Ok(
        json!({"allowed":origin_allowed && host_allowed,"originAllowed":origin_allowed,
        "hostAllowed":host_allowed,"corsOrigin":cors_origin,"directLoopbackPeer":direct_loopback}),
    )
}
pub(crate) fn normalize_origin(raw: &str) -> Option<String> {
    let raw = raw.trim().trim_end_matches('/');
    if raw.is_empty() || raw == "null" {
        return None;
    }
    let (scheme, rest) = raw.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let authority = rest.split(['/', '?', '#']).next()?.to_ascii_lowercase();
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let (host, port) = authority_host(&authority)?;
    if (scheme == "http" && port == Some(80)) || (scheme == "https" && port == Some(443)) {
        let suffix = format!(":{}", port?);
        return Some(format!(
            "{scheme}://{}",
            authority.trim_end_matches(&suffix)
        ));
    }
    if host.is_empty() {
        return None;
    }
    Some(format!("{scheme}://{authority}"))
}
pub(crate) fn is_loopback_origin_host(host: &str) -> bool {
    if matches!(host, "localhost" | "127.0.0.1" | "::1") {
        return true;
    }
    let Some(prefix) = host.strip_suffix(".localhost") else {
        return false;
    };
    !prefix.is_empty()
        && prefix.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub(crate) fn origin_host(origin: &str) -> Option<&str> {
    authority_host(origin.split_once("://")?.1).map(|x| x.0)
}
fn parse_port(port: &str) -> Option<u16> {
    if !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    port.parse().ok()
}
pub(crate) fn authority_host(authority: &str) -> Option<(&str, Option<u16>)> {
    if let Some(rest) = authority.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &rest[..end];
        host.parse::<std::net::Ipv6Addr>().ok()?;
        let suffix = &rest[end + 1..];
        let port = if suffix.is_empty() {
            None
        } else {
            Some(parse_port(suffix.strip_prefix(':')?)?)
        };
        return Some((host, port));
    }
    match authority.rsplit_once(':') {
        Some((host, p)) if !host.contains(':') => Some((host, Some(parse_port(p)?))),
        _ => Some((authority, None)),
    }
}
fn allowed_host(host: &str, policy: &Value) -> bool {
    let normalized = host.trim().to_ascii_lowercase();
    let Some((name, port)) = authority_host(&normalized) else {
        return false;
    };
    if name.is_empty() || host.contains(['/', '@', '?', '#']) {
        return false;
    }
    if name == "localhost" || name.parse::<std::net::IpAddr>().is_ok() {
        return port.is_none_or(|p| Some(u64::from(p)) == policy["localPort"].as_u64());
    }
    let listed = policy
        .get("hostnames")
        .and_then(Value::as_array)
        .is_some_and(|xs| xs.iter().filter_map(Value::as_str).any(|x| x == name));
    let ports = policy
        .get("hostnamePorts")
        .and_then(|v| v.get(name))
        .and_then(Value::as_array);
    listed
        && port.is_none_or(|port| {
            ports.is_some_and(|xs| xs.iter().any(|v| v.as_u64() == Some(u64::from(port))))
        })
}

fn loopback_peer(peer: &str) -> bool {
    peer.is_empty()
        || peer
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.to_canonical().is_loopback())
}
/// Only a verified relay or a configured proxy can supply the forwarding
/// chain. Stop at the nearest untrusted hop, ignoring client-injected prefixes.
fn exchange_client<'a>(policy: &'a Value, limit: &'a Value) -> &'a str {
    let peer = if policy["peerPresent"] == true {
        policy["peer"].as_str().unwrap_or("unknown")
    } else {
        "unknown"
    };
    let trusted = policy["trustedProxies"].as_array();
    if policy["relayHop"] != true && !trusted_peer(peer, trusted) {
        return peer;
    }
    let mut hops = limit["forwardedFor"]
        .as_str()
        .unwrap_or_default()
        .rsplit(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|hop| {
            hop.strip_prefix('[')
                .and_then(|s| s.split_once(']'))
                .map(|(ip, _)| ip)
                .filter(|s| !s.is_empty())
                .unwrap_or(hop)
        })
        .peekable();
    let nearest = hops.peek().copied().unwrap_or(peer);
    hops.find(|hop| !trusted_peer(hop, trusted))
        .unwrap_or(nearest)
}

#[test]
fn exchange_client_ignores_injected_forwarding_prefixes() {
    let mut policy =
        json!({"peer":"::ffff:127.0.0.1","peerPresent":true,"trustedProxies":["10.1.0.0/16"]});
    let chain = json!({"forwardedFor":"spoof, [2001:db8::9]:412, 10.1.1.9"});
    assert_eq!(exchange_client(&policy, &chain), "::ffff:127.0.0.1");
    policy["relayHop"] = json!(true);
    assert_eq!(exchange_client(&policy, &chain), "2001:db8::9");
    policy["relayHop"] = json!(false);
    policy["trustedProxies"] = json!(["127.0.0.1", "10.1.0.0/16"]);
    assert_eq!(exchange_client(&policy, &chain), "2001:db8::9");
    assert_eq!(
        exchange_client(&policy, &json!({"forwardedFor":"10.1.1.1, 10.1.1.2"})),
        "10.1.1.2"
    );
}

fn trusted_peer(peer: &str, entries: Option<&Vec<Value>>) -> bool {
    let Ok(ip) = peer.trim_matches(['[', ']']).parse::<std::net::IpAddr>() else {
        return false;
    };
    let ip = ip.to_canonical();
    entries
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|entry| {
            let entry = entry.trim();
            let Some((addr, pfx)) = entry.split_once('/') else {
                return entry
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|addr| addr.to_canonical() == ip);
            };
            let (Ok(base), Ok(bits)) = (addr.parse::<std::net::IpAddr>(), pfx.parse::<u32>())
            else {
                return false;
            };
            match (ip, base) {
                (std::net::IpAddr::V4(a), std::net::IpAddr::V6(b)) if bits <= 128 => {
                    bits == 0
                        || (u128::from(a.to_ipv6_mapped()) ^ u128::from(b)) >> (128 - bits) == 0
                }
                (std::net::IpAddr::V4(a), std::net::IpAddr::V4(b)) if bits <= 32 => {
                    let m = if bits == 0 {
                        0
                    } else {
                        u32::MAX << (32 - bits)
                    };
                    u32::from(a) & m == u32::from(b) & m
                }
                (std::net::IpAddr::V6(a), std::net::IpAddr::V6(b)) if bits <= 128 => {
                    let m = if bits == 0 {
                        0
                    } else {
                        u128::MAX << (128 - bits)
                    };
                    u128::from(a) & m == u128::from(b) & m
                }
                _ => false,
            }
        })
}

#[cfg(test)]
mod security_tests {
    use super::*;
    #[test]
    fn rejects_untrusted_origin_and_host() -> Result<(), String> {
        let decision = security_admission(
            &json!({"security":{"origin":"https://evil.example","canonicalOrigin":"https://evil.example","host":"evil.example","allowedOrigins":["https://good.example"],"hostnames":["good.example"],"hostnamePorts":{"good.example":[443]},"peer":"192.0.2.4"}}),
        )?;
        assert_eq!(decision["allowed"], false);
        assert_eq!(decision["originAllowed"], false);
        assert_eq!(decision["hostAllowed"], false);
        Ok(())
    }
    #[test]
    fn direct_loopback_requires_unmarked_unforwarded_socket() -> Result<(), String> {
        let base = json!({"origin":"chrome-extension://abc","host":"127.0.0.1:4123","localPort":4123,"peer":"127.0.0.1","peerPresent":true,"chromeExtensionOrigin":true});
        let mut policy = json!({"security":base});
        assert_eq!(security_admission(&policy)?["directLoopbackPeer"], true);
        policy["security"]["forwardingHeaders"] = json!(true);
        let decision = security_admission(&policy)?;
        assert_eq!(decision["directLoopbackPeer"], false);
        assert_eq!(decision["originAllowed"], false);
        Ok(())
    }
    #[test]
    fn mapped_proxies_and_non_web_origins_cannot_claim_loopback() -> Result<(), String> {
        let mut request = json!({"security":{"origin":"chrome-extension://abc","host":"localhost","peerPresent":true,"peer":"::ffff:127.0.0.1","trustedProxies":["127.0.0.0/8"],"chromeExtensionOrigin":true}});
        assert_eq!(security_admission(&request)?["allowed"], false);
        request["security"]["trustedProxies"] = json!([]);
        request["security"]["peerPresent"] = json!(false);
        assert_eq!(security_admission(&request)?["allowed"], false);
        for (origin, allowed) in [
            ("ftp://localhost", false),
            ("http://localhost.example", false),
            ("http://evil\\.localhost", false),
            ("http://..localhost", false),
            ("http://.localhost", false),
            ("http://app.localhost:123", true),
            ("http://[::1]", true),
        ] {
            request["security"]["origin"] = json!(origin);
            request["security"]["canonicalOrigin"] = json!(origin);
            assert_eq!(security_admission(&request)?["allowed"], allowed);
        }
        Ok(())
    }
    #[test]
    fn host_port_and_cidr_are_checked() -> Result<(), String> {
        let policy = json!({"security":{"origin":"https://good.example","canonicalOrigin":"https://good.example","host":"good.example:8443","allowedOrigins":["https://good.example"],"hostnames":["good.example"],"hostnamePorts":{"good.example":[8443]},"peer":"10.2.3.4","trustedProxies":["10.0.0.0/8"]}});
        let decision = security_admission(&policy)?;
        assert_eq!(decision["allowed"], true);
        assert_eq!(decision["directLoopbackPeer"], false);
        Ok(())
    }
    #[test]
    fn allows_file_origin_only_on_websocket_upgrade_without_cors() -> Result<(), String> {
        let loopback_security = json!({
            "origin": "file://",
            "canonicalOrigin": null,
            "allowedOrigins": [],
            "host": "127.0.0.1:4123",
            "localPort": 4123,
            "peer": "127.0.0.1",
            "peerPresent": true,
            "trustedProxies": []
        });
        for origin in ["file://", " FILE:// "] {
            let mut security = loopback_security.clone();
            security["origin"] = json!(origin);
            let upgrade =
                security_admission(&json!({ "method": "UPGRADE", "security": security }))?;
            assert_eq!(upgrade["allowed"], true);
            assert_eq!(upgrade["originAllowed"], true);
            assert_eq!(upgrade["corsOrigin"], Value::Null);
            assert_eq!(upgrade["directLoopbackPeer"], true);
        }

        let mut remote_security = loopback_security.clone();
        remote_security["host"] = json!("good.example:443");
        remote_security["hostnames"] = json!(["good.example"]);
        remote_security["hostnamePorts"] = json!({"good.example": [443]});
        remote_security["peer"] = json!("192.0.2.10");
        let remote_upgrade =
            security_admission(&json!({ "method": "UPGRADE", "security": remote_security }))?;
        assert_eq!(remote_upgrade["allowed"], true);
        assert_eq!(remote_upgrade["originAllowed"], true);
        assert_eq!(remote_upgrade["corsOrigin"], Value::Null);
        assert_eq!(remote_upgrade["directLoopbackPeer"], false);

        for method in ["GET", "POST", "OPTIONS"] {
            let http =
                security_admission(&json!({ "method": method, "security": loopback_security }))?;
            assert_eq!(http["allowed"], false);
            assert_eq!(http["originAllowed"], false);
            assert_eq!(http["corsOrigin"], Value::Null);
        }

        for rejected_origin in ["null", "file:///etc/passwd", "file://localhost"] {
            let mut security = loopback_security.clone();
            security["origin"] = json!(rejected_origin);
            let decision =
                security_admission(&json!({ "method": "UPGRADE", "security": security }))?;
            assert_eq!(decision["allowed"], false);
            assert_eq!(decision["originAllowed"], false);
        }
        Ok(())
    }
}
