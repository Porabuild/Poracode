//! What may run at once, and when a capture or the Hex helper has outlived its
//! use: one operation at a time, verified models only, abandoned uploads expire
//! and an idle helper (with its loaded model) is closed.

use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::{CancellationRegistration, HexDaemonClient, HexVoiceRuntime, PREPARATION_TIMEOUT};
use crate::native_supervisor::detection_usage::{HexVoiceJob, now_ms, prune_hex_jobs};

/// The longest recording plus a minute to send it.
const UPLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(6 * 60);
const HOST_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const REAP_INTERVAL: Duration = Duration::from_secs(10);

type Jobs = Arc<Mutex<HashMap<String, HexVoiceJob>>>;

/// A model load that runs while the user records.
pub(super) struct Preload {
    pub(super) daemon: Arc<HexDaemonClient>,
    pub(super) loaded: mpsc::Receiver<Result<(), &'static str>>,
    pub(super) cancellation: CancellationRegistration,
}

#[derive(Default)]
pub(super) struct DaemonSlot {
    pub(super) client: Option<Arc<HexDaemonClient>>,
    used: Option<Instant>,
    watched: bool,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn new_job(id: &str, model: &str, language: &str, phase: &str) -> HexVoiceJob {
    HexVoiceJob {
        id: id.to_owned(),
        model: model.to_owned(),
        language: language.to_owned(),
        phase: phase.to_owned(),
        progress: None,
        error: None,
        audio_bytes: Vec::new(),
        transcript: None,
        cancelled: false,
        updated_at_ms: now_ms(),
    }
}

fn fail(jobs: &Jobs, id: &str, code: &str) {
    let mut map = lock(jobs);
    if let Some(job) = map.get_mut(id)
        && !job.cancelled
    {
        job.phase = "error".to_owned();
        job.error = Some(code.to_owned());
        job.updated_at_ms = now_ms();
        job.release_audio_bytes();
    }
}

/// Time out captures whose client stopped sending. Returns whether any did.
fn expire_uploads(map: &mut HashMap<String, HexVoiceJob>, now: u128) -> bool {
    let mut expired = false;
    for job in map.values_mut() {
        if !job.is_terminal()
            && job.phase == "uploading"
            && now.saturating_sub(job.updated_at_ms) >= UPLOAD_IDLE_TIMEOUT.as_millis()
        {
            job.phase = "error".to_owned();
            job.error = Some("timeout".to_owned());
            job.updated_at_ms = now;
            job.release_audio_bytes();
            expired = true;
        }
    }
    expired
}

/// One watcher pass. Returns whether there is still a helper to watch.
fn reap(slot: &Mutex<DaemonSlot>, jobs: &Jobs, now: Instant, now_ms: u128) -> bool {
    // Jobs before the slot, the order `finish` takes them in.
    let mut map = lock(jobs);
    let expired = expire_uploads(&mut map, now_ms);
    let active = map.values().any(|job| !job.is_terminal());
    let mut slot = lock(slot);
    drop(map);
    let Some(client) = slot.client.as_ref() else {
        slot.watched = false;
        return false;
    };
    let idle = slot
        .used
        .is_none_or(|used| now.saturating_duration_since(used) >= HOST_IDLE_TIMEOUT);
    if client.alive() {
        if active {
            slot.used = Some(now);
            return true;
        }
        if !expired && !idle {
            return true;
        }
    }
    let client = slot.client.take();
    slot.watched = false;
    drop(slot);
    if let Some(client) = client {
        client.shutdown();
    }
    false
}

/// Start the watcher for a helper that has none.
pub(super) fn watch(slot: &Arc<Mutex<DaemonSlot>>, jobs: &Jobs) {
    {
        let mut slot = lock(slot);
        if slot.watched || slot.client.is_none() {
            return;
        }
        slot.watched = true;
    }
    let (weak_slot, weak_jobs) = (Arc::downgrade(slot), Arc::downgrade(jobs));
    let spawned = thread::Builder::new()
        .name("poracode-hex-idle".to_owned())
        .spawn(move || {
            loop {
                thread::sleep(REAP_INTERVAL);
                let (Some(slot), Some(jobs)) = (weak_slot.upgrade(), weak_jobs.upgrade()) else {
                    break;
                };
                if !reap(&slot, &jobs, Instant::now(), now_ms()) {
                    break;
                }
            }
        });
    if spawned.is_err() {
        lock(slot).watched = false;
    }
}

/// The catalog's entry for `model`, which must speak `language`. Returns whether
/// it is ready to transcribe.
fn model_ready(
    daemon: &HexDaemonClient,
    model: &str,
    language: &str,
) -> Result<bool, &'static str> {
    let models = daemon.list_models(Some(language)).map_err(|code| {
        if code == "failed" {
            "unavailable"
        } else {
            code
        }
    })?;
    let entry = models
        .iter()
        .find(|entry| entry["id"] == model)
        .filter(|entry| {
            entry["languages"].as_array().is_some_and(|languages| {
                languages.iter().any(|candidate| {
                    candidate
                        .as_str()
                        .is_some_and(|c| c.eq_ignore_ascii_case(language))
                })
            })
        })
        .ok_or("invalid_request")?;
    Ok(entry["installed"] == true && entry["verified"] == true)
}

impl HexVoiceRuntime {
    /// Keep the helper's idle clock running from its latest use.
    pub(super) fn touch(slot: &mut DaemonSlot) {
        slot.used = Some(Instant::now());
    }

    pub(super) fn close_daemon(&self) {
        // Nothing may join a load the closed helper was doing.
        drop(lock(&self.preload).take());
        let client = lock(&self.daemon).client.take();
        if let Some(client) = client {
            client.shutdown();
        }
    }

    pub(super) fn expire_stale_uploads(&self, jobs: &Jobs) {
        let expired = expire_uploads(&mut lock(jobs), now_ms());
        if expired {
            self.close_daemon();
        }
    }

    /// Whether a job, an install or a catalog listing is in flight.
    pub(super) fn busy(&self, map: &HashMap<String, HexVoiceJob>) -> bool {
        self.listing.load(Ordering::Acquire) > 0
            || self.installer.installing()
            || map.values().any(|job| !job.is_terminal())
    }

    /// Add `job` unless another operation holds the helper.
    fn claim(&self, jobs: &Jobs, job: HexVoiceJob) -> Result<(), &'static str> {
        let mut map = lock(jobs);
        if map.contains_key(&job.id) {
            return Err("invalid_request");
        }
        if self.busy(&map) {
            return Err("busy");
        }
        let now = job.updated_at_ms;
        map.insert(job.id.clone(), job);
        prune_hex_jobs(&mut map, now);
        Ok(())
    }

    /// Load the verified model while the user speaks. Best effort: without it the
    /// transcription loads the model itself.
    fn preload(&self, id: &str, model: &str, language: &str, daemon: Arc<HexDaemonClient>) {
        let Some(cancellation) = self.register_cancellation(id) else {
            return;
        };
        let (sender, loaded) = mpsc::channel();
        let (model, language) = (model.to_owned(), language.to_owned());
        let (helper, flag) = (Arc::clone(&daemon), Arc::clone(&cancellation.flag));
        let spawned = thread::Builder::new()
            .name(format!("poracode-hex-preload-{id}"))
            .spawn(move || {
                let _ =
                    sender.send(helper.prepare_model(&model, Some(&language), |_| {}, Some(&flag)));
            });
        if spawned.is_ok() {
            *lock(&self.preload) = Some(Preload {
                daemon,
                loaded,
                cancellation,
            });
        }
    }

    pub(super) fn take_preload(&self, id: &str) -> Option<Preload> {
        lock(&self.preload).take_if(|preload| preload.cancellation.id == id)
    }

    /// Accept a recording only for a model that needs no download.
    pub(super) fn begin(
        &self,
        jobs: &Jobs,
        id: &str,
        model: &str,
        language: &str,
        search_path_override: Option<&[std::path::PathBuf]>,
    ) -> Value {
        if let Err(code) = self.claim(jobs, new_job(id, model, language, "uploading")) {
            return json!({ "kind": "error", "code": code });
        }
        let ready = self
            .ensure_daemon(search_path_override)
            .and_then(|daemon| match model_ready(&daemon, model, language)? {
                true => Ok(daemon),
                false => Err("not_ready"),
            });
        match ready {
            Ok(daemon) => {
                self.preload(id, model, language, daemon);
                json!({
                    "kind": "job",
                    "job": { "id": id, "phase": "uploading", "supportsWait": true }
                })
            }
            Err(code) => {
                fail(jobs, id, code);
                self.close_daemon();
                json!({ "kind": "error", "code": code })
            }
        }
    }

    /// Download and load a model in the background; `setup` reports it, so it
    /// outlives the dialog that asked.
    pub(super) fn prepare(
        &self,
        jobs: &Jobs,
        id: &str,
        model: &str,
        language: &str,
        search_path_override: Option<&[std::path::PathBuf]>,
    ) -> Value {
        let error = |code: &str| json!({ "kind": "error", "code": code });
        let Some(cancellation) = self.register_cancellation(id) else {
            return error("busy");
        };
        let mut job = new_job(id, model, language, "preparing");
        job.progress = Some(0);
        if let Err(code) = self.claim(jobs, job) {
            return error(code);
        }
        *lock(&self.preparation) = Some(id.to_owned());
        let daemon = match self.ensure_daemon(search_path_override) {
            Ok(daemon) => daemon,
            Err(code) => {
                fail(jobs, id, code);
                return error(code);
            }
        };
        let (worker_jobs, cv) = (Arc::clone(jobs), Arc::clone(&self.job_cv));
        let (model, language) = (model.to_owned(), language.to_owned());
        let spawned = thread::Builder::new()
            .name(format!("poracode-hex-prepare-{id}"))
            .spawn(move || {
                run_preparation(&worker_jobs, &cv, &daemon, &model, &language, &cancellation);
            });
        if spawned.is_err() {
            fail(jobs, id, "unavailable");
            return error("unavailable");
        }
        json!({
            "kind": "job",
            "job": { "id": id, "phase": "preparing", "progress": 0, "supportsWait": true }
        })
    }

    /// The latest preparation, for as long as its job is retained.
    pub(super) fn preparation_json(&self, jobs: &Jobs) -> Value {
        let Some(id) = lock(&self.preparation).clone() else {
            return Value::Null;
        };
        let map = lock(jobs);
        let Some(job) = map.get(&id) else {
            return Value::Null;
        };
        let error = if job.cancelled {
            Some("cancelled")
        } else {
            job.error.as_deref()
        };
        let phase = match () {
            () if error.is_some() => "error",
            () if job.phase == "done" => "done",
            () => "preparing",
        };
        let mut preparation = json!({
            "id": job.id, "model": job.model, "language": job.language, "phase": phase
        });
        if let Some(progress) = job.progress {
            preparation["progress"] = json!(progress);
        }
        if let Some(error) = error {
            preparation["error"] = json!(error);
        }
        preparation
    }
}

fn run_preparation(
    jobs: &Jobs,
    cv: &Condvar,
    daemon: &HexDaemonClient,
    model: &str,
    language: &str,
    cancellation: &CancellationRegistration,
) {
    let id = cancellation.id.as_str();
    let started = Instant::now();
    let outcome = model_ready(daemon, model, language).and_then(|_| {
        daemon
            .prepare_model(
                model,
                Some(language),
                |percent| {
                    if let Some(job) = lock(jobs).get_mut(id)
                        && !job.cancelled
                    {
                        job.progress = Some(percent);
                        job.updated_at_ms = now_ms();
                    }
                },
                Some(&cancellation.flag),
            )
            .map_err(|code| {
                if started.elapsed() >= PREPARATION_TIMEOUT {
                    "timeout"
                } else {
                    code
                }
            })?;
        match model_ready(daemon, model, language)? {
            true => Ok(()),
            false => Err("not_ready"),
        }
    });
    match outcome {
        Ok(()) => {
            if let Some(job) = lock(jobs).get_mut(id)
                && !job.cancelled
            {
                job.phase = "done".to_owned();
                job.progress = Some(100);
                job.updated_at_ms = now_ms();
            }
        }
        Err(code) => {
            fail(jobs, id, code);
            daemon.shutdown();
        }
    }
    cv.notify_all();
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
pub(in crate::native_supervisor) mod tests {
    use super::*;
    use crate::native_supervisor::usage::collectors::test_server::server;

    const CATALOG: &str = r#"[
        {"id":"base","name":"Base","installed":true,"verified":true,"languages":["en"]},
        {"id":"default","name":"Default","installed":true,"verified":true,"languages":["en"]},
        {"id":"large","name":"Large","installed":false,"verified":false,"languages":["en"]}
    ]"#;

    /// A helper that lists the models above and finishes whatever it is asked.
    /// With a `gate`, preparation waits for it.
    pub(in crate::native_supervisor) fn mock_hex(
        gate: Option<mpsc::Receiver<()>>,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        server(move |request| {
            if request.starts_with("GET /models") {
                (200, CATALOG)
            } else if request.contains("/prepare") {
                if let Some(gate) = &gate {
                    let _ = gate.recv_timeout(Duration::from_secs(10));
                }
                (200, "data: {\"type\":\"ok\"}\n\n")
            } else {
                (200, r#"{"transcript":"hello"}"#)
            }
        })
    }

    struct Voice {
        _dir: tempfile::TempDir,
        runtime: HexVoiceRuntime,
        jobs: Jobs,
    }

    impl Voice {
        fn new(url: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let runtime = HexVoiceRuntime::new(dir.path());
            runtime.use_mock_daemon(url);
            Self {
                _dir: dir,
                runtime,
                jobs: Jobs::default(),
            }
        }

        fn call(&self, action: &str, id: &str, model: &str) -> Value {
            let request = json!({ "action": action, "id": id, "model": model, "language": "en" });
            self.runtime
                .handle(&request, &self.jobs, Some(&[]))
                .unwrap()
        }

        fn helper(&self) -> Option<Arc<HexDaemonClient>> {
            lock(&self.runtime.daemon).client.clone()
        }
    }

    #[test]
    fn dictation_is_refused_for_a_model_that_would_need_a_download() {
        let (url, seen) = mock_hex(None);
        let voice = Voice::new(&url);

        assert_eq!(voice.call("begin", "a", "large")["code"], "not_ready");
        assert_eq!(
            voice.call("begin", "b", "absent")["code"],
            "invalid_request"
        );
        assert!(
            voice.helper().is_none(),
            "a refused capture keeps no helper"
        );
        assert_eq!(voice.call("begin", "c", "base")["kind"], "job");
        assert!(
            !seen
                .lock()
                .unwrap()
                .iter()
                .any(|r| r.contains("/large/prepare") || r.contains("/absent/prepare"))
        );
    }

    #[test]
    fn one_voice_operation_runs_at_a_time() {
        let (url, _) = mock_hex(None);
        let voice = Voice::new(&url);
        assert_eq!(voice.call("begin", "first", "base")["kind"], "job");

        for action in ["begin", "prepare", "remove_engine", "install", "list"] {
            assert_eq!(
                voice.call(action, "second", "base")["code"],
                "busy",
                "{action}"
            );
        }
        assert_eq!(voice.call("cancel", "first", "base")["kind"], "cancelled");
        assert!(voice.helper().is_none(), "cancelling closes the helper");
        assert_eq!(voice.call("begin", "second", "base")["kind"], "job");
    }

    #[test]
    fn preparation_returns_at_once_and_setup_follows_it() {
        let (release, gate) = mpsc::channel();
        let (url, _) = mock_hex(Some(gate));
        let voice = Voice::new(&url);

        let started = voice.call("prepare", "download", "base");
        assert_eq!(started["job"]["phase"], "preparing", "{started}");
        let preparation = voice.call("setup", "", "")["setup"]["preparation"].clone();
        assert_eq!(preparation["phase"], "preparing", "{preparation}");
        assert_eq!(preparation["model"], "base");

        release.send(()).unwrap();
        for _ in 0..500 {
            if voice.call("wait", "download", "")["job"]["phase"] == "done" {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let preparation = voice.call("setup", "", "")["setup"]["preparation"].clone();
        assert_eq!(preparation["phase"], "done", "{preparation}");
        assert_eq!(preparation["progress"], 100);
        assert!(voice.helper().is_some(), "the helper stays for dictation");
    }

    #[test]
    fn an_abandoned_capture_expires_and_an_idle_helper_is_closed() {
        let (url, _) = mock_hex(None);
        let voice = Voice::new(&url);
        assert_eq!(voice.call("begin", "left", "base")["kind"], "job");
        let helper = voice.helper().expect("helper");

        lock(&voice.jobs).get_mut("left").unwrap().updated_at_ms = 1;
        assert_eq!(voice.call("status", "left", "")["code"], "timeout");
        assert!(!helper.alive());

        assert_eq!(voice.call("begin", "next", "base")["kind"], "job");
        voice.call("cancel", "next", "base");
        voice.call("list", "", "");
        let helper = voice.helper().expect("helper");
        let slot = &voice.runtime.daemon;
        assert!(reap(slot, &voice.jobs, Instant::now(), now_ms()));
        assert!(!reap(
            slot,
            &voice.jobs,
            Instant::now() + HOST_IDLE_TIMEOUT,
            now_ms()
        ));
        assert!(!helper.alive() && voice.helper().is_none());
    }

    /// What `id` ended with.
    fn settle(voice: &Voice, id: &str) -> Value {
        for _ in 0..500 {
            let response = voice.call("status", id, "");
            if response["kind"] != "job" || response["job"]["phase"] == "done" {
                return response;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("{id} never settled");
    }

    fn record(voice: &Voice, id: &str) {
        let mut wav = b"RIFF\x26\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00".to_vec();
        wav.extend(16_000_u32.to_le_bytes());
        wav.extend(32_000_u32.to_le_bytes());
        wav.extend(b"\x02\x00\x10\x00data\x02\x00\x00\x00\x00\x00");
        let audio = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, wav);
        let request = json!({ "action": "append", "id": id, "offset": 0, "audioBase64": audio });
        let appended = voice
            .runtime
            .handle(&request, &voice.jobs, Some(&[]))
            .unwrap();
        assert_eq!(appended["kind"], "job", "{appended}");
    }

    #[test]
    fn the_model_loads_while_the_user_records_and_only_once() {
        let (release, gate) = mpsc::channel();
        let (url, seen) = mock_hex(Some(gate));
        let voice = Voice::new(&url);
        assert_eq!(voice.call("begin", "a", "base")["kind"], "job");
        release.send(()).unwrap();
        let prepares = || {
            let seen = seen.lock().unwrap();
            seen.iter().filter(|r| r.contains("/prepare")).count()
        };
        for _ in 0..500 {
            if prepares() > 0 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(prepares(), 1, "recording starts the load");

        record(&voice, "a");
        assert_eq!(voice.call("finish", "a", "")["job"]["phase"], "loading");
        assert_eq!(settle(&voice, "a")["job"]["transcript"], "hello");
        assert_eq!(prepares(), 1, "finishing joins that load");
    }

    #[test]
    fn a_failed_transcription_is_not_reported_as_a_missing_engine() {
        let (url, _) = server(|request| {
            if request.starts_with("GET /models") {
                (200, CATALOG)
            } else if request.contains("/prepare") {
                (200, "data: {\"type\":\"ok\"}\n\n")
            } else {
                (500, "{}")
            }
        });
        let voice = Voice::new(&url);
        voice.call("begin", "a", "base");
        record(&voice, "a");
        voice.call("finish", "a", "");
        assert_eq!(settle(&voice, "a")["code"], "failed");
    }

    #[test]
    fn a_model_that_fails_to_load_is_not_reported_as_a_missing_engine() {
        let (url, _) = server(|request| {
            if request.starts_with("GET /models") {
                (200, CATALOG)
            } else {
                (500, "{}")
            }
        });
        let voice = Voice::new(&url);
        voice.call("begin", "a", "base");
        record(&voice, "a");
        voice.call("finish", "a", "");
        assert_eq!(settle(&voice, "a")["code"], "failed");
    }
}
