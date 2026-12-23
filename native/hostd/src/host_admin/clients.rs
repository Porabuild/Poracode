//! Remote client sessions and pairing grants.

use super::*;

impl HostAdminService {
    pub(super) fn handle_clients_list(&self) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let clients = auth.list_sessions(|_| false);
        Ok(json!({ "clients": clients }))
    }

    pub(super) fn handle_clients_revoke(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let session_id = req_nonempty_str(command, "sessionId", 200)?;
        let revoked = auth.revoke_session(session_id).map_err(format_auth_error)?;
        if !revoked {
            return Err("Client session not found. Run clients list.".to_owned());
        }
        Ok(json!({ "revoked": session_id }))
    }

    pub(super) fn handle_pairings_list(&self) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let pairings = read_pairings_from_auth_file(auth.path())?;
        Ok(json!({ "pairings": pairings }))
    }

    pub(super) fn handle_pairings_create(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let preset = opt_str(command, "preset");
        let explicit_scopes = command.get("scopes").and_then(Value::as_array);
        if preset.is_some() && explicit_scopes.is_some() {
            return Err("Choose a preset or explicit scopes.".to_owned());
        }
        let scopes: Vec<String> = if let Some(arr) = explicit_scopes {
            if arr.is_empty() {
                return Err("Scopes must not be empty.".to_owned());
            }
            let mut out = Vec::with_capacity(arr.len());
            let mut seen = HashSet::new();
            for item in arr {
                let s = item
                    .as_str()
                    .ok_or_else(|| "Invalid scope value.".to_owned())?;
                if !ALL_SCOPES.contains(&s) {
                    return Err(format!("Unsupported remote access scope '{s}'."));
                }
                if !seen.insert(s.to_owned()) {
                    return Err("Scopes must be unique.".to_owned());
                }
                out.push(s.to_owned());
            }
            out
        } else if preset == Some("viewer") {
            VIEWER_SCOPES.iter().map(|s| (*s).to_owned()).collect()
        } else {
            OPERATOR_SCOPES.iter().map(|s| (*s).to_owned()).collect()
        };

        let label = command
            .get("label")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_owned());
        let ttl_ms = command
            .get("ttlMs")
            .and_then(Value::as_u64)
            .unwrap_or(HOST_ADMIN_PAIRING_DEFAULT_TTL_MS);
        if !(1_000..=HOST_ADMIN_PAIRING_MAX_TTL_MS).contains(&ttl_ms) {
            return Err("Pairing ttlMs is out of range.".to_owned());
        }

        let advertised = lock_mutex(&self.runtime_endpoint).clone().ok_or_else(|| {
            "This server has no reachable address yet. No pairing was created.".to_owned()
        })?;
        let local = lock_mutex(&self.local_endpoint)
            .clone()
            .unwrap_or_else(|| loopback_endpoint(&advertised));

        let options = PairingOptions {
            scopes: scopes.clone(),
            label: label.clone(),
            ttl_ms,
            ephemeral: false,
            session_ttl_ms: None,
        };
        let (credential, expires_at, id) = auth
            .mint_pairing_with_options(options, false)
            .map_err(format_auth_error)?;
        {
            let mut cache = lock_mutex(&self.minted_pairings);
            cache.insert(id.clone(), credential.clone());
        }

        let token = url_encode_component(&credential);
        let link = |base: &str| format!("{}/#token={token}", base.trim_end_matches('/'));
        let (pairing_url, local_url) = match lock_mutex(&self.pairing_links).as_ref() {
            Some(links) => (links.pairing_url(&token), links.local_pairing_url(&token)),
            // A wildcard bind is not an address another device can open.
            None => (link(&reachable_endpoint(&advertised)), link(&local)),
        };
        let mut obj = Map::new();
        obj.insert("id".to_owned(), json!(id));
        obj.insert("pairingUrl".to_owned(), json!(pairing_url));
        obj.insert("localPairingUrl".to_owned(), json!(local_url));
        obj.insert("expiresAt".to_owned(), json!(expires_at));
        obj.insert("scopes".to_owned(), json!(scopes));
        if let Some(l) = label {
            obj.insert("label".to_owned(), json!(l));
        }
        Ok(Value::Object(obj))
    }

    pub(super) fn handle_pairings_revoke(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let auth = self
            .auth
            .as_ref()
            .ok_or_else(|| "Remote access auth store is unavailable.".to_owned())?;
        let pairing_id = req_nonempty_str(command, "pairingId", 200)?;

        lock_mutex(&self.minted_pairings).remove(pairing_id);
        match auth.revoke_pairing_by_id(pairing_id) {
            Ok(true) => Ok(json!({ "revoked": pairing_id })),
            Ok(false) => {
                Err("Pairing link not found or already expired. Run pairings list.".to_owned())
            }
            Err(err) => Err(format!("Failed to revoke pairing: {err}")),
        }
    }
}

/// The address of the same listener for a client on this machine.
fn loopback_endpoint(endpoint: &str) -> String {
    endpoint
        .replacen("//0.0.0.0:", "//127.0.0.1:", 1)
        .replacen("//[::]:", "//[::1]:", 1)
}

fn reachable_endpoint(endpoint: &str) -> String {
    match crate::desktop_remote_access::advertised_lan_ip("0.0.0.0") {
        Some(host) => endpoint
            .replacen("//0.0.0.0:", &format!("//{host}:"), 1)
            .replacen("//[::]:", &format!("//{host}:"), 1),
        None => loopback_endpoint(endpoint),
    }
}

pub(super) fn read_pairings_from_auth_file(path: &Path) -> Result<Vec<Value>, String> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("Failed to read remote auth state: {err}")),
    };
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|err| format!("Failed to parse remote auth state: {err}"))?;
    let now_ms = current_unix_ms() as u64;
    let mut out = Vec::new();
    if let Some(entries) = parsed.get("pairingCredentials").and_then(Value::as_array) {
        for entry in entries {
            let expires_at_ms = entry
                .get("expiresAtMs")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if expires_at_ms <= now_ms {
                continue;
            }
            let Some(id) = entry.get("id").and_then(Value::as_str) else {
                continue;
            };
            let scopes = entry.get("scopes").cloned().unwrap_or_else(|| json!([]));
            let mut item = Map::new();
            item.insert("id".to_owned(), json!(id));
            item.insert("scopes".to_owned(), scopes);
            if let Some(label) = entry.get("label").and_then(Value::as_str) {
                item.insert("label".to_owned(), json!(label));
            }
            item.insert("expiresAt".to_owned(), json!(unix_ms_to_iso(expires_at_ms)));
            out.push(Value::Object(item));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{loopback_endpoint, reachable_endpoint};

    #[test]
    fn only_wildcard_binds_are_rewritten() {
        for endpoint in ["http://127.0.0.1:4100", "https://host.example"] {
            assert_eq!(loopback_endpoint(endpoint), endpoint);
            assert_eq!(reachable_endpoint(endpoint), endpoint);
        }
        assert_eq!(
            loopback_endpoint("http://0.0.0.0:4100"),
            "http://127.0.0.1:4100"
        );
        assert!(!reachable_endpoint("http://0.0.0.0:4100").contains("0.0.0.0"));
    }
}
