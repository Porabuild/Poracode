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
use mcp_http::ComputerUseMcpServer;

pub use types::*;

struct ServiceRuntime {
    info: ComputerUseMcpInfo,
    driver: Arc<dyn ComputerUseDriver>,
    locked_use: Arc<LockedUseCoordinator>,
    dispatcher: Arc<ComputerUseDispatcher>,
    server: Arc<ComputerUseMcpServer>,
}

/// Lifecycle owner for the host's Computer Use MCP server, vision store, and Locked Use state.
pub struct ComputerUseService {
    available: AtomicBool,
    stopping: AtomicBool,
    vision: Arc<ComputerUseVisionStore>,
    activity_sink: Mutex<Option<ActivitySink>>,
    pooled_resolver: Mutex<Option<PooledIdentityResolver>>,
    pending_setting: Mutex<(bool, bool)>,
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
            pending_setting: Mutex::new((false, false)),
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
        *self
            .pending_setting
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = (settings_enabled, dim_display);

        if let Some(existing) = self.mcp_info() {
            if let Some(rt) = self
                .runtime
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
            {
                rt.locked_use
                    .set_setting_flags(settings_enabled, dim_display);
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
        *self
            .pending_setting
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = (settings_enabled, dim_display);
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

        let server = Arc::new(ComputerUseMcpServer::new(Arc::clone(&dispatcher))?);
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
        let locked_use_ref = Arc::clone(&locked_use);
        *self.runtime.lock().unwrap_or_else(|p| p.into_inner()) = Some(ServiceRuntime {
            info: info.clone(),
            driver,
            locked_use,
            dispatcher,
            server,
        });
        let latest = *self
            .pending_setting
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if latest != (settings_enabled, dim_display) {
            locked_use_ref.set_setting_flags_detached(latest.0, latest.1);
        }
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

    /// Whether the Computer Use backend was detected and started.
    pub fn is_available(&self) -> bool {
        self.available.load(Ordering::SeqCst) && !self.stopping.load(Ordering::SeqCst)
    }

    /// Update Locked Computer Use user setting flags immediately without
    /// blocking the caller on helper relock I/O.
    pub fn set_locked_use_setting(&self, enabled: bool, dim_display: bool) {
        *self
            .pending_setting
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = (enabled, dim_display);
        if let Some(lu) = self.locked_use_arc() {
            lu.set_setting_flags_detached(enabled, dim_display);
        }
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
        let (enabled, dim_display) = extract_locked_use_flags(&commit.settings);
        cu.set_locked_use_setting(enabled, dim_display);
    }));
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
