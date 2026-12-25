//! Computer Use MCP tool dispatch, post-exit stand-down, activity tracking, and vision store.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use super::locked_use::LockedUseCoordinator;
use super::tools::{
    ComputerUseToolSpec, computer_use_core_skill, is_interactive_tool_name, normalize_tool_name,
    omit_lane_mode, read_bounded_integer, read_click_count, read_element_action, read_mode,
    read_mouse_button, read_number, read_observe, read_optional_window, read_perform_steps,
    read_string, read_verify, read_window, reject_unknown_arguments, resolve_activity_delivery,
    rewrite_argument_aliases, trim_interactive_result, trim_observation, trim_perform_result,
};
use super::types::{
    ActivitySink, ComputerUseActivityEvent, ComputerUseDriver, ComputerUseInteractiveResult,
    ComputerUseObservation, ComputerUsePerformStep, ComputerUseTargetBounds, ComputerUseWindow,
};

/// Pause before a post-action `observe` capture so async accessibility trees settle.
pub const OBSERVATION_SETTLE_MS: u64 = 500;

/// Tools that remain callable after the user ends Computer Use (`enable` re-arms, `disable` cleans up).
pub const POST_EXIT_ALLOWED_TOOLS: &[&str] = &["enable", "disable"];

const AGENT_VISION_VERSION: u32 = 1;
const AGENT_VISION_STREAM_VERSION: u32 = 1;
const AGENT_VISION_FRAME_INTERVAL_MS: u64 = 67;
const AGENT_VISION_PREVIEW_INTERVAL_MS: u64 = 1000;
const MAX_VISION_ENTRIES: usize = 32;
const VISION_IDLE_EXPIRY_MS: u64 = 5 * 60_000;
const VISION_RECENT_IDLE_CAPTURE_MS: u64 = 30_000;
const VISION_MAX_IMAGE_BYTES: usize = 3 * 1024 * 1024;
const VISION_CAPTURE_MAX_DIMENSION: u64 = 960;

/// Captured frame returned by a [`VisionCaptureFn`].
#[derive(Clone, Debug)]
pub struct VisionFrame {
    pub image: Option<String>,
    pub target: Option<String>,
}

/// On-demand screenshot capture callback for [`ComputerUseVisionStore`].
pub type VisionCaptureFn = Arc<dyn Fn() -> Option<VisionFrame> + Send + Sync>;

#[derive(Clone, Debug)]
struct VisionState {
    tool_name: String,
    status: &'static str,
    updated_at: u64,
    target: Option<String>,
    image: Option<String>,
    captured_at: Option<u64>,
}

impl VisionState {
    fn to_json(&self, include_image: bool) -> Value {
        let mut obj = Map::new();
        obj.insert("version".to_owned(), json!(AGENT_VISION_VERSION));
        obj.insert(
            "streamVersion".to_owned(),
            json!(AGENT_VISION_STREAM_VERSION),
        );
        obj.insert("source".to_owned(), Value::String("computer".to_owned()));
        obj.insert("toolName".to_owned(), Value::String(self.tool_name.clone()));
        obj.insert("status".to_owned(), Value::String(self.status.to_owned()));
        obj.insert("updatedAt".to_owned(), json!(self.updated_at));
        if let Some(ref target) = self.target {
            obj.insert("target".to_owned(), Value::String(target.clone()));
        }
        if include_image && let Some(ref image) = self.image {
            obj.insert("image".to_owned(), Value::String(image.clone()));
        }
        if let Some(captured_at) = self.captured_at {
            obj.insert("capturedAt".to_owned(), json!(captured_at));
        }
        Value::Object(obj)
    }
}

struct VisionEntry {
    id: u64,
    state_rev: u64,
    state: VisionState,
    capture: Option<VisionCaptureFn>,
    pending: Option<Arc<(Mutex<bool>, Condvar)>>,
    last_capture: u64,
}

#[derive(Default)]
struct VisionStoreInner {
    next_id: u64,
    entries: HashMap<String, VisionEntry>,
    lru_order: VecDeque<String>,
}

/// Bounded host-owned observation store matching `AgentVisionService` semantics.
pub struct ComputerUseVisionStore {
    inner: Mutex<VisionStoreInner>,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl Default for ComputerUseVisionStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ComputerUseVisionStore {
    /// Create a new vision store using wall-clock epoch milliseconds.
    pub fn new() -> Self {
        Self::with_clock(Arc::new(now_epoch_ms))
    }

    /// Create a vision store with an explicit millisecond clock (used in tests).
    pub fn with_clock(clock: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        Self {
            inner: Mutex::new(VisionStoreInner::default()),
            clock,
        }
    }

    /// Begin a running vision observation entry for `thread_id`.
    pub fn begin(
        self: &Arc<Self>,
        thread_id: &str,
        tool_name: &str,
        target: Option<String>,
        capture: Option<VisionCaptureFn>,
    ) -> VisionActivityHandle {
        let now = (self.clock)();
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.next_id = inner.next_id.wrapping_add(1);
        let entry_id = inner.next_id;
        // Keep the last frame until this action has its own, so the preview
        // does not go blank between actions.
        let (image, captured_at) = inner
            .entries
            .get(thread_id)
            .filter(|last| now.saturating_sub(last.state.updated_at) <= VISION_IDLE_EXPIRY_MS)
            .map_or((None, None), |last| {
                (last.state.image.clone(), last.state.captured_at)
            });
        let entry = VisionEntry {
            id: entry_id,
            state_rev: 0,
            state: VisionState {
                tool_name: tool_name.to_owned(),
                status: "running",
                updated_at: now,
                target,
                image,
                captured_at,
            },
            capture,
            pending: None,
            last_capture: 0,
        };
        inner.lru_order.retain(|id| id != thread_id);
        inner.lru_order.push_back(thread_id.to_owned());
        inner.entries.insert(thread_id.to_owned(), entry);
        while inner.entries.len() > MAX_VISION_ENTRIES {
            let Some(oldest) = inner.lru_order.pop_front() else {
                break;
            };
            inner.entries.remove(&oldest);
        }
        VisionActivityHandle {
            store: Arc::clone(self),
            thread_id: thread_id.to_owned(),
            entry_id,
        }
    }

    fn finish_entry(
        &self,
        thread_id: &str,
        entry_id: u64,
        failed: bool,
        target: Option<String>,
        capture: Option<VisionCaptureFn>,
    ) {
        let now = (self.clock)();
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(entry) = inner.entries.get_mut(thread_id) else {
            return;
        };
        if entry.id != entry_id {
            return;
        }
        entry.state.status = if failed { "error" } else { "idle" };
        entry.state.updated_at = now;
        if let Some(next_target) = target {
            entry.state.target = Some(next_target);
        }
        entry.state_rev = entry.state_rev.wrapping_add(1);
        if let Some(cap) = capture {
            entry.capture = Some(cap);
        }
    }

    /// Stop vision captures for `thread_id`, fencing any in-flight capture.
    pub fn stop(&self, thread_id: &str) {
        let now = (self.clock)();
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let next_id = inner.next_id.wrapping_add(1);
        inner.next_id = next_id;
        let Some(entry) = inner.entries.get_mut(thread_id) else {
            return;
        };
        entry.id = next_id;
        entry.state_rev = 0;
        // The time says when the surface last acted, which picks the preview.
        if entry.state.status == "running" {
            entry.state.updated_at = now;
        }
        entry.state.status = "idle";
        entry.capture = None;
        entry.pending = None;
    }

    /// Stop vision captures for all threads.
    pub fn stop_all(&self) {
        let keys: Vec<String> = {
            let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            inner.entries.keys().cloned().collect()
        };
        for thread_id in keys {
            self.stop(&thread_id);
        }
    }

    /// Clear all stored vision entries.
    pub fn dispose(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.entries.clear();
        inner.lru_order.clear();
    }

    /// Read current vision state for `thread_id`, triggering an on-demand capture when eligible.
    pub fn read(&self, thread_id: &str, preview: bool, streaming: bool) -> Option<Value> {
        let cooldown = if streaming {
            AGENT_VISION_FRAME_INTERVAL_MS
        } else {
            AGENT_VISION_PREVIEW_INTERVAL_MS
        };

        enum CaptureStep {
            Start {
                entry_id: u64,
                observed_rev: u64,
                capture: VisionCaptureFn,
                signal: Arc<(Mutex<bool>, Condvar)>,
            },
            Wait {
                signal: Arc<(Mutex<bool>, Condvar)>,
            },
            Ready(Value),
        }

        let step = {
            let now = (self.clock)();
            let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            let entry = inner.entries.get(thread_id)?;
            if entry.state.status != "running"
                && now.saturating_sub(entry.state.updated_at) > VISION_IDLE_EXPIRY_MS
            {
                inner.entries.remove(thread_id);
                inner.lru_order.retain(|id| id != thread_id);
                return None;
            }
            let eligible = preview
                && entry.capture.is_some()
                && (entry.state.status == "running"
                    || now.saturating_sub(entry.state.updated_at) < VISION_RECENT_IDLE_CAPTURE_MS)
                && now.saturating_sub(entry.last_capture) >= cooldown;

            if eligible && entry.pending.is_none() {
                let entry_mut = inner.entries.get_mut(thread_id)?;
                if let Some(capture) = entry_mut.capture.clone() {
                    let signal = Arc::new((Mutex::new(false), Condvar::new()));
                    entry_mut.last_capture = now;
                    entry_mut.pending = Some(Arc::clone(&signal));
                    CaptureStep::Start {
                        entry_id: entry_mut.id,
                        observed_rev: entry_mut.state_rev,
                        capture,
                        signal,
                    }
                } else {
                    CaptureStep::Ready(entry_mut.state.to_json(preview))
                }
            } else if preview && let Some(signal) = entry.pending.clone() {
                CaptureStep::Wait { signal }
            } else {
                CaptureStep::Ready(entry.state.to_json(preview))
            }
        };

        match step {
            CaptureStep::Ready(val) => return Some(val),
            CaptureStep::Wait { signal } => {
                let (lock, cvar) = &*signal;
                let mut done = lock.lock().unwrap_or_else(|p| p.into_inner());
                while !*done {
                    done = cvar.wait(done).unwrap_or_else(|p| p.into_inner());
                }
            }
            CaptureStep::Start {
                entry_id,
                observed_rev,
                capture,
                signal,
            } => {
                let captured = capture();
                let captured_at = (self.clock)();
                {
                    let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(entry) = inner.entries.get_mut(thread_id)
                        && entry.id == entry_id
                    {
                        entry.pending = None;
                        if entry.state_rev == observed_rev
                            && let Some(frame) = captured
                        {
                            let valid_image = frame
                                .image
                                .as_deref()
                                .is_none_or(is_valid_vision_image_data_url);
                            // An unchanged picture keeps its state, so watchers
                            // are not sent it again.
                            let unchanged = frame.image.is_some()
                                && frame.image == entry.state.image
                                && (frame.target.is_none() || frame.target == entry.state.target);
                            if valid_image && !unchanged {
                                if let Some(image) = frame.image {
                                    entry.state.image = Some(image);
                                }
                                if let Some(target) = frame.target {
                                    entry.state.target = Some(target);
                                }
                                entry.state.captured_at = Some(captured_at);
                            }
                        }
                    }
                }
                let (lock, cvar) = &*signal;
                let mut done = lock.lock().unwrap_or_else(|p| p.into_inner());
                *done = true;
                cvar.notify_all();
            }
        }

        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        // An action that began during the capture may have replaced the entry.
        let entry = inner.entries.get(thread_id)?;
        Some(entry.state.to_json(preview))
    }
}

/// Handle returned by [`ComputerUseVisionStore::begin`] to finish an entry.
pub struct VisionActivityHandle {
    store: Arc<ComputerUseVisionStore>,
    thread_id: String,
    entry_id: u64,
}

impl VisionActivityHandle {
    /// Complete the vision observation entry as idle or error.
    pub fn finish(self, failed: bool, target: Option<String>, capture: Option<VisionCaptureFn>) {
        self.store
            .finish_entry(&self.thread_id, self.entry_id, failed, target, capture);
    }
}

fn is_valid_vision_image_data_url(raw: &str) -> bool {
    if raw.len() > VISION_MAX_IMAGE_BYTES {
        return false;
    }
    let payload = raw
        .strip_prefix("data:image/png;base64,")
        .or_else(|| raw.strip_prefix("data:image/jpeg;base64,"));
    let Some(b64) = payload else {
        return false;
    };
    !b64.is_empty()
        && b64
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Callback notified after input delivery settles before post-action observation.
pub type InputSettledCallback = Arc<dyn Fn(&Value) + Send + Sync>;
type InternalSettleCallback = Arc<dyn Fn(Option<&Value>) + Send + Sync>;

/// Per-call context passed into [`dispatch_tool`].
pub struct ToolContext {
    pub driver: Arc<dyn ComputerUseDriver>,
    pub observation_settle_ms: u64,
    pub thread_id: Option<String>,
    pub interrupted: Arc<dyn Fn() -> bool + Send + Sync>,
    revoked: Option<Arc<AtomicBool>>,
    pub interrupt_signal: Option<Arc<(Mutex<()>, Condvar)>>,
    pub on_input_settled: Option<InputSettledCallback>,
    pub set_session_active: Option<Arc<dyn Fn(bool) + Send + Sync>>,
}

impl ToolContext {
    fn notify_input_settled(&self, result: &Value) {
        if let Some(ref cb) = self.on_input_settled {
            cb(result);
        }
    }
}

fn sleep_settle_interruptible(ctx: &ToolContext, settle_ms: u64) {
    if settle_ms == 0 {
        return;
    }
    let deadline = Instant::now() + Duration::from_millis(settle_ms);
    if let Some(ref signal) = ctx.interrupt_signal {
        let (lock, cvar) = &**signal;
        let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        while !(ctx.interrupted)() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let remaining = deadline.saturating_duration_since(now);
            let (next_guard, wait_res) = cvar
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|p| p.into_inner());
            guard = next_guard;
            if wait_res.timed_out() {
                break;
            }
        }
    } else {
        std::thread::sleep(Duration::from_millis(settle_ms));
    }
}

fn observe_window(
    ctx: &ToolContext,
    window: Option<&ComputerUseWindow>,
    mode: &str,
) -> Option<ComputerUseObservation> {
    let window = window?;
    if mode == "none" || (ctx.interrupted)() {
        return None;
    }
    sleep_settle_interruptible(ctx, ctx.observation_settle_ms);
    // Re-check after the settle sleep so an exit landing mid-settle never
    // respawns the helper to observe a desktop the user took back.
    if (ctx.interrupted)() {
        return None;
    }
    let input = json!({
        "window": window,
        "include_screenshot": mode == "screenshot" || mode == "both",
        "include_text": mode == "text" || mode == "both",
    });
    match ctx.driver.get_window_state(&input) {
        Ok(state) => Some(ComputerUseObservation::Ok {
            ok: true,
            state: Box::new(state),
        }),
        Err(err) => Some(ComputerUseObservation::Err {
            ok: false,
            error: err.to_string(),
        }),
    }
}

fn with_observation(
    mut result: ComputerUseInteractiveResult,
    ctx: &ToolContext,
    mode: &str,
) -> ComputerUseInteractiveResult {
    if let Ok(val) = serde_json::to_value(&result) {
        ctx.notify_input_settled(&val);
    }
    if !result.ok {
        return result;
    }
    let observation = observe_window(ctx, result.window.as_ref(), mode);
    if observation.is_some() {
        result.observation = observation;
    }
    result
}

fn optional_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn parse_window_value(value: Option<&Value>) -> Option<ComputerUseWindow> {
    let val = value?;
    if val.is_null() {
        return None;
    }
    serde_json::from_value::<ComputerUseWindow>(val.clone()).ok()
}

fn window_target_label(window: &ComputerUseWindow) -> String {
    window
        .title
        .as_deref()
        .filter(|t| !t.is_empty())
        .unwrap_or(&window.app)
        .to_owned()
}

/// Dispatch one Computer Use MCP tool call against `ctx.driver`.
pub fn dispatch_tool(
    name: &str,
    args: &Map<String, Value>,
    ctx: &ToolContext,
    catalog: &[ComputerUseToolSpec],
) -> Result<Value, String> {
    let normalized = normalize_tool_name(name);
    let mut args = args.clone();
    rewrite_argument_aliases(normalized, &mut args)?;
    reject_unknown_arguments(normalized, &args, catalog)?;

    if ctx
        .revoked
        .as_ref()
        .is_some_and(|revoked| revoked.load(Ordering::SeqCst))
    {
        return Err("Computer Use session was revoked.".to_owned());
    }
    if !POST_EXIT_ALLOWED_TOOLS.contains(&normalized) && (ctx.interrupted)() {
        return Err(
            "Computer use was ended by the user. Call computer_use.enable to start a new session before acting on the desktop again."
                .to_owned(),
        );
    }

    let interactive = |run: &dyn Fn() -> Result<ComputerUseInteractiveResult, String>,
                       always_echo_window: bool|
     -> Result<Value, String> {
        let observe = read_observe(args.get("observe"))?;
        let raw_result = run()?;
        let result = with_observation(raw_result, ctx, observe);
        let requested_window = read_optional_window(args.get("window"));
        Ok(trim_interactive_result(
            result,
            requested_window.as_ref(),
            always_echo_window,
        ))
    };

    match normalized {
        "api" => {
            let status = ctx.driver.describe_status().map_err(|e| e.to_string())?;
            let mut val = serde_json::to_value(&status).map_err(|e| e.to_string())?;
            if let Some(obj) = val.as_object_mut() {
                obj.insert(
                    "platform".to_owned(),
                    Value::String(crate::platform_name().to_owned()),
                );
                obj.insert(
                    "skill".to_owned(),
                    Value::String(computer_use_core_skill().to_owned()),
                );
            }
            Ok(val)
        }
        "enable" => {
            let Some(ref set_active) = ctx.set_session_active else {
                return Err("computer_use.enable requires a thread context".to_owned());
            };
            set_active(true);
            Ok(json!({ "enabled": true }))
        }
        "disable" => {
            let Some(ref set_active) = ctx.set_session_active else {
                return Err("computer_use.disable requires a thread context".to_owned());
            };
            set_active(false);
            Ok(json!({ "enabled": false }))
        }
        "list_apps" => {
            let query = optional_string(args.get("query"));
            let input = match query {
                Some(q) => json!({ "query": q }),
                None => json!({}),
            };
            ctx.driver.list_apps(&input).map_err(|e| e.to_string())
        }
        "list_windows" => ctx.driver.list_windows().map_err(|e| e.to_string()),
        "launch_app" => {
            let observe = read_observe(args.get("observe"))?;
            let app = read_string(args.get("app"), "app")?;
            let mode = read_mode(args.get("mode"))?;
            let mut result = ctx
                .driver
                .launch_app(&json!({ "app": app, "mode": mode }))
                .map_err(|e| e.to_string())?;
            ctx.notify_input_settled(&result);
            let result_window = parse_window_value(result.get("window"));
            if let Some(observation) = observe_window(ctx, result_window.as_ref(), observe) {
                let trimmed = trim_observation(observation, result_window.as_ref());
                if let Some(obj) = result.as_object_mut() {
                    obj.insert("observation".to_owned(), trimmed);
                }
            }
            Ok(result)
        }
        "get_window" => {
            let mut input = Map::new();
            if let Some(app) = args.get("app").and_then(Value::as_str) {
                input.insert("app".to_owned(), Value::String(app.to_owned()));
            }
            if let Some(title) = args.get("title").and_then(Value::as_str) {
                input.insert("title".to_owned(), Value::String(title.to_owned()));
            }
            input.insert("id".to_owned(), json!(read_number(args.get("id"), "id")?));
            let win = ctx
                .driver
                .get_window(&Value::Object(input))
                .map_err(|e| e.to_string())?;
            serde_json::to_value(win).map_err(|e| e.to_string())
        }
        "get_window_state" => {
            let tree_max_nodes =
                read_bounded_integer(args.get("tree_max_nodes"), "tree_max_nodes", 1, 20_000)?;
            let window = read_window(args.get("window"))?;
            let mut input = Map::new();
            input.insert(
                "window".to_owned(),
                serde_json::to_value(&window).map_err(|e| e.to_string())?,
            );
            if let Some(v) = args.get("include_screenshot").and_then(Value::as_bool) {
                input.insert("include_screenshot".to_owned(), Value::Bool(v));
            }
            if let Some(v) = args.get("include_text").and_then(Value::as_bool) {
                input.insert("include_text".to_owned(), Value::Bool(v));
            }
            if let Some(v) = args
                .get("max_dimension")
                .and_then(Value::as_f64)
                .filter(|n| n.is_finite())
            {
                input.insert("max_dimension".to_owned(), json!(v));
            }
            if let Some(v) = tree_max_nodes {
                input.insert("tree_max_nodes".to_owned(), json!(v));
            }
            if let Some(v) = args
                .get("format")
                .and_then(Value::as_str)
                .filter(|f| *f == "png" || *f == "jpeg")
            {
                input.insert("format".to_owned(), Value::String(v.to_owned()));
            }
            let state = ctx
                .driver
                .get_window_state(&Value::Object(input))
                .map_err(|e| e.to_string())?;
            serde_json::to_value(state).map_err(|e| e.to_string())
        }
        "find_elements" => {
            let max_results = read_bounded_integer(args.get("max_results"), "max_results", 1, 200)?;
            let window = read_window(args.get("window"))?;
            let mut input = Map::new();
            input.insert(
                "window".to_owned(),
                serde_json::to_value(&window).map_err(|e| e.to_string())?,
            );
            if let Some(v) = optional_string(args.get("role")) {
                input.insert("role".to_owned(), Value::String(v));
            }
            if let Some(v) = optional_string(args.get("name")) {
                input.insert("name".to_owned(), Value::String(v));
            }
            if let Some(v) = optional_string(args.get("text")) {
                input.insert("text".to_owned(), Value::String(v));
            }
            if let Some(v) = optional_string(args.get("automation_id")) {
                input.insert("automation_id".to_owned(), Value::String(v));
            }
            if let Some(v) = optional_string(args.get("snapshot_id")) {
                input.insert("snapshot_id".to_owned(), Value::String(v));
            }
            if let Some(v) = max_results {
                input.insert("max_results".to_owned(), json!(v));
            }
            let found = ctx
                .driver
                .find_elements(&Value::Object(input))
                .map_err(|e| e.to_string())?;
            if found
                .as_object()
                .is_some_and(|obj| obj.contains_key("refused") && obj.contains_key("mode"))
            {
                Ok(omit_lane_mode(&found))
            } else {
                Ok(found)
            }
        }
        "invoke_element" => interactive(
            &|| {
                let window = read_window(args.get("window"))?;
                let element_id = read_string(args.get("element_id"), "element_id")?;
                let action = read_element_action(args.get("action"))?;
                ctx.driver
                    .invoke_element(&json!({
                        "window": window,
                        "element_id": element_id,
                        "action": action,
                    }))
                    .map_err(|e| e.to_string())
            },
            false,
        ),
        "set_element_value" => interactive(
            &|| {
                let value = args
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "value is required".to_owned())?;
                let window = read_window(args.get("window"))?;
                let element_id = read_string(args.get("element_id"), "element_id")?;
                ctx.driver
                    .set_element_value(&json!({
                        "window": window,
                        "element_id": element_id,
                        "value": value,
                    }))
                    .map_err(|e| e.to_string())
            },
            false,
        ),
        "activate_window" => interactive(
            &|| {
                let window = read_window(args.get("window"))?;
                ctx.driver
                    .activate_window(&json!({ "window": window }))
                    .map_err(|e| e.to_string())
            },
            true,
        ),
        "perform" => {
            let observe = read_observe(args.get("observe"))?;
            let mut window = read_window(args.get("window"))?;
            let steps = read_perform_steps(args.get("steps"))?;
            let mut results: Vec<Value> = Vec::with_capacity(steps.len());
            let finish = |ok: bool,
                          window: &ComputerUseWindow,
                          results: &[Value],
                          failed: Option<Value>,
                          observe_after_failure: bool|
             -> Value {
                let mut batch = Map::new();
                batch.insert("ok".to_owned(), Value::Bool(ok));
                batch.insert("mode".to_owned(), Value::String("batch".to_owned()));
                if let Ok(win_val) = serde_json::to_value(window) {
                    batch.insert("window".to_owned(), win_val);
                }
                batch.insert("steps".to_owned(), Value::Array(results.to_vec()));
                if let Some(ref f) = failed {
                    batch.insert("failed".to_owned(), f.clone());
                }
                ctx.notify_input_settled(&Value::Object(batch));
                let observation = if observe_after_failure {
                    observe_window(ctx, Some(window), observe)
                } else {
                    None
                };
                trim_perform_result(ok, window, results, failed, observation)
            };

            for (index, step) in steps.iter().enumerate() {
                if (ctx.interrupted)() {
                    return Ok(finish(
                        false,
                        &window,
                        &results,
                        Some(
                            json!({ "index": index, "action": step.action_name(), "effect": "refused" }),
                        ),
                        false,
                    ));
                }
                let step_result = match step {
                    ComputerUsePerformStep::InvokeElement {
                        element_action,
                        element_id,
                    } => ctx.driver.invoke_element(&json!({
                        "window": window,
                        "element_id": element_id,
                        "action": element_action,
                    })),
                    ComputerUsePerformStep::SetElementValue { element_id, value } => {
                        ctx.driver.set_element_value(&json!({
                            "window": window,
                            "element_id": element_id,
                            "value": value,
                        }))
                    }
                    ComputerUsePerformStep::PressKey { key } => ctx.driver.press_key(&json!({
                        "window": window,
                        "key": key,
                        "mode": "background",
                    })),
                    ComputerUsePerformStep::TypeText { text } => ctx.driver.type_text(&json!({
                        "window": window,
                        "text": text,
                        "mode": "background",
                    })),
                };
                let result = match step_result {
                    Ok(res) => res,
                    Err(err) => {
                        return Ok(finish(
                            false,
                            &window,
                            &results,
                            Some(json!({
                                "index": index,
                                "action": step.action_name(),
                                "effect": "unknown",
                                "error": err.to_string(),
                            })),
                            false,
                        ));
                    }
                };
                if let Some(ref next_window) = result.window {
                    window = next_window.clone();
                }
                let result_val = serde_json::to_value(&result).map_err(|e| e.to_string())?;
                results.push(json!({
                    "index": index,
                    "action": step.action_name(),
                    "result": result_val,
                }));
                if !result.ok {
                    return Ok(finish(
                        false,
                        &window,
                        &results,
                        Some(json!({
                            "index": index,
                            "action": step.action_name(),
                            "effect": "refused",
                        })),
                        true,
                    ));
                }
                if result
                    .delivery
                    .as_ref()
                    .is_some_and(|d| d.delivered == "foreground")
                {
                    return Ok(finish(
                        false,
                        &window,
                        &results,
                        Some(json!({
                            "index": index,
                            "action": step.action_name(),
                            "effect": "delivered_foreground",
                            "error": "perform stopped after an unexpected foreground delivery",
                        })),
                        true,
                    ));
                }
            }
            Ok(finish(true, &window, &results, None, true))
        }
        "click" => interactive(
            &|| {
                let click_count = read_click_count(args.get("click_count"))?;
                let mouse_button = read_mouse_button(args.get("mouse_button"))?;
                let window = read_window(args.get("window"))?;
                let x = read_number(args.get("x"), "x")?;
                let y = read_number(args.get("y"), "y")?;
                let mode = read_mode(args.get("mode"))?;
                let verify = read_verify(args.get("verify"))?;
                let mut input = Map::new();
                input.insert(
                    "window".to_owned(),
                    serde_json::to_value(&window).map_err(|e| e.to_string())?,
                );
                input.insert("x".to_owned(), json!(x));
                input.insert("y".to_owned(), json!(y));
                input.insert("mode".to_owned(), Value::String(mode.to_owned()));
                input.insert("verify".to_owned(), Value::String(verify.to_owned()));
                if let Some(count) = click_count {
                    input.insert("click_count".to_owned(), json!(count));
                }
                if let Some(button) = mouse_button {
                    input.insert("mouse_button".to_owned(), Value::String(button));
                }
                ctx.driver
                    .click(&Value::Object(input))
                    .map_err(|e| e.to_string())
            },
            false,
        ),
        "press_key" => interactive(
            &|| {
                let window = read_window(args.get("window"))?;
                let key = read_string(args.get("key"), "key")?;
                let mode = read_mode(args.get("mode"))?;
                let verify = read_verify(args.get("verify"))?;
                ctx.driver
                    .press_key(&json!({
                        "window": window,
                        "key": key,
                        "mode": mode,
                        "verify": verify,
                    }))
                    .map_err(|e| e.to_string())
            },
            false,
        ),
        "type_text" => interactive(
            &|| {
                let window = read_window(args.get("window"))?;
                let text = read_string(args.get("text"), "text")?;
                let mode = read_mode(args.get("mode"))?;
                let verify = read_verify(args.get("verify"))?;
                ctx.driver
                    .type_text(&json!({
                        "window": window,
                        "text": text,
                        "mode": mode,
                        "verify": verify,
                    }))
                    .map_err(|e| e.to_string())
            },
            false,
        ),
        "scroll" => interactive(
            &|| {
                let window = read_window(args.get("window"))?;
                let x = read_number(args.get("x"), "x")?;
                let y = read_number(args.get("y"), "y")?;
                let scroll_x = read_number(args.get("scrollX"), "scrollX")?;
                let scroll_y = read_number(args.get("scrollY"), "scrollY")?;
                let mode = read_mode(args.get("mode"))?;
                let verify = read_verify(args.get("verify"))?;
                ctx.driver
                    .scroll(&json!({
                        "window": window,
                        "x": x,
                        "y": y,
                        "scrollX": scroll_x,
                        "scrollY": scroll_y,
                        "mode": mode,
                        "verify": verify,
                    }))
                    .map_err(|e| e.to_string())
            },
            false,
        ),
        "drag" => interactive(
            &|| {
                let steps = read_bounded_integer(args.get("steps"), "steps", 1, 200)?;
                let window = read_window(args.get("window"))?;
                let from_x = read_number(args.get("from_x"), "from_x")?;
                let from_y = read_number(args.get("from_y"), "from_y")?;
                let to_x = read_number(args.get("to_x"), "to_x")?;
                let to_y = read_number(args.get("to_y"), "to_y")?;
                let mode = read_mode(args.get("mode"))?;
                let verify = read_verify(args.get("verify"))?;
                let mut input = Map::new();
                input.insert(
                    "window".to_owned(),
                    serde_json::to_value(&window).map_err(|e| e.to_string())?,
                );
                input.insert("from_x".to_owned(), json!(from_x));
                input.insert("from_y".to_owned(), json!(from_y));
                input.insert("to_x".to_owned(), json!(to_x));
                input.insert("to_y".to_owned(), json!(to_y));
                input.insert("mode".to_owned(), Value::String(mode.to_owned()));
                input.insert("verify".to_owned(), Value::String(verify.to_owned()));
                if let Some(steps) = steps {
                    input.insert("steps".to_owned(), json!(steps));
                }
                ctx.driver
                    .drag(&Value::Object(input))
                    .map_err(|e| e.to_string())
            },
            false,
        ),
        other => Err(format!("unknown tool: {other}")),
    }
}

/// Shared host dispatch coordinator tracking generations, exited threads, backend notes, vision, and activity.
pub struct ComputerUseDispatcher {
    pub(crate) driver: Arc<dyn ComputerUseDriver>,
    pub(crate) locked_use: Option<Arc<LockedUseCoordinator>>,
    pub(crate) vision: Arc<ComputerUseVisionStore>,
    pub(crate) catalog: &'static [ComputerUseToolSpec],
    pub(crate) observation_settle_ms: u64,
    pub(crate) activity_sink: Mutex<Option<ActivitySink>>,
    pub(crate) backend_notes: Mutex<Vec<String>>,
    pub(crate) generation: AtomicU64,
    pub(crate) exited_threads: Mutex<HashSet<String>>,
    pub(crate) interrupt_signal: Arc<(Mutex<()>, Condvar)>,
}

impl ComputerUseDispatcher {
    /// Construct a new dispatcher for `driver`.
    pub fn new(
        driver: Arc<dyn ComputerUseDriver>,
        locked_use: Option<Arc<LockedUseCoordinator>>,
        vision: Arc<ComputerUseVisionStore>,
        observation_settle_ms: u64,
    ) -> Self {
        Self {
            driver,
            locked_use,
            vision,
            catalog: super::tools::shared_tool_catalog(),
            observation_settle_ms,
            activity_sink: Mutex::new(None),
            backend_notes: Mutex::new(Vec::new()),
            generation: AtomicU64::new(0),
            exited_threads: Mutex::new(HashSet::new()),
            interrupt_signal: Arc::new((Mutex::new(()), Condvar::new())),
        }
    }

    pub fn set_activity_sink(&self, sink: Option<ActivitySink>) {
        *self.activity_sink.lock().unwrap_or_else(|p| p.into_inner()) = sink;
    }

    pub fn record_backend_notes_from_status(&self) {
        if let Ok(status) = self.driver.describe_status()
            && status.backend == "unavailable"
            && !status.notes.is_empty()
        {
            *self.backend_notes.lock().unwrap_or_else(|p| p.into_inner()) = status.notes;
        }
    }

    pub fn bump_generation(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let (_, cvar) = &*self.interrupt_signal;
        cvar.notify_all();
    }

    pub fn interrupt_threads(&self, thread_ids: &[String]) {
        if let Some(ref lu) = self.locked_use {
            lu.revoke_threads(thread_ids);
        }
        self.bump_generation();
        {
            let mut exited = self
                .exited_threads
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            for tid in thread_ids {
                exited.insert(tid.clone());
            }
        }
        for tid in thread_ids {
            self.vision.stop(tid);
        }
        self.driver.dispose();
    }

    fn emit_activity(&self, event: ComputerUseActivityEvent) {
        let sink = self
            .activity_sink
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if let Some(sink) = sink {
            sink(event);
        }
    }

    fn build_context(
        self: &Arc<Self>,
        thread_id: Option<&str>,
        revoked: Option<Arc<AtomicBool>>,
    ) -> ToolContext {
        let captured_generation = self.generation.load(Ordering::SeqCst);
        let dispatcher = Arc::clone(self);
        let thread_id_owned = thread_id.map(str::to_owned);
        let interrupted: Arc<dyn Fn() -> bool + Send + Sync> = {
            let dispatcher = Arc::clone(self);
            let tid = thread_id_owned.clone();
            let revoked = revoked.clone();
            Arc::new(move || {
                if revoked
                    .as_ref()
                    .is_some_and(|revoked| revoked.load(Ordering::SeqCst))
                {
                    return true;
                }
                if dispatcher.generation.load(Ordering::SeqCst) != captured_generation {
                    return true;
                }
                if let Some(ref t) = tid {
                    let exited = dispatcher
                        .exited_threads
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    return exited.contains(t);
                }
                false
            })
        };

        let set_session_active: Option<Arc<dyn Fn(bool) + Send + Sync>> =
            thread_id_owned.as_ref().map(|tid| {
                let dispatcher = Arc::clone(&dispatcher);
                let tid = tid.clone();
                let cb: Arc<dyn Fn(bool) + Send + Sync> = Arc::new(move |active: bool| {
                    if active {
                        dispatcher
                            .exited_threads
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .remove(&tid);
                    }
                    if let Some(ref lu) = dispatcher.locked_use {
                        lu.set_session_enabled(&tid, active);
                    }
                    dispatcher.emit_activity(ComputerUseActivityEvent::Session {
                        thread_id: tid.clone(),
                        active,
                    });
                });
                cb
            });

        ToolContext {
            driver: Arc::clone(&self.driver),
            observation_settle_ms: self.observation_settle_ms,
            thread_id: thread_id_owned,
            interrupted,
            revoked,
            interrupt_signal: Some(Arc::clone(&self.interrupt_signal)),
            on_input_settled: None,
            set_session_active,
        }
    }

    /// Execute one tool call for `thread_id`, returning `(result_value, merged_notes)`.
    pub fn dispatch(
        self: &Arc<Self>,
        name: &str,
        args: &Map<String, Value>,
        thread_id: Option<&str>,
    ) -> Result<(Value, Vec<String>), String> {
        self.dispatch_scoped(name, args, thread_id, None)
    }

    pub(crate) fn dispatch_scoped(
        self: &Arc<Self>,
        name: &str,
        args: &Map<String, Value>,
        thread_id: Option<&str>,
        revoked: Option<Arc<AtomicBool>>,
    ) -> Result<(Value, Vec<String>), String> {
        let ctx = self.build_context(thread_id, revoked);
        let tool_name = normalize_tool_name(name);
        let locked_note = match (&self.locked_use, ctx.thread_id.as_deref()) {
            (Some(lu), Some(tid)) => {
                if (ctx.interrupted)() {
                    None
                } else {
                    lu.prepare(tid, tool_name)
                }
            }
            _ => None,
        };

        let result = self.dispatch_observed(name, args, ctx)?;

        if tool_name == "disable"
            && let (Some(lu), Some(tid)) = (&self.locked_use, thread_id)
        {
            lu.end(tid, "disabled");
        }

        // A helper that never started refuses background input with its own code.
        if matches!(
            result
                .get("refused")
                .and_then(|r| r.get("code"))
                .and_then(Value::as_str),
            Some("capability_unavailable" | "background_unavailable")
        ) || result.get("backend").and_then(Value::as_str) == Some("unavailable")
        {
            self.record_backend_notes_from_status();
        }

        let mut notes = self
            .backend_notes
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if let Some(note) = locked_note {
            notes.push(note);
        }
        Ok((result, notes))
    }

    fn dispatch_observed(
        self: &Arc<Self>,
        name: &str,
        args: &Map<String, Value>,
        ctx: ToolContext,
    ) -> Result<Value, String> {
        if (ctx.interrupted)() {
            return dispatch_tool(name, args, &ctx, self.catalog);
        }
        let normalized = normalize_tool_name(name);
        let Some(thread_id) = ctx.thread_id.clone() else {
            return self.dispatch_action(name, args, ctx);
        };
        if matches!(normalized, "api" | "status" | "list_apps") {
            return self.dispatch_action(name, args, ctx);
        }
        if normalized == "disable" {
            self.vision.stop(&thread_id);
            return self.dispatch_action(name, args, ctx);
        }

        let initial_window = read_optional_window(args.get("window"));
        let window_slot = Arc::new(Mutex::new(initial_window.clone()));
        let make_capture = {
            let window_slot = Arc::clone(&window_slot);
            let driver = Arc::clone(&self.driver);
            let interrupted = Arc::clone(&ctx.interrupted);
            let capture: VisionCaptureFn = Arc::new(move || {
                let observed = window_slot
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clone()?;
                if interrupted() {
                    return None;
                }
                let state = driver
                    .get_window_state(&json!({
                        "window": observed,
                        "include_screenshot": true,
                        "include_text": false,
                        "format": "jpeg",
                        "max_dimension": VISION_CAPTURE_MAX_DIMENSION,
                    }))
                    .ok()?;
                let shot = state.screenshots.first()?;
                Some(VisionFrame {
                    image: Some(format!("data:{};base64,{}", shot.mime_type, shot.data)),
                    target: None,
                })
            });
            capture
        };

        let initial_target = initial_window.as_ref().map(window_target_label);
        let initial_capture = initial_window.as_ref().map(|_| Arc::clone(&make_capture));
        let activity = self
            .vision
            .begin(&thread_id, normalized, initial_target, initial_capture);

        match self.dispatch_action(name, args, ctx) {
            Ok(result) => {
                let updated_window = parse_window_value(result.get("window")).or(initial_window);
                *window_slot.lock().unwrap_or_else(|p| p.into_inner()) = updated_window.clone();
                let failed = result.get("ok").and_then(Value::as_bool) == Some(false);
                let finish_target = updated_window.as_ref().map(window_target_label);
                let finish_capture = updated_window.as_ref().map(|_| make_capture);
                activity.finish(failed, finish_target, finish_capture);
                Ok(result)
            }
            Err(err) => {
                activity.finish(true, None, None);
                Err(err)
            }
        }
    }

    fn dispatch_action(
        self: &Arc<Self>,
        name: &str,
        args: &Map<String, Value>,
        mut ctx: ToolContext,
    ) -> Result<Value, String> {
        let normalized = normalize_tool_name(name);
        let Some(thread_id) = ctx.thread_id.clone() else {
            return dispatch_tool(name, args, &ctx, self.catalog);
        };
        if !is_interactive_tool_name(normalized) {
            return dispatch_tool(name, args, &ctx, self.catalog);
        }

        let delivery = resolve_activity_delivery(normalized, args);
        let target = read_target(args);
        self.emit_activity(ComputerUseActivityEvent::Action {
            thread_id: thread_id.clone(),
            tool_name: normalized.to_owned(),
            delivery: delivery.to_owned(),
            active: true,
            target: None,
            target_bounds: None,
        });

        let settled = Arc::new(AtomicBool::new(false));
        let arg_bounds = read_target_bounds_from_args(args);
        let dispatcher = Arc::clone(self);
        let settle_fn: InternalSettleCallback = {
            let settled = Arc::clone(&settled);
            let thread_id = thread_id.clone();
            let tool_name = normalized.to_owned();
            let delivery = delivery.to_owned();
            Arc::new(move |result: Option<&Value>| {
                if settled.swap(true, Ordering::SeqCst) {
                    return;
                }
                let mut completed_target: Option<String> = None;
                let mut completed_bounds: Option<ComputerUseTargetBounds> = None;
                if delivery == "background" && was_delivered(result, "background") {
                    completed_target = target.clone();
                    completed_bounds = result
                        .and_then(read_target_bounds_from_result)
                        .or(arg_bounds);
                }
                if delivery == "background" && was_delivered(result, "foreground") {
                    dispatcher.emit_activity(ComputerUseActivityEvent::Action {
                        thread_id: thread_id.clone(),
                        tool_name: tool_name.clone(),
                        delivery: "foreground".to_owned(),
                        active: true,
                        target: None,
                        target_bounds: None,
                    });
                    dispatcher.emit_activity(ComputerUseActivityEvent::Action {
                        thread_id: thread_id.clone(),
                        tool_name: tool_name.clone(),
                        delivery: "foreground".to_owned(),
                        active: false,
                        target: None,
                        target_bounds: None,
                    });
                }
                dispatcher.emit_activity(ComputerUseActivityEvent::Action {
                    thread_id: thread_id.clone(),
                    tool_name: tool_name.clone(),
                    delivery: delivery.clone(),
                    active: false,
                    target: completed_target,
                    target_bounds: completed_bounds,
                });
            })
        };

        let settle_hook = Arc::clone(&settle_fn);
        ctx.on_input_settled = Some(Arc::new(move |val: &Value| {
            settle_hook(Some(val));
        }));

        let outcome = dispatch_tool(name, args, &ctx, self.catalog);
        // Ensure the activity window always closes on paths that return/fail before `on_input_settled`.
        settle_fn(None);
        outcome
    }
}

fn read_target(args: &Map<String, Value>) -> Option<String> {
    let app = args
        .get("window")
        .and_then(Value::as_object)
        .and_then(|w| w.get("app"))
        .and_then(Value::as_str)
        .or_else(|| args.get("app").and_then(Value::as_str))?;
    if app.is_empty() {
        return None;
    }
    let leaf = app.rsplit(['/', '\\']).next().unwrap_or(app);
    let stripped = match leaf.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => stem,
        _ => leaf,
    };
    Some(stripped.to_owned())
}

fn read_target_bounds_from_result(value: &Value) -> Option<ComputerUseTargetBounds> {
    let win = parse_window_value(value.get("window"))?;
    ComputerUseTargetBounds::from_window(&win)
}

fn read_target_bounds_from_args(args: &Map<String, Value>) -> Option<ComputerUseTargetBounds> {
    let win = read_optional_window(args.get("window"))?;
    ComputerUseTargetBounds::from_window(&win)
}

fn was_delivered(result: Option<&Value>, expected: &str) -> bool {
    let Some(obj) = result.and_then(Value::as_object) else {
        return false;
    };
    if obj
        .get("delivery")
        .and_then(Value::as_object)
        .and_then(|d| d.get("delivered"))
        .and_then(Value::as_str)
        == Some(expected)
    {
        return true;
    }
    obj.get("steps")
        .and_then(Value::as_array)
        .is_some_and(|steps| {
            steps
                .iter()
                .any(|step| was_delivered(step.get("result"), expected))
        })
}

#[cfg(test)]
pub(crate) mod test_support {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use std::sync::Mutex;

    use serde_json::Value;

    use super::super::types::*;

    type CustomClickHook = Box<
        dyn Fn(&Value) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError>
            + Send
            + Sync,
    >;
    type CustomWindowStateHook =
        Box<dyn Fn(&Value) -> Result<ComputerUseWindowState, ComputerUseDriverError> + Send + Sync>;

    pub struct MockComputerUseDriver {
        pub status: Mutex<ComputerUseDriverStatus>,
        pub windows: Mutex<Vec<ComputerUseWindow>>,
        pub window_state: Mutex<Option<ComputerUseWindowState>>,
        pub click_result: Mutex<Option<ComputerUseInteractiveResult>>,
        pub press_key_result: Mutex<Option<ComputerUseInteractiveResult>>,
        pub launch_app_result: Mutex<Option<Value>>,
        pub get_window_state_calls: Mutex<Vec<Value>>,
        pub click_calls: Mutex<Vec<Value>>,
        pub press_key_calls: Mutex<Vec<Value>>,
        pub disposed_count: std::sync::atomic::AtomicUsize,
        pub closed_count: std::sync::atomic::AtomicUsize,
        pub custom_click: Mutex<Option<CustomClickHook>>,
        pub custom_get_window_state: Mutex<Option<CustomWindowStateHook>>,
    }

    impl Default for MockComputerUseDriver {
        fn default() -> Self {
            Self {
                status: Mutex::new(ComputerUseDriverStatus {
                    backend: "helper".to_owned(),
                    helper: None,
                    capabilities: serde_json::json!({
                        "backgroundPointer": true,
                        "backgroundKeyboard": true,
                        "accessibilityTree": true,
                    }),
                    permissions: serde_json::json!({
                        "accessibility": "not_required",
                        "screenRecording": "not_required",
                    }),
                    notes: vec![],
                }),
                windows: Mutex::new(vec![]),
                window_state: Mutex::new(None),
                click_result: Mutex::new(None),
                press_key_result: Mutex::new(None),
                launch_app_result: Mutex::new(None),
                get_window_state_calls: Mutex::new(vec![]),
                click_calls: Mutex::new(vec![]),
                press_key_calls: Mutex::new(vec![]),
                disposed_count: std::sync::atomic::AtomicUsize::new(0),
                closed_count: std::sync::atomic::AtomicUsize::new(0),
                custom_click: Mutex::new(None),
                custom_get_window_state: Mutex::new(None),
            }
        }
    }

    impl ComputerUseDriver for MockComputerUseDriver {
        fn describe_status(&self) -> Result<ComputerUseDriverStatus, ComputerUseDriverError> {
            Ok(self.status.lock().unwrap().clone())
        }
        fn list_apps(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            Ok(serde_json::json!([]))
        }
        fn list_windows(&self) -> Result<Value, ComputerUseDriverError> {
            Ok(serde_json::to_value(&*self.windows.lock().unwrap()).unwrap())
        }
        fn get_window(&self, input: &Value) -> Result<ComputerUseWindow, ComputerUseDriverError> {
            Ok(ComputerUseWindow {
                app: input["app"].as_str().unwrap_or("app").to_owned(),
                id: input["id"].as_f64().unwrap_or(1.0),
                title: input["title"].as_str().map(str::to_owned),
                x: None,
                y: None,
                width: None,
                height: None,
                minimized: None,
                extra: serde_json::Map::new(),
            })
        }
        fn get_window_state(
            &self,
            input: &Value,
        ) -> Result<ComputerUseWindowState, ComputerUseDriverError> {
            self.get_window_state_calls
                .lock()
                .unwrap()
                .push(input.clone());
            if let Some(ref f) = *self.custom_get_window_state.lock().unwrap() {
                return f(input);
            }
            if let Some(ref state) = *self.window_state.lock().unwrap() {
                return Ok(state.clone());
            }
            Ok(ComputerUseWindowState {
                accessibility: Value::Null,
                mode: Some("passive".to_owned()),
                notes: None,
                screenshots: vec![],
                window: serde_json::from_value(input["window"].clone()).unwrap_or(
                    ComputerUseWindow {
                        app: "calc".to_owned(),
                        id: 1.0,
                        title: None,
                        x: None,
                        y: None,
                        width: None,
                        height: None,
                        minimized: None,
                        extra: serde_json::Map::new(),
                    },
                ),
                extra: serde_json::Map::new(),
            })
        }
        fn find_elements(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            Ok(serde_json::json!({ "elements": [] }))
        }
        fn invoke_element(
            &self,
            input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Ok(ComputerUseInteractiveResult {
                ok: true,
                mode: Some("interactive".to_owned()),
                window: serde_json::from_value(input["window"].clone()).ok(),
                delivery: Some(ComputerUseDeliveryReport {
                    delivered: "background".to_owned(),
                    route: "accessibility".to_owned(),
                    target: None,
                    verified: "confirmed".to_owned(),
                    notes: None,
                }),
                refused: None,
                observation: None,
            })
        }
        fn set_element_value(
            &self,
            input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.invoke_element(input)
        }
        fn activate_window(
            &self,
            input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            Ok(ComputerUseInteractiveResult {
                ok: true,
                mode: Some("interactive".to_owned()),
                window: serde_json::from_value(input["window"].clone()).ok(),
                delivery: Some(ComputerUseDeliveryReport {
                    delivered: "foreground".to_owned(),
                    route: "input".to_owned(),
                    target: None,
                    verified: "confirmed".to_owned(),
                    notes: None,
                }),
                refused: None,
                observation: None,
            })
        }
        fn launch_app(&self, _input: &Value) -> Result<Value, ComputerUseDriverError> {
            if let Some(ref res) = *self.launch_app_result.lock().unwrap() {
                return Ok(res.clone());
            }
            Ok(serde_json::json!({
                "ok": true,
                "delivery": { "delivered": "background", "route": "launch", "verified": "confirmed" }
            }))
        }
        fn click(
            &self,
            input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.click_calls.lock().unwrap().push(input.clone());
            if let Some(ref f) = *self.custom_click.lock().unwrap() {
                return f(input);
            }
            if let Some(ref res) = *self.click_result.lock().unwrap() {
                return Ok(res.clone());
            }
            Ok(ComputerUseInteractiveResult {
                ok: true,
                mode: Some("interactive".to_owned()),
                window: serde_json::from_value(input["window"].clone()).ok(),
                delivery: Some(ComputerUseDeliveryReport {
                    delivered: input["mode"].as_str().unwrap_or("background").to_owned(),
                    route: "message".to_owned(),
                    target: None,
                    verified: "unverified".to_owned(),
                    notes: None,
                }),
                refused: None,
                observation: None,
            })
        }
        fn press_key(
            &self,
            input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.press_key_calls.lock().unwrap().push(input.clone());
            if let Some(ref res) = *self.press_key_result.lock().unwrap() {
                return Ok(res.clone());
            }
            Ok(ComputerUseInteractiveResult {
                ok: true,
                mode: Some("interactive".to_owned()),
                window: serde_json::from_value(input["window"].clone()).ok(),
                delivery: Some(ComputerUseDeliveryReport {
                    delivered: input["mode"].as_str().unwrap_or("background").to_owned(),
                    route: "input".to_owned(),
                    verified: "unverified".to_owned(),
                    target: None,
                    notes: None,
                }),
                refused: None,
                observation: None,
            })
        }
        fn type_text(
            &self,
            input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.press_key(input)
        }
        fn scroll(
            &self,
            input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.click(input)
        }
        fn drag(
            &self,
            input: &Value,
        ) -> Result<ComputerUseInteractiveResult, ComputerUseDriverError> {
            self.click(input)
        }
        fn locked_use_begin(
            &self,
            _input: &ComputerUseLockedUseBeginInput,
        ) -> Result<ComputerUseLockedUseBeginResult, ComputerUseDriverError> {
            Ok(ComputerUseLockedUseBeginResult {
                outcome: "unavailable".to_owned(),
                stage: Some(LOCKED_USE_HELPER_UNAVAILABLE_STAGE.to_owned()),
            })
        }
        fn locked_use_end(
            &self,
            _input: &ComputerUseLockedUseEndInput,
        ) -> Result<ComputerUseLockedUseEndResult, ComputerUseDriverError> {
            Ok(ComputerUseLockedUseEndResult {
                outcome: "inactive".to_owned(),
            })
        }
        fn locked_use_status(&self) -> Result<ComputerUseLockedUseStatus, ComputerUseDriverError> {
            Ok(ComputerUseLockedUseStatus::unavailable())
        }
        fn dispose(&self) {
            self.disposed_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        fn close(&self) {
            self.closed_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used)]

    use std::sync::atomic::AtomicU64;

    use super::test_support::MockComputerUseDriver;
    use super::*;
    use crate::computer_use::types::{
        ComputerUseDeliveryReport, ComputerUseScreenshot, ComputerUseWindowState,
    };

    #[test]
    fn vision_store_captures_on_read_respects_cooldown_and_stops_cleanly() {
        let now = Arc::new(AtomicU64::new(10_000));
        let now_clone = Arc::clone(&now);
        let store = Arc::new(ComputerUseVisionStore::with_clock(Arc::new(move || {
            now_clone.load(Ordering::SeqCst)
        })));
        let capture_count = Arc::new(AtomicU64::new(0));
        let cap_count_clone = Arc::clone(&capture_count);
        let capture: VisionCaptureFn = Arc::new(move || {
            cap_count_clone.fetch_add(1, Ordering::SeqCst);
            Some(VisionFrame {
                image: Some("data:image/jpeg;base64,aGVsbG8=".to_owned()),
                target: None,
            })
        });

        let handle = store.begin(
            "t1",
            "get_window_state",
            Some("Test".to_owned()),
            Some(capture.clone()),
        );
        let first = store.read("t1", true, false).expect("running entry");
        assert_eq!(first["status"], "running");
        assert_eq!(first["image"], "data:image/jpeg;base64,aGVsbG8=");
        assert_eq!(capture_count.load(Ordering::SeqCst), 1);

        // Cooldown prevents re-capture within 1000ms for preview
        now.fetch_add(500, Ordering::SeqCst);
        let _ = store.read("t1", true, false).expect("cached");
        assert_eq!(capture_count.load(Ordering::SeqCst), 1);

        // Streaming cooldown is 67ms
        let _ = store.read("t1", true, true).expect("streaming");
        assert_eq!(capture_count.load(Ordering::SeqCst), 2);

        // Finish transitions to idle
        handle.finish(false, Some("Test".to_owned()), Some(capture));
        let meta = store.read("t1", false, false).expect("meta");
        assert_eq!(meta["status"], "idle");
        assert!(meta.get("image").is_none());

        // Stop clears capture fn so advancing clock does not capture again.
        // A finished action keeps its time: it did not act again.
        now.fetch_add(2_000, Ordering::SeqCst);
        store.stop("t1");
        let after_stop = store.read("t1", true, false).expect("idle after stop");
        assert_eq!(after_stop["status"], "idle");
        assert_eq!(after_stop["updatedAt"], meta["updatedAt"]);
        assert_eq!(capture_count.load(Ordering::SeqCst), 2);

        // Idle expiry after 5 minutes
        now.fetch_add(5 * 60_000 + 1, Ordering::SeqCst);
        assert!(store.read("t1", true, false).is_none());
    }

    #[test]
    fn vision_store_reports_an_unchanged_picture_once() {
        let now = Arc::new(AtomicU64::new(10_000));
        let clock = Arc::clone(&now);
        let store = Arc::new(ComputerUseVisionStore::with_clock(Arc::new(move || {
            clock.load(Ordering::SeqCst)
        })));
        let image = Arc::new(Mutex::new("data:image/jpeg;base64,b25l".to_owned()));
        let shown = Arc::clone(&image);
        let capture: VisionCaptureFn = Arc::new(move || {
            Some(VisionFrame {
                image: Some(shown.lock().unwrap().clone()),
                target: None,
            })
        });
        drop(store.begin("t", "click", None, Some(capture)));
        let first = store.read("t", true, true);
        now.fetch_add(100, Ordering::SeqCst);
        assert_eq!(store.read("t", true, true), first);
        *image.lock().unwrap() = "data:image/jpeg;base64,dHdv".to_owned();
        now.fetch_add(100, Ordering::SeqCst);
        assert_ne!(store.read("t", true, true), first);
    }

    #[test]
    fn vision_store_keeps_the_last_frame_between_actions() {
        const IMAGE: &str = "data:image/jpeg;base64,aGVsbG8=";
        let now = Arc::new(AtomicU64::new(10_000));
        let clock = Arc::clone(&now);
        let store = Arc::new(ComputerUseVisionStore::with_clock(Arc::new(move || {
            clock.load(Ordering::SeqCst)
        })));
        let capture: VisionCaptureFn = Arc::new(|| {
            Some(VisionFrame {
                image: Some(IMAGE.to_owned()),
                target: None,
            })
        });
        let first = store.begin("t", "click", Some("One".to_owned()), Some(capture));
        let _ = store.read("t", true, false);
        first.finish(false, Some("Two".to_owned()), None);
        let moved = store.read("t", true, false).expect("finished entry");
        assert_eq!(moved["target"], "Two");
        assert_eq!(moved["image"], IMAGE);

        // An action that begins during a capture still reports the last frame.
        let weak = Arc::downgrade(&store);
        let interrupted: VisionCaptureFn = Arc::new(move || {
            let store = weak.upgrade()?;
            drop(store.begin("t", "type", None, None));
            None
        });
        drop(store.begin("t", "scroll", None, Some(interrupted)));
        let next = store.read("t", true, false).expect("next entry");
        assert_eq!(next["toolName"], "type");
        assert_eq!(next["image"], IMAGE);

        now.fetch_add(VISION_IDLE_EXPIRY_MS + 1, Ordering::SeqCst);
        drop(store.begin("t", "click", None, None));
        let expired = store.read("t", true, false).expect("fresh entry");
        assert!(expired.get("image").is_none());
    }

    #[test]
    fn dispatcher_emits_foreground_escalation_and_stands_down_after_exit() {
        let driver = Arc::new(MockComputerUseDriver::default());
        *driver.press_key_result.lock().unwrap() = Some(ComputerUseInteractiveResult {
            ok: true,
            mode: Some("interactive".to_owned()),
            window: Some(ComputerUseWindow {
                app: "calc".to_owned(),
                id: 1.0,
                title: None,
                x: None,
                y: None,
                width: None,
                height: None,
                minimized: None,
                extra: Map::new(),
            }),
            delivery: Some(ComputerUseDeliveryReport {
                delivered: "foreground".to_owned(),
                route: "input".to_owned(),
                target: None,
                verified: "unverified".to_owned(),
                notes: None,
            }),
            refused: None,
            observation: None,
        });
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
                app: "calc".to_owned(),
                id: 1.0,
                title: Some("Calculator".to_owned()),
                x: None,
                y: None,
                width: None,
                height: None,
                minimized: None,
                extra: Map::new(),
            },
            extra: Map::new(),
        });

        let vision = Arc::new(ComputerUseVisionStore::new());
        let dispatcher = Arc::new(ComputerUseDispatcher::new(
            Arc::clone(&driver) as Arc<dyn ComputerUseDriver>,
            None,
            Arc::clone(&vision),
            0,
        ));
        let events: Arc<Mutex<Vec<ComputerUseActivityEvent>>> = Arc::new(Mutex::new(vec![]));
        let events_sink = Arc::clone(&events);
        dispatcher.set_activity_sink(Some(Arc::new(move |ev| {
            events_sink.lock().unwrap().push(ev);
        })));

        let mut args = Map::new();
        args.insert("window".to_owned(), json!({ "app": "calc", "id": 1 }));
        args.insert(
            "steps".to_owned(),
            json!([{ "action": "press_key", "key": "Enter" }]),
        );
        args.insert("observe".to_owned(), json!("text"));
        let (res, _) = dispatcher
            .dispatch("perform", &args, Some("thread-1"))
            .expect("perform completes cleanly");
        assert_eq!(res["ok"], false);
        assert_eq!(res["failed"]["effect"], "delivered_foreground");

        let recorded = events.lock().unwrap().clone();
        let deliveries: Vec<String> = recorded
            .iter()
            .filter_map(|ev| match ev {
                ComputerUseActivityEvent::Action {
                    delivery, active, ..
                } => Some(format!("{delivery}:{active}")),
                _ => None,
            })
            .collect();
        assert_eq!(
            deliveries,
            vec![
                "background:true",
                "foreground:true",
                "foreground:false",
                "background:false",
            ]
        );

        // Exit revokes desktop tools until enable
        dispatcher.interrupt_threads(&["thread-1".to_owned()]);
        assert_eq!(driver.disposed_count.load(Ordering::SeqCst), 1);

        let err = dispatcher
            .dispatch("list_windows", &Map::new(), Some("thread-1"))
            .expect_err("exited thread must be refused");
        assert!(err.contains("Computer use was ended by the user"));

        let (enabled, _) = dispatcher
            .dispatch("enable", &Map::new(), Some("thread-1"))
            .expect("enable stays allowed");
        assert_eq!(enabled["enabled"], true);

        dispatcher
            .dispatch("list_windows", &Map::new(), Some("thread-1"))
            .expect("re-enabled thread can read windows again");
    }

    #[test]
    fn refused_background_input_tells_the_agent_why_the_helper_did_not_start() {
        let driver = crate::computer_use::driver::CompositeComputerUseDriver::with_warn(
            None,
            Arc::new(|_: &str| {}),
        );
        let dispatcher = Arc::new(ComputerUseDispatcher::new(
            Arc::new(driver),
            None,
            Arc::new(ComputerUseVisionStore::new()),
            0,
        ));
        let args = json!({
            "window": { "id": 1, "app": "Demo", "title": "Demo" }, "x": 1, "y": 1
        });
        let (result, notes) = dispatcher
            .dispatch("click", args.as_object().unwrap(), None)
            .unwrap();
        assert_eq!(result["refused"]["code"], "background_unavailable");
        assert!(!notes.is_empty(), "the cause never reached the agent");
    }
}
