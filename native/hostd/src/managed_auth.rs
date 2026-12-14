//! Authentication operations owned by the managed host process.
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::auth::{AuthError, AuthStore, PAIRING_TTL_MS, PairingOptions, WS_TICKET_TTL_MS};
mod image;
mod playback;

/// Exactly one authority per managed owner, opened only for remote service.
#[derive(Default)]
pub struct ManagedAuth {
    store: Option<AuthStore>,
    pub(crate) exchanges: ExchangeLimits,
    image_tickets: image::ImageTicketStore,
    playback: playback::Playback,
}

impl ManagedAuth {
    fn store_for(&mut self, root: &Path) -> Result<&AuthStore, String> {
        let path = root.join("remote-access-auth.json");
        if self.store.is_none() {
            self.store = Some(AuthStore::open_managed(&path)?);
        }
        let store = self.store.as_ref().ok_or("Missing managed auth store")?;
        if store.path() != path {
            return Err("managed auth host cannot switch profile roots".into());
        }
        Ok(store)
    }

    pub(crate) fn admit_socket(
        &mut self,
        root: &Path,
        raw: &str,
        direct_peer: bool,
    ) -> Result<Value, String> {
        let mut query = serde_json::Map::new();
        // Match URLSearchParams.get, including the first value of repeated
        // fields, plus as a space, and percent-encoded field names.
        let raw = raw.split('#').next().unwrap_or_default();
        for (name, value) in form_urlencoded::parse(raw.as_bytes()) {
            query
                .entry(name.into_owned())
                .or_insert_with(|| Value::String(value.into_owned()));
        }
        let ticket = query
            .get("ticket")
            .and_then(Value::as_str)
            .unwrap_or_default();
        Ok(match self.store_for(root)?.consume_ws_ticket(ticket) {
            Ok(session_id) => {
                json!({"sessionId":session_id,"capabilities":socket_capabilities(&json!({"query":query,"directPeer":direct_peer}))})
            }
            Err(error) => {
                json!({"error":{"code":error.code,"message":error.message,"status":error.status}})
            }
        })
    }

    /// Dispatch `host.auth.*`. Domain failures use the HTTP error envelope;
    /// an outer `Err` is reserved for unknown operations or malformed IPC.
    pub fn dispatch(&mut self, root: &Path, op: &str, params: &Value) -> Result<Value, String> {
        if op == "host.auth.playback" {
            self.store_for(root)?;
            return self
                .playback
                .dispatch(self.store.as_ref().ok_or("Missing auth store")?, params);
        }
        if matches!(op, "host.auth.issueImage" | "host.auth.consumeImage") {
            return self.dispatch_image(root, op, params);
        }
        let store = self.store_for(root)?;
        let result: Result<Value, AuthError> = match op {
            "host.auth.startupInvitation" => {
                let scopes: Vec<_> = crate::auth::OPERATOR_SCOPES
                    .into_iter()
                    .map(String::from)
                    .collect();
                mint_invitation(
                    store,
                    PairingOptions {
                        scopes,
                        label: Some("Startup pairing".to_owned()),
                        ttl_ms: PAIRING_TTL_MS,
                        ephemeral: false,
                        session_ttl_ms: None,
                    },
                )
            }
            "host.auth.mintInvitation" => {
                let options = PairingOptions {
                    scopes: optional_strings(params, "scopes")?
                        .ok_or("missing invitation scopes")?,
                    label: optional_string(params, "label")?,
                    ttl_ms: optional_u64(params, "ttlMs")?.unwrap_or(PAIRING_TTL_MS),
                    ephemeral: optional_bool(params, "ephemeral")?.unwrap_or(false),
                    session_ttl_ms: optional_u64(params, "sessionTtlMs")?,
                };
                mint_invitation(store, options)
            }
            "host.auth.registerInvitation" => {
                let expires =
                    optional_u64(params, "expiresAtMs")?.ok_or("missing invitation expiry")?;
                let options = PairingOptions {
                    scopes: optional_strings(params, "scopes")?
                        .ok_or("missing invitation scopes")?,
                    label: optional_string(params, "label")?,
                    ttl_ms: PAIRING_TTL_MS,
                    ephemeral: optional_bool(params, "ephemeral")?.unwrap_or(false),
                    session_ttl_ms: optional_u64(params, "sessionTtlMs")?,
                };
                store
                    .register_invitation(
                        required_string(params, "id")?,
                        required_string(params, "tokenHash")?,
                        expires,
                        options,
                    )
                    .map(|()| json!({"ok":true}))
            }
            "host.auth.forgetInvitation" => {
                store.forget_invitation(&required_string(params, "id")?);
                Ok(json!({"ok": true}))
            }
            "host.auth.exchangePairing" => {
                let credential = required_string(params, "credential")?;
                let scopes = optional_strings(params, "scopes")?;
                let client = params.get("client").cloned();
                store.exchange_pairing_with_ttl(
                    &credential,
                    scopes.as_deref(),
                    client,
                    optional_u64(params, "ttlMs")?,
                )
            }
            "host.auth.refresh" => store.refresh(&required_string(params, "refreshToken")?),
            "host.auth.authenticate" => {
                let token = required_string(params, "accessToken")?;
                let scopes = optional_strings(params, "scopes")?.unwrap_or_default();
                validate_scope_values(&scopes)?;
                let scope_refs: Vec<&str> = scopes.iter().map(String::as_str).collect();
                let session = store.authenticate(&token, &scope_refs);
                session.map(|s| json!({"sessionId": s.session_id, "scopes": s.scopes}))
            }
            "host.auth.listSessions" => Ok(json!(store.list_sessions(|_| false))),
            "host.auth.projection" => Ok(json!(store.projection())),
            "host.auth.authenticateSession" => {
                let id = required_string(params, "sessionId")?;
                let scopes = optional_strings(params, "scopes")?.unwrap_or_default();
                validate_scope_values(&scopes)?;
                let scope_refs: Vec<&str> = scopes.iter().map(String::as_str).collect();
                store
                    .authenticate_session(&id, &scope_refs)
                    .map(|s| json!({"sessionId": s.session_id, "scopes": s.scopes}))
            }
            "host.auth.revokeSession" => store
                .revoke_session(&required_string(params, "sessionId")?)
                .map(|revoked| json!({"revoked": revoked})),
            "host.auth.markConnected" => store
                .mark_session_connected(&required_string(params, "sessionId")?)
                .map(|_| json!({"ok": true})),
            "host.auth.issueWebSocketTicket" => store
                .issue_ws_ticket_with_ttl(
                    &required_string(params, "accessToken")?,
                    optional_u64(params, "ttlMs")?.unwrap_or(WS_TICKET_TTL_MS),
                )
                .map(|(ticket, expires_at)| json!({"ticket": ticket, "expiresAt": expires_at})),
            "host.auth.issueEnvironmentWebSocketTicket" => {
                let scopes = optional_strings(params, "scopes")?.unwrap_or_default();
                validate_scope_values(&scopes)?;
                store
                    .issue_environment_ws_ticket(
                        &required_string(params, "accessToken")?,
                        &required_string(params, "environmentId")?,
                        &scopes,
                        optional_u64(params, "ttlMs")?.unwrap_or(WS_TICKET_TTL_MS),
                    )
                    .map(|(ticket, expires_at)| json!({"ticket": ticket, "expiresAt": expires_at}))
            }
            "host.auth.consumeEnvironmentWebSocketTicket" => store
                .consume_environment_ws_ticket(
                    &required_string(params, "ticket")?,
                    &required_string(params, "environmentId")?,
                )
                .map(|session| json!({"sessionId": session.session_id, "scopes": session.scopes})),
            _ => return Err(format!("unknown managed auth operation: {op}")),
        };
        let reply = match result {
            Ok(value) => value,
            Err(error) => auth_error_envelope(error),
        };
        let sessions = match op {
            "host.auth.exchangePairing"
            | "host.auth.refresh"
            | "host.auth.revokeSession"
            | "host.auth.markConnected" => Some(store.projection()),
            _ => None,
        };
        if op == "host.auth.revokeSession" && reply["revoked"] == true {
            let id = required_string(params, "sessionId")?;
            self.image_tickets.revoke_session(&id);
            self.playback.revoke_session(&id);
        }
        // Even a rejected refresh or failed durable revocation can change
        // authorization. Publish the index at this operation's serial position.
        match sessions {
            Some(sessions) => Ok(json!({"reply":reply,"sessions":sessions})),
            None => Ok(reply),
        }
    }

    fn dispatch_image(&mut self, root: &Path, op: &str, params: &Value) -> Result<Value, String> {
        self.store_for(root)?;
        let store = self.store.as_ref().ok_or("Missing managed auth store")?;
        let now = crate::auth::now_ms();
        match op {
            "host.auth.issueImage" => {
                let session_id = required_string(params, "sessionId")?;
                let path = required_string(params, "path")?;
                if path.is_empty() || path.encode_utf16().count() > 4096 {
                    return Err("Invalid image path length".into());
                }
                match store.authenticate_session(&session_id, &["session:read"]) {
                    Ok(session) => self.image_tickets.issue(path, session.session_id, now),
                    Err(error) => Ok(auth_error_envelope(error)),
                }
            }
            "host.auth.consumeImage" => {
                let ticket = required_string(params, "ticket")?;
                let path = params["path"].as_str().unwrap_or_default();
                let session = self.image_tickets.consume(&ticket, path, now);
                if session
                    .is_some_and(|id| store.authenticate_session(&id, &["session:read"]).is_ok())
                {
                    Ok(json!({"ok":true}))
                } else {
                    Ok(
                        json!({"error":{"code":"invalid_image_ticket","message":"The image link has expired; reload the conversation.","status":401}}),
                    )
                }
            }
            _ => Err("Unknown image operation".into()),
        }
    }
}

fn auth_error_envelope(error: AuthError) -> Value {
    let mut envelope = json!({"code":error.code,"message":error.message,"status":error.status});
    if let Some(details) = error.details {
        envelope["details"] = details;
    }
    json!({"error":envelope})
}

fn mint_invitation(store: &AuthStore, options: PairingOptions) -> Result<Value, AuthError> {
    let scopes = options.scopes.clone();
    let label = options.label.clone();
    store
        .mint_pairing_with_options(options, true)
        .map(|(credential, expires_at, id)| {
            let mut response = json!({
                "id":id,
                "credential":credential,
                "expiresAt":expires_at,
                "scopes":scopes,
            });
            if let Some(label) = label {
                response["label"] = json!(label);
            }
            response
        })
}

fn required_string(params: &Value, key: &str) -> Result<String, String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| format!("host.auth parameter {key} must be a string"))
}

fn optional_string(params: &Value, key: &str) -> Result<Option<String>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        _ => Err(format!("host.auth parameter {key} must be a string")),
    }
}
fn optional_bool(params: &Value, key: &str) -> Result<Option<bool>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        _ => Err(format!("host.auth parameter {key} must be a boolean")),
    }
}
fn optional_u64(params: &Value, key: &str) -> Result<Option<u64>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(value)) => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| format!("host.auth parameter {key} must be a nonnegative integer")),
        _ => Err(format!(
            "host.auth parameter {key} must be a nonnegative integer"
        )),
    }
}
fn optional_strings(params: &Value, key: &str) -> Result<Option<Vec<String>>, String> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(values)) => values
            .iter()
            .enumerate()
            .map(|(index, value)| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| format!("host.auth parameter {key}[{index}] must be a string"))
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Some),
        _ => Err(format!(
            "host.auth parameter {key} must be an array of strings"
        )),
    }
}
fn validate_scope_values(scopes: &[String]) -> Result<(), String> {
    if scopes
        .iter()
        .any(|scope| !crate::auth::ALL_SCOPES.contains(&scope.as_str()))
        || scopes
            .iter()
            .enumerate()
            .any(|(i, scope)| scopes[..i].contains(scope))
    {
        return Err("host.auth scopes contain an unknown scope".to_owned());
    }
    Ok(())
}

/// Interpret connection declarations only after consuming a valid ticket.
/// The direct peer bit comes from the listener, never a query parameter.
fn socket_capabilities(params: &Value) -> Value {
    let query = &params["query"];
    let get = |key: &str| query.get(key).and_then(Value::as_str);
    let cursor = |key: &str| -> Option<u64> {
        let raw = get(key)?.trim();
        if raw.is_empty() {
            return Some(0);
        }
        let number = raw.parse::<f64>().ok()?;
        (number.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&number))
            .then_some(number as u64)
    };
    let desktop = params["directPeer"] == true && get("desktopInternal") == Some("1");
    let epoch=(get("eventEpoch")==Some("v1")).then(||json!({
        "lastSeenEpoch":get("lastSeenEpoch").filter(|v|!v.is_empty()&&v.encode_utf16().count()<=128)
    }));
    let interests = get("threadItemInterests")
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .filter(|items| items.len() <= 200 && items.iter().all(|s| !s.is_empty()));
    let relay = get("crossHostReadRelay")
        .and_then(|s| s.strip_prefix("v1."))
        .filter(|s| {
            s.len() == 36
                && uuid::Uuid::parse_str(s).is_ok_and(|id| {
                    id.get_version_num() == 4 && id.get_variant() == uuid::Variant::RFC4122
                })
        });
    json!({
        "lastSeenSeq":cursor("lastSeenSeq"),
        "initialItemInterests":interests,
        "noticesCapable":get("notices")==Some("v1"),
        "boundedCatalogChanges":get("catalogChanges")==Some("bounded-v1"),
        "relayNonce":relay,
        "epochResume":epoch,
        "desktopInternal":desktop,
        "lastDesktopSeq":if desktop {cursor("lastDesktopSeq")} else {None}
    })
}

#[cfg(test)]
mod socket_tests {
    use super::*;
    #[test]
    fn socket_capabilities_require_direct_peer_and_exact_declarations() {
        let mut input = json!({"directPeer":false,"query":{
            "desktopInternal":"1","lastDesktopSeq":"12","lastSeenSeq":"16",
            "threadItemInterests":"[\"t\"]","eventEpoch":"v1","lastSeenEpoch":"old",
            "notices":"v1","catalogChanges":"bounded-v1",
            "crossHostReadRelay":"v1.00000000-0000-4000-8000-000000000001"
        }});
        let remote = socket_capabilities(&input);
        assert_eq!(remote["desktopInternal"], false);
        assert!(remote["lastDesktopSeq"].is_null());
        assert_eq!(remote["lastSeenSeq"], 16);
        assert_eq!(remote["initialItemInterests"], json!(["t"]));
        assert_eq!(remote["epochResume"]["lastSeenEpoch"], "old");
        assert_eq!(remote["noticesCapable"], true);
        assert_eq!(remote["boundedCatalogChanges"], true);
        assert_eq!(remote["relayNonce"], "00000000-0000-4000-8000-000000000001");
        input["directPeer"] = json!(true);
        assert_eq!(socket_capabilities(&input)["lastDesktopSeq"], 12);
        input["query"] = json!({"notices":"V1","eventEpoch":"v1","lastSeenEpoch":"🍎".repeat(65),
          "threadItemInterests":json!(vec!["t";201]).to_string(),
          "lastSeenSeq":"9007199254740992","crossHostReadRelay":"v1.not-a-uuid"});
        let invalid = socket_capabilities(&input);
        assert_eq!(invalid["noticesCapable"], false);
        assert_eq!(invalid["boundedCatalogChanges"], false);
        assert!(invalid["epochResume"]["lastSeenEpoch"].is_null());
        for key in ["lastSeenSeq", "initialItemInterests", "relayNonce"] {
            assert!(invalid[key].is_null());
        }
    }
}

/// Keep the budget across listener replacements, expiring only elapsed
/// windows instead of scanning every client on every exchange.
#[derive(Default)]
pub(crate) struct ExchangeLimits {
    attempts: HashMap<String, u64>,
    deadlines: BinaryHeap<Reverse<(Instant, String)>>,
}

impl ExchangeLimits {
    pub(crate) fn admit(&mut self, config: &Value, now: Instant) -> Result<bool, String> {
        let key = config["client"]
            .as_str()
            .ok_or("Missing token exchange client")?;
        let max = config["maxAttempts"]
            .as_u64()
            .ok_or("Invalid token exchange budget")?;
        let duration = config["windowMs"]
            .as_u64()
            .ok_or("Invalid token exchange window")?;
        while self
            .deadlines
            .peek()
            .is_some_and(|Reverse((expiry, _))| *expiry <= now)
        {
            if let Some(Reverse((_, client))) = self.deadlines.pop() {
                self.attempts.remove(&client);
            }
        }
        if max == 0 {
            return Ok(false);
        }
        if let Some(count) = self.attempts.get_mut(key) {
            if *count >= max {
                return Ok(false);
            }
            *count += 1;
        } else {
            let deadline = now
                .checked_add(Duration::from_millis(duration))
                .ok_or("Token exchange window out of range")?;
            self.attempts.insert(key.into(), 1);
            self.deadlines.push(Reverse((deadline, key.into())));
        }
        Ok(true)
    }
}

#[cfg(test)]
mod exchange_tests {
    use super::*;
    #[test]
    fn limits_are_client_specific_and_denials_do_not_extend_the_window() -> Result<(), String> {
        let now = Instant::now();
        let mut limits = ExchangeLimits::default();
        let config = |client: &str| json!({"client":client,"windowMs":1000,"maxAttempts":1});
        assert!(limits.admit(&config("a"), now)?);
        assert!(!limits.admit(&config("a"), now + Duration::from_millis(999))?);
        assert!(limits.admit(&config("b"), now + Duration::from_millis(999))?);
        assert!(limits.admit(&config("a"), now + Duration::from_secs(1))?);
        assert!(!limits.admit(&config("b"), now + Duration::from_secs(1))?);
        Ok(())
    }
}

#[cfg(test)]
mod invitation_tests {
    use super::*;
    use crate::auth::{iso, now_ms};
    use serde_json::json;

    #[test]
    fn mint_invitation_preserves_options_and_transiently_exchanges() -> Result<(), String> {
        let root = tempfile::tempdir().map_err(|error| error.to_string())?;
        let mut auth = ManagedAuth::default();
        let before = now_ms();
        let label = "Preview 🔒";
        let issued = auth.dispatch(
            root.path(),
            "host.auth.mintInvitation",
            &json!({
                "scopes":["session:read"],
                "label":label,
                "ttlMs":60_000,
                "ephemeral":true,
                "sessionTtlMs":15_000
            }),
        )?;
        let after = now_ms();
        assert!(issued["id"].as_str().is_some_and(|value| !value.is_empty()));
        assert!(
            issued["credential"]
                .as_str()
                .is_some_and(|value| value.starts_with("lc_pair_"))
        );
        assert_eq!(issued["scopes"], json!(["session:read"]));
        assert_eq!(issued["label"], label);
        let expiry = issued["expiresAt"]
            .as_str()
            .ok_or("missing invitation expiry")?;
        assert!((iso(before + 60_000)..=iso(after + 60_000)).contains(&expiry.to_owned()));

        let credential = issued["credential"].as_str().ok_or("missing credential")?;
        let file = root.path().join("remote-access-auth.json");
        assert!(!file.try_exists().map_err(|error| error.to_string())?);
        let exchanged = auth.dispatch(
            root.path(),
            "host.auth.exchangePairing",
            &json!({"credential":credential}),
        )?;
        assert_eq!(exchanged["reply"]["scopes"], json!(["session:read"]));
        let session = exchanged["sessions"]
            .as_array()
            .and_then(|sessions| sessions.first())
            .ok_or("missing projected session")?;
        assert_eq!(session["ephemeral"], true);
        assert!(!file.try_exists().map_err(|error| error.to_string())?);
        let issued_ms = session["issuedAtMs"].as_u64().ok_or("missing issue time")?;
        assert_eq!(session["expiresAtMs"].as_u64(), Some(issued_ms + 15_000));
        Ok(())
    }

    #[test]
    fn mint_invitation_uses_defaults_omits_absent_label_and_envelopes_invalid_options()
    -> Result<(), String> {
        let root = tempfile::tempdir().map_err(|error| error.to_string())?;
        let mut auth = ManagedAuth::default();
        let before = now_ms();
        let issued = auth.dispatch(
            root.path(),
            "host.auth.mintInvitation",
            &json!({"scopes":["session:read"]}),
        )?;
        let after = now_ms();
        assert!(issued.get("label").is_none());
        let expiry = issued["expiresAt"]
            .as_str()
            .ok_or("missing invitation expiry")?;
        assert!(
            (iso(before + PAIRING_TTL_MS)..=iso(after + PAIRING_TTL_MS))
                .contains(&expiry.to_owned())
        );
        let credential = issued["credential"].as_str().ok_or("missing credential")?;
        let exchanged = auth.dispatch(
            root.path(),
            "host.auth.exchangePairing",
            &json!({"credential":credential}),
        )?;
        assert_eq!(exchanged["reply"]["scopes"], json!(["session:read"]));
        let session = exchanged["sessions"]
            .as_array()
            .and_then(|sessions| sessions.first())
            .ok_or("missing projected session")?;
        assert_eq!(session["ephemeral"], false);

        for options in [
            json!({"scopes":["unknown:scope"]}),
            json!({"scopes":["session:read","session:read"]}),
            json!({"scopes":["session:read"],"ttlMs":0}),
            json!({"scopes":["session:read"],"sessionTtlMs":0}),
            json!({"scopes":["session:read"],"label":"  "}),
        ] {
            let result = auth.dispatch(root.path(), "host.auth.mintInvitation", &options)?;
            assert_eq!(result["error"]["status"], 400);
        }
        Ok(())
    }

    #[test]
    fn admit_socket_single_use_and_session_revocation_clears_tickets_and_grants()
    -> Result<(), String> {
        let root = tempfile::tempdir().map_err(|error| error.to_string())?;
        let mut auth = ManagedAuth::default();
        let issued = auth.dispatch(root.path(), "host.auth.startupInvitation", &json!({}))?;
        let exchanged = auth.dispatch(
            root.path(),
            "host.auth.exchangePairing",
            &json!({"credential": issued["credential"], "scopes": ["session:read"]}),
        )?;
        let access_token = exchanged["reply"]["accessToken"]
            .as_str()
            .ok_or("missing accessToken")?
            .to_owned();
        let session_id = exchanged["reply"]["sessionId"]
            .as_str()
            .ok_or("missing sessionId")?
            .to_owned();

        // WS ticket is single-use via admit_socket.
        let ws_one = auth.dispatch(
            root.path(),
            "host.auth.issueWebSocketTicket",
            &json!({"accessToken": access_token}),
        )?;
        let ticket_one = ws_one["ticket"]
            .as_str()
            .ok_or("missing ticket")?
            .to_owned();
        let admitted = auth.admit_socket(root.path(), &format!("ticket={ticket_one}"), false)?;
        assert_eq!(admitted["sessionId"], session_id);
        let replayed = auth.admit_socket(root.path(), &format!("ticket={ticket_one}"), false)?;
        assert_eq!(replayed["error"]["code"], "invalid_websocket_ticket");

        // Second WS ticket, image ticket, and playback grant are all invalidated on revokeSession.
        let ws_two = auth.dispatch(
            root.path(),
            "host.auth.issueWebSocketTicket",
            &json!({"accessToken": access_token}),
        )?;
        let ticket_two = ws_two["ticket"]
            .as_str()
            .ok_or("missing ticket")?
            .to_owned();
        let img = auth.dispatch(
            root.path(),
            "host.auth.issueImage",
            &json!({"sessionId": session_id, "path": "/tmp/a.png"}),
        )?;
        let img_ticket = img["ticket"]
            .as_str()
            .ok_or("missing image ticket")?
            .to_owned();
        let store_id = uuid::Uuid::new_v4().to_string();
        let media = auth.dispatch(
            root.path(),
            "host.auth.playback",
            &json!({
                "storeId": store_id,
                "action": "issue",
                "sessionId": session_id,
                "authorityExpiresAtMs": now_ms() + 120_000,
            }),
        )?;
        let media_ticket = media["ticket"]
            .as_str()
            .ok_or("missing media ticket")?
            .to_owned();

        let revoked = auth.dispatch(
            root.path(),
            "host.auth.revokeSession",
            &json!({"sessionId": session_id}),
        )?;
        assert_eq!(revoked["reply"]["revoked"], true);

        assert_eq!(
            auth.admit_socket(root.path(), &format!("ticket={ticket_two}"), false)?["error"]["code"],
            "invalid_websocket_ticket"
        );
        assert_eq!(
            auth.dispatch(
                root.path(),
                "host.auth.consumeImage",
                &json!({"ticket": img_ticket, "path": "/tmp/a.png"}),
            )?["error"]["code"],
            "invalid_image_ticket"
        );
        assert_eq!(
            auth.dispatch(
                root.path(),
                "host.auth.playback",
                &json!({"storeId": store_id, "action": "read", "ticket": media_ticket}),
            )?["error"]["code"],
            "invalid_media_ticket"
        );
        Ok(())
    }
}
