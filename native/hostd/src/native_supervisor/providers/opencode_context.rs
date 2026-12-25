//! Context window usage: the token counts of each step and the model's window.
//!
//! OpenCode reports token counts but not the window they fill, so the window
//! comes from the server's model catalog. The catalog read is display-only and
//! never holds a prompt behind it.

use poracode_supervisor::opencode_client::OpenCodeClientError;

use super::*;

/// Signing in to a provider mid-session adds models to the server's catalog.
const CATALOG_TTL: Duration = Duration::from_secs(5 * 60);
const CATALOG_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default)]
struct WindowState {
    /// The model that runs now, and the thread's configured size for it.
    model: String,
    configured: Option<u64>,
    /// The window stamped on usage samples.
    window: Option<u64>,
    /// `limit.context` by `provider/model`, and when it was read.
    catalog: Option<(Instant, HashMap<String, u64>)>,
    loading: bool,
}

pub(super) struct OpenCodeContext {
    thread_id: String,
    directory: String,
    client: OpenCodeClient,
    sink: Arc<dyn ProviderEventSink>,
    state: Mutex<WindowState>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl OpenCodeContext {
    pub(super) fn new(
        thread_id: &str,
        directory: &str,
        client: &OpenCodeClient,
        sink: Arc<dyn ProviderEventSink>,
    ) -> Arc<Self> {
        Arc::new(Self {
            thread_id: thread_id.to_owned(),
            directory: directory.to_owned(),
            client: client.clone().with_timeout(CATALOG_TIMEOUT),
            sink,
            state: Mutex::new(WindowState::default()),
            worker: Mutex::new(None),
        })
    }

    /// Announces the window of the `provider/model` that runs the next turn.
    pub(super) fn select_model(self: &Arc<Self>, model: &str, configured: Option<u64>) {
        let mut state = lock_unpoisoned(&self.state);
        if state.model != model {
            state.model = model.to_owned();
            // Another model's window must not be stamped on this one's samples.
            state.window = None;
        }
        state.configured = configured;
        if state
            .catalog
            .as_ref()
            .is_some_and(|(read, _)| read.elapsed() < CATALOG_TTL)
        {
            self.announce(state);
            return;
        }
        if std::mem::replace(&mut state.loading, true) {
            return;
        }
        drop(state);
        let context = Arc::clone(self);
        let worker = thread::Builder::new()
            .name("opencode-model-catalog".to_owned())
            .spawn(move || context.load_catalog());
        match worker {
            // The previous read has finished: `loading` was clear.
            Ok(worker) => *lock_unpoisoned(&self.worker) = Some(worker),
            Err(_) => lock_unpoisoned(&self.state).loading = false,
        }
    }

    fn load_catalog(&self) {
        let limits = self
            .client
            .list_models(&self.directory)
            .map(|catalog| opencode_context_limits(&catalog));
        self.finish_load(limits);
    }

    fn finish_load(&self, limits: Result<HashMap<String, u64>, OpenCodeClientError>) {
        let mut state = lock_unpoisoned(&self.state);
        state.loading = false;
        // A server still activating answers with no models; read again next turn.
        if let Ok(limits) = limits
            && !limits.is_empty()
        {
            state.catalog = Some((Instant::now(), limits));
        }
        self.announce(state);
    }

    /// Publishes the current model's window when it changed. The state is
    /// released before the event is delivered.
    fn announce(&self, mut state: MutexGuard<'_, WindowState>) {
        let window = state
            .catalog
            .as_ref()
            .and_then(|(_, limits)| limits.get(&state.model).copied())
            .or(state.configured);
        if state.window == window {
            return;
        }
        state.window = window;
        drop(state);
        if let Some(window) = window {
            self.publish(json!({"maxTokens":window}));
        }
    }

    /// Reports the context occupancy of one finished step.
    pub(super) fn step_ended(&self, data: &Value) {
        let window = lock_unpoisoned(&self.state).window;
        if let Some(usage) = opencode_step_usage(&data["tokens"], window) {
            self.publish(usage);
        }
    }

    fn publish(&self, usage: Value) {
        self.sink.on_runtime_event(json!({
            "type":"context.updated","threadId":self.thread_id,"usage":usage,
        }));
    }

    /// Waits for a catalog read, which ends once the server is stopped.
    pub(super) fn close(&self) {
        if let Some(worker) = lock_unpoisoned(&self.worker).take()
            && worker.thread().id() != thread::current().id()
        {
            let _ = worker.join();
        }
    }
}

/// `limit.context` of every model that advertises a window.
pub(super) fn opencode_context_limits(catalog: &Value) -> HashMap<String, u64> {
    catalog
        .get("data")
        .unwrap_or(catalog)
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let provider = model["providerID"].as_str()?;
            let id = model["id"].as_str()?;
            let window = token_count(&model["limit"]["context"]).filter(|&tokens| tokens > 0)?;
            Some((format!("{provider}/{id}"), window))
        })
        .collect()
}

/// The canonical usage of one step's `tokens`, or `None` when it reports
/// neither a count nor a known window.
pub(super) fn opencode_step_usage(tokens: &Value, window: Option<u64>) -> Option<Value> {
    if !tokens.is_object() {
        return None;
    }
    let breakdown: Vec<_> = [
        ("input", "Input", &tokens["input"]),
        ("output", "Output", &tokens["output"]),
        ("reasoning", "Reasoning", &tokens["reasoning"]),
        ("cache-read", "Cache read", &tokens["cache"]["read"]),
        ("cache-write", "Cache write", &tokens["cache"]["write"]),
    ]
    .into_iter()
    .filter_map(|(id, label, value)| {
        let tokens = token_count(value).filter(|&tokens| tokens > 0)?;
        Some((id, label, tokens))
    })
    .collect();
    if breakdown.is_empty() && window.is_none() {
        return None;
    }
    let mut usage = json!({});
    if !breakdown.is_empty() {
        usage["usedTokens"] = json!(
            breakdown
                .iter()
                .fold(0_u64, |total, entry| total.saturating_add(entry.2))
        );
        usage["breakdown"] = breakdown
            .into_iter()
            .map(|(id, label, tokens)| json!({"id":id,"label":label,"tokens":tokens}))
            .collect();
    }
    if let Some(window) = window {
        usage["maxTokens"] = json!(window);
    }
    Some(usage)
}

fn token_count(value: &Value) -> Option<u64> {
    value
        .as_f64()
        .filter(|count| count.is_finite() && *count >= 0.0)
        // Saturating, and fractions are dropped.
        .map(|count| count as u64)
}
