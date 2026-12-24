use super::{
    MAX_ENVIRONMENTS, check_environment_id_collisions, check_expected_revision, identity,
    load_store, lock_for, node_environment_projection, observed, observed::Failure, records, store,
    store_error, trust,
};
use crate::forward_registry::ForwardLifetime;
use crate::http_v3::{V3Request, V3Response};
use crate::managed_ssh::{EnvironmentConnectError, ManagedSshService};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Condvar;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub(super) struct Target {
    pub endpoint: String,
    pub identity: (String, String),
    pub lifetime: ForwardLifetime,
}

#[derive(Clone, Default)]
pub struct EnvironmentReconnectSuppression(Arc<Mutex<HashSet<String>>>);

#[derive(Clone, Default)]
pub struct EnvironmentRuntime {
    pub(crate) permit: Option<crate::ownership::EnvironmentWritePermit>,
    pub(crate) media: Arc<crate::http::environment_media_grants::Grants>,
    pub(crate) ssh: Option<Arc<ManagedSshService>>,
    endpoints: Arc<Mutex<HashMap<String, Target>>>,
    busy: Arc<Mutex<HashMap<String, Active>>>,
    retired: Arc<Condvar>,
    reconnects: Arc<Reconnects>,
    pub(crate) suppression: EnvironmentReconnectSuppression,
    /// Environments whose next connect may replace the running remote server.
    /// Only an explicit upgrade adds one, and one connect consumes it.
    upgrades: Arc<Mutex<std::collections::HashSet<String>>>,
    observed: Arc<observed::Observations>,
}

fn busy() -> V3Response {
    V3Response::error(
        409,
        "environment_busy",
        "An environment operation is already in progress.",
    )
}

fn retryable(response: &V3Response) -> bool {
    response.status >= 500
        || (response.status == 409
            && serde_json::from_slice::<Value>(&response.body)
                .is_ok_and(|body| body["error"]["code"] == "environment_busy"))
}

fn unavailable() -> V3Response {
    V3Response::error(
        503,
        "environment_management_unavailable",
        "The host environment runtime is unavailable.",
    )
}

fn conflict() -> V3Response {
    V3Response::error(
        409,
        "environment_revision_conflict",
        "Environment changed concurrently. Reload and retry.",
    )
}

fn check_admission_record(
    root: &Path,
    id: Option<&str>,
    previous: Option<&Value>,
) -> Result<(), V3Response> {
    let Some(id) = id else { return Ok(()) };
    let lock = lock_for(root);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let records = store::read(root).map_err(|_| unavailable())?;
    if records.get(id) != previous {
        return Err(conflict());
    }
    Ok(())
}

#[derive(Default)]
struct Reconnects {
    state: Mutex<ReconnectState>,
    changed: Condvar,
}

#[derive(Default)]
struct ReconnectState {
    root: Option<PathBuf>,
    stopping: bool,
    workers: usize,
    entries: HashMap<String, Reconnect>,
    cancelled_before_start: HashSet<String>,
}

struct Reconnect {
    cancel: Arc<AtomicBool>,
    due: Instant,
    attempts: u32,
    active: bool,
}

struct ReconnectWorker<'a> {
    reconnects: &'a Reconnects,
    counted: bool,
}

impl ReconnectWorker<'_> {
    fn finish(&mut self, state: &mut ReconnectState) {
        state.workers -= 1;
        self.counted = false;
        self.reconnects.changed.notify_all();
    }
}

impl Drop for ReconnectWorker<'_> {
    fn drop(&mut self) {
        if self.counted {
            let mut state = self
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            self.finish(&mut state);
        }
    }
}

struct Active {
    connection: Option<Arc<AtomicBool>>,
    disconnecting: bool,
}

struct Operation<'a> {
    runtime: &'a EnvironmentRuntime,
    key: String,
    disconnect: bool,
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        let mut active = self.runtime.busy.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = active.get_mut(&self.key) {
            if self.disconnect {
                slot.disconnecting = false;
            } else {
                slot.connection = None;
            }
            if !slot.disconnecting && slot.connection.is_none() {
                active.remove(&self.key);
            }
        }
        self.runtime.retired.notify_all();
    }
}

fn reconnect_after_change(route: &str, previous: Option<&Value>, result: &Value) -> bool {
    matches!(
        route,
        "environment-adopt-legacy" | "environment-upgrade" | "environment-trust-accept"
    ) || previous.is_some_and(|old| {
        ["target", "port", "credentialRef", "desired"]
            .iter()
            .any(|key| old[*key] != result[*key])
    })
}

impl EnvironmentRuntime {
    /// Start host-owned reconnect workers after the server has acquired its write permit.
    pub fn start(&self, root: &Path) {
        if !self.configured() || self.permit.as_ref().and_then(|p| p.acquire(root)).is_none() {
            return;
        }
        let mut state = self
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.root.is_some() || state.workers != 0 {
            return;
        }
        let Ok(records) = store::read(root) else {
            return;
        };
        let Ok(native) = load_store(root) else { return };
        if check_environment_id_collisions(&native, &records).is_err()
            || native.len() + records.len() > MAX_ENVIRONMENTS
        {
            return;
        }
        state.root = Some(root.to_path_buf());
        state.stopping = false;
        self.schedule_startup_locked(&mut state, &records);
    }

    fn schedule_startup_locked(
        &self,
        state: &mut ReconnectState,
        records: &serde_json::Map<String, Value>,
    ) {
        for record in records.values() {
            if !record["environmentId"]
                .as_str()
                .is_some_and(|id| state.cancelled_before_start.contains(id))
            {
                self.schedule_reconnect_locked(state, record);
            }
        }
        state.cancelled_before_start.clear();
    }

    /// Cancel only this listener's environments, leaving other SSH owners intact.
    pub fn shutdown(&self) {
        {
            let mut state = self
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            state.stopping = true;
            state.root = None;
            for entry in state.entries.values() {
                entry.cancel.store(true, Ordering::Release);
            }
            state.entries.clear();
            self.reconnects.changed.notify_all();
        }
        let mut active = std::collections::HashSet::new();
        {
            let busy = self.busy.lock().unwrap_or_else(|e| e.into_inner());
            for (id, slot) in busy.iter() {
                if let Some(flag) = &slot.connection {
                    flag.store(true, Ordering::Release);
                    active.insert(id.clone());
                }
            }
            self.retired.notify_all();
        }
        active.extend(
            self.endpoints
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .drain()
                .map(|(id, _)| id),
        );
        if let Some(ssh) = &self.ssh {
            for id in active {
                let _ = ssh.disconnect_environment(&json!({"environmentId": id}));
            }
        }

        let state = self
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let (state, workers_wait) = self
            .reconnects
            .changed
            .wait_timeout_while(state, Duration::from_secs(15), |state| state.workers != 0)
            .unwrap_or_else(|e| e.into_inner());
        if workers_wait.timed_out() {
            eprintln!("environment reconnect workers did not stop before the deadline");
        }
        drop(state);
        let busy = self.busy.lock().unwrap_or_else(|e| e.into_inner());
        let (busy, operations_wait) = self
            .retired
            .wait_timeout_while(busy, Duration::from_secs(15), |busy| !busy.is_empty())
            .unwrap_or_else(|e| e.into_inner());
        if operations_wait.timed_out() {
            eprintln!("environment operations did not stop before the deadline");
        }
        drop(busy);
    }

    fn schedule_reconnect(&self, record: &Value) {
        let mut state = self
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.stopping {
            return;
        }
        if record["desired"] == "enabled"
            && record["trust"]["state"] == "pinned"
            && let Some(id) = record["environmentId"].as_str()
        {
            self.suppression
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(id);
        }
        if state.root.is_none()
            && !state.stopping
            && record["desired"] == "enabled"
            && record["trust"]["state"] == "pinned"
            && let Some(id) = record["environmentId"].as_str()
        {
            state.cancelled_before_start.remove(id);
        }
        self.schedule_reconnect_locked(&mut state, record);
    }

    fn schedule_reconnect_locked(&self, state: &mut ReconnectState, record: &Value) {
        if record["desired"] != "enabled" || record["trust"]["state"] != "pinned" {
            return;
        }
        let Some(id) = record["environmentId"].as_str() else {
            return;
        };
        if self
            .suppression
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(id)
            || state.stopping
            || state.root.is_none()
        {
            return;
        }
        state
            .entries
            .entry(id.to_owned())
            .or_insert_with(|| Reconnect {
                cancel: Arc::new(AtomicBool::new(false)),
                due: Instant::now(),
                attempts: 0,
                active: false,
            });
        let wanted = state.entries.len().min(2);
        while state.workers < wanted {
            let runtime = self.clone();
            state.workers += 1;
            if std::thread::Builder::new()
                .name("environment-reconnect".into())
                .spawn(move || runtime.reconnect_worker())
                .is_err()
            {
                state.workers -= 1;
                break;
            }
        }
        self.reconnects.changed.notify_all();
    }

    /// An explicit upgrade of a connectable environment permits one replacing
    /// connect. A change to where or whether it connects withdraws that.
    fn note_upgrade(&self, route: &str, id: &str, previous: Option<&Value>, result: &Value) {
        if route == "environment-upgrade"
            && result["desired"] == "enabled"
            && result["trust"]["state"] == "pinned"
        {
            self.upgrades
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.to_owned());
        } else if previous.is_some_and(|old| {
            ["target", "port", "credentialRef", "desired", "trust"]
                .iter()
                .any(|key| old[*key] != result[*key])
        }) {
            self.take_upgrade(id);
        }
    }

    fn take_upgrade(&self, id: &str) -> bool {
        self.upgrades
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)
    }

    fn cancel_reconnect(&self, id: &str) {
        let mut state = self
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.root.is_none() && !state.stopping {
            state.cancelled_before_start.insert(id.to_owned());
        }
        if let Some(entry) = state.entries.remove(id) {
            entry.cancel.store(true, Ordering::Release);
        }
        self.reconnects.changed.notify_all();
    }

    fn reconnect_worker(&self) {
        let mut worker = ReconnectWorker {
            reconnects: &self.reconnects,
            counted: true,
        };
        loop {
            let (root, id, cancel) = {
                let mut state = self
                    .reconnects
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                loop {
                    if state.stopping || !state.entries.values().any(|entry| !entry.active) {
                        worker.finish(&mut state);
                        return;
                    }
                    let next = state
                        .entries
                        .iter()
                        .filter(|(_, entry)| !entry.active)
                        .min_by_key(|(_, entry)| entry.due)
                        .map(|(id, entry)| (id.clone(), entry.due));
                    if let Some((id, due)) = next {
                        if due <= Instant::now() {
                            let Some(root) = state.root.clone() else {
                                worker.finish(&mut state);
                                return;
                            };
                            let Some(entry) = state.entries.get_mut(&id) else {
                                continue;
                            };
                            entry.active = true;
                            break (root, id, Arc::clone(&entry.cancel));
                        }
                        let delay = due.saturating_duration_since(Instant::now());
                        state = self
                            .reconnects
                            .changed
                            .wait_timeout(state, delay)
                            .unwrap_or_else(|e| e.into_inner())
                            .0;
                    } else {
                        worker.finish(&mut state);
                        return;
                    }
                }
            };
            let result = store::read(&root)
                .ok()
                .and_then(|records| records.get(&id).cloned())
                .filter(|record| {
                    record["desired"] == "enabled"
                        && record["trust"]["state"] == "pinned"
                        && self.target(record).is_none()
                })
                .map(|record| {
                    let request = V3Request {
                        method: "POST",
                        path: "",
                        query: &[],
                        headers: &[],
                        body: &[],
                    };
                    self.handle_with_cancel(
                        &root,
                        "environment-connect",
                        Some(&id),
                        &request,
                        Some(record),
                        Some(Arc::clone(&cancel)),
                    )
                });
            let retry = matches!(result, Some(Err(ref response)) if retryable(response));
            let mut state = self
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = state.entries.get_mut(&id)
                && Arc::ptr_eq(&entry.cancel, &cancel)
            {
                entry.attempts += 1;
                if retry && entry.attempts < 5 && !cancel.load(Ordering::Acquire) {
                    entry.active = false;
                    entry.due = Instant::now() + Duration::from_secs(1 << (entry.attempts - 1));
                } else {
                    state.entries.remove(&id);
                }
            }
            self.reconnects.changed.notify_all();
        }
    }

    pub(crate) fn configured(&self) -> bool {
        self.permit.is_some() && self.ssh.as_ref().is_some_and(|ssh| ssh.is_configured())
    }

    pub(super) fn target(&self, record: &Value) -> Option<Target> {
        let id = record["environmentId"].as_str()?;
        let target = self
            .endpoints
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)?
            .clone();
        if record["desired"] != "enabled"
            || record["trust"]["state"] != "pinned"
            || record["childIdentity"]["desktopId"].as_str() != Some(target.identity.1.as_str())
            || !self
                .ssh
                .as_ref()?
                .environment_lifetime(record, &target.endpoint)?
                .same_instance(&target.lifetime)
        {
            return None;
        }
        Some(target)
    }

    pub(super) fn project(&self, record: &Value) -> Result<Value, V3Response> {
        let mut projection = node_environment_projection(record).ok_or_else(unavailable)?;
        if self.target(record).is_some() {
            projection["state"] = json!("connected");
        } else {
            self.observed.overlay(record, &mut projection);
        }
        Ok(projection)
    }

    fn observe_refusal(&self, id: &str, error: &EnvironmentConnectError, cancelled: &AtomicBool) {
        if cancelled.load(Ordering::Acquire) {
            self.observed.forget(id);
            return;
        }
        let (failure, reason) = match error {
            EnvironmentConnectError::HostKeyMismatch => (Failure::HostKeyMismatch, None),
            EnvironmentConnectError::Explained(reason) => {
                (Failure::Transport, Some(reason.as_str()))
            }
            EnvironmentConnectError::Failed => (Failure::Transport, None),
        };
        self.observed.failed(id, failure, reason);
    }

    fn retire(&self, record: &Value) -> Result<(), V3Response> {
        let id = record["environmentId"].as_str().ok_or_else(unavailable)?;
        let state = self
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.stopping {
            return Err(conflict());
        }
        if let Some(ssh) = &self.ssh {
            ssh.disconnect_environment(record)
                .map_err(|_| unavailable())?;
        }
        self.endpoints
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        Ok(())
    }

    fn admit_current(
        &self,
        root: &Path,
        route: &str,
        id: Option<&str>,
        previous: Option<&Value>,
        cancelled: &Arc<AtomicBool>,
        metadata_only: bool,
    ) -> Result<(Operation<'_>, bool), V3Response> {
        let lock = lock_for(root);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let records = store::read(root).map_err(|_| unavailable())?;
        if id.and_then(|id| records.get(id)) != previous {
            return Err(conflict());
        }
        if metadata_only {
            return self.reserve(id, cancelled, false, false, false);
        }
        self.admit(route, id, cancelled, false)
    }

    fn admit(
        &self,
        route: &str,
        id: Option<&str>,
        cancelled: &Arc<AtomicBool>,
        scheduled: bool,
    ) -> Result<(Operation<'_>, bool), V3Response> {
        let connecting = matches!(route, "environment-connect" | "environment-pairing");
        let disconnect = matches!(
            route,
            "environment-disconnect"
                | "environment-update"
                | "environment-delete"
                | "environment-trust-accept"
        );
        self.reserve(id, cancelled, scheduled, connecting, disconnect)
    }

    fn reserve(
        &self,
        id: Option<&str>,
        cancelled: &Arc<AtomicBool>,
        scheduled: bool,
        connecting: bool,
        disconnect: bool,
    ) -> Result<(Operation<'_>, bool), V3Response> {
        let key = id.unwrap_or("create").to_owned();
        let interrupted = {
            let mut active = self.busy.lock().unwrap_or_else(|e| e.into_inner());
            if self
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .stopping
            {
                return Err(unavailable());
            }
            if scheduled && cancelled.load(Ordering::Acquire) {
                return Err(conflict());
            }
            if let Some(slot) = active.get_mut(&key) {
                let Some(flag) = &slot.connection else {
                    return Err(busy());
                };
                if !disconnect || slot.disconnecting {
                    return Err(busy());
                }
                slot.disconnecting = true;
                flag.store(true, Ordering::Release);
                true
            } else {
                if active.len() >= 64 {
                    return Err(busy());
                }
                active.insert(
                    key.clone(),
                    Active {
                        connection: connecting.then(|| Arc::clone(cancelled)),
                        disconnecting: disconnect,
                    },
                );
                false
            }
        };
        let operation = Operation {
            runtime: self,
            key,
            disconnect,
        };
        Ok((operation, interrupted))
    }

    pub(super) fn handle(
        &self,
        root: &Path,
        route: &str,
        id: Option<&str>,
        req: &V3Request<'_>,
        previous: Option<Value>,
    ) -> Result<V3Response, V3Response> {
        self.handle_with_cancel(root, route, id, req, previous, None)
    }

    fn handle_with_cancel(
        &self,
        root: &Path,
        route: &str,
        id: Option<&str>,
        req: &V3Request<'_>,
        previous: Option<Value>,
        scheduled: Option<Arc<AtomicBool>>,
    ) -> Result<V3Response, V3Response> {
        let permit = self.permit.as_ref().ok_or_else(unavailable)?;
        let acquire = || permit.acquire(root).ok_or_else(unavailable);
        drop(acquire()?);
        let is_scheduled = scheduled.is_some();
        let cancelled = scheduled.unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
        let mut fingerprint = None;
        let mut metadata_only = false;
        if matches!(
            route,
            "environment-update" | "environment-delete" | "environment-trust-accept"
        ) {
            check_admission_record(root, id, previous.as_ref())?;
            let record = previous.as_ref().ok_or_else(conflict)?;
            let body = req.json_body()?;
            if route == "environment-trust-accept" {
                check_expected_revision(record, &body)?;
                if body.as_object().is_none_or(|o| o.len() != 2)
                    || body["fingerprint"].as_str().is_none()
                {
                    return Err(V3Response::error(
                        400,
                        "invalid_environment",
                        "A host fingerprint is required.",
                    ));
                }
                let ssh = self
                    .ssh
                    .as_ref()
                    .filter(|ssh| ssh.is_configured())
                    .ok_or_else(unavailable)?;
                let observations =
                    trust::probe_observations(record, ssh.environment_config_file().as_deref())
                        .map_err(|_| {
                            V3Response::error(
                                502,
                                "environment_trust_probe_failed",
                                "The host key could not be verified.",
                            )
                        })?;
                let Some((_, observed)) = observations.into_iter().find(|(_, fingerprint)| {
                    body["fingerprint"].as_str() == Some(fingerprint.as_str())
                }) else {
                    return Err(V3Response::error(
                        409,
                        "environment_trust_mismatch",
                        "The host key changed.",
                    ));
                };
                fingerprint = Some(observed);
            } else {
                let id = id.ok_or_else(conflict)?;
                let mut records = serde_json::Map::from_iter([(id.to_owned(), record.clone())]);
                let next = records::mutate(route, Some(id), &body, &mut records, None)?;
                metadata_only = route == "environment-update"
                    && ["target", "port", "credentialRef", "desired"]
                        .iter()
                        .all(|key| record[*key] == next[*key]);
            }
        }
        let exclusive = matches!(
            route,
            "environment-disconnect"
                | "environment-update"
                | "environment-delete"
                | "environment-trust-accept"
        );
        let (operation, interrupted) = if exclusive {
            self.admit_current(
                root,
                route,
                id,
                previous.as_ref(),
                &cancelled,
                metadata_only,
            )?
        } else {
            self.admit(route, id, &cancelled, is_scheduled)?
        };
        if !exclusive {
            check_admission_record(root, id, previous.as_ref())?;
        }
        if matches!(
            route,
            "environment-disconnect" | "environment-connect" | "environment-pairing"
        ) && !is_scheduled
            && let Some(id) = id
        {
            self.cancel_reconnect(id);
        }
        if interrupted {
            if let Some(record) = &previous {
                self.retire(record)?;
            }
            let pending = self.busy.lock().unwrap_or_else(|e| e.into_inner());
            let (_remaining, result) = self
                .retired
                .wait_timeout_while(pending, Duration::from_secs(10), |map| {
                    map.get(&operation.key)
                        .is_some_and(|slot| slot.connection.is_some())
                })
                .unwrap_or_else(|e| e.into_inner());
            if result.timed_out() {
                return Err(busy());
            }
        }

        let ssh = || {
            self.ssh
                .as_ref()
                .filter(|s| s.is_configured())
                .ok_or_else(unavailable)
        };
        let prior = || previous.as_ref().ok_or_else(conflict);
        let body = if req.body.is_empty() {
            Value::Null
        } else {
            req.json_body()?
        };
        let mut runtime = None;
        match route {
            "environment-create" | "environment-upgrade" => {
                if route == "environment-upgrade" {
                    check_expected_revision(prior()?, &body)?;
                }
                runtime = Some(
                    ssh()?
                        .prepare_environment_runtime()
                        .map_err(|_| unavailable())?,
                );
            }
            "environment-trust-probe" => {
                let record = prior()?;
                let (kind, observed) =
                    trust::probe(record, ssh()?.environment_config_file().as_deref()).map_err(
                        |_| {
                            V3Response::error(
                                502,
                                "environment_trust_probe_failed",
                                "The host key could not be verified.",
                            )
                        },
                    )?;
                return Ok(V3Response::json(
                    200,
                    json!({"fingerprint":observed,"keyType":kind}),
                ));
            }
            "environment-disconnect" => {
                let record = prior()?;
                if let Some(id) = id {
                    self.suppression
                        .0
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(id.to_owned());
                }
                self.retire(record)?;
                if let Some(id) = id {
                    self.take_upgrade(id);
                    self.observed.forget(id);
                }
                return Ok(V3Response::json(
                    200,
                    json!({"environment":self.project(record)?}),
                ));
            }
            "environment-connect" | "environment-pairing" => {
                let record = prior()?;
                let service = ssh()?;
                if record["desired"] != "enabled" || record["trust"]["state"] != "pinned" {
                    return Err(V3Response::error(
                        409,
                        "environment_trust_required",
                        "Enable the environment and confirm its SSH host key first.",
                    ));
                }
                if crate::managed_ssh::custody::verify_readable(record["credentialRef"].as_str())
                    .is_err()
                {
                    if let Some(id) = id {
                        self.observed.failed(id, Failure::CredentialMissing, None);
                    }
                    return Err(V3Response::error(
                        409,
                        "environment_credential_missing",
                        "The host credential is not configured.",
                    ));
                }
                let pairing = route == "environment-pairing";
                let upgrade = id.is_some_and(|id| self.take_upgrade(id));
                let target = id.ok_or_else(conflict)?;
                self.observed.connecting(target);
                let connected = service
                    .connect_environment(record, pairing, upgrade, &cancelled)
                    .inspect_err(|error| self.observe_refusal(target, error, &cancelled))
                    .map_err(|error| match error {
                        EnvironmentConnectError::HostKeyMismatch => V3Response::error(
                            409,
                            "environment_trust_mismatch",
                            "The host key changed.",
                        ),
                        EnvironmentConnectError::Explained(reason) => {
                            V3Response::error(502, "environment_connect_failed", &reason)
                        }
                        EnvironmentConnectError::Failed => V3Response::error(
                            502,
                            "environment_connect_failed",
                            "The verified SSH connection failed.",
                        ),
                    })?;
                let published = if cancelled.load(Ordering::Acquire) {
                    Err(conflict())
                } else {
                    self.publish(root, record, &connected, pairing, is_scheduled)
                };
                match &published {
                    Ok(_) => self.observed.forget(target),
                    Err(_) => self.observed.settle(target),
                }
                if published.is_err() {
                    self.retire(record)?;
                } else if !is_scheduled && let Some(id) = id {
                    self.suppression
                        .0
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(id);
                }
                return published;
            }
            _ => {}
        }
        let lock = lock_for(root);
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let access = acquire()?;
        let mut all = store::read(root).map_err(|_| unavailable())?;
        if id.and_then(|id| all.get(id)) != previous.as_ref() {
            return Err(conflict());
        }
        let result = if let Some(fp) = fingerprint {
            let current = all.get_mut(id.ok_or_else(conflict)?).ok_or_else(conflict)?;
            records::pin_trust(current, &fp)?;
            current.clone()
        } else {
            records::mutate(route, id, &body, &mut all, runtime)?
        };
        let native = load_store(root)?;
        check_environment_id_collisions(&native, &all)?;
        if native.len() + all.len() > MAX_ENVIRONMENTS {
            return Err(store_error("Environment record limit reached."));
        }
        let changed = previous.as_ref() != Some(&result);
        let state = self
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.stopping {
            return Err(conflict());
        }
        if changed {
            store::write(root, &all).map_err(|_| store_error("Could not save environments."))?;
        }
        drop(state);
        drop(access);
        drop(guard);
        // An earlier attempt may have saved this runtime already, so an upgrade
        // reconnects even when the record does not change.
        let upgrading = route == "environment-upgrade";
        if let Some(old) = previous.as_ref()
            && (upgrading
                || [
                    "target",
                    "port",
                    "credentialRef",
                    "desired",
                    "trust",
                    "runtime",
                    "legacyConnectionIds",
                ]
                .iter()
                .any(|k| old[*k] != result[*k]))
        {
            if let Some(id) = id {
                self.cancel_reconnect(id);
                self.observed.forget(id);
            }
            self.retire(old)?;
        }
        if let Some(id) = id {
            self.note_upgrade(route, id, previous.as_ref(), &result);
        }
        if (changed || upgrading)
            && !result.is_null()
            && reconnect_after_change(route, previous.as_ref(), &result)
        {
            self.schedule_reconnect(&result);
        }
        if result.is_null() {
            if let Some(id) = id {
                self.suppression
                    .0
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(id);
            }
            return Ok(V3Response::json(200, json!({"ok":true})));
        }
        Ok(V3Response::json(
            200,
            json!({"environment":self.project(&result)?}),
        ))
    }

    fn publish(
        &self,
        root: &Path,
        record: &Value,
        connected: &Value,
        pairing: bool,
        is_scheduled: bool,
    ) -> Result<V3Response, V3Response> {
        let endpoint = connected["endpoint"].as_str().ok_or_else(unavailable)?;
        let id = record["environmentId"].as_str().ok_or_else(unavailable)?;
        let ssh = self.ssh.as_ref().ok_or_else(unavailable)?;
        let lifetime = ssh
            .environment_lifetime(record, endpoint)
            .ok_or_else(unavailable)?;
        let desktop = identity::verify(endpoint, record).map_err(|error| {
            let failure = if error == identity::VerifyError::Unreachable {
                Failure::Transport
            } else {
                Failure::IdentityChanged
            };
            self.observed.failed(id, failure, None);
            if is_scheduled && error == identity::VerifyError::Unreachable {
                return unavailable();
            }
            V3Response::error(
                409,
                "environment_identity_mismatch",
                "The child host identity could not be verified.",
            )
        })?;
        let lock = lock_for(root);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let _permit = self
            .permit
            .as_ref()
            .and_then(|p| p.acquire(root))
            .ok_or_else(unavailable)?;
        let mut all = store::read(root).map_err(|_| unavailable())?;
        let current = all.get_mut(id).ok_or_else(conflict)?;
        if current != record
            || !ssh
                .environment_lifetime(record, endpoint)
                .is_some_and(|active| active.same_instance(&lifetime))
        {
            return Err(conflict());
        }
        let state = self
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.stopping {
            return Err(conflict());
        }
        records::pin_child(current, &desktop).inspect_err(|_| {
            self.observed.failed(id, Failure::IdentityChanged, None);
        })?;
        let updated = current.clone();
        if &updated != record {
            store::write(root, &all).map_err(|_| unavailable())?;
        }
        let mut endpoints = self.endpoints.lock().unwrap_or_else(|e| e.into_inner());
        if !endpoints
            .get(id)
            .is_some_and(|active| active.lifetime.same_instance(&lifetime))
        {
            endpoints.insert(
                id.to_owned(),
                Target {
                    endpoint: endpoint.to_owned(),
                    identity: (uuid::Uuid::new_v4().to_string(), desktop.clone()),
                    lifetime,
                },
            );
        }
        drop(endpoints);
        drop(state);
        if pairing {
            let credential = connected["pairingCredential"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 512)
                .ok_or_else(unavailable)?;
            return Ok(V3Response::json(
                200,
                json!({"pairing":{"environmentId":id,"endpoint":format!("/api/environments/{id}/proxy/"),"childDesktopId":desktop,"pairingCredential":credential}}),
            ));
        }
        Ok(V3Response::json(
            200,
            json!({"environment":self.project(&updated)?}),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_upgrade_permits_one_replacing_connect() {
        let runtime = EnvironmentRuntime::default();
        let record = json!({"desired":"enabled","trust":{"state":"pinned"}});
        for route in ["environment-create", "environment-update"] {
            runtime.note_upgrade(route, "e", None, &record);
            assert!(!runtime.take_upgrade("e"));
        }
        runtime.note_upgrade("environment-upgrade", "e", Some(&record), &record);
        assert!(!runtime.take_upgrade("other"));
        assert!(runtime.take_upgrade("e"));
        assert!(!runtime.take_upgrade("e"));

        let disabled = json!({"desired":"disabled","trust":{"state":"pinned"}});
        runtime.note_upgrade("environment-upgrade", "e", Some(&disabled), &disabled);
        assert!(!runtime.take_upgrade("e"));

        runtime.note_upgrade("environment-upgrade", "e", Some(&record), &record);
        runtime.note_upgrade("environment-update", "e", Some(&record), &disabled);
        assert!(!runtime.take_upgrade("e"));
    }

    #[test]
    fn a_failed_connect_is_shown_with_its_reason_until_it_is_cancelled() {
        let runtime = EnvironmentRuntime::default();
        let id = "11111111-1111-4111-8111-111111111111";
        let record = json!({
            "environmentId": id, "revision": 1, "label": "l", "target": "user@host",
            "trust": {"state": "unknown"}, "runtime": {"hash": "a".repeat(64)},
            "legacyConnectionIds": [], "desired": "enabled",
            "createdAt": 1, "updatedAt": 1,
        });
        let project = || {
            runtime
                .project(&record)
                .unwrap_or_else(|_| unreachable!("valid"))
        };
        let cancelled = AtomicBool::new(false);
        assert_eq!(project()["state"], "disconnected");
        let refusal = EnvironmentConnectError::Explained("Port 22 refused.".to_owned());
        runtime.observe_refusal(id, &refusal, &cancelled);
        assert_eq!(project()["state"], "error");
        assert_eq!(project()["lastError"]["message"], "Port 22 refused.");
        runtime.observe_refusal(id, &EnvironmentConnectError::HostKeyMismatch, &cancelled);
        assert_eq!(project()["state"], "hostkey-mismatch");
        cancelled.store(true, Ordering::Release);
        runtime.observe_refusal(id, &EnvironmentConnectError::Failed, &cancelled);
        assert_eq!(project()["state"], "disconnected");
        assert!(project().get("lastError").is_none());
    }

    #[test]
    fn reconnect_only_retries_transient_failures() {
        assert!(retryable(&busy()));
        assert!(retryable(&unavailable()));
        assert!(!retryable(&conflict()));
        for code in [
            "environment_credential_missing",
            "environment_trust_required",
            "environment_trust_mismatch",
            "environment_identity_mismatch",
            "environment_child_identity_changed",
        ] {
            assert!(
                !retryable(&V3Response::error(409, code, "blocked")),
                "{code}"
            );
        }
    }

    #[test]
    fn startup_queue_respects_disconnect_before_and_during_initialization()
    -> Result<(), Box<dyn std::error::Error>> {
        let runtime = EnvironmentRuntime::default();
        let first = "first";
        let second = "second";
        let records = serde_json::Map::from_iter([first, second].map(|id| {
            (
                id.to_owned(),
                json!({"environmentId":id,"desired":"enabled","trust":{"state":"pinned"}}),
            )
        }));
        runtime.cancel_reconnect(first);
        std::thread::scope(|scope| -> Result<(), Box<dyn std::error::Error>> {
            let mut state = runtime
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            state.root = Some(PathBuf::from("synthetic"));
            state.workers = 2; // Prevent spawning real workers in this fixture.
            let (started, waiting) = std::sync::mpsc::channel();
            let runtime = &runtime;
            let disconnect = scope.spawn(move || {
                let _ = started.send(());
                runtime.cancel_reconnect(second);
            });
            waiting.recv()?;
            runtime.schedule_startup_locked(&mut state, &records);
            assert!(!state.entries.contains_key(first));
            let token = Arc::clone(&state.entries[second].cancel);
            drop(state);
            disconnect.join().map_err(|_| "disconnect failed")?;
            assert!(token.load(Ordering::Acquire));
            Ok(())
        })?;
        let state = runtime
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert!(state.entries.is_empty());
        Ok(())
    }

    #[test]
    fn admission_rejects_a_record_changed_before_the_operation_started()
    -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let id = "12345678-1234-4234-8234-123456789abc";
        let previous = json!({
            "environmentId": id, "revision": 1, "label": "Remote", "target": "user@host",
            "port": 22, "credentialRef": "host-slot", "trust": {"state": "unknown"},
            "runtime": {"hash": "a".repeat(64)}, "legacyConnectionIds": [],
            "desired": "enabled", "createdAt": 1, "updatedAt": 2
        });
        let mut current = previous.clone();
        current["desired"] = json!("disabled");
        current["revision"] = json!(2);
        let records = serde_json::Map::from_iter([(id.to_owned(), current.clone())]);
        store::write(root.path(), &records)?;
        assert!(check_admission_record(root.path(), Some(id), Some(&previous)).is_err());
        assert!(check_admission_record(root.path(), Some(id), Some(&current)).is_ok());
        assert!(check_admission_record(root.path(), Some(id), None).is_err());
        let runtime = EnvironmentRuntime::default();
        let cancelled = Arc::new(AtomicBool::new(false));
        let Ok((connect, _)) = runtime.admit("environment-connect", Some(id), &cancelled, false)
        else {
            return Err("initial connect".into());
        };
        for route in [
            "environment-disconnect",
            "environment-update",
            "environment-delete",
            "environment-trust-accept",
        ] {
            assert!(
                runtime
                    .admit_current(
                        root.path(),
                        route,
                        Some(id),
                        Some(&previous),
                        &cancelled,
                        false
                    )
                    .is_err()
            );
            assert!(!cancelled.load(Ordering::Acquire));
        }
        assert!(
            runtime
                .admit_current(
                    root.path(),
                    "environment-update",
                    Some(id),
                    Some(&current),
                    &cancelled,
                    true
                )
                .is_err()
        );
        assert!(!cancelled.load(Ordering::Acquire));
        drop(connect);
        assert!(
            runtime
                .admit_current(
                    root.path(),
                    "environment-update",
                    Some(id),
                    Some(&current),
                    &cancelled,
                    true
                )
                .is_ok()
        );
        Ok(())
    }

    #[test]
    fn disconnect_reserves_the_slot_until_both_operations_retire() -> Result<(), String> {
        for disconnect_first in [false, true] {
            let runtime = EnvironmentRuntime::default();
            let flag = Arc::new(AtomicBool::new(false));
            let admit = |route| runtime.admit(route, Some("a"), &flag, false);
            let Ok((connect, false)) = admit("environment-connect") else {
                return Err("initial connect".into());
            };
            assert!(admit("environment-pairing").is_err());
            let Ok((disconnect, true)) = admit("environment-disconnect") else {
                return Err("interrupt".into());
            };
            assert!(flag.load(Ordering::Acquire));
            assert!(admit("environment-disconnect").is_err());
            let (first, last) = if disconnect_first {
                (disconnect, connect)
            } else {
                (connect, disconnect)
            };
            drop(first);
            assert!(admit("environment-connect").is_err());
            assert!(
                runtime
                    .admit("environment-connect", Some("b"), &flag, false)
                    .is_ok()
            );
            drop(last);
            assert!(admit("environment-connect").is_ok());
        }
        Ok(())
    }

    #[test]
    fn mutations_interrupt_pending_connections_and_reserve_the_slot() -> Result<(), String> {
        for route in [
            "environment-update",
            "environment-delete",
            "environment-trust-accept",
        ] {
            let runtime = EnvironmentRuntime::default();
            let flag = Arc::new(AtomicBool::new(false));
            let Ok((connect, false)) =
                runtime.admit("environment-connect", Some("a"), &flag, false)
            else {
                return Err("initial connect".into());
            };
            let Ok((mutation, true)) = runtime.admit(route, Some("a"), &flag, false) else {
                return Err("mutation did not interrupt".into());
            };
            assert!(flag.load(Ordering::Acquire));
            drop(connect);
            assert!(
                runtime
                    .admit("environment-connect", Some("a"), &flag, false)
                    .is_err()
            );
            drop(mutation);
            assert!(
                runtime
                    .admit("environment-connect", Some("a"), &flag, false)
                    .is_ok()
            );
        }
        Ok(())
    }

    #[test]
    fn shutdown_cancels_manual_connect_and_refuses_late_requests() -> Result<(), String> {
        let runtime = EnvironmentRuntime::default();
        let flag = Arc::new(AtomicBool::new(false));
        let Ok((operation, _)) = runtime.admit("environment-connect", Some("a"), &flag, false)
        else {
            return Err("connect refused before shutdown".into());
        };
        std::thread::scope(|scope| {
            let runtime = &runtime;
            let flag = &flag;
            scope.spawn(move || {
                let busy = runtime.busy.lock().unwrap_or_else(|e| e.into_inner());
                let busy = runtime
                    .retired
                    .wait_while(busy, |_| !flag.load(Ordering::Acquire))
                    .unwrap_or_else(|e| e.into_inner());
                drop(busy);
                drop(operation);
            });
            runtime.shutdown();
        });
        assert!(flag.load(Ordering::Acquire));
        assert!(
            runtime
                .admit("environment-connect", Some("a"), &flag, false)
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn shutdown_waits_for_admitted_operations_without_holding_their_lock()
    -> Result<(), Box<dyn std::error::Error>> {
        let runtime = EnvironmentRuntime::default();
        let cancelled = Arc::new(AtomicBool::new(false));
        let (operation, _) = runtime
            .admit("environment-connect", Some("synthetic"), &cancelled, false)
            .map_err(|_| "admission failed")?;
        std::thread::scope(|scope| -> Result<(), Box<dyn std::error::Error>> {
            let (done, receiver) = std::sync::mpsc::channel();
            let runtime = &runtime;
            scope.spawn(move || {
                runtime.shutdown();
                let _ = done.send(());
            });
            let state = runtime
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let state = runtime
                .reconnects
                .changed
                .wait_while(state, |state| !state.stopping)
                .unwrap_or_else(|e| e.into_inner());
            drop(state);
            let busy = runtime.busy.lock().unwrap_or_else(|e| e.into_inner());
            let busy = runtime
                .retired
                .wait_while(busy, |_| !cancelled.load(Ordering::Acquire))
                .unwrap_or_else(|e| e.into_inner());
            drop(busy);
            assert!(receiver.try_recv().is_err());
            drop(operation);
            receiver.recv_timeout(Duration::from_secs(5))?;
            Ok(())
        })
    }

    #[test]
    fn listener_replacement_preserves_explicit_disconnect() {
        let first = EnvironmentRuntime::default();
        first
            .suppression
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert("disconnected".into());
        let replacement = EnvironmentRuntime {
            suppression: first.suppression.clone(),
            ..EnvironmentRuntime::default()
        };
        let records = serde_json::Map::from_iter(["disconnected", "live"].map(|id| {
            (
                id.to_owned(),
                json!({"environmentId":id,"desired":"enabled","trust":{"state":"pinned"}}),
            )
        }));
        {
            let mut state = replacement
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            state.root = Some(PathBuf::from("synthetic"));
            state.workers = 2;
            replacement.schedule_startup_locked(&mut state, &records);
            assert!(!state.entries.contains_key("disconnected"));
            assert!(state.entries.contains_key("live"));
        }
        replacement.schedule_reconnect(&records["disconnected"]);
        let state = replacement
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert!(state.entries.contains_key("disconnected"));
    }

    #[test]
    fn reconnect_after_saved_settings_and_trust_changes() {
        let old = json!({"target":"host","desired":"enabled","trust":{"state":"unknown"}});
        let mut pinned = old.clone();
        pinned["trust"] = json!({"state":"pinned"});
        assert!(reconnect_after_change(
            "environment-trust-accept",
            Some(&old),
            &pinned
        ));
        let mut renamed = pinned.clone();
        renamed["label"] = json!("renamed");
        assert!(!reconnect_after_change(
            "environment-update",
            Some(&pinned),
            &renamed
        ));
        renamed["credentialRef"] = json!("new-credential");
        assert!(reconnect_after_change(
            "environment-update",
            Some(&pinned),
            &renamed
        ));
    }

    #[test]
    fn reconnect_queue_only_accepts_enabled_pinned_records_and_cancels_stale_work() {
        let runtime = EnvironmentRuntime::default();
        {
            let mut state = runtime
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            state.root = Some(PathBuf::from("synthetic"));
            state.workers = 2;
        }
        let pinned =
            json!({"environmentId":"synthetic-id","desired":"enabled","trust":{"state":"pinned"}});
        let mut disabled = pinned.clone();
        disabled["desired"] = json!("disabled");
        runtime.schedule_reconnect(&disabled);
        let mut unpinned = pinned.clone();
        unpinned["trust"] = json!({"state":"unknown"});
        runtime.schedule_reconnect(&unpinned);
        assert!(
            runtime
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entries
                .is_empty()
        );

        runtime.schedule_reconnect(&pinned);
        runtime.schedule_reconnect(&pinned);
        let token = {
            let state = runtime
                .reconnects
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            assert_eq!(state.entries.len(), 1);
            Arc::clone(&state.entries["synthetic-id"].cancel)
        };
        runtime.cancel_reconnect("synthetic-id");
        assert!(token.load(Ordering::Acquire));
        assert!(
            runtime
                .admit("environment-connect", Some("synthetic-id"), &token, true)
                .is_err()
        );
        let state = runtime
            .reconnects
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert!(state.entries.is_empty());
    }
}
