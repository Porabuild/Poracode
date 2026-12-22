//! Provider authentication.

use super::*;

#[derive(Debug)]
pub(super) struct AuthSessionState {
    pub(super) session_id: String,
    pub(super) agent_kind: String,
    pub(super) output: Vec<u8>,
    pub(super) closed: bool,
}

impl HostAdminService {
    pub(super) fn read_admin_agent_status(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let wsl_distro = opt_str(command, "wslDistro");
        let resp = self.call_bridge(
            "refreshAgentStatuses",
            json!({
                "wslDistros": wsl_distro.map(|d| vec![d]).unwrap_or_default(),
            }),
        )?;
        let mut candidates = Vec::new();
        if let Some(arr) = resp.get("windows").and_then(Value::as_array) {
            candidates.extend(arr.iter());
        }
        if let Some(arr) = resp.get("wsl").and_then(Value::as_array) {
            candidates.extend(arr.iter());
        }
        let matched = candidates.into_iter().find(|s| {
            s.get("agentKind").and_then(Value::as_str) == Some(agent_kind)
                && match wsl_distro {
                    Some(d) => {
                        s.get("envKind").and_then(Value::as_str) == Some("wsl")
                            && s.get("envDistro").and_then(Value::as_str) == Some(d)
                    }
                    None => s.get("envKind").and_then(Value::as_str) != Some("wsl"),
                }
        });
        matched
            .cloned()
            .ok_or_else(|| format!("Provider '{agent_kind}' was not found on this host."))
    }

    pub(super) fn handle_auth_methods(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let runtime = opt_str(command, "runtime");
        let status = self.read_admin_agent_status(command)?;
        let methods = status
            .get("authMethods")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let logout = status.get("authLogoutSupported").and_then(Value::as_bool) == Some(true);
        let mut out = Map::new();
        out.insert("agentKind".to_owned(), json!(agent_kind));
        if let Some(r) = runtime {
            out.insert("runtime".to_owned(), json!(r));
        }
        out.insert("methods".to_owned(), Value::Array(methods));
        out.insert("logout".to_owned(), json!(logout));
        Ok(Value::Object(out))
    }

    pub(super) fn handle_auth_accounts(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let wsl_distro = opt_str(command, "wslDistro");
        let env_target = if let Some(d) = wsl_distro {
            json!({ "kind": "wsl", "distro": d })
        } else {
            json!({ "kind": "native" })
        };
        let resp = self.call_bridge(
            "manageAgentCredentials",
            json!({
                "agentKind": agent_kind,
                "action": "list",
                "env": env_target,
            }),
        )?;
        Ok(resp)
    }

    pub(super) fn handle_auth_login(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let wsl_distro = opt_str(command, "wslDistro");
        let method_id = opt_str(command, "methodId");
        let runtime = opt_str(command, "runtime");
        let session_id = Uuid::new_v4().to_string();

        let resp = self.call_bridge(
            "startAdminAuthLogin",
            json!({
                "sessionId": session_id,
                "agentKind": agent_kind,
                "wslDistro": wsl_distro,
                "methodId": method_id,
                "runtime": runtime,
            }),
        )?;
        let state = AuthSessionState {
            session_id: session_id.clone(),
            agent_kind: agent_kind.to_owned(),
            output: Vec::new(),
            closed: false,
        };
        lock_mutex(&self.auth_sessions).insert(session_id.clone(), state);
        if resp.is_object() {
            return Ok(resp);
        }
        Ok(json!({
            "sessionId": session_id,
            "agentKind": agent_kind,
        }))
    }

    pub(super) fn handle_auth_read(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let session_id = req_nonempty_str(command, "sessionId", 64)?;
        validate_uuid(session_id, "sessionId")?;
        let cursor = command
            .get("cursor")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing non-negative cursor.".to_owned())?
            as usize;

        if let Some(bridge) = &self.supervisor_bridge
            && let Ok(resp) = bridge.request(
                "readAdminAuthLogin",
                json!({ "sessionId": session_id, "cursor": cursor }),
            )
            && resp.is_object()
        {
            return Ok(resp);
        }

        let guard = lock_mutex(&self.auth_sessions);
        let sess = guard
            .get(session_id)
            .ok_or_else(|| "Auth session not found or expired.".to_owned())?;
        let slice = if cursor < sess.output.len() {
            String::from_utf8_lossy(&sess.output[cursor..]).into_owned()
        } else {
            String::new()
        };
        Ok(json!({
            "sessionId": sess.session_id,
            "agentKind": sess.agent_kind,
            "cursor": cursor,
            "nextCursor": sess.output.len(),
            "output": slice,
            "closed": sess.closed,
        }))
    }

    pub(super) fn handle_auth_write(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let session_id = req_nonempty_str(command, "sessionId", 64)?;
        validate_uuid(session_id, "sessionId")?;
        let data = command
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing data string.".to_owned())?;
        if data.len() > 16_384 {
            return Err("Auth write payload exceeds 16 KiB.".to_owned());
        }
        let _ = self.call_bridge(
            "writeAdminAuthLogin",
            json!({ "sessionId": session_id, "data": data }),
        )?;
        Ok(json!({ "accepted": true }))
    }

    pub(super) fn handle_auth_close(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let session_id = req_nonempty_str(command, "sessionId", 64)?;
        validate_uuid(session_id, "sessionId")?;
        if let Some(sess) = lock_mutex(&self.auth_sessions).get_mut(session_id) {
            sess.closed = true;
        }
        if let Some(bridge) = &self.supervisor_bridge {
            let _ = bridge.request("closeAdminAuthLogin", json!({ "sessionId": session_id }));
        }
        Ok(json!({ "closed": true }))
    }

    pub(super) fn handle_auth_logout(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let runtime = opt_str(command, "runtime");
        let credential_id = opt_str(command, "credentialId");
        let wsl_distro = opt_str(command, "wslDistro");
        let status = self.read_admin_agent_status(command)?;
        let logout_supported =
            status.get("authLogoutSupported").and_then(Value::as_bool) == Some(true);
        if runtime.is_some() && (credential_id.is_some() || !logout_supported) {
            return Err(
                "The selected runtime does not support this logout operation. Use auth methods to inspect its account controls."
                    .to_owned(),
            );
        }
        if let Some(cred_id) = credential_id {
            let env_target = if let Some(d) = wsl_distro {
                json!({ "kind": "wsl", "distro": d })
            } else {
                json!({ "kind": "native" })
            };
            let _ = self.call_bridge(
                "manageAgentCredentials",
                json!({
                    "agentKind": agent_kind,
                    "action": "remove",
                    "credentialId": cred_id,
                    "env": env_target,
                }),
            )?;
        } else {
            if !logout_supported {
                return Err(
                    "This provider does not support account logout. Use --credential <id> for an upstream account listed by auth accounts <provider>."
                        .to_owned(),
                );
            }
            let env_kind = if wsl_distro.is_some() {
                "wsl"
            } else if cfg!(target_os = "windows") {
                "windows"
            } else {
                "posix"
            };
            let mut payload = Map::new();
            payload.insert("agentKind".to_owned(), json!(agent_kind));
            payload.insert("envKind".to_owned(), json!(env_kind));
            if let Some(d) = wsl_distro {
                payload.insert("wslDistro".to_owned(), json!(d));
            }
            let _ = self.call_bridge("logoutAcpAgent", Value::Object(payload))?;
        }
        Ok(json!({
            "loggedOut": true,
            "agentKind": agent_kind,
        }))
    }
}
