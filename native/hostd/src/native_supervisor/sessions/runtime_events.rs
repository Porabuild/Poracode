use std::sync::mpsc::{SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use poracode_supervisor::{RuntimeEventBatch, RuntimeEventBuffer};
use serde_json::{Value, json};

use super::{EmbeddedDb, EventBus, ThreadSessionInner, lock_unpoisoned};

/// Serialize admission through commit so a timer flush cannot be overtaken by
/// a completion, a read barrier or a producer handling a full queue.
pub(super) struct RuntimePublisher {
    buffer: Mutex<RuntimeEventBuffer>,
    wake: OnceLock<SyncSender<()>>,
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    owner: OnceLock<std::sync::Weak<ThreadSessionInner>>,
}

impl RuntimePublisher {
    pub(super) fn new(db: Arc<EmbeddedDb>, events: Arc<EventBus>) -> Arc<Self> {
        Arc::new(Self {
            buffer: Mutex::default(),
            wake: OnceLock::new(),
            db,
            events,
            owner: OnceLock::new(),
        })
    }

    pub(super) fn set_owner(&self, owner: std::sync::Weak<ThreadSessionInner>) {
        let _ = self.owner.set(owner);
    }

    fn fail_session(&self, thread_id: &str) {
        if let Some(owner) = self.owner.get() {
            ThreadSessionInner::runtime_persistence_failed(owner.clone(), thread_id);
        }
    }

    fn schedule(self: &Arc<Self>) -> bool {
        let wake = self.wake.get_or_init(|| {
            let (tx, rx) = sync_channel(1);
            let owner = Arc::downgrade(self);
            // A disconnected receiver falls back to synchronous delivery.
            let _ = std::thread::Builder::new()
                .name("runtime-event-flush".into())
                .spawn(move || {
                    while rx.recv().is_ok() {
                        std::thread::sleep(Duration::from_millis(16));
                        let Some(publisher) = owner.upgrade() else {
                            break;
                        };
                        publisher.flush_all();
                    }
                });
            tx
        });
        !matches!(wake.try_send(()), Err(TrySendError::Disconnected(())))
    }

    pub(super) fn submit(
        self: &Arc<Self>,
        thread_id: &str,
        events: impl IntoIterator<Item = Value>,
        defer: bool,
    ) {
        let buffer = lock_unpoisoned(&self.buffer);
        let was_empty = buffer.is_empty();
        if buffer.pending_for_thread(thread_id) == 0
            && self.db.touch_runtime_thread(thread_id).is_err()
        {
            let events: Vec<_> = events.into_iter().collect();
            if let Err(error) =
                self.db
                    .record_runtime_admission_failure(thread_id, &events, &self.events)
            {
                eprintln!(
                    "poracode-hostd: could not record missing history for {thread_id}: {error}"
                );
            }
            self.fail_session(thread_id);
            return;
        }
        for mut event in events {
            if buffer.enqueue(thread_id, &mut event).is_err() {
                // Capacity may belong entirely to other threads. Commit this
                // thread's prefix, then deliver the refused event synchronously.
                self.drain(&buffer, thread_id);
                self.publish(thread_id, vec![event]);
            }
        }
        if !defer || (was_empty && !buffer.is_empty() && !self.schedule()) {
            self.drain(&buffer, thread_id);
        }
    }

    pub(super) fn flush(&self, thread_id: &str) {
        self.drain(&lock_unpoisoned(&self.buffer), thread_id);
    }

    pub(super) fn flush_all(&self) {
        let buffer = lock_unpoisoned(&self.buffer);
        for batch in buffer.drain_ready(usize::MAX, usize::MAX) {
            self.publish_batch(batch);
        }
    }

    fn drain(&self, buffer: &RuntimeEventBuffer, thread_id: &str) {
        if let Some(batch) = buffer.drain_thread(thread_id) {
            self.publish_batch(batch);
        }
    }

    fn publish_batch(&self, batch: RuntimeEventBatch) {
        let thread_id = batch.thread_id().to_owned();
        self.publish(
            &thread_id,
            coalesce(batch.into_events().into_iter().map(|q| q.into_event())),
        );
    }

    fn publish(&self, thread_id: &str, events: Vec<Value>) {
        match self
            .db
            .apply_thread_runtime_events(thread_id, &events, &self.events)
        {
            Ok(Some(_)) => {}
            // A live supervisor session can precede catalog registration.
            Ok(None) => {
                self.events.publish(json!({
                    "type": "thread-runtime-events",
                    "kind": "thread-runtime-events",
                    "threadId": thread_id,
                    "events": events,
                }));
            }
            Err(_) => {
                eprintln!("runtime history write failed; thread history requires recovery");
                self.fail_session(thread_id);
            }
        }
    }
}

fn coalesce(events: impl Iterator<Item = Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for event in events {
        if event["type"] == "content.delta"
            && event["replace"] != true
            && let Some(previous) = out.last_mut()
            && previous["type"] == "content.delta"
            && previous["threadId"] == event["threadId"]
            && previous["itemId"] == event["itemId"]
            && previous["stream"] == event["stream"]
            && let Some(delta) = event["delta"].as_str()
            && let Some(Value::String(text)) = previous.get_mut("delta")
            && text.len() + delta.len() <= 64 * 1024
        {
            text.push_str(delta);
            continue;
        }
        out.push(event);
    }
    out
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::events::BusMessage;
    use poracode_supervisor::RuntimeEventBufferLimits;

    fn delta(text: &str) -> Value {
        json!({"type":"content.delta", "itemId":"i", "stream":"assistant_text", "delta":text})
    }

    #[test]
    fn failed_touch_refuses_event_and_records_gap() {
        let dir = tempfile::tempdir().expect("fixture");
        let path = dir.path().join("host.db");
        let db = Arc::new(EmbeddedDb::open(&path).expect("fixture"));
        db.arm_runtime_persistence_epoch().expect("arm");
        rusqlite::Connection::open(&path).expect("fixture").execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
            CREATE TRIGGER deny_touch BEFORE INSERT ON thread_runtime_epoch_touches
              BEGIN SELECT RAISE(ABORT, 'disk full'); END;
        ").expect("seed");
        let events = Arc::new(EventBus::new());
        let (_, rx) = events.subscribe_v3(true);
        let publisher = RuntimePublisher::new(Arc::clone(&db), events);
        publisher.submit("t", [delta("lost")], true);
        publisher.flush_all();
        assert!(lock_unpoisoned(&publisher.buffer).is_empty());
        assert!(
            !rx.try_iter()
                .any(|message| matches!(message, BusMessage::Shared(_, _)))
        );
        let gap = db
            .read_runtime_gap_and_notice("t")
            .expect("gap")
            .0
            .expect("gap");
        assert_eq!(gap["refusedEvents"], 1);
        db.clean_shutdown();
    }

    #[test]
    fn global_refusal_delivers_single_and_batch_in_order() {
        let dir = tempfile::tempdir().expect("runtime event fixture");
        let db =
            Arc::new(EmbeddedDb::open(&dir.path().join("host.db")).expect("runtime event fixture"));
        let events = Arc::new(EventBus::new());
        let (_, rx) = events.subscribe_v3(true);
        let publisher = RuntimePublisher::new(db, events);
        {
            let mut queue = lock_unpoisoned(&publisher.buffer);
            *queue = RuntimeEventBuffer::new(RuntimeEventBufferLimits::new(4, 4096, 4, 4096));
            for id in ["a", "b", "c", "d"] {
                queue
                    .append(id, delta("hold"))
                    .expect("runtime event fixture");
            }
        }
        let done = json!({"type":"turn.completed","turnId":"x"});
        publisher.submit("e", [done.clone()], false);
        publisher.submit("f", [delta("prefix"), done.clone()], false);
        let received: Vec<_> = rx
            .try_iter()
            .filter_map(|msg| match msg {
                BusMessage::Shared(_, ev) => {
                    Some((ev["threadId"].clone(), ev["events"][0].clone()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            received,
            vec![
                (json!("e"), done.clone()),
                (json!("f"), delta("prefix")),
                (json!("f"), done)
            ]
        );
        assert_eq!(lock_unpoisoned(&publisher.buffer).pending_events(), 4);
    }

    #[test]
    fn individual_deltas_are_batched_and_durable_at_the_read_barrier() {
        let dir = tempfile::tempdir().expect("runtime event fixture");
        let path = dir.path().join("host.db");
        let db = Arc::new(EmbeddedDb::open(&path).expect("fixture"));
        db.arm_runtime_persistence_epoch().expect("arm");
        rusqlite::Connection::open(&path).expect("fixture").execute_batch("
            INSERT INTO projects(id,name,location_kind,location_path,created_at)
              VALUES ('p','test','posix','/tmp','2026-01-01');
            INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
              VALUES ('t','p','test','test','{}','inactive','none','2026-01-01','2026-01-01');
        ").expect("seed");
        let events = Arc::new(EventBus::new());
        let publisher = RuntimePublisher::new(Arc::clone(&db), Arc::clone(&events));
        publisher.submit("t", [json!({"type":"item.started","itemId":"i","itemType":"assistant_message","payload":{"text":""}})], false);
        let (_, rx) = events.subscribe_v3(true);
        let mut expected = String::new();
        for n in 0..1000 {
            let part = format!("{n},");
            expected.push_str(&part);
            publisher.submit("t", [delta(&part)], true);
        }
        publisher.flush("t");
        let mut received = String::new();
        let mut commits = 0;
        for message in rx.try_iter() {
            if let BusMessage::Shared(_, ev) = message {
                commits += 1;
                for change in ev["events"].as_array().expect("events") {
                    received.push_str(change["delta"].as_str().expect("delta"));
                }
            }
        }
        eprintln!("1000 individual deltas delivered in {commits} committed batches");
        assert!(commits < 1000);
        assert_eq!(received, expected);
        let history = db.thread_history("t").expect("history").expect("thread");
        assert_eq!(history["items"][0]["streams"]["assistant_text"], expected);
        let page = db
            .thread_history_items_page("t", 10, None, None)
            .expect("page")
            .expect("thread");
        assert_eq!(page["items"][0]["streams"]["assistant_text"], expected);
        let crate::db::SingleHistoryItem::Found(item) =
            db.thread_history_item("t", "i").expect("read")
        else {
            panic!("expected persisted item");
        };
        assert_eq!(item["streams"]["assistant_text"], expected);
        let snapshot = db
            .execute_op("read_thread_runtime_items", &json!({"threadId":"t"}))
            .expect("snapshot");
        assert_eq!(snapshot[0]["streams"]["assistant_text"], expected);
        db.clean_shutdown();
    }

    #[test]
    fn timer_and_completion_preserve_delta_order_and_replace() {
        let dir = tempfile::tempdir().expect("runtime event fixture");
        let db =
            Arc::new(EmbeddedDb::open(&dir.path().join("host.db")).expect("runtime event fixture"));
        let events = Arc::new(EventBus::new());
        let (_, rx) = events.subscribe_v3(true);
        let publisher = RuntimePublisher::new(db, events);
        publisher.submit("t", [delta("first")], true);
        let BusMessage::Shared(_, first) = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("runtime event fixture")
        else {
            panic!()
        };
        assert_eq!(first["events"][0], delta("first"));
        let mut replace = delta("new");
        replace["replace"] = json!(true);
        let done = json!({"type":"turn.completed","turnId":"x"});
        publisher.submit(
            "t",
            [
                delta("a"),
                delta("b"),
                replace.clone(),
                delta("!"),
                done.clone(),
            ],
            false,
        );
        let BusMessage::Shared(_, batch) = rx.try_recv().expect("runtime event fixture") else {
            panic!()
        };
        replace["delta"] = json!("new!");
        assert_eq!(batch["events"], json!([delta("ab"), replace, done]));
        assert!(lock_unpoisoned(&publisher.buffer).is_empty());
    }
}
