//! Sessions, scopes and tokens of MCP callers.

use super::*;

/// Identity decoded from the `/mcp` request URL query string (`?thread=&title=`).
#[derive(Clone, Debug, Default)]
pub struct McpThreadIdentity {
    pub thread_id: Option<String>,
    pub title: Option<String>,
    pub disabled_tools: Vec<String>,
    /// The thread is bound to the caller's session token, not merely claimed
    /// in the request URL.
    pub verified: bool,
    /// Optional per-call wait ceiling inherited from the launch grant.
    pub(crate) wait_seconds: Option<u64>,
    /// Cancellation state belongs to this request's dispatch copy.
    pub(crate) wait_key: Option<threads::WaitKey>,
    pub(crate) revoked: Option<Arc<AtomicBool>>,
}

pub(super) struct AppControlsScope {
    pub(super) identity: Mutex<McpThreadIdentity>,
    pub(super) revoked: Mutex<Arc<AtomicBool>>,
    pub(super) role: ScopeRole,
    pub(super) grant_id: String,
    pub(super) runs: Option<Weak<crate::native_supervisor::subagent_runs::SubagentRuns>>,
}

impl AppControlsScope {
    pub(super) fn revocation(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.revoked.lock().unwrap_or_else(|p| p.into_inner()))
    }

    pub(super) fn mark_revoked(&self) -> Arc<AtomicBool> {
        let current = self.revoked.lock().unwrap_or_else(|p| p.into_inner());
        let revoked = Arc::clone(&current);
        revoked.store(true, Ordering::SeqCst);
        revoked
    }

    pub(super) fn revoke(&self) {
        let revoked = self.mark_revoked();
        if let Some(runs) = self.runs.as_ref().and_then(Weak::upgrade) {
            runs.cancel_grant(&revoked);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ScopeRole {
    AppControls,
    Crossagents,
}

#[derive(Default)]
pub(super) struct AppControlsScopes {
    pub(super) sequence: Option<u64>,
    pub(super) disabled_tools: Vec<String>,
    pub(super) crossagent_disabled_tools: Vec<String>,
    pub(super) crossagent_disabled: bool,
    pub(super) scopes: HashMap<[u8; 32], Arc<AppControlsScope>>,
}

/// A session-scoped capability. Dropping it invalidates its bearer token.
pub struct AppControlsSessionAccess {
    pub(super) server: McpServer,
    pub(super) key: [u8; 32],
    pub(super) scope: Arc<AppControlsScope>,
    pub(super) scopes: Arc<Mutex<AppControlsScopes>>,
}

pub struct CrossagentSessionAccess(pub(super) AppControlsSessionAccess);

impl CrossagentSessionAccess {
    pub fn revocation(&self) -> Arc<AtomicBool> {
        self.0.scope.revocation()
    }

    pub fn interrupt_children(&self) {
        let revoked = {
            let mut current = self
                .0
                .scope
                .revoked
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if current.load(Ordering::SeqCst) {
                return;
            }
            current.store(true, Ordering::SeqCst);
            std::mem::replace(&mut *current, Arc::new(AtomicBool::new(false)))
        };
        if let Some(runs) = self.0.scope.runs.as_ref().and_then(Weak::upgrade) {
            runs.cancel_grant(&revoked);
        }
    }

    /// The owner of the children this grant started.
    pub(crate) fn runs(
        &self,
    ) -> Option<Arc<crate::native_supervisor::subagent_runs::SubagentRuns>> {
        self.0.scope.runs.as_ref().and_then(Weak::upgrade)
    }

    /// Stop children of `parent` holding more than `level`.
    pub(crate) fn cap_children(
        &self,
        parent: &str,
        level: crate::native_supervisor::providers::child_access::Access,
    ) {
        if let Some(runs) = self.0.scope.runs.as_ref().and_then(Weak::upgrade) {
            runs.cap(parent, level);
        }
    }

    pub fn grant_id(&self) -> String {
        self.0.scope.grant_id.clone()
    }

    pub fn server(&self) -> McpServer {
        self.0.server()
    }

    pub fn restrict(&self, disabled_tools: &[String]) {
        self.0.restrict(disabled_tools);
    }

    pub fn is_revoked(&self) -> bool {
        self.0.is_revoked()
    }
}

impl AppControlsSessionAccess {
    /// Return a normal timedOut result before the relay's deadline. This
    /// leaves time for the last snapshot read and HTTP delivery.
    pub(crate) fn limit_blocking_call(&self, milliseconds: u64) {
        let mut identity = self
            .scope
            .identity
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        identity.wait_seconds = Some((milliseconds / 1_000).saturating_sub(30).max(1));
    }

    pub fn server(&self) -> McpServer {
        self.server.clone()
    }

    pub fn restrict(&self, disabled_tools: &[String]) {
        let mut identity = self
            .scope
            .identity
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        for tool in disabled_tools {
            if !identity.disabled_tools.contains(tool) {
                identity.disabled_tools.push(tool.clone());
            }
        }
    }

    pub fn is_revoked(&self) -> bool {
        self.scope.revocation().load(Ordering::SeqCst)
    }
}

impl Drop for AppControlsSessionAccess {
    fn drop(&mut self) {
        self.scope.revoke();
        self.scopes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .scopes
            .remove(&self.key);
    }
}

pub(super) fn apply_app_controls_policy(
    scopes: &Mutex<AppControlsScopes>,
    sequence: u64,
    settings: &Value,
) {
    let mut scopes = scopes.lock().unwrap_or_else(|p| p.into_inner());
    if scopes.sequence.is_some_and(|prior| prior >= sequence) {
        return;
    }
    scopes.sequence = Some(sequence);
    scopes.disabled_tools = settings["disabledBuiltInMcpTools"]["app-controls"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    scopes.crossagent_disabled_tools = settings["disabledBuiltInMcpTools"]["crossagents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    scopes.crossagent_disabled = settings["disabledBuiltInMcpServers"]["crossagents"] == true;
    let mut revoke = Vec::new();
    for scope in scopes.scopes.values() {
        if scope.role == ScopeRole::Crossagents && scopes.crossagent_disabled {
            scope.mark_revoked();
            revoke.push(Arc::clone(scope));
        }
        let mut identity = scope.identity.lock().unwrap_or_else(|p| p.into_inner());
        let disabled = match scope.role {
            ScopeRole::AppControls => &scopes.disabled_tools,
            ScopeRole::Crossagents => &scopes.crossagent_disabled_tools,
        };
        for tool in disabled {
            if !identity.disabled_tools.contains(tool) {
                identity.disabled_tools.push(tool.clone());
            }
        }
    }
    drop(scopes);
    for scope in revoke {
        scope.revoke();
    }
}

impl McpThreadIdentity {
    /// Parse identity fields from a raw URL query string.
    pub fn from_query(raw_query: &str) -> Self {
        let mut identity = Self::default();
        for (key, value) in form_urlencoded::parse(raw_query.as_bytes()) {
            match key.as_ref() {
                "thread" | "threadId" if !value.is_empty() => {
                    identity.thread_id = Some(value.into_owned());
                }
                "title" if !value.is_empty() => {
                    identity.title = Some(value.into_owned());
                }
                "disable" if !value.is_empty() => {
                    identity.disabled_tools.push(value.into_owned());
                }
                "disabledTools" if !value.is_empty() => {
                    for part in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                        identity.disabled_tools.push(part.to_owned());
                    }
                }
                _ => {}
            }
        }
        identity
    }
}

impl AppControlsMcpServer {
    /// Acquire a loopback-only capability bound to one thread and its tool restrictions.
    pub fn session_access(
        self: &Arc<Self>,
        thread_id: &str,
        title: Option<&str>,
        disabled_tools: &[String],
    ) -> Result<AppControlsSessionAccess, String> {
        self.scoped_access(thread_id, title, disabled_tools, ScopeRole::AppControls)
    }

    pub fn crossagent_session_access(
        self: &Arc<Self>,
        thread_id: &str,
        disabled_tools: &[String],
    ) -> Result<CrossagentSessionAccess, String> {
        if self
            .native_supervisor
            .as_ref()
            .and_then(Weak::upgrade)
            .is_none()
        {
            return Err("Crossagent session access is unavailable.".into());
        }
        self.scoped_access(thread_id, None, disabled_tools, ScopeRole::Crossagents)
            .map(CrossagentSessionAccess)
    }

    /// The loopback address of the listener, started on first use.
    pub(super) fn loopback_addr(self: &Arc<Self>) -> Result<SocketAddr, String> {
        let _start = self.session_start.lock().unwrap_or_else(|p| p.into_inner());
        if self.stop.load(Ordering::SeqCst) {
            return Err("App-controls session access is unavailable.".into());
        }
        self.listening_loopback_addr()
    }

    /// Callers hold `session_start`.
    fn listening_loopback_addr(self: &Arc<Self>) -> Result<SocketAddr, String> {
        match self.listen_addr() {
            Some(addr) if addr.ip() == Ipv4Addr::LOCALHOST => Ok(addr),
            Some(_) => Err("App-controls session listener must be loopback.".into()),
            None => self.start("127.0.0.1"),
        }
    }

    pub(super) fn scoped_access(
        self: &Arc<Self>,
        thread_id: &str,
        title: Option<&str>,
        disabled_tools: &[String],
        role: ScopeRole,
    ) -> Result<AppControlsSessionAccess, String> {
        if thread_id.is_empty() || self.stop.load(Ordering::SeqCst) {
            return Err("App-controls session access is unavailable.".into());
        }
        let _start = self.session_start.lock().unwrap_or_else(|p| p.into_inner());
        if self.stop.load(Ordering::SeqCst) {
            return Err("App-controls session access is unavailable.".into());
        }
        let addr = self.listening_loopback_addr()?;
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| "Cannot create app-controls session token")?;
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let key = app_controls_token_key(&token);
        let mut scopes = self.scopes.lock().unwrap_or_else(|p| p.into_inner());
        if scopes.sequence.is_none()
            || (role == ScopeRole::Crossagents && scopes.crossagent_disabled)
            || self.stop.load(Ordering::SeqCst)
            || scopes.scopes.contains_key(&key)
        {
            return Err("App-controls session access is unavailable.".into());
        }
        let mut tools = disabled_tools.to_vec();
        let policy = match role {
            ScopeRole::AppControls => &scopes.disabled_tools,
            ScopeRole::Crossagents => &scopes.crossagent_disabled_tools,
        };
        for tool in policy {
            if !tools.contains(tool) {
                tools.push(tool.clone());
            }
        }
        let scope = Arc::new(AppControlsScope {
            identity: Mutex::new(McpThreadIdentity {
                thread_id: Some(thread_id.to_owned()),
                title: title.map(str::to_owned),
                disabled_tools: tools,
                verified: true,
                ..Default::default()
            }),
            revoked: Mutex::new(Arc::new(AtomicBool::new(false))),
            role,
            grant_id: key.iter().map(|byte| format!("{byte:02x}")).collect(),
            runs: if role == ScopeRole::Crossagents {
                self.native_supervisor
                    .as_ref()
                    .and_then(Weak::upgrade)
                    .map(|native| Arc::downgrade(native.subagent_runs()))
            } else {
                None
            },
        });
        scopes.scopes.insert(key, Arc::clone(&scope));
        Ok(AppControlsSessionAccess {
            server: McpServer::Http {
                name: match role {
                    ScopeRole::AppControls => "poracode",
                    ScopeRole::Crossagents => "crossagents",
                }
                .into(),
                url: format!("http://{addr}/mcp"),
                headers: vec![HttpHeader {
                    name: "Authorization".into(),
                    value: format!("Bearer {token}"),
                }],
            },
            key,
            scope,
            scopes: Arc::clone(&self.scopes),
        })
    }
}

impl AppControlsMcpServer {
    pub(super) fn authorized_scope(
        &self,
        headers: &[(String, String)],
        allow_scope: bool,
    ) -> Option<Option<Arc<AppControlsScope>>> {
        let bearer = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .and_then(|(_, v)| {
                let trimmed = v.trim();
                trimmed
                    .strip_prefix("Bearer ")
                    .or_else(|| trimmed.strip_prefix("bearer "))
                    .map(str::trim)
            });
        let x_token = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("x-poracode-token"))
            .map(|(_, v)| v.trim());
        let candidate = bearer.or(x_token).unwrap_or("");
        if candidate.is_empty() {
            return None;
        }
        if constant_time_token_eq(candidate, &self.token) {
            return Some(None);
        }
        if !allow_scope {
            return None;
        }
        self.scopes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .scopes
            .get(&app_controls_token_key(candidate))
            .cloned()
            .map(Some)
    }
}

pub(super) fn app_controls_token_key(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

pub(super) fn constant_time_token_eq(a: &str, b: &str) -> bool {
    Sha256::digest(a.as_bytes()).as_slice() == Sha256::digest(b.as_bytes()).as_slice()
}
