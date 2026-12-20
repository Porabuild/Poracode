//! Provider custody for explicitly delegated subagent runs.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use poracode_supervisor::{SubagentRegistry, SubagentRun, SubagentRunStatus};
use serde_json::Value;
use uuid::Uuid;

use super::providers::{ProviderEventSink, ProviderExecutor, ProviderSessionConfig};

/// A verified parent policy that permits a read-only child without approvals.
#[derive(Clone)]
pub struct SubagentParentPolicy(Arc<AtomicBool>, Option<String>);

impl SubagentParentPolicy {
    pub fn allows_spawn(config: &Value) -> bool {
        matches!(
            config["sandboxMode"].as_str(),
            Some("read-only" | "workspace-write" | "danger-full-access")
        ) && config["approvalPolicy"] == "never"
            && matches!(config["mode"].as_str(), None | Some("agent"))
    }

    pub fn from_config(config: &Value, revoked: Arc<AtomicBool>) -> Result<Self, String> {
        if !Self::allows_spawn(config) {
            return Err("Parent policy cannot be safely delegated.".into());
        }
        if revoked.load(Ordering::Acquire) {
            return Err("Delegation grant was revoked.".into());
        }
        Ok(Self(revoked, None))
    }

    pub fn with_wsl(mut self, distro: &str) -> Result<Self, String> {
        self.1 = Some(super::wsl::validate_distro_name(distro)?.to_owned());
        Ok(self)
    }
}

pub(super) fn wsl_distro(location: &Value, config: &Value) -> Option<String> {
    let mut selected: Option<&str> = None;
    for source in [location, &config["executionEnvironment"]] {
        if source["kind"] == "wsl" {
            let distro = super::wsl::validate_distro_name(source["distro"].as_str()?).ok()?;
            if selected.is_some_and(|prior| !prior.eq_ignore_ascii_case(distro)) {
                return None;
            }
            selected = Some(distro);
        }
    }
    selected.map(str::to_owned)
}

fn wsl_cwd(distro: &str, cwd: &str) -> Result<String, String> {
    let path = if let Some((owner, path)) = super::wsl::parse_wsl_unc_path(cwd) {
        if !owner.eq_ignore_ascii_case(distro) {
            return Err("Delegated directory belongs to another distribution.".into());
        }
        path
    } else {
        super::wsl::windows_path_to_wsl_mnt(cwd).unwrap_or_else(|| cwd.to_owned())
    };
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || path.split('/').any(|part| part == "..")
    {
        return Err("Invalid delegated WSL directory.".into());
    }
    Ok(path)
}

fn restricted_child_config(
    policy: &SubagentParentPolicy,
    child_id: &str,
    model: Option<&str>,
    cwd: &str,
) -> Result<ProviderSessionConfig, String> {
    if policy.0.load(Ordering::Acquire) {
        return Err("Delegation grant was revoked.".into());
    }
    let cwd = match policy.1.as_deref() {
        Some(distro) => wsl_cwd(distro, cwd)?,
        None => cwd.to_owned(),
    };
    let mut config = ProviderSessionConfig::new("codex", child_id, &cwd);
    if let Some(distro) = policy.1.as_deref() {
        config.extra = serde_json::json!({
            "projectLocation": {"kind":"wsl", "distro":distro, "linuxPath":cwd},
            "config": {"executionEnvironment": {"kind":"wsl", "distro":distro}}
        });
    }
    config.model = model.map(str::to_owned);
    config.sandbox_mode = Some("read-only".into());
    config.approval_mode = Some("never".into());
    config.restricted_mcp = true;
    config.args_override = Some(vec![
        "-c".into(),
        "web_search=\"disabled\"".into(),
        "app-server".into(),
    ]);
    Ok(config)
}

struct RunState {
    outcome: Option<SubagentRunStatus>,
    start_gate: Arc<Mutex<()>>,
    retry_close: bool,
    revoked: Arc<AtomicBool>,
}

struct Shared {
    registry: Arc<SubagentRegistry>,
    live: Mutex<HashMap<String, RunState>>,
    changed: Condvar,
    stopping: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

struct RunSink {
    shared: Arc<Shared>,
    run_id: String,
    child_id: String,
}

impl RunSink {
    fn finish(&self, status: SubagentRunStatus) {
        let mut live = lock(&self.shared.live);
        if let Some(run) = live.get_mut(&self.run_id) {
            run.outcome.get_or_insert(status);
            self.shared.changed.notify_all();
        }
    }
}

impl ProviderEventSink for RunSink {
    fn on_runtime_event(&self, event: Value) {
        if event["threadId"] != self.child_id {
            return;
        }
        let live = lock(&self.shared.live);
        if !live
            .get(&self.run_id)
            .is_some_and(|run| run.outcome.is_none())
        {
            return;
        }
        if event["type"] == "content.delta" && event["stream"] == "assistant_text" {
            if let Some(delta) = event["delta"].as_str() {
                let _ = self.shared.registry.append_transcript(&self.run_id, delta);
            }
        } else if event["type"] == "turn.completed" {
            let status = match event["state"].as_str() {
                Some("completed") => SubagentRunStatus::Completed,
                Some("interrupted" | "cancelled") => SubagentRunStatus::Cancelled,
                _ => SubagentRunStatus::Failed,
            };
            drop(live);
            self.finish(status);
        }
    }

    fn on_exit(&self, _: Option<i32>, _: Option<&str>) {
        self.finish(SubagentRunStatus::Failed);
    }
}

/// Owns provider sessions until their worker has closed them.
pub struct SubagentRuns {
    shared: Arc<Shared>,
    executor: Arc<ProviderExecutor>,
}

impl SubagentRuns {
    pub fn new(registry: Arc<SubagentRegistry>, executor: Arc<ProviderExecutor>) -> Self {
        Self {
            shared: Arc::new(Shared {
                registry,
                live: Mutex::new(HashMap::new()),
                changed: Condvar::new(),
                stopping: AtomicBool::new(false),
            }),
            executor,
        }
    }

    /// The caller resolves the provider and model from the current authorized roster.
    pub fn spawn(
        &self,
        parent: &str,
        policy: SubagentParentPolicy,
        model: Option<&str>,
        cwd: &str,
        prompt: &str,
        label: &str,
    ) -> Result<String, String> {
        if cwd.trim().is_empty()
            || prompt.trim().is_empty()
            || prompt.len() > 256 * 1024
            || label.len() > 1024
        {
            return Err("Only a validated Codex read-only delegation is supported.".into());
        }
        let run_id = Uuid::new_v4().to_string();
        let child_id = Uuid::new_v4().to_string();
        let config = restricted_child_config(&policy, &child_id, model, cwd)?;
        let start_gate = Arc::new(Mutex::new(()));
        let mut live = lock(&self.shared.live);
        if self.shared.stopping.load(Ordering::Acquire)
            || policy.0.load(Ordering::Acquire)
            || live.len() >= 128
        {
            return Err("Delegation is revoked or at capacity.".into());
        }
        self.shared
            .registry
            .register(parent, &run_id, &child_id, label)
            .map_err(|e| e.to_string())?;
        live.insert(
            run_id.clone(),
            RunState {
                outcome: None,
                start_gate: Arc::clone(&start_gate),
                retry_close: false,
                revoked: Arc::clone(&policy.0),
            },
        );
        let shared = Arc::clone(&self.shared);
        let executor = Arc::clone(&self.executor);
        let worker_id = run_id.clone();
        let prompt = prompt.to_owned();
        let spawned = std::thread::Builder::new()
            .name("subagent-run".into())
            .spawn(move || {
                let sink = Arc::new(RunSink {
                    shared: Arc::clone(&shared),
                    run_id: worker_id.clone(),
                    child_id,
                });
                let opened = if shared.stopping.load(Ordering::Acquire)
                    || policy.0.load(Ordering::Acquire)
                    || !lock(&shared.live)
                        .get(&worker_id)
                        .is_some_and(|run| run.outcome.is_none())
                {
                    Err("Delegation revoked.".into())
                } else {
                    executor.open_session(config, sink.clone())
                };
                match opened {
                    Ok(handle) => {
                        // A cancellation during startup is observed before dispatch.
                        {
                            let _gate = lock(&start_gate);
                            let should_start = !shared.stopping.load(Ordering::Acquire)
                                && !policy.0.load(Ordering::Acquire)
                                && lock(&shared.live)
                                    .get(&worker_id)
                                    .is_some_and(|run| run.outcome.is_none());
                            if !should_start {
                                sink.finish(SubagentRunStatus::Cancelled);
                            }
                            if should_start && handle.start_turn(&worker_id, &prompt, None).is_err()
                            {
                                sink.finish(SubagentRunStatus::Failed);
                            }
                        }
                        let mut live = lock(&shared.live);
                        let deadline = Instant::now() + Duration::from_secs(30 * 60);
                        while live
                            .get(&worker_id)
                            .is_some_and(|run| run.outcome.is_none())
                        {
                            let remaining = deadline.saturating_duration_since(Instant::now());
                            if remaining.is_zero() {
                                if let Some(run) = live.get_mut(&worker_id) {
                                    run.outcome = Some(SubagentRunStatus::Failed);
                                }
                                break;
                            }
                            (live, _) = shared
                                .changed
                                .wait_timeout(live, remaining)
                                .unwrap_or_else(|e| e.into_inner());
                        }
                        drop(live);
                        // Closing can join the provider event reader, so never close from a callback.
                        loop {
                            if handle.close().is_ok() {
                                finish_worker(&shared, &worker_id);
                                break;
                            }
                            // Keep custody of an unconfirmed close. A later cancellation
                            // retries it without spinning or admitting a replacement.
                            let mut live = lock(&shared.live);
                            if let Some(run) = live.get_mut(&worker_id) {
                                run.outcome = Some(SubagentRunStatus::Failed);
                            }
                            while live.get(&worker_id).is_some_and(|run| !run.retry_close) {
                                live = shared.changed.wait(live).unwrap_or_else(|e| e.into_inner());
                            }
                            if let Some(run) = live.get_mut(&worker_id) {
                                run.retry_close = false;
                            }
                        }
                    }
                    Err(_) => {
                        sink.finish(if policy.0.load(Ordering::Acquire) {
                            SubagentRunStatus::Cancelled
                        } else {
                            SubagentRunStatus::Failed
                        });
                        finish_worker(&shared, &worker_id);
                    }
                }
            });
        if spawned.is_err() {
            live.remove(&run_id);
            let _ = self
                .shared
                .registry
                .settle(&run_id, SubagentRunStatus::Failed);
            self.shared.changed.notify_all();
            return Err("Could not start subagent worker.".into());
        }
        Ok(run_id)
    }

    /// Wait for all or any owned runs, returning snapshots on timeout.
    pub fn wait(
        &self,
        parent: &str,
        ids: &[String],
        timeout: Duration,
        any: bool,
    ) -> Result<Vec<SubagentRun>, String> {
        if ids.is_empty() || ids.len() > 128 || timeout > Duration::from_secs(480) {
            return Err("Invalid run count or wait timeout.".into());
        }
        let deadline = Instant::now()
            .checked_add(timeout)
            .ok_or("Invalid wait timeout.")?;
        let mut live = lock(&self.shared.live);
        loop {
            let summaries = self.shared.registry.summaries_for_parent(parent);
            let statuses: Vec<_> = ids
                .iter()
                .map(|id| {
                    summaries
                        .iter()
                        .find(|run| run.run_id == *id)
                        .map(|run| run.status)
                        .ok_or_else(|| "Unknown or unowned subagent run.".to_owned())
                })
                .collect::<Result<_, _>>()?;
            let settled = |status: &SubagentRunStatus| status.is_terminal();
            if (if any {
                statuses.iter().any(settled)
            } else {
                statuses.iter().all(settled)
            }) || Instant::now() >= deadline
            {
                return ids
                    .iter()
                    .map(|id| {
                        self.shared
                            .registry
                            .run_tail(id, 16_000.min(65_536 / ids.len()))
                            .ok_or_else(|| "Unknown or unowned subagent run.".to_owned())
                    })
                    .collect();
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            let (next, _) = self
                .shared
                .changed
                .wait_timeout(live, remaining)
                .unwrap_or_else(|e| e.into_inner());
            live = next;
        }
    }

    /// Request cancellation of an owned run. Retirement remains with its worker.
    pub fn cancel(&self, parent: &str, id: &str) -> Result<(), String> {
        if !self
            .shared
            .registry
            .summaries_for_parent(parent)
            .iter()
            .any(|run| run.run_id == id)
        {
            return Err("Unknown or unowned subagent run.".into());
        }
        self.cancel_run(id);
        Ok(())
    }

    fn cancel_run(&self, id: &str) {
        cancel_run(&self.shared, id);
    }

    /// Cancel only runs admitted under this exact revoked grant generation.
    pub fn cancel_grant(&self, revoked: &Arc<AtomicBool>) {
        revoked.store(true, Ordering::Release);
        cancel_grant_runs(&self.shared, revoked);
    }

    /// Stop admission and wait at most five seconds for provider retirement.
    pub fn shutdown(&self) -> bool {
        let mut live = lock(&self.shared.live);
        self.shared.stopping.store(true, Ordering::Release);
        for run in live.values_mut() {
            run.outcome.get_or_insert(SubagentRunStatus::Cancelled);
            run.retry_close = true;
        }
        self.shared.changed.notify_all();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !live.is_empty() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            (live, _) = self
                .shared
                .changed
                .wait_timeout(live, remaining)
                .unwrap_or_else(|e| e.into_inner());
        }
        true
    }
}

fn cancel_run(shared: &Shared, id: &str) {
    let gate = lock(&shared.live)
        .get(id)
        .map(|run| Arc::clone(&run.start_gate));
    let Some(gate) = gate else {
        return;
    };
    let _gate = lock(&gate);
    let mut live = lock(&shared.live);
    if let Some(run) = live.get_mut(id) {
        run.outcome.get_or_insert(SubagentRunStatus::Cancelled);
        run.retry_close = true;
        shared.changed.notify_all();
    }
}

fn cancel_grant_runs(shared: &Shared, revoked: &Arc<AtomicBool>) {
    let ids: Vec<_> = lock(&shared.live)
        .iter()
        .filter(|(_, run)| Arc::ptr_eq(&run.revoked, revoked))
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        cancel_run(shared, &id);
    }
}

fn finish_worker(shared: &Shared, id: &str) {
    let mut live = lock(&shared.live);
    let status = live
        .remove(id)
        .and_then(|run| run.outcome)
        .unwrap_or(SubagentRunStatus::Failed);
    let _ = shared.registry.settle(id, status);
    shared.changed.notify_all();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn restricted_wsl_child_preserves_identity_without_native_fallback() -> Result<(), String> {
        let revoked = Arc::new(AtomicBool::new(false));
        let policy = SubagentParentPolicy::from_config(
            &json!({"sandboxMode":"workspace-write", "approvalPolicy":"never"}),
            Arc::clone(&revoked),
        )?
        .with_wsl("Ubuntu")?;
        for (cwd, expected) in [
            (r"\\wsl.localhost\Ubuntu\home\user\repo", "/home/user/repo"),
            (r"C:\work\repo", "/mnt/c/work/repo"),
            ("/home/user/repo", "/home/user/repo"),
        ] {
            let child = restricted_child_config(&policy, "child", Some("model"), cwd)?;
            assert_eq!(child.provider_id, "codex");
            assert_eq!(child.thread_id, "child");
            assert_eq!(child.cwd, expected);
            assert_eq!(child.model.as_deref(), Some("model"));
            assert_eq!(child.sandbox_mode.as_deref(), Some("read-only"));
            assert_eq!(child.approval_mode.as_deref(), Some("never"));
            assert!(child.restricted_mcp);
            assert!(child.mcp_servers.is_empty() && child.user_mcp_servers.is_empty());
            assert!(child.env.is_empty());
            assert_eq!(child.extra["projectLocation"]["distro"], "Ubuntu");
            assert_eq!(child.extra["projectLocation"]["linuxPath"], expected);
            assert_eq!(
                child.extra["config"]["executionEnvironment"]["distro"],
                "Ubuntu"
            );
            assert_eq!(
                child.args_override.as_deref(),
                Some(
                    &[
                        "-c".to_owned(),
                        "web_search=\"disabled\"".to_owned(),
                        "app-server".to_owned()
                    ][..]
                )
            );
            let launch = super::super::providers::codex_wsl_command(
                &child.extra["projectLocation"],
                &child.extra["config"],
                &child.cwd,
                "codex",
                child
                    .args_override
                    .as_deref()
                    .ok_or("missing child arguments")?,
                &child.env,
            );
            #[cfg(windows)]
            assert!(launch?.is_some());
            #[cfg(not(windows))]
            assert!(launch.is_err());
        }
        assert!(
            restricted_child_config(&policy, "child", None, r"\\wsl$\Debian\home\user").is_err()
        );
        revoked.store(true, Ordering::Release);
        assert!(restricted_child_config(&policy, "child", None, "/home/user/repo").is_err());
        Ok(())
    }

    #[test]
    fn wsl_delegation_uses_only_the_matching_trusted_distribution() {
        let location = json!({"kind":"wsl", "distro":"Ubuntu"});
        assert_eq!(wsl_distro(&location, &json!({})).as_deref(), Some("Ubuntu"));
        assert_eq!(
            wsl_distro(
                &json!({}),
                &json!({"executionEnvironment":{"kind":"wsl","distro":"Ubuntu"}})
            )
            .as_deref(),
            Some("Ubuntu")
        );
        assert!(
            wsl_distro(
                &location,
                &json!({"executionEnvironment":{"kind":"wsl","distro":"Debian"}})
            )
            .is_none()
        );
        assert!(wsl_distro(&json!({"kind":"wsl","distro":"--invalid"}), &json!({})).is_none());
        assert_eq!(
            wsl_cwd("Ubuntu", r"\\wsl.localhost\Ubuntu\home\test").as_deref(),
            Ok("/home/test")
        );
        assert_eq!(
            wsl_cwd("Ubuntu", r"C:\work\repo").as_deref(),
            Ok("/mnt/c/work/repo")
        );
        assert_eq!(wsl_cwd("Ubuntu", "/home/test").as_deref(), Ok("/home/test"));
        for cwd in [
            r"\\wsl$\Debian\home\test",
            "/home/../other",
            "//server/share",
            "relative",
            "/bad\npath",
        ] {
            assert!(wsl_cwd("Ubuntu", cwd).is_err());
        }
    }

    #[test]
    fn parent_policy_requires_known_restricted_approval_and_live_grant() {
        let revoked = Arc::new(AtomicBool::new(false));
        assert!(
            SubagentParentPolicy::from_config(
                &json!({"sandboxMode":"workspace-write", "approvalPolicy":"never"}),
                Arc::clone(&revoked),
            )
            .is_ok()
        );
        for config in [
            json!({}),
            json!({"sandboxMode":"read-only", "approvalPolicy":"on-request"}),
            json!({"sandboxMode":"unknown", "approvalPolicy":"never"}),
            json!({"sandboxMode":"read-only", "approvalPolicy":"never", "mode":"plan"}),
        ] {
            assert!(SubagentParentPolicy::from_config(&config, Arc::clone(&revoked)).is_err());
        }
        revoked.store(true, Ordering::Release);
        assert!(
            SubagentParentPolicy::from_config(
                &json!({"sandboxMode":"read-only", "approvalPolicy":"never"}),
                revoked,
            )
            .is_err()
        );
    }

    #[test]
    fn sink_rejects_foreign_and_late_events_and_settles_after_retirement() {
        let registry = Arc::new(SubagentRegistry::default());
        assert!(
            registry
                .register("parent", "run", "child", "review")
                .is_ok()
        );
        let shared = Arc::new(Shared {
            registry: Arc::clone(&registry),
            live: Mutex::new(HashMap::from([(
                "run".into(),
                RunState {
                    outcome: None,
                    start_gate: Arc::new(Mutex::new(())),
                    retry_close: false,
                    revoked: Arc::new(AtomicBool::new(false)),
                },
            )])),
            changed: Condvar::new(),
            stopping: AtomicBool::new(false),
        });
        let sink = RunSink {
            shared: Arc::clone(&shared),
            run_id: "run".into(),
            child_id: "child".into(),
        };
        for (thread, delta) in [("other", "ignored"), ("child", "answer")] {
            sink.on_runtime_event(json!({"type":"content.delta", "threadId":thread, "stream":"assistant_text", "delta":delta}));
        }
        sink.on_runtime_event(
            json!({"type":"turn.completed", "threadId":"child", "state":"completed"}),
        );
        sink.on_runtime_event(json!({"type":"content.delta", "threadId":"child", "stream":"assistant_text", "delta":"late"}));
        let run = registry.run("run");
        assert_eq!(
            run.as_ref().map(|run| run.status()),
            Some(SubagentRunStatus::Running)
        );
        assert_eq!(
            run.as_ref().map(|run| run.transcript_tail()),
            Some("answer")
        );
        finish_worker(&shared, "run");
        assert_eq!(
            registry.run("run").map(|run| run.status()),
            Some(SubagentRunStatus::Completed)
        );
    }

    #[test]
    fn cancellation_only_targets_the_matching_grant_generation() {
        let grant = Arc::new(AtomicBool::new(false));
        let other = Arc::new(AtomicBool::new(false));
        let shared = Shared {
            registry: Arc::new(SubagentRegistry::default()),
            live: Mutex::new(HashMap::from([
                (
                    "a".into(),
                    RunState {
                        outcome: None,
                        start_gate: Arc::new(Mutex::new(())),
                        retry_close: false,
                        revoked: Arc::clone(&grant),
                    },
                ),
                (
                    "b".into(),
                    RunState {
                        outcome: None,
                        start_gate: Arc::new(Mutex::new(())),
                        retry_close: false,
                        revoked: Arc::clone(&other),
                    },
                ),
            ])),
            changed: Condvar::new(),
            stopping: AtomicBool::new(false),
        };
        cancel_grant_runs(&shared, &grant);
        assert!(!grant.load(Ordering::Acquire));
        let live = lock(&shared.live);
        assert_eq!(live["a"].outcome, Some(SubagentRunStatus::Cancelled));
        assert_eq!(live["b"].outcome, None);
        assert!(!live["b"].retry_close);
    }
}
