//! OpenCode goals, from the server and from its plugin file.

use super::*;

pub(super) fn observe_opencode_output(
    active: &mut Option<String>,
    slot: &Mutex<Option<String>>,
) -> Option<String> {
    let turn = lock_unpoisoned(slot).clone()?;
    if active.as_ref() == Some(&turn) {
        return None;
    }
    *active = Some(turn.clone());
    Some(turn)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum OpenCodeGoalSource {
    Plugin,
    Native,
}

#[derive(Default)]
pub(super) struct OpenCodeGoals {
    pub(super) source: Option<OpenCodeGoalSource>,
    pub(super) item_id: Option<String>,
    pub(super) fingerprint: Option<Value>,
    pub(super) updated_at: Option<f64>,
    pub(super) revision: u64,
    pub(super) command: Option<String>,
    pub(super) native_command: bool,
    pub(super) pause_command: bool,
}

impl OpenCodeGoals {
    pub(super) fn discover(&mut self, commands: &Value, config: &Value) {
        self.command = None;
        self.native_command = false;
        self.pause_command = false;
        let Some(commands) = commands.get("data").and_then(Value::as_array) else {
            return;
        };
        let has = |name: &str| {
            commands
                .iter()
                .any(|entry| entry["name"].as_str() == Some(name))
        };
        self.native_command = has("goal");
        self.pause_command = has("pause_goal");
        let Some(documents) = config.as_array() else {
            return;
        };
        let mut name = "goal".to_owned();
        for document in documents {
            if document["type"] != "document" {
                continue;
            }
            if let Some(plugins) = document["info"]["plugins"].as_array() {
                for plugin in plugins {
                    if !plugin["package"].as_str().is_some_and(|package| {
                        package
                            .to_ascii_lowercase()
                            .contains("prevalentware/opencode-goal-plugin")
                    }) {
                        continue;
                    }
                    if plugin["options"]["register_command"] == false {
                        return;
                    }
                    if let Some(candidate) =
                        plugin["options"]["command_name"].as_str().map(str::trim)
                        && candidate
                            .as_bytes()
                            .first()
                            .is_some_and(u8::is_ascii_alphanumeric)
                        && candidate
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
                        && !candidate.eq_ignore_ascii_case("pause_goal")
                        && !candidate.eq_ignore_ascii_case("resume_goal")
                    {
                        name = candidate.to_owned();
                    }
                }
            }
        }
        self.command = has(&name).then_some(name);
    }

    pub(super) fn project(
        &mut self,
        source: OpenCodeGoalSource,
        goal: &Value,
        session_id: &str,
        thread_id: &str,
        sink: &dyn ProviderEventSink,
    ) {
        if goal.is_null() {
            if self.source.is_some_and(|owner| owner != source)
                || self.fingerprint.as_ref() == Some(&json!({"action":"cleared"}))
            {
                return;
            }
            let starts = self.item_id.is_none();
            let item_id = self
                .item_id
                .take()
                .unwrap_or_else(|| format!("opencode-goal-{}", Uuid::new_v4()));
            let payload = json!({"action":"cleared"});
            sink.on_runtime_event(
                json!({"type": if starts { "item.started" } else { "item.updated" },
                "threadId":thread_id, "itemId":item_id, "itemType":"goal", "payload":payload}),
            );
            sink.on_runtime_event(json!({"type":"item.completed", "threadId":thread_id, "itemId":item_id, "payload":payload}));
            self.source = Some(source);
            self.fingerprint = Some(payload);
            self.updated_at = None;
            self.revision += 1;
            return;
        }
        if goal
            .get("sessionID")
            .and_then(Value::as_str)
            .is_some_and(|id| id != session_id)
        {
            return;
        }
        let Some(objective) = goal["objective"].as_str().filter(|s| !s.trim().is_empty()) else {
            return;
        };
        let status = match goal["status"].as_str() {
            Some("active") => "active",
            Some("paused") => "paused",
            Some("budgetLimited" | "usageLimited") => "budget_limited",
            Some("complete") => "complete",
            Some("unmet") => "failed",
            Some("cancelled") => "cancelled",
            _ => return,
        };
        let id = match goal["id"].as_str().filter(|s| !s.is_empty()) {
            Some(id) => id.to_owned(),
            None if source == OpenCodeGoalSource::Plugin => {
                let Some(created) = goal["createdAt"].as_f64() else {
                    return;
                };
                format!("legacy:{session_id}:{created}")
            }
            None => return,
        };
        let updated_at = goal["updatedAt"].as_f64();
        if self.source == Some(source)
            && updated_at.zip(self.updated_at).is_some_and(|(a, b)| a < b)
        {
            return;
        }
        let id = if source == OpenCodeGoalSource::Native {
            format!("opencode-goal-{thread_id}-native:{id}")
        } else {
            format!("opencode-goal-{thread_id}-{id}")
        };
        let actions = if matches!(status, "complete" | "failed" | "cancelled") {
            if self.source == Some(source) && self.command.is_none() && !self.native_command {
                vec![]
            } else {
                vec!["clear"]
            }
        } else {
            let mut actions = Vec::new();
            if source == OpenCodeGoalSource::Plugin && self.command.is_some() {
                actions.push("edit");
            }
            if (source == OpenCodeGoalSource::Plugin && self.command.is_some())
                || (source == OpenCodeGoalSource::Native && self.native_command)
            {
                actions.push(if status == "active" {
                    "pause"
                } else {
                    "resume"
                });
                actions.push("clear");
            }
            actions
        };
        let mut payload = json!({"objective":objective, "status":status, "providerThreadId":session_id,
            "availableActions":actions});
        for (from, to) in [
            ("tokenBudget", "tokenBudget"),
            ("tokensUsed", "tokensUsed"),
            ("timeUsedSeconds", "timeUsedSeconds"),
            ("autoTurns", "iterations"),
            ("rounds", "iterations"),
        ] {
            if let Some(value) = goal.get(from) {
                payload[to] = value.clone();
            }
        }
        // Always sent: the pane merges updates, so an absent reason would leave
        // the previous one shown.
        let reason = match source {
            OpenCodeGoalSource::Native => "reason",
            OpenCodeGoalSource::Plugin => "stopReason",
        };
        payload["lastReason"] = json!(
            [reason, "blocker"]
                .into_iter()
                .find_map(|key| goal[key].as_str().filter(|text| !text.is_empty()))
                .unwrap_or_default()
        );
        if self.item_id.as_ref() == Some(&id) && self.fingerprint.as_ref() == Some(&payload) {
            return;
        }
        let starts = self.item_id.as_ref() != Some(&id);
        self.source = Some(source);
        self.revision += 1;
        self.item_id = Some(id.clone());
        self.fingerprint = Some(payload.clone());
        self.updated_at = updated_at;
        payload["action"] = json!(if starts { "set" } else { "updated" });
        sink.on_runtime_event(
            json!({"type": if starts { "item.started" } else { "item.updated" },
            "threadId":thread_id, "itemId":id, "itemType":"goal", "payload":payload}),
        );
        sink.on_runtime_event(
            json!({"type":"item.completed", "threadId":thread_id, "itemId":id, "payload":payload}),
        );
    }

    pub(super) fn reflected(
        &self,
        source: OpenCodeGoalSource,
        revision: u64,
        action: &str,
        objective: Option<&str>,
    ) -> bool {
        if self.source != Some(source) || self.revision <= revision {
            return false;
        }
        let Some(payload) = self.fingerprint.as_ref() else {
            return false;
        };
        match action {
            "edit" => objective.is_some_and(|text| payload["objective"].as_str() == Some(text)),
            "clear" => payload["action"] == "cleared",
            "resume" => payload["status"] == "active",
            "pause" => matches!(
                payload["status"].as_str(),
                Some("paused" | "budget_limited")
            ),
            _ => false,
        }
    }

    pub(super) fn command(
        &self,
        action: &str,
        objective: Option<&str>,
    ) -> Result<(String, String), String> {
        if self.item_id.is_none() {
            return Err("No OpenCode goal is available.".to_owned());
        }
        let source = self.source.ok_or("No OpenCode goal is available.")?;
        let command = match source {
            OpenCodeGoalSource::Native if self.native_command => "goal",
            OpenCodeGoalSource::Plugin => self
                .command
                .as_deref()
                .ok_or("The goal plugin command is unavailable in this session.")?,
            _ => return Err("The goal command is unavailable in this session.".to_owned()),
        };
        let text = match action {
            "pause" if source == OpenCodeGoalSource::Plugin && self.pause_command => {
                return Ok(("pause_goal".to_owned(), String::new()));
            }
            "pause" | "resume" | "clear" => action.to_owned(),
            "edit" if source == OpenCodeGoalSource::Plugin => format!(
                "edit {}",
                objective
                    .filter(|s| !s.trim().is_empty())
                    .ok_or("A goal objective is required.")?
            ),
            _ => return Err("This OpenCode goal does not support this control.".to_owned()),
        };
        Ok((command.to_owned(), text))
    }
}

pub(super) fn opencode_plugin_goal_path(
    config: &ProviderSessionConfig,
) -> Option<std::path::PathBuf> {
    let env = |name: &str| {
        config
            .env
            .get(name)
            .cloned()
            .or_else(|| std::env::var(name).ok())
            .filter(|s| !s.is_empty())
    };
    let path = if let Some(path) = env("OPENCODE_GOAL_STATE_PATH") {
        std::path::PathBuf::from(path)
    } else {
        let data = env("XDG_DATA_HOME")
            .or_else(|| if cfg!(windows) { env("APPDATA") } else { None })
            .map(std::path::PathBuf::from)
            .or_else(|| {
                env("HOME")
                    .or_else(|| env("USERPROFILE"))
                    .map(|home| std::path::PathBuf::from(home).join(".local/share"))
            })?;
        data.join("opencode-goal-plugin").join("goals.json")
    };
    Some(if path.is_absolute() {
        path
    } else {
        Path::new(&config.cwd).join(path)
    })
}

pub(super) fn opencode_plugin_goals(path: &Path) -> Option<Value> {
    if !path.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 16 * 1024 * 1024 {
        return None;
    }
    let mut state: Value = serde_json::from_slice(&bytes).ok()?;
    if !matches!(state["version"].as_u64(), Some(1..=3)) {
        return None;
    }
    state
        .as_object_mut()?
        .remove("goals")
        .filter(Value::is_object)
}

pub(super) struct OpenCodeGoalFileState {
    pub(super) goals: Option<Arc<Value>>,
    pub(super) listeners: HashMap<Uuid, mpsc::SyncSender<()>>,
}

pub(super) struct OpenCodeGoalFile {
    pub(super) state: Mutex<OpenCodeGoalFileState>,
    pub(super) wake: mpsc::SyncSender<()>,
}

impl Drop for OpenCodeGoalFile {
    fn drop(&mut self) {
        let _ = self.wake.try_send(());
    }
}

pub(super) struct OpenCodeGoalSubscription {
    pub(super) file: Arc<OpenCodeGoalFile>,
    pub(super) id: Uuid,
}

impl OpenCodeGoalSubscription {
    pub(super) fn goal(&self, session_id: &str) -> Option<Value> {
        let state = lock_unpoisoned(&self.file.state);
        let goals = state.goals.as_ref()?;
        Some(goals.get(session_id).cloned().unwrap_or(Value::Null))
    }
}

impl Drop for OpenCodeGoalSubscription {
    fn drop(&mut self) {
        lock_unpoisoned(&self.file.state).listeners.remove(&self.id);
    }
}

pub(super) fn opencode_goal_files()
-> &'static Mutex<HashMap<std::path::PathBuf, Weak<OpenCodeGoalFile>>> {
    static FILES: OnceLock<Mutex<HashMap<std::path::PathBuf, Weak<OpenCodeGoalFile>>>> =
        OnceLock::new();
    FILES.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn opencode_watch_goal_parent(
    watcher: &mut notify::RecommendedWatcher,
    path: &Path,
    watched: &mut Vec<std::path::PathBuf>,
) {
    use notify::Watcher as _;

    let nearest = || {
        path.parent()
            .and_then(|p| p.ancestors().find(|p| p.is_dir()))
    };
    let mut directory = nearest();
    loop {
        for previous in watched.drain(..) {
            let _ = watcher.unwatch(&previous);
        }
        let Some(current) = directory else {
            return;
        };
        // Watch the outer directory first. It then reports a replacement of the
        // inner one from before the inner watch is added.
        for entry in [current.parent().unwrap_or(current), current] {
            if !watched.iter().any(|watched| watched == entry)
                && watcher
                    .watch(entry, notify::RecursiveMode::NonRecursive)
                    .is_ok()
            {
                watched.push(entry.to_path_buf());
            }
        }
        // A directory created or removed while nothing was watched sent no event.
        let latest = nearest();
        if latest == directory {
            return;
        }
        directory = latest;
    }
}

pub(super) fn opencode_goal_subscribe(
    path: &Path,
    listener: mpsc::SyncSender<()>,
) -> Option<OpenCodeGoalSubscription> {
    let mut files = lock_unpoisoned(opencode_goal_files());
    files.retain(|_, file| file.strong_count() > 0);
    let file = if let Some(file) = files.get(path).and_then(Weak::upgrade) {
        file
    } else {
        let (wake, changes) = mpsc::sync_channel(1);
        let target = path.to_path_buf();
        let event_wake = wake.clone();
        // Keep ordinary file writes on the existing watch. A directory can be
        // replaced at the same path, so preserve rearm requests across coalesced wakes.
        let rearm = Arc::new(AtomicBool::new(false));
        let event_rearm = Arc::clone(&rearm);
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                match event {
                    Ok(event) if !event.need_rescan() => {
                        if matches!(event.kind, notify::EventKind::Access(_)) {
                            return;
                        }
                        if event
                            .paths
                            .iter()
                            .any(|p| p != &target && target.starts_with(p))
                        {
                            event_rearm.store(true, Ordering::Release);
                        } else if !event.paths.contains(&target) {
                            return;
                        }
                    }
                    _ => event_rearm.store(true, Ordering::Release),
                }
                let _ = event_wake.try_send(());
            })
            .ok()?;
        let mut watched = Vec::new();
        opencode_watch_goal_parent(&mut watcher, path, &mut watched);
        let file = Arc::new(OpenCodeGoalFile {
            state: Mutex::new(OpenCodeGoalFileState {
                goals: opencode_plugin_goals(path).map(Arc::new),
                listeners: HashMap::new(),
            }),
            wake,
        });
        let weak = Arc::downgrade(&file);
        let watched_path = path.to_path_buf();
        thread::Builder::new()
            .name("opencode-goal-file".to_owned())
            .spawn(move || {
                let path = watched_path;
                while changes.recv().is_ok() {
                    let Some(file) = weak.upgrade() else { break };
                    if rearm.swap(false, Ordering::AcqRel) {
                        opencode_watch_goal_parent(&mut watcher, &path, &mut watched);
                    }
                    let mut goals = None;
                    let mut missing = 0;
                    for attempt in 0..4 {
                        goals = opencode_plugin_goals(&path);
                        if goals.is_some() {
                            break;
                        }
                        if std::fs::metadata(&path)
                            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
                        {
                            missing += 1;
                        } else {
                            missing = 0;
                        }
                        if attempt < 3 {
                            thread::sleep(Duration::from_millis(100));
                        }
                    }
                    if missing == 4 {
                        goals = Some(json!({}));
                    }
                    if let Some(goals) = goals {
                        let mut state = lock_unpoisoned(&file.state);
                        if state.goals.as_deref() != Some(&goals) {
                            state.goals = Some(Arc::new(goals));
                            for listener in state.listeners.values() {
                                let _ = listener.try_send(());
                            }
                        }
                    }
                }
            })
            .ok()?;
        files.insert(path.to_path_buf(), Arc::downgrade(&file));
        file
    };
    let id = Uuid::new_v4();
    lock_unpoisoned(&file.state).listeners.insert(id, listener);
    Some(OpenCodeGoalSubscription { file, id })
}

pub(super) fn opencode_goal_monitor(
    client: Arc<OpenCodeClient>,
    config: ProviderSessionConfig,
    session_id: String,
    goals: Arc<Mutex<OpenCodeGoals>>,
    signal: Arc<Condvar>,
    sink: Arc<dyn ProviderEventSink>,
    lifecycle: (Arc<AtomicBool>, mpsc::SyncSender<()>, mpsc::Receiver<()>),
) {
    let (stopped, wake, changes) = lifecycle;
    if stopped.load(Ordering::Acquire) {
        return;
    }
    let revision = lock_unpoisoned(&goals).revision;
    let discovery = client.as_ref().clone().with_timeout(Duration::from_secs(3));
    let mut plugin_configured = false;
    if let Ok(commands) = discovery.list_commands(&config.cwd) {
        if stopped.load(Ordering::Acquire) {
            return;
        }
        let settings = discovery.goal_config(&config.cwd).unwrap_or(Value::Null);
        if stopped.load(Ordering::Acquire) {
            return;
        }
        plugin_configured = settings.as_array().is_some_and(|documents| {
            documents.iter().any(|document| {
                document["type"] == "document"
                    && document["info"]["plugins"]
                        .as_array()
                        .is_some_and(|plugins| {
                            plugins.iter().any(|plugin| {
                                plugin["package"].as_str().is_some_and(|package| {
                                    package
                                        .to_ascii_lowercase()
                                        .contains("prevalentware/opencode-goal-plugin")
                                })
                            })
                        })
            })
        });
        lock_unpoisoned(&goals).discover(&commands, &settings);
    }
    if stopped.load(Ordering::Acquire) {
        return;
    }
    let path =
        opencode_plugin_goal_path(&config).filter(|path| plugin_configured || path.is_file());
    let subscription = path
        .as_deref()
        .and_then(|path| opencode_goal_subscribe(path, wake));
    let native = discovery
        .native_goal(&config.cwd, &session_id)
        .ok()
        .flatten();
    if stopped.load(Ordering::Acquire) {
        return;
    }
    let mut last_plugin = subscription.as_ref().and_then(|sub| sub.goal(&session_id));
    let mut goals_guard = lock_unpoisoned(&goals);
    if !stopped.load(Ordering::Acquire) && goals_guard.revision == revision {
        if let Some(goal) = &last_plugin {
            goals_guard.project(
                OpenCodeGoalSource::Plugin,
                goal,
                &session_id,
                &config.thread_id,
                sink.as_ref(),
            );
        }
        if let Some(goal) = native {
            goals_guard.project(
                OpenCodeGoalSource::Native,
                &goal,
                &session_id,
                &config.thread_id,
                sink.as_ref(),
            );
        }
        signal.notify_all();
    }
    drop(goals_guard);
    let Some(subscription) = subscription else {
        return;
    };
    while changes.recv().is_ok() && !stopped.load(Ordering::Acquire) {
        let current = subscription.goal(&session_id);
        if current == last_plugin {
            continue;
        }
        last_plugin = current.clone();
        if let Some(goal) = current {
            let mut goals = lock_unpoisoned(&goals);
            if !stopped.load(Ordering::Acquire) {
                goals.project(
                    OpenCodeGoalSource::Plugin,
                    &goal,
                    &session_id,
                    &config.thread_id,
                    sink.as_ref(),
                );
                signal.notify_all();
            }
        }
    }
}

pub(super) struct OpenCodeGoalAdmission<'a>(pub(super) &'a AtomicBool);

impl Drop for OpenCodeGoalAdmission<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub(super) struct OpenCodeGoalWorker(pub(super) Arc<AtomicUsize>);

impl Drop for OpenCodeGoalWorker {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;

    #[derive(Default)]
    struct Sink(Mutex<Vec<Value>>);

    impl ProviderEventSink for Sink {
        fn on_runtime_event(&self, event: Value) {
            lock_unpoisoned(&self.0).push(event);
        }
    }

    #[test]
    fn a_goal_update_always_states_its_last_reason() {
        let cases = [
            (
                OpenCodeGoalSource::Native,
                json!({"reason":"limit","blocker":"net"}),
                "limit",
            ),
            (
                OpenCodeGoalSource::Native,
                json!({"reason":"","blocker":"net"}),
                "net",
            ),
            (OpenCodeGoalSource::Native, json!({"stopReason":"old"}), ""),
            (
                OpenCodeGoalSource::Plugin,
                json!({"stopReason":"done","reason":"x"}),
                "done",
            ),
            (OpenCodeGoalSource::Plugin, json!({"blocker":"net"}), "net"),
            (OpenCodeGoalSource::Plugin, json!({}), ""),
        ];
        for (source, mut goal, reason) in cases {
            goal["id"] = json!("g");
            goal["sessionID"] = json!("s");
            goal["objective"] = json!("Ship");
            goal["status"] = json!("active");
            let sink = Sink::default();
            OpenCodeGoals::default().project(source, &goal, "s", "thread", &sink);
            let events = lock_unpoisoned(&sink.0);
            let payload = &events.last().expect("goal event")["payload"];
            assert_eq!(payload["lastReason"], reason, "{goal}");
        }
    }
}
