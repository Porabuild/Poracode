use super::{WsConnectionOptions, WsOutbound, lock_outbound, now_ms};
use crate::cross_host::SendFrame;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub(crate) type NativeRequest = Arc<dyn Fn(&str, Value) -> Result<Value, String> + Send + Sync>;
const IMAGE_BACKLOG: usize = 1_500_000;
/// How long a watch keeps its last frame while the desktop shell cannot answer.
const VISION_GRACE: Duration = if cfg!(test) {
    Duration::from_millis(1500)
} else {
    Duration::from_secs(10)
};

pub(super) fn live(options: &WsConnectionOptions) -> bool {
    options.session_live.as_ref().is_none_or(|live| live())
}

pub(super) fn sender(
    outbound: &Arc<Mutex<WsOutbound>>,
    options: &WsConnectionOptions,
) -> SendFrame {
    let sink = Arc::downgrade(outbound);
    let live = options.session_live.clone();
    Arc::new(move |frame| {
        let Some(sink) = sink.upgrade() else {
            return false;
        };
        if live.as_ref().is_some_and(|check| !check()) {
            return false;
        }
        let mut out = lock_outbound(&sink);
        if out.closed || out.revoked.load(std::sync::atomic::Ordering::Acquire) {
            return false;
        }
        if frame["type"] == "browser-frame" && out.pending_outbound_bytes() > IMAGE_BACKLOG {
            return true;
        }
        out.enqueue_text(&frame.to_string())
    })
}

// Electron owns one screencast per host. Never hold the subscriber map across
// reverse IPC, which may synchronously publish the first frame.
#[derive(Default)]
pub(crate) struct BrowserWatches {
    transition: Mutex<()>,
    watchers: Mutex<HashMap<String, SendFrame>>,
}

impl BrowserWatches {
    pub(super) fn watch(&self, id: &str, send: SendFrame, options: &WsConnectionOptions) {
        let _transition = self.transition.lock().unwrap_or_else(|e| e.into_inner());
        if !live(options) {
            return;
        }
        if let Some(native) = &options.native_request {
            let first = {
                let mut watchers = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
                let first = watchers.is_empty();
                watchers.insert(id.to_owned(), send.clone());
                first
            };
            let op = if first {
                "browser-watch-start"
            } else {
                "browser-refresh"
            };
            if native(op, json!({})).is_ok() {
                return;
            }
            self.remove(id, options);
        }
        send(
            &json!({"type":"browser-mirror-status","status":{"status":"unavailable","tabId":null,"reason":"Browser mirroring is not available on this desktop."}}),
        );
    }

    pub(super) fn unwatch(&self, id: &str, options: &WsConnectionOptions) {
        let _transition = self.transition.lock().unwrap_or_else(|e| e.into_inner());
        self.remove(id, options);
    }

    fn remove(&self, id: &str, options: &WsConnectionOptions) {
        let last = {
            let mut watchers = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
            watchers.remove(id).is_some() && watchers.is_empty()
        };
        if last && let Some(native) = &options.native_request {
            let _ = native("browser-watch-stop", json!({}));
        }
    }

    pub(crate) fn publish(&self, frame: &Value) {
        let watchers = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
        for send in watchers.values() {
            send(frame);
        }
    }
}

struct Watch {
    thread_id: String,
    generation: uuid::Uuid,
    previous: Option<Value>,
    next: Instant,
    unanswered_since: Option<Instant>,
}

#[derive(Default)]
pub(super) struct VisionWatches {
    watches: HashMap<String, Watch>,
    running: bool,
}
impl VisionWatches {
    pub(super) fn remove(&mut self, id: &str) {
        self.watches.remove(id);
    }
}

pub(super) fn watch_vision(
    outbound: &Arc<Mutex<WsOutbound>>,
    options: &WsConnectionOptions,
    thread_id: String,
    watch_id: String,
) {
    if !live(options) {
        return;
    }
    let exists = options
        .notice_db
        .as_ref()
        .is_some_and(|db| db.thread_exists(&thread_id));
    let mut out = lock_outbound(outbound);
    let vision = &mut out.vision;
    vision.remove(&watch_id);
    if !exists || vision.watches.len() >= 32 {
        return;
    }
    vision.watches.insert(
        watch_id,
        Watch {
            thread_id,
            generation: uuid::Uuid::new_v4(),
            previous: None,
            next: Instant::now(),
            unanswered_since: None,
        },
    );
    if vision.running {
        return;
    }
    let socket = Arc::downgrade(outbound);
    let options = options.clone();
    vision.running = std::thread::Builder::new()
        .name("hostd-vision".into())
        .spawn(move || {
            let cu = options.computer_use.clone().or_else(|| {
                options
                    .native_supervisor
                    .as_ref()
                    .and_then(|s| s.computer_use())
            });
            while let Some(socket) = socket.upgrade() {
                let mut out = lock_outbound(&socket);
                if out.closed
                    || out.revoked.load(std::sync::atomic::Ordering::Acquire)
                    || !live(&options)
                    || out.vision.watches.is_empty()
                {
                    out.vision.running = false;
                    return;
                }
                let now = Instant::now();
                let next = out
                    .vision
                    .watches
                    .iter()
                    .filter(|(_, watch)| watch.next <= now)
                    .min_by_key(|(_, watch)| watch.next);
                let Some((id, thread_id, generation)) = next
                    .filter(|_| out.pending_outbound_bytes() < IMAGE_BACKLOG)
                    .map(|(id, watch)| (id.clone(), watch.thread_id.clone(), watch.generation))
                else {
                    drop(out);
                    std::thread::sleep(Duration::from_millis(67));
                    continue;
                };
                drop(out);
                let unanswered = std::cell::Cell::new(false);
                let desktop = |preview: bool| {
                    let payload = json!({"threadId":thread_id,"preview":preview,"streaming":true});
                    let answer = options.native_request.as_ref()?("agent-vision", payload);
                    unanswered.set(answer.is_err());
                    answer.ok()
                };
                let vision = crate::computer_use::read_thread_vision(
                    cu.as_deref(),
                    desktop,
                    &thread_id,
                    true,
                    true,
                );
                let mut out = lock_outbound(&socket);
                if out.closed
                    || out.revoked.load(std::sync::atomic::Ordering::Acquire)
                    || !live(&options)
                    || out.pending_outbound_bytes() >= IMAGE_BACKLOG
                {
                    continue;
                }
                let Some(watch) = out
                    .vision
                    .watches
                    .get_mut(&id)
                    .filter(|w| w.generation == generation)
                else {
                    continue;
                };
                // A failed request is not an ended observation: a busy shell must
                // not make the preview disappear and come back.
                if vision.is_none() && unanswered.get() {
                    let since = *watch.unanswered_since.get_or_insert(now);
                    if since.elapsed() < VISION_GRACE {
                        watch.next = now + Duration::from_secs(1);
                        continue;
                    }
                } else {
                    watch.unanswered_since = None;
                }
                let vision = vision.unwrap_or(Value::Null);
                let idle = vision.is_null()
                    || (vision["status"] != "running"
                        && now_ms().saturating_sub(vision["updatedAt"].as_u64().unwrap_or(0))
                            > 30_000);
                watch.next = now + Duration::from_millis(if idle { 1000 } else { 67 });
                if watch.previous.as_ref() != Some(&vision) {
                    let frame = json!({"type":"agent-vision-frame","watchId":id,"vision":vision});
                    watch.previous = Some(vision);
                    out.enqueue_text(&frame.to_string());
                }
            }
        })
        .is_ok();
}
