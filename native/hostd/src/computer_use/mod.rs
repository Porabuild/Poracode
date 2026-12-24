//! Host-owned Computer Use MCP ingress, tool dispatch, vision store, and Locked Use coordination.

pub mod dispatch;
pub mod driver;
pub mod locked_use;
pub mod mcp_http;
pub mod tools;
pub mod types;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use dispatch::{ComputerUseDispatcher, ComputerUseVisionStore, OBSERVATION_SETTLE_MS};
use driver::{
    CompositeComputerUseDriver, is_computer_use_backend_available,
    resolve_locked_computer_use_resources_dir,
};
use locked_use::LockedUseCoordinator;
pub(crate) use mcp_http::ComputerUseSessionAccess;
use mcp_http::{ComputerUseMcpServer, SessionPolicy};

pub use types::*;

struct ServiceRuntime {
    info: ComputerUseMcpInfo,
    driver: Arc<dyn ComputerUseDriver>,
    locked_use: Arc<LockedUseCoordinator>,
    dispatcher: Arc<ComputerUseDispatcher>,
    server: Arc<ComputerUseMcpServer>,
}

#[derive(Default)]
struct PendingSettings {
    sequence: Option<u64>,
    flags: (bool, bool),
}

/// Lifecycle owner for the host's Computer Use MCP server, vision store, and Locked Use state.
pub struct ComputerUseService {
    available: AtomicBool,
    stopping: AtomicBool,
    vision: Arc<ComputerUseVisionStore>,
    activity_sink: Mutex<Option<ActivitySink>>,
    pooled_resolver: Mutex<Option<PooledIdentityResolver>>,
    pending_setting: Mutex<PendingSettings>,
    session_policy: Arc<Mutex<SessionPolicy>>,
    start_lock: Mutex<()>,
    runtime: Mutex<Option<ServiceRuntime>>,
}

impl Default for ComputerUseService {
    fn default() -> Self {
        Self::new()
    }
}

impl ComputerUseService {
    /// Construct an idle [`ComputerUseService`] (not started until [`Self::configure_and_start`]).
    pub fn new() -> Self {
        Self {
            available: AtomicBool::new(false),
            stopping: AtomicBool::new(false),
            vision: Arc::new(ComputerUseVisionStore::new()),
            activity_sink: Mutex::new(None),
            pooled_resolver: Mutex::new(None),
            pending_setting: Mutex::new(PendingSettings::default()),
            session_policy: Arc::new(Mutex::new(SessionPolicy::default())),
            start_lock: Mutex::new(()),
            runtime: Mutex::new(None),
        }
    }

    /// Configure and start the Computer Use MCP server if a helper backend is available.
    ///
    /// Returns `Ok(None)` cleanly when no helper binary is available for `config.helper_root_dir`.
    pub fn configure_and_start(
        &self,
        config: ComputerUseConfig,
        settings_enabled: bool,
        dim_display: bool,
    ) -> Result<Option<ComputerUseMcpInfo>, String> {
        let _guard = self.start_lock.lock().unwrap_or_else(|p| p.into_inner());
        if self.stopping.load(Ordering::SeqCst) {
            return Err("Computer-use service is stopping.".to_owned());
        }
        let (settings_enabled, dim_display) = {
            let mut pending = self
                .pending_setting
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if pending.sequence.is_none() {
                pending.flags = (settings_enabled, dim_display);
            }
            pending.flags
        };

        if let Some(existing) = self.mcp_info() {
            let pending = self
                .pending_setting
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(lu) = self.locked_use_arc() {
                lu.set_setting_flags_detached(pending.flags.0, pending.flags.1);
            }
            return Ok(Some(existing));
        }

        if !is_computer_use_backend_available(&config.helper_root_dir) {
            self.available.store(false, Ordering::SeqCst);
            return Ok(None);
        }

        let driver: Arc<dyn ComputerUseDriver> = Arc::new(
            CompositeComputerUseDriver::new_from_config(&config.helper_root_dir, &config.state_dir),
        );
        let info = self.start_with_driver_locked(driver, &config, settings_enabled, dim_display)?;
        Ok(Some(info))
    }

    /// Start the Computer Use MCP server with an explicit [`ComputerUseDriver`].
    pub fn start_with_driver(
        &self,
        driver: Arc<dyn ComputerUseDriver>,
        config: &ComputerUseConfig,
        settings_enabled: bool,
        dim_display: bool,
    ) -> Result<ComputerUseMcpInfo, String> {
        let _guard = self.start_lock.lock().unwrap_or_else(|p| p.into_inner());
        if self.stopping.load(Ordering::SeqCst) {
            return Err("Computer-use service is stopping.".to_owned());
        }
        let (settings_enabled, dim_display) = {
            let mut pending = self
                .pending_setting
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if pending.sequence.is_none() {
                pending.flags = (settings_enabled, dim_display);
            }
            pending.flags
        };
        if let Some(existing) = self.mcp_info() {
            return Ok(existing);
        }
        self.start_with_driver_locked(driver, config, settings_enabled, dim_display)
    }

    fn start_with_driver_locked(
        &self,
        driver: Arc<dyn ComputerUseDriver>,
        config: &ComputerUseConfig,
        settings_enabled: bool,
        dim_display: bool,
    ) -> Result<ComputerUseMcpInfo, String> {
        let resources_dir = config
            .locked_use_resources_dir
            .clone()
            .unwrap_or_else(|| resolve_locked_computer_use_resources_dir(&config.helper_root_dir));
        let locked_use = Arc::new(LockedUseCoordinator::new(
            Arc::clone(&driver),
            config.state_dir.clone(),
            resources_dir,
        ));
        locked_use.set_setting_flags(settings_enabled, dim_display);

        let settle_ms = config
            .observation_settle_ms
            .unwrap_or(OBSERVATION_SETTLE_MS);
        let dispatcher = Arc::new(ComputerUseDispatcher::new(
            Arc::clone(&driver),
            Some(Arc::clone(&locked_use)),
            Arc::clone(&self.vision),
            settle_ms,
        ));
        let sink = self
            .activity_sink
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        dispatcher.set_activity_sink(sink);

        let mut server = ComputerUseMcpServer::new(Arc::clone(&dispatcher))?;
        server.session_policy = Arc::clone(&self.session_policy);
        let server = Arc::new(server);
        let resolver = self
            .pooled_resolver
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        server.set_pooled_identity_resolver(resolver);

        let info = server.start()?;
        if self.stopping.load(Ordering::SeqCst) {
            server.stop();
            locked_use.shutdown();
            driver.close();
            return Err("Computer-use service is stopping.".to_owned());
        }

        self.available.store(true, Ordering::SeqCst);
        let pending = self
            .pending_setting
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if pending.flags != (settings_enabled, dim_display) {
            locked_use.set_setting_flags_detached(pending.flags.0, pending.flags.1);
        }
        *self.runtime.lock().unwrap_or_else(|p| p.into_inner()) = Some(ServiceRuntime {
            info: info.clone(),
            driver,
            locked_use,
            dispatcher,
            server,
        });
        Ok(info)
    }

    fn locked_use_arc(&self) -> Option<Arc<LockedUseCoordinator>> {
        self.runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|rt| Arc::clone(&rt.locked_use))
    }

    /// Install or clear the desktop activity sink.
    pub fn set_activity_sink(&self, sink: Option<ActivitySink>) {
        *self.activity_sink.lock().unwrap_or_else(|p| p.into_inner()) = sink.clone();
        if let Some(rt) = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            rt.dispatcher.set_activity_sink(sink);
        }
    }

    /// Install or clear the `?pooled=1` MCP thread identity resolver.
    pub fn set_pooled_identity_resolver(&self, resolver: Option<PooledIdentityResolver>) {
        *self
            .pooled_resolver
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = resolver.clone();
        if let Some(rt) = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            rt.server.set_pooled_identity_resolver(resolver);
        }
    }

    /// Bound loopback MCP endpoint info when started and active.
    pub fn mcp_info(&self) -> Option<ComputerUseMcpInfo> {
        if self.stopping.load(Ordering::SeqCst) {
            return None;
        }
        self.runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .and_then(|rt| rt.server.info().or_else(|| Some(rt.info.clone())))
    }

    pub(crate) fn session_access(
        &self,
        thread_id: &str,
        disabled_tools: &[String],
    ) -> Result<Option<ComputerUseSessionAccess>, String> {
        if self.stopping.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let server = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|runtime| Arc::clone(&runtime.server));
        match server {
            Some(server) => server.session_access(thread_id, disabled_tools),
            None => Ok(None),
        }
    }

    fn set_mcp_policy(&self, sequence: u64, settings: &Value) {
        let disabled =
            settings["disabledBuiltInMcpServers"]["computer-use"].as_bool() == Some(true);
        let mut tools: Vec<String> = settings["disabledBuiltInMcpTools"]["computer-use"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        tools.sort();
        tools.dedup();
        let mut policy = self
            .session_policy
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if policy.sequence.is_some_and(|previous| previous >= sequence) {
            return;
        }
        let changed = policy.disabled != disabled || policy.tools != tools;
        policy.sequence = Some(sequence);
        policy.disabled = disabled;
        policy.tools = tools;
        if changed
            && let Some(runtime) = self
                .runtime
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
        {
            runtime.server.revoke_session_access();
        }
    }

    /// Whether the Computer Use backend was detected and started.
    pub fn is_available(&self) -> bool {
        self.available.load(Ordering::SeqCst) && !self.stopping.load(Ordering::SeqCst)
    }

    fn apply_settings(&self, sequence: u64, settings: &Value) {
        let mut pending = self
            .pending_setting
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if pending
            .sequence
            .is_some_and(|previous| previous >= sequence)
        {
            return;
        }
        pending.sequence = Some(sequence);
        pending.flags = extract_locked_use_flags(settings);
        if let Some(lu) = self.locked_use_arc() {
            lu.set_setting_flags_detached(pending.flags.0, pending.flags.1);
        }
        self.set_mcp_policy(sequence, settings);
    }

    /// Notify Locked Use coordinator of supervisor turn start/end for `thread_id`
    /// without blocking the supervisor's state publisher on helper relock I/O.
    pub fn set_thread_turn_active(&self, thread_id: &str, active: bool) {
        if let Some(lu) = self.locked_use_arc() {
            lu.set_turn_active_detached(thread_id, active);
        }
    }

    /// Clear all active thread turns (e.g. after supervisor restart) without
    /// blocking on helper relock I/O.
    pub fn reset_thread_turns(&self) {
        if let Some(lu) = self.locked_use_arc() {
            lu.reset_turns_detached();
        }
    }

    /// Interrupt active Computer Use actions for `thread_ids` (Escape / badge exit).
    pub fn interrupt_active_actions(&self, thread_ids: &[String]) {
        if self.stopping.load(Ordering::SeqCst) {
            return;
        }
        let dispatcher = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|rt| Arc::clone(&rt.dispatcher));
        if let Some(dispatcher) = dispatcher {
            dispatcher.interrupt_threads(thread_ids);
        } else {
            for thread_id in thread_ids {
                self.vision.stop(thread_id);
            }
        }
    }

    /// Cached Locked Computer Use status for desktop settings RPC.
    pub fn get_locked_use_status(&self) -> LockedComputerUseStatus {
        match self.locked_use_arc() {
            Some(lu) => lu.get_locked_use_status(),
            None => LockedComputerUseStatus::unsupported(),
        }
    }

    /// Refresh Locked Computer Use status from disk/helper.
    pub fn refresh_locked_use_status(&self) -> LockedComputerUseStatus {
        match self.locked_use_arc() {
            Some(lu) => lu.refresh_locked_use_status(),
            None => LockedComputerUseStatus::unsupported(),
        }
    }

    /// Prepare Locked Computer Use for uninstall and return updated status.
    pub fn prepare_locked_use_uninstall(&self) -> LockedComputerUseStatus {
        match self.locked_use_arc() {
            Some(lu) => lu.prepare_uninstall(),
            None => LockedComputerUseStatus::unsupported(),
        }
    }

    /// Read current Agent Vision observation for `thread_id`.
    pub fn read_vision(&self, thread_id: &str, preview: bool, streaming: bool) -> Option<Value> {
        self.vision.read(thread_id, preview, streaming)
    }

    /// Stop Agent Vision observation for `thread_id`.
    pub fn stop_vision(&self, thread_id: &str) {
        self.vision.stop(thread_id);
    }

    /// Stop all Agent Vision observations.
    pub fn stop_all_vision(&self) {
        self.vision.stop_all();
    }

    /// Shut down the MCP server, Locked Use session, native driver, and vision store.
    pub fn dispose(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.available.store(false, Ordering::SeqCst);
        let runtime = self
            .runtime
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some(rt) = runtime {
            rt.dispatcher.bump_generation();
            // Reject new HTTP callers immediately before cancelling native work.
            rt.server.begin_shutdown();
            rt.locked_use.shutdown();
            rt.driver.close();
            rt.server.finish_shutdown();
        }
        self.vision.dispose();
    }
}

/// Extract `(computerUseLockedUse, computerUseLockedUseDimDisplay)` from a settings JSON value.
pub fn extract_locked_use_flags(settings: &Value) -> (bool, bool) {
    let enabled = settings
        .get("computerUseLockedUse")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let dim_display = settings
        .get("computerUseLockedUseDimDisplay")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    (enabled, dim_display)
}

/// Attach a `SettingsAuthority` commit listener mirroring Locked Computer Use flags onto `service`.
pub fn install_settings_listener(
    service: &Arc<ComputerUseService>,
    settings: &Arc<crate::settings_authority::SettingsAuthority>,
) {
    let cu = Arc::clone(service);
    settings.add_commit_listener(Arc::new(move |commit| {
        cu.apply_settings(commit.sequence, &commit.settings);
    }));
    if let Ok(snapshot) = settings.read_full() {
        service.apply_settings(snapshot.sequence, &Value::Object(snapshot.settings));
    }
}

/// Read initial `(computerUseLockedUse, computerUseLockedUseDimDisplay)` with N-1 SQLite compatibility.
pub fn read_initial_locked_use_flags(
    settings: Option<&crate::settings_authority::SettingsAuthority>,
    db: Option<&crate::db::EmbeddedDb>,
) -> (bool, bool) {
    match crate::settings_authority::read_compat_shared_object(settings, db) {
        Ok((value, _)) => extract_locked_use_flags(&value),
        Err(_) => (false, false),
    }
}

/// Parse the supervisor's `resolveMcpSessionIdentity` RPC outcome into [`McpThreadIdentity`].
pub fn parse_pooled_identity_response(
    outcome: Option<Result<Value, String>>,
) -> Result<Option<McpThreadIdentity>, String> {
    let Some(outcome) = outcome else {
        return Ok(None);
    };
    let value = outcome?;
    if value.is_null() {
        return Ok(None);
    }
    serde_json::from_value(value)
        .map(Some)
        .map_err(|e| e.to_string())
}

/// The preview for a thread. Computer use is observed here and the browser
/// surfaces by the desktop app, so the one that acted last is shown.
pub(crate) fn read_thread_vision(
    computer: Option<&ComputerUseService>,
    desktop: impl Fn(bool) -> Option<Value>,
    thread_id: &str,
    preview: bool,
    streaming: bool,
) -> Option<Value> {
    // Metadata only: asking which one is newer must not capture anything.
    let computer = computer.and_then(|service| {
        let seen = service.read_vision(thread_id, false, streaming)?;
        Some((service, seen["updatedAt"].as_u64()))
    });
    let Some((service, seen)) = computer else {
        return desktop(preview);
    };
    if desktop(false).is_some_and(|other| other["updatedAt"].as_u64() > seen) {
        desktop(preview)
    } else {
        service.read_vision(thread_id, preview, streaming)
    }
}

impl Drop for ComputerUseService {
    fn drop(&mut self) {
        self.dispose();
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::sync::atomic::Ordering;

    use serde_json::{Map, json};

    use super::*;
    use crate::computer_use::dispatch::test_support::MockComputerUseDriver;

    fn post_mcp(info: &ComputerUseMcpInfo, query: &str, body: &str) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", info.port)).expect("connect");
        let target = if query.is_empty() {
            "/mcp".to_owned()
        } else {
            format!("/mcp?{query}")
        };
        let req = format!(
            "POST {target} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            info.port,
            info.token,
            body.len()
        );
        stream.write_all(req.as_bytes()).unwrap();
        stream.flush().unwrap();
        let mut buf = String::new();
        stream.read_to_string(&mut buf).unwrap();
        let status = buf
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        let resp_body = buf.split_once("\r\n\r\n").map_or("", |(_, b)| b).to_owned();
        (status, resp_body)
    }

    #[test]
    fn configure_and_start_returns_none_when_backend_unavailable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let svc = ComputerUseService::new();
        let config = ComputerUseConfig {
            helper_root_dir: dir.path().join("missing-helpers"),
            state_dir: dir.path().join("state"),
            locked_use_resources_dir: None,
            observation_settle_ms: Some(0),
        };
        let res = svc
            .configure_and_start(config, false, false)
            .expect("missing backend is not an error");
        assert!(res.is_none());
        assert!(!svc.is_available());
        assert!(svc.mcp_info().is_none());
    }

    #[test]
    fn stale_settings_cannot_override_locked_use_or_mcp_policy_at_startup() {
        let dir = tempfile::tempdir().expect("tempdir");
        let service = ComputerUseService::new();
        service.apply_settings(
            2,
            &json!({
                "computerUseLockedUse": false,
                "computerUseLockedUseDimDisplay": true,
                "disabledBuiltInMcpServers": {"computer-use": true}
            }),
        );
        service.apply_settings(
            1,
            &json!({
                "computerUseLockedUse": true,
                "computerUseLockedUseDimDisplay": false
            }),
        );
        let config = ComputerUseConfig {
            helper_root_dir: dir.path().to_path_buf(),
            state_dir: dir.path().join("state"),
            locked_use_resources_dir: None,
            observation_settle_ms: Some(0),
        };
        service
            .start_with_driver(
                Arc::new(MockComputerUseDriver::default()),
                &config,
                true,
                false,
            )
            .expect("start");
        service
            .configure_and_start(config, true, false)
            .expect("reuse");
        let pending = service.pending_setting.lock().expect("pending");
        assert_eq!(pending.sequence, Some(2));
        assert_eq!(pending.flags, (false, true));
        drop(pending);
        assert!(
            service
                .session_access("thread", &[])
                .expect("access")
                .is_none()
        );
        service.dispose();
    }

    #[test]
    fn settings_commits_revoke_and_restrict_computer_use_grants() {
        use crate::settings_authority::{SettingsAuthority, SettingsSubject};

        let dir = tempfile::tempdir().expect("tempdir");
        let settings = Arc::new(SettingsAuthority::open(dir.path()).expect("settings"));
        let service = Arc::new(ComputerUseService::new());
        install_settings_listener(&service, &settings);
        let config = ComputerUseConfig {
            helper_root_dir: dir.path().to_path_buf(),
            state_dir: dir.path().join("state"),
            locked_use_resources_dir: None,
            observation_settle_ms: Some(0),
        };
        service
            .start_with_driver(
                Arc::new(MockComputerUseDriver::default()),
                &config,
                false,
                false,
            )
            .expect("start");
        let server = service
            .runtime
            .lock()
            .expect("runtime")
            .as_ref()
            .expect("running")
            .server
            .clone();
        let access = service
            .session_access("thread", &[])
            .expect("access")
            .expect("grant");
        let request = |token: &str, body: &[u8]| {
            server.handle_http_request(
                "POST",
                "/mcp",
                "",
                &[
                    ("host".to_owned(), "127.0.0.1".to_owned()),
                    ("authorization".to_owned(), format!("Bearer {token}")),
                ],
                body,
            )
        };
        let field = |name: &str| SettingsSubject::Field {
            field: name.to_owned(),
        };
        settings
            .update_subject(
                field("disabledBuiltInMcpTools"),
                Some(json!({"computer-use":["press_key"]})),
                None,
                false,
            )
            .expect("restrict");
        assert_eq!(request(&access.token, b"{}").status, 401);
        let restricted = service
            .session_access("thread", &["click".to_owned()])
            .expect("access")
            .expect("grant");
        let reply = request(
            &restricted.token,
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#,
        );
        let reply: Value = serde_json::from_slice(&reply.body).expect("list");
        let tools = reply["result"]["tools"].as_array().expect("tools");
        assert!(
            tools
                .iter()
                .all(|tool| tool["name"] != "press_key" && tool["name"] != "click")
        );
        settings
            .update_subject(
                field("disabledBuiltInMcpServers"),
                Some(json!({"computer-use":true})),
                None,
                false,
            )
            .expect("disable");
        assert_eq!(request(&restricted.token, b"{}").status, 401);
        assert!(
            service
                .session_access("thread", &[])
                .expect("disabled")
                .is_none()
        );
        settings
            .update_subject(
                field("disabledBuiltInMcpServers"),
                Some(json!({})),
                None,
                false,
            )
            .expect("enable");
        assert!(
            service
                .session_access("thread", &[])
                .expect("enabled")
                .is_some()
        );
        service.dispose();
    }

    #[test]
    fn thread_preview_follows_the_surface_that_acted_last() {
        let service = ComputerUseService::new();
        service
            .vision
            .begin("t", "click", None, None)
            .finish(false, None, None);
        let at = service.read_vision("t", false, false).expect("computer")["updatedAt"]
            .as_u64()
            .expect("time");
        let read = |browser_at: u64| {
            read_thread_vision(
                Some(&service),
                |_| Some(json!({ "source": "browser", "updatedAt": browser_at })),
                "t",
                true,
                false,
            )
            .expect("preview")["source"]
                .clone()
        };
        assert_eq!(read(at + 1), "browser");
        assert_eq!(read(at - 1), "computer");
        // A desktop app with nothing to show never hides computer use.
        let alone = read_thread_vision(Some(&service), |_| Some(Value::Null), "t", true, false);
        assert_eq!(alone.expect("preview")["source"], "computer");
    }

    #[test]
    fn service_lifecycle_vision_interrupt_and_dispose() {
        let dir = tempfile::tempdir().expect("tempdir");
        let driver = Arc::new(MockComputerUseDriver::default());
        *driver.window_state.lock().unwrap() = Some(ComputerUseWindowState {
            accessibility: Value::Null,
            mode: Some("passive".to_owned()),
            notes: None,
            screenshots: vec![ComputerUseScreenshot {
                data: "aGVsbG8=".to_owned(),
                mime_type: "image/jpeg".to_owned(),
                extra: Map::new(),
            }],
            window: ComputerUseWindow {
                app: "test.app".to_owned(),
                id: 7.0,
                title: Some("Test window".to_owned()),
                x: None,
                y: None,
                width: None,
                height: None,
                minimized: None,
                extra: Map::new(),
            },
            extra: Map::new(),
        });

        let svc = ComputerUseService::new();
        let events = Arc::new(Mutex::new(Vec::<ComputerUseActivityEvent>::new()));
        let events_sink = Arc::clone(&events);
        svc.set_activity_sink(Some(Arc::new(move |ev| {
            events_sink.lock().unwrap().push(ev);
        })));

        let config = ComputerUseConfig {
            helper_root_dir: dir.path().to_path_buf(),
            state_dir: dir.path().join("state"),
            locked_use_resources_dir: None,
            observation_settle_ms: Some(0),
        };
        let info = svc
            .start_with_driver(
                Arc::clone(&driver) as Arc<dyn ComputerUseDriver>,
                &config,
                false,
                false,
            )
            .expect("start_with_driver");
        assert!(svc.is_available());
        assert_eq!(svc.mcp_info(), Some(info.clone()));

        // Observe a window -> populates ComputerUseVisionStore
        let call = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "get_window_state",
                "arguments": { "window": { "app": "test.app", "id": 7 } }
            }
        });
        let (status, body) = post_mcp(&info, "thread=t1", &call.to_string());
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_ne!(parsed["result"]["isError"], true);

        let vision = svc.read_vision("t1", true, false).expect("vision entry");
        assert_eq!(vision["source"], "computer");
        assert_eq!(vision["target"], "Test window");
        assert_eq!(vision["image"], "data:image/jpeg;base64,aGVsbG8=");

        // Interrupt active actions -> stops vision, disposes driver, refuses tools until enable
        svc.interrupt_active_actions(&["t1".to_owned()]);
        assert_eq!(driver.disposed_count.load(Ordering::SeqCst), 1);

        let click_call = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "click",
                "arguments": { "window": { "app": "test.app", "id": 7 }, "x": 10, "y": 20 }
            }
        });
        let (status2, body2) = post_mcp(&info, "thread=t1", &click_call.to_string());
        assert_eq!(status2, 200);
        let parsed2: Value = serde_json::from_str(&body2).unwrap();
        assert_eq!(parsed2["result"]["isError"], true);

        // Dispose closes driver and tears down listener
        svc.dispose();
        assert!(!svc.is_available());
        assert!(svc.mcp_info().is_none());
        assert_eq!(driver.closed_count.load(Ordering::SeqCst), 1);
    }
}
