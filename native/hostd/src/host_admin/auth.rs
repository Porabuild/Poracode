//! Provider authentication. Login terminals are transient supervisor shells,
//! never saved threads.

use super::providers::admin_provider_summary;
use super::*;
use crate::native_supervisor::NativeSupervisor;

const MAX_LOGIN_SESSIONS: usize = 8;
const LOGIN_IDLE_LIMIT: Duration = Duration::from_secs(120);
const LOGIN_REAP_INTERVAL: Duration = Duration::from_secs(5);
const PROMPT_POLL: Duration = Duration::from_millis(50);
const PROMPT_QUIET: Duration = Duration::from_millis(250);
const PROMPT_ATTEMPTS: u32 = 300;
const SESSION_EXPIRED: &str = "Login session expired. Run auth login again.";

#[derive(Debug)]
pub(super) struct AuthSessionState {
    shell_id: String,
    marker: String,
    last_read: Instant,
    /// Absolute UTF-16 cursor of the first byte after the opening marker.
    output_start: Option<u64>,
}

/// The supervisor handles a login needs after the request that made it ends.
#[derive(Clone)]
pub(super) struct Supervisor {
    native: Option<Arc<NativeSupervisor>>,
    bridge: Option<Arc<SupervisorBridgeClient>>,
}

impl Supervisor {
    pub(super) fn call(&self, method: &str, payload: Value) -> Result<Value, String> {
        crate::native_supervisor::dispatch_native_or_bridge(
            self.native.as_deref(),
            self.bridge.as_deref(),
            method,
            payload,
        )
        .map_err(|err| err.to_string())
    }

    fn close_shell(&self, shell_id: &str) -> Result<(), String> {
        let result = self.call("closeThreadConfirmed", json!({ "threadId": shell_id }))?;
        if result["confirmed"] != true {
            return Err(
                "Login process exit was not confirmed; its owner retains the session.".to_owned(),
            );
        }
        Ok(())
    }
}

impl HostAdminService {
    pub(super) fn supervisor(&self) -> Supervisor {
        Supervisor {
            native: self.native_supervisor.clone(),
            bridge: self.supervisor_bridge.clone(),
        }
    }

    /// The exact provider the command names, with a runtime variant's login
    /// facts laid over it (`readAdminAgentStatus`).
    pub(super) fn read_admin_agent_status(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let wsl_distro = opt_str(command, "wslDistro");
        let environment = match wsl_distro {
            Some(distro) => json!({ "kind": "wsl", "distro": distro }),
            None => json!({ "kind": "native" }),
        };
        let response = self.call_bridge(
            "refreshAgentStatuses",
            json!({
                "wslDistros": wsl_distro.into_iter().collect::<Vec<_>>(),
                "scope": { "agentKinds": [agent_kind], "envs": [environment] },
            }),
        )?;
        let status = ["windows", "wsl"]
            .into_iter()
            .filter_map(|key| response[key].as_array())
            .flatten()
            .find(|status| {
                status["kind"] == agent_kind
                    && match wsl_distro {
                        Some(distro) => {
                            status["envKind"] == "wsl" && status["envDistro"] == distro
                        }
                        None => status["envKind"] != "wsl",
                    }
            })
            .filter(|status| status["installed"] == true)
            .ok_or_else(|| {
                "Provider is not installed in this environment. Run providers list or providers install."
                    .to_owned()
            })?;
        match opt_str(command, "runtime") {
            Some(runtime) => runtime_login_status(status, runtime),
            None => Ok(status.clone()),
        }
    }

    pub(super) fn handle_auth_methods(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        let status = self.read_admin_agent_status(command)?;
        let methods: Vec<Value> = auth_methods(&status)
            .map(|method| {
                let kind = method["type"].as_str().unwrap_or("agent");
                let mut out = json!({ "id": method["id"], "name": method["name"], "type": kind });
                if kind == "env_var" {
                    out["variables"] = method["vars"].clone();
                }
                out
            })
            .collect();
        Ok(json!({
            "provider": admin_provider_summary(&status),
            "methods": methods,
            "terminalLogin": login_command(&status).is_some(),
            "terminalPreferred": status["preferTerminalLogin"] == true,
            "logout": status["authLogoutSupported"] == true,
        }))
    }

    pub(super) fn handle_auth_accounts(
        &self,
        command: &Map<String, Value>,
    ) -> Result<Value, String> {
        if opt_str(command, "runtime").is_some() {
            return Err(
                "Account listing cannot target a runtime variant. No other runtime was used. Run auth methods for the selected provider."
                    .to_owned(),
            );
        }
        self.read_admin_agent_status(command)?;
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let environment = match opt_str(command, "wslDistro") {
            Some(distro) => json!({ "kind": "wsl", "distro": distro }),
            None => json!({ "kind": "native" }),
        };
        let response = self.call_bridge(
            "manageAgentCredentials",
            json!({ "agentKind": agent_kind, "env": environment, "action": "list" }),
        )?;
        // Copy only the public account fields; nothing else leaves the store.
        let providers: Vec<Value> = response["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|account| {
                let mut out = Map::new();
                for key in ["label", "detail", "id"] {
                    if let Some(value) = account[key].as_str().filter(|value| !value.is_empty()) {
                        out.insert(key.to_owned(), json!(value));
                    }
                }
                out.contains_key("label").then_some(Value::Object(out))
            })
            .collect();
        Ok(json!({
            "agentKind": agent_kind,
            "environment": environment,
            "providers": providers,
        }))
    }

    pub(super) fn handle_auth_login(
        &self,
        command: &Map<String, Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        is_active()?;
        let status = self.read_admin_agent_status(command)?;
        is_active()?;
        let methods: Vec<&Value> = auth_methods(&status).collect();
        let prefers_terminal = status["preferTerminalLogin"] == true;
        let requested = opt_str(command, "methodId");
        let method = match requested {
            Some(id) => Some(
                *methods
                    .iter()
                    .find(|method| method["id"] == id)
                    .ok_or_else(|| {
                        "Unknown authentication method. Run auth methods <provider>.".to_owned()
                    })?,
            ),
            None => (methods.len() == 1).then(|| methods[0]),
        };
        if method.is_none() && methods.len() > 1 && !prefers_terminal {
            return Err(
                "Choose an authentication method with --method. Run auth methods <provider>."
                    .to_owned(),
            );
        }
        if method.is_some_and(|method| method["type"] == "env_var") {
            return Err(
                "This method requires environment credentials. For a compatible saved profile, use providers configure <profile-id> --prompt-env NAME for hidden terminal entry or --env-file for scripts. Other providers need their supported server environment setup. A profile save does not authenticate an upstream account."
                    .to_owned(),
            );
        }
        if let Some(method) = method
            && method["type"] != "terminal"
            && !prefers_terminal
        {
            return self.login_with_method(command, method, is_active);
        }
        self.start_login_terminal(command, &status, method, is_active)
    }

    /// Protocol (non-terminal) authentication. The host only claims success
    /// when a fresh probe agrees.
    fn login_with_method(
        &self,
        command: &Map<String, Value>,
        method: &Value,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let operation_id = Uuid::new_v4().to_string();
        let mut payload = json!({
            "version": 1,
            "action": "start",
            "operationId": operation_id,
            "agentKind": req_nonempty_str(command, "agentKind", 128)?,
            "methodId": method["id"],
            "envKind": env_kind(command),
        });
        if let Some(distro) = opt_str(command, "wslDistro") {
            payload["wslDistro"] = json!(distro);
        }
        let started = self.call_bridge("controlAcpAuthentication", payload);
        if let Err(error) = is_active() {
            let _ = self.call_bridge(
                "controlAcpAuthentication",
                json!({ "version": 1, "action": "cancel", "operationId": operation_id }),
            );
            return Err(error);
        }
        started?;
        if self.read_admin_agent_status(command)?["authState"] != "authenticated" {
            return Err(
                "This host could not confirm authentication with that method. Sign in with the provider's own CLI, then run auth methods to check."
                    .to_owned(),
            );
        }
        Ok(json!({ "authenticated": true }))
    }

    fn start_login_terminal(
        &self,
        command: &Map<String, Value>,
        status: &Value,
        method: Option<&Value>,
        is_active: ActiveGuard<'_>,
    ) -> Result<Value, String> {
        let login = login_command(status).ok_or_else(|| {
            "This provider does not offer terminal login. Run auth methods <provider>.".to_owned()
        })?;
        let location = match opt_str(command, "wslDistro") {
            Some(distro) => json!({
                "kind": "wsl",
                "distro": distro,
                "linuxPath": "/",
                "uncPath": format!("\\\\wsl.localhost\\{distro}\\"),
            }),
            None => {
                let home = std::env::home_dir()
                    .ok_or_else(|| "The home directory is unavailable.".to_owned())?;
                let kind = if cfg!(windows) { "windows" } else { "posix" };
                json!({ "kind": kind, "path": home.to_string_lossy() })
            }
        };
        let windows = location["kind"] == "windows";
        let environment = method
            .filter(|method| method["type"] == "terminal")
            .and_then(|method| method["env"].as_object());
        let session_id = Uuid::new_v4().to_string();
        let shell_id = format!("cli-auth:{session_id}");
        let marker = format!("__poracode_auth_{}__", Uuid::new_v4());
        let launch = login_launch_line(&marker, login, environment, windows)?;
        {
            let mut sessions = lock_mutex(&self.auth_sessions);
            if sessions.len() >= MAX_LOGIN_SESSIONS {
                return Err(
                    "Too many active CLI logins. Finish or cancel an existing login.".to_owned(),
                );
            }
            sessions.insert(
                session_id.clone(),
                AuthSessionState {
                    shell_id: shell_id.clone(),
                    marker,
                    last_read: Instant::now(),
                    output_start: None,
                },
            );
        }
        let supervisor = self.supervisor();
        let started = (|| {
            let mut shell = json!({
                "shellId": shell_id,
                "projectLocation": location,
                "startInHome": true,
            });
            if windows {
                shell["windowsShellRuntime"] = json!("powershell");
            }
            supervisor.call("startShell", shell)?;
            is_active()?;
            wait_for_prompt(&supervisor, &shell_id, is_active)?;
            supervisor.call(
                "writeTerminal",
                json!({ "threadId": shell_id, "data": launch }),
            )?;
            is_active()
        })();
        if let Err(error) = started {
            let _ = self.close_login(&session_id);
            return Err(error);
        }
        reap_idle_login(
            supervisor,
            Arc::downgrade(&self.auth_sessions),
            session_id.clone(),
        )?;
        Ok(json!({ "sessionId": session_id }))
    }

    pub(super) fn handle_auth_read(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let session_id = req_nonempty_str(command, "sessionId", 64)?;
        let cursor = command
            .get("cursor")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing non-negative cursor.".to_owned())?;
        let shell_id = self.login_shell(session_id)?;
        let snapshot = self.call_bridge("readTerminalSnapshot", json!({ "threadId": shell_id }))?;
        let mut sessions = lock_mutex(&self.auth_sessions);
        let session = sessions
            .get_mut(session_id)
            .ok_or_else(|| SESSION_EXPIRED.to_owned())?;
        read_login_output(session, &snapshot, cursor)
    }

    pub(super) fn handle_auth_write(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let session_id = req_nonempty_str(command, "sessionId", 64)?;
        let data = command
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing data string.".to_owned())?;
        if data.len() > 16_384 {
            return Err("Auth write payload exceeds 16 KiB.".to_owned());
        }
        let shell_id = self.login_shell(session_id)?;
        if !data.is_empty() {
            self.call_bridge(
                "writeTerminal",
                json!({ "threadId": shell_id, "data": data }),
            )?;
        }
        Ok(json!({ "accepted": true }))
    }

    pub(super) fn handle_auth_close(&self, command: &Map<String, Value>) -> Result<Value, String> {
        self.close_login(req_nonempty_str(command, "sessionId", 64)?)?;
        Ok(json!({ "closed": true }))
    }

    pub(super) fn handle_auth_logout(&self, command: &Map<String, Value>) -> Result<Value, String> {
        let agent_kind = req_nonempty_str(command, "agentKind", 128)?;
        let credential_id = opt_str(command, "credentialId");
        let wsl_distro = opt_str(command, "wslDistro");
        let status = self.read_admin_agent_status(command)?;
        let supported = status["authLogoutSupported"] == true;
        if opt_str(command, "runtime").is_some() && (credential_id.is_some() || !supported) {
            return Err(
                "The selected runtime does not support this logout operation. Use auth methods to inspect its account controls."
                    .to_owned(),
            );
        }
        if let Some(credential_id) = credential_id {
            let environment = match wsl_distro {
                Some(distro) => json!({ "kind": "wsl", "distro": distro }),
                None => json!({ "kind": "native" }),
            };
            self.call_bridge(
                "manageAgentCredentials",
                json!({
                    "agentKind": agent_kind,
                    "env": environment,
                    "action": "remove",
                    "credentialId": credential_id,
                }),
            )?;
        } else {
            if !supported {
                return Err(
                    "This provider does not support account logout. Use --credential <id> for an upstream account listed by auth accounts <provider>."
                        .to_owned(),
                );
            }
            let mut payload = json!({ "agentKind": agent_kind, "envKind": env_kind(command) });
            if let Some(distro) = wsl_distro {
                payload["wslDistro"] = json!(distro);
            }
            self.call_bridge("logoutAcpAgent", payload)?;
            if self.read_admin_agent_status(command)?["authState"] != "missing" {
                return Err(
                    "This host could not confirm that the provider signed out. Sign out with the provider's own CLI."
                        .to_owned(),
                );
            }
        }
        Ok(json!({ "loggedOut": true, "agentKind": agent_kind }))
    }

    fn login_shell(&self, session_id: &str) -> Result<String, String> {
        let mut sessions = lock_mutex(&self.auth_sessions);
        let session = sessions
            .get_mut(session_id)
            .ok_or_else(|| SESSION_EXPIRED.to_owned())?;
        session.last_read = Instant::now();
        Ok(session.shell_id.clone())
    }

    /// Forget a login only after its shell is confirmed gone.
    fn close_login(&self, session_id: &str) -> Result<(), String> {
        let shell_id = self.login_shell(session_id)?;
        self.supervisor().close_shell(&shell_id)?;
        lock_mutex(&self.auth_sessions).remove(session_id);
        Ok(())
    }

    pub(super) fn close_all_logins(&self) {
        let ids: Vec<String> = lock_mutex(&self.auth_sessions).keys().cloned().collect();
        for id in ids {
            let _ = self.close_login(&id);
        }
    }
}

/// Close a login nobody reads any more, so an abandoned CLI leaves no shell.
fn reap_idle_login(
    supervisor: Supervisor,
    sessions: std::sync::Weak<Mutex<HashMap<String, AuthSessionState>>>,
    session_id: String,
) -> Result<(), String> {
    std::thread::Builder::new()
        .name("poracode-cli-login".to_owned())
        .spawn(move || {
            loop {
                std::thread::sleep(LOGIN_REAP_INTERVAL);
                let Some(sessions) = sessions.upgrade() else {
                    return;
                };
                let idle = lock_mutex(&sessions)
                    .get(&session_id)
                    .map(|session| (session.shell_id.clone(), session.last_read.elapsed()));
                let Some((shell_id, idle)) = idle else {
                    return;
                };
                if idle > LOGIN_IDLE_LIMIT && supervisor.close_shell(&shell_id).is_ok() {
                    lock_mutex(&sessions).remove(&session_id);
                    return;
                }
            }
        })
        .map(drop)
        .map_err(|error| format!("Login supervision could not start: {error}"))
}

fn runtime_login_status(status: &Value, runtime: &str) -> Result<Value, String> {
    let variant = &status["runtimeVariants"][runtime];
    if variant["installed"] != true {
        return Err(
            "Provider runtime is unavailable. Run auth methods for the available runtimes."
                .to_owned(),
        );
    }
    if variant["authUsesProviderLogin"] != true {
        return Err(
            "This runtime uses separate credentials. Configure its profile environment instead of the provider login."
                .to_owned(),
        );
    }
    const LOGIN_FIELDS: [&str; 4] = [
        "loginCommand",
        "authMethods",
        "preferTerminalLogin",
        "authLogoutSupported",
    ];
    let has_runtime_login = !variant["loginCommandDisplay"].is_null()
        || LOGIN_FIELDS.iter().any(|field| !variant[*field].is_null());
    let mut out = status.clone();
    out["authState"] = variant["authState"].clone();
    out["providerMetadata"] = variant["providerMetadata"].clone();
    if has_runtime_login {
        for field in LOGIN_FIELDS {
            out[field] = variant[field].clone();
        }
    }
    Ok(out)
}

fn auth_methods(status: &Value) -> impl Iterator<Item = &Value> {
    status["authMethods"].as_array().into_iter().flatten()
}

fn login_command(status: &Value) -> Option<&str> {
    status["loginCommand"]
        .as_str()
        .filter(|command| !command.is_empty())
}

fn env_kind(command: &Map<String, Value>) -> &'static str {
    if opt_str(command, "wslDistro").is_some() {
        "wsl"
    } else if cfg!(windows) {
        "windows"
    } else {
        "posix"
    }
}

/// One shell line that runs the login between private markers. The script is
/// encoded so credential-bearing assignments never appear in the transcript.
fn login_launch_line(
    marker: &str,
    login: &str,
    environment: Option<&Map<String, Value>>,
    windows: bool,
) -> Result<String, String> {
    let mut assignments = Vec::new();
    for (key, value) in environment.into_iter().flatten() {
        validate_env_name(key).map_err(|_| "Invalid provider environment variable.".to_owned())?;
        let value = value
            .as_str()
            .ok_or_else(|| "Invalid provider environment variable.".to_owned())?;
        assignments.push(if windows {
            format!("$env:{key} = '{}'", value.replace('\'', "''"))
        } else {
            format!("export {key}='{}'", value.replace('\'', "'\\''"))
        });
    }
    let mut script = Vec::new();
    if windows {
        script.push(format!("Write-Output '{marker}'"));
        script.extend(assignments);
        script.extend([
            "$global:LASTEXITCODE = 0".to_owned(),
            login.to_owned(),
            "$poracodeAuthOk = $?".to_owned(),
            "$poracodeAuthCode = if ($poracodeAuthOk) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }".to_owned(),
            format!("Write-Output ('{marker}:exit:' + $poracodeAuthCode)"),
            "exit $poracodeAuthCode".to_owned(),
        ]);
    } else {
        script.push(format!("printf '%s\\n' '{marker}'"));
        script.extend(assignments);
        script.extend([
            login.to_owned(),
            "poracode_auth_code=$?".to_owned(),
            format!("printf '\\n{marker}:exit:%s\\n' \"$poracode_auth_code\""),
            "exit \"$poracode_auth_code\"".to_owned(),
        ]);
    }
    let encoded = STANDARD.encode(script.join("; "));
    Ok(if windows {
        format!(
            "& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{encoded}'))))\r"
        )
    } else {
        format!("command bash -c 'eval \"$(printf %s {encoded} | base64 -d)\"'\r")
    })
}

/// Wait out shell startup before writing: a command written into the terminal
/// handshake is lost. Terminal queries are answered as they arrive.
fn wait_for_prompt(
    supervisor: &Supervisor,
    shell_id: &str,
    is_active: ActiveGuard<'_>,
) -> Result<(), String> {
    let mut seen = 0;
    let mut last_output = Instant::now();
    let mut visible = false;
    for _ in 0..PROMPT_ATTEMPTS {
        is_active()?;
        let snapshot = supervisor.call("readTerminalSnapshot", json!({ "threadId": shell_id }))?;
        let data = snapshot["data"].as_str().unwrap_or_default();
        let chunk = data.get(seen..).unwrap_or_default();
        if !chunk.is_empty() {
            seen = data.len();
            last_output = Instant::now();
            for (query, answer) in [("\u{1b}[6n", "\u{1b}[1;1R"), ("\u{1b}[0c", "\u{1b}[?1;2c")] {
                if chunk.contains(query) {
                    supervisor.call(
                        "writeTerminal",
                        json!({ "threadId": shell_id, "data": answer }),
                    )?;
                }
            }
            if data.contains("\u{1b}]133;B") || data.contains("\u{1b}]633;B") {
                break;
            }
            visible = !crate::native_supervisor::detection::capabilities::strip_ansi(data)
                .trim()
                .is_empty();
        }
        // A shell that printed no prompt text yet gets the longer wait.
        if visible && last_output.elapsed() >= PROMPT_QUIET {
            break;
        }
        std::thread::sleep(PROMPT_POLL);
    }
    Ok(())
}

/// The login's own output from a terminal snapshot. Cursors count UTF-16
/// units, like the terminal's.
fn read_login_output(
    session: &mut AuthSessionState,
    snapshot: &Value,
    cursor: u64,
) -> Result<Value, String> {
    let (Some(data), Some(from_cursor), Some(to_cursor)) = (
        snapshot["data"].as_str(),
        snapshot["fromCursor"].as_u64(),
        snapshot["toCursor"].as_u64(),
    ) else {
        return Err("Login terminal is unavailable. Run auth login again.".to_owned());
    };
    let units: Vec<u16> = data.encode_utf16().collect();
    let marker: Vec<u16> = session.marker.encode_utf16().collect();
    let exit: Vec<u16> = format!("{}:exit:", session.marker).encode_utf16().collect();
    let find = |needle: &[u16]| units.windows(needle.len()).position(|part| part == needle);
    let end = find(&exit);
    let start = find(&marker);
    if session.output_start.is_none()
        && let Some(start) = start
        && Some(start) != end
    {
        session.output_start = Some(from_cursor + (start + marker.len()) as u64);
    }
    // A fast login can roll the opening marker out of the bounded transcript;
    // the private completion marker still proves the script ran.
    if session.output_start.is_none() && end.is_some() {
        session.output_start = Some(from_cursor);
    }
    if session.output_start.is_none() && from_cursor > 0 {
        return Err(
            "Login output exceeded the terminal buffer before its first read. Cancel this login and retry with quieter provider startup output."
                .to_owned(),
        );
    }
    let exit_code = end.and_then(|end| {
        let rest = String::from_utf16_lossy(&units[end + exit.len()..]);
        let (line, _) = rest.split_once('\n')?;
        line.strip_suffix('\r').unwrap_or(line).parse::<i64>().ok()
    });
    let output_end = end.map_or(to_cursor, |end| from_cursor + end as u64);
    let from = cursor
        .max(session.output_start.unwrap_or(to_cursor))
        .max(from_cursor);
    let index = |at: u64| {
        usize::try_from(at.saturating_sub(from_cursor))
            .unwrap_or(usize::MAX)
            .min(units.len())
    };
    let output = String::from_utf16_lossy(&units[index(from)..index(from.max(output_end))]);
    if snapshot["processState"] == "exited" && exit_code.is_none() {
        return Err("Login terminal exited before authentication completed.".to_owned());
    }
    let mut reply = json!({
        "data": output,
        "cursor": output_end,
        "finished": exit_code.is_some(),
    });
    if let Some(code) = exit_code {
        reply["exitCode"] = json!(code);
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;

    fn session() -> AuthSessionState {
        AuthSessionState {
            shell_id: "cli-auth:s".to_owned(),
            marker: "__m__".to_owned(),
            last_read: Instant::now(),
            output_start: None,
        }
    }

    fn snapshot(data: &str, from: u64, state: &str) -> Value {
        let to = from + data.encode_utf16().count() as u64;
        json!({ "data": data, "fromCursor": from, "toCursor": to, "processState": state })
    }

    #[test]
    fn output_starts_after_the_marker_and_ends_at_the_exit_line() {
        let mut login = session();
        let first = read_login_output(
            &mut login,
            &snapshot("echoed launch\r\n__m__\r\n\u{1f511} code\r\n", 0, "running"),
            0,
        )
        .expect("first read");
        assert_eq!(first["data"], "\r\n\u{1f511} code\r\n");
        assert_eq!(first["finished"], false);
        let cursor = first["cursor"].as_u64().expect("cursor");
        let done = read_login_output(
            &mut login,
            &snapshot(
                "echoed launch\r\n__m__\r\n\u{1f511} code\r\nok\r\n__m__:exit:3\r\n",
                0,
                "exited",
            ),
            cursor,
        )
        .expect("final read");
        assert_eq!(done["data"], "ok\r\n");
        assert_eq!(done["exitCode"], 3);
        assert_eq!(done["finished"], true);
    }

    #[test]
    fn a_shell_that_exits_without_the_exit_marker_is_reported() {
        let error = read_login_output(&mut session(), &snapshot("__m__\r\n", 0, "exited"), 0)
            .expect_err("no exit marker");
        assert_eq!(
            error,
            "Login terminal exited before authentication completed."
        );
    }

    #[test]
    fn launch_lines_hide_the_environment_and_quote_it() {
        let environment = json!({ "ROOT": "it's" }).as_object().cloned();
        for windows in [true, false] {
            let line = login_launch_line("__m__", "tool login", environment.as_ref(), windows)
                .expect("launch line");
            assert!(line.ends_with('\r') && !line.contains("ROOT"));
        }
        let refused = json!({ "A;B": "x" }).as_object().cloned();
        assert!(login_launch_line("__m__", "tool", refused.as_ref(), false).is_err());
    }
}
