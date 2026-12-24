//! The thread that reads Muse children while they work.
//!
//! A read goes to the session's own host, beside the worker's requests. A host
//! that cannot resolve a nested session is read through a second, read-only
//! `muse serve` that never loads or leases the child.

use poracode_supervisor::muse_client::{MUSE_CHILD_READ_PREFIX, history_items};

use super::muse_subagents::{MAX_CHILD_ITEMS, Shared};
use super::*;

const READ_TIMEOUT: Duration = Duration::from_secs(15);
/// How often a waiting read checks whether the session is closing.
const READ_SLICE: Duration = Duration::from_millis(100);
const NOT_FOUND: &str = "sessionNotFound";

pub(super) type MuseViewClient = MuseClient<ExecdPipeReader, ExecdPipeWriter>;
/// Starts the read-only host and completes its handshake.
pub(super) type OpenViewHost =
    Box<dyn Fn() -> Result<(MuseViewClient, ExecdPipeWriter), String> + Send>;

pub(super) struct ChildReader {
    writer: ExecdPipeWriter,
    waiters: OobResponseWaiters,
    open_view_host: OpenViewHost,
    view_host: Option<(MuseViewClient, ExecdPipeWriter)>,
    /// The view host's pipe, so that closing can end a read of it.
    view_pipe: Arc<Mutex<Option<ExecdPipeWriter>>>,
    /// Sessions the writer cannot resolve.
    foreign: HashSet<String>,
}

impl ChildReader {
    pub(super) fn new(
        writer: ExecdPipeWriter,
        waiters: OobResponseWaiters,
        open_view_host: OpenViewHost,
    ) -> Self {
        Self {
            writer,
            waiters,
            open_view_host,
            view_host: None,
            view_pipe: Arc::default(),
            foreign: HashSet::new(),
        }
    }

    fn read(&mut self, session: &str, closing: &AtomicBool) -> Result<Value, String> {
        let params = json!({"sessionId":session, "excludeItems":false});
        if !self.foreign.contains(session) {
            match self.read_writer(&params, closing) {
                Err(error) if error == NOT_FOUND => {
                    self.foreign.insert(session.to_owned());
                }
                result => return result,
            }
        }
        self.read_view_host(params, closing)
    }

    fn read_writer(&mut self, params: &Value, closing: &AtomicBool) -> Result<Value, String> {
        let id = format!("{MUSE_CHILD_READ_PREFIX}{}", Uuid::new_v4());
        let (reply, answer) = mpsc::channel();
        lock_unpoisoned(&self.waiters).insert(id.clone(), reply);
        let line = json!({"jsonrpc":"2.0", "id":id, "method":"session/read", "params":params});
        let result = self.writer.write_line(&line.to_string()).and_then(|()| {
            let deadline = Instant::now() + READ_TIMEOUT;
            loop {
                match answer.recv_timeout(READ_SLICE) {
                    Ok(result) => break result,
                    Err(mpsc::RecvTimeoutError::Timeout)
                        if !closing.load(Ordering::Acquire) && Instant::now() < deadline => {}
                    Err(_) => break Err("Muse child read timed out".to_owned()),
                }
            }
        });
        lock_unpoisoned(&self.waiters).remove(&id);
        result
    }

    fn read_view_host(&mut self, params: Value, closing: &AtomicBool) -> Result<Value, String> {
        if self.view_host.is_none() {
            let host = (self.open_view_host)()?;
            *lock_unpoisoned(&self.view_pipe) = Some(host.1.clone());
            self.view_host = Some(host);
        }
        if closing.load(Ordering::Acquire) {
            return Err("Muse session is closing".to_owned());
        }
        let Some((client, _)) = &mut self.view_host else {
            return Err("Muse transcript host is not running".to_owned());
        };
        client.reader_mut().deadline = Some(Instant::now() + READ_TIMEOUT);
        let result = client.session_command("session/read", params);
        client.reader_mut().deadline = None;
        match result {
            Ok(result) => Ok(result),
            Err(error @ MuseClientError::Rpc(_)) => Err(error.to_string()),
            Err(error) => {
                // A broken host is replaced on the next read.
                self.close_view_host();
                Err(error.to_string())
            }
        }
    }

    fn close_view_host(&mut self) {
        lock_unpoisoned(&self.view_pipe).take();
        if let Some((_, pipe)) = self.view_host.take() {
            let _ = pipe.close();
        }
    }
}

impl Drop for ChildReader {
    fn drop(&mut self) {
        self.close_view_host();
    }
}

pub(super) struct Monitor {
    thread: JoinHandle<()>,
    view_pipe: Arc<Mutex<Option<ExecdPipeWriter>>>,
}

impl Monitor {
    pub(super) fn start(shared: Arc<Shared>, mut reader: ChildReader) -> Result<Self, String> {
        let view_pipe = Arc::clone(&reader.view_pipe);
        let thread = thread::Builder::new()
            .name(format!("muse-children-{}", shared.thread_id))
            .spawn(move || run(&shared, &mut reader))
            .map_err(|error| format!("failed to spawn the Muse child reader: {error}"))?;
        Ok(Self { thread, view_pipe })
    }

    /// `closing` is already set and the thread woken.
    pub(super) fn stop(self) {
        if let Some(pipe) = lock_unpoisoned(&self.view_pipe).take() {
            let _ = pipe.close();
        }
        let _ = self.thread.join();
    }
}

/// One child to read, and what it was when the read was decided.
struct Due {
    id: String,
    session: String,
    generation: u64,
    running: bool,
}

fn run(shared: &Shared, reader: &mut ChildReader) {
    let closing = &shared.closing;
    let mut interval = shared.limits.interval;
    loop {
        let (due, mut log, revision) = {
            let mut state = lock_unpoisoned(&shared.state);
            loop {
                if closing.load(Ordering::Acquire) {
                    return;
                }
                let give_up = give_up(shared, state.stopped);
                let now = Instant::now();
                if state
                    .children
                    .values()
                    .any(|child| child.pending(now, give_up))
                {
                    break;
                }
                state = shared
                    .wake
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                interval = shared.limits.interval;
            }
            // The log is read without the lock, which the worker also takes.
            let log = std::mem::take(&mut state.log);
            (Vec::new(), log, state.revision)
        };
        let mut due: Vec<Due> = due;
        log.read();
        {
            let mut state = lock_unpoisoned(&shared.state);
            state.log = log;
            state.apply_log(shared.sink.as_ref());
            let now = Instant::now();
            let give_up = give_up(shared, state.stopped);
            for (id, child) in &state.children {
                let Some(session) = &child.session else {
                    continue;
                };
                let running = child.status == Some(super::muse_subagents::ChildStatus::InProgress);
                if child.pending(now, give_up)
                    && child.retry_at.is_none_or(|at| now >= at)
                    && (!child.ready || running || (child.terminal() && !child.final_read))
                {
                    due.push(Due {
                        id: id.clone(),
                        session: session.clone(),
                        generation: child.generation,
                        running,
                    });
                }
            }
        }
        let mut changed = false;
        for read in due {
            let result = reader.read(&read.session, closing);
            if closing.load(Ordering::Acquire) {
                return;
            }
            let mut state = lock_unpoisoned(&shared.state);
            let Some(child) = state.children.get_mut(&read.id) else {
                continue;
            };
            // A newer attempt of the child must not pay for this one.
            if child.generation != read.generation
                || child.session.as_deref() != Some(read.session.as_str())
            {
                continue;
            }
            match result {
                Ok(result) => {
                    let mut grew = false;
                    for item in history_items(&result) {
                        let Some(id) = item["itemId"].as_str().filter(|id| !id.is_empty()) else {
                            continue;
                        };
                        let id = id.to_owned();
                        let room = child.items.len() < MAX_CHILD_ITEMS;
                        match child.items.iter_mut().find(|(known, _)| *known == id) {
                            Some((_, known)) if *known != item => {
                                *known = item;
                                grew = true;
                            }
                            Some(_) => {}
                            None if room => {
                                child.items.push((id, item));
                                grew = true;
                            }
                            None => {}
                        }
                    }
                    if grew {
                        child.changed_at = Some(Instant::now());
                        changed = true;
                    }
                    child.ready = true;
                    child.failures = 0;
                    child.retry_at = None;
                    // A read asked for while the child ran can lag its end.
                    if !read.running && child.terminal() {
                        child.final_read = true;
                    }
                }
                Err(error) => {
                    child.failures += 1;
                    let backoff =
                        shared.limits.retry * (1 << child.failures.min(4).saturating_sub(1));
                    child.retry_at = Some(Instant::now() + backoff);
                    eprintln!("[muse] child read failed: {error}");
                }
            }
        }

        let mut state = lock_unpoisoned(&shared.state);
        show(shared, &mut state.children);
        interval = if changed || state.revision != revision {
            shared.limits.interval
        } else {
            (interval * 2).min(shared.limits.max_interval)
        };
        if closing.load(Ordering::Acquire) {
            return;
        }
        // New work ends the wait early.
        let seen = state.revision;
        let _ = shared
            .wake
            .wait_timeout_while(state, interval, |state| {
                state.revision == seen && !closing.load(Ordering::Acquire)
            })
            .unwrap_or_else(std::sync::PoisonError::into_inner);
    }
}

fn give_up(shared: &Shared, stopped: bool) -> Duration {
    if stopped {
        shared.limits.stopped_give_up
    } else {
        shared.limits.give_up
    }
}

/// Puts what was read under every launch, then settles the launch rows.
fn show(shared: &Shared, children: &mut BTreeMap<String, super::muse_subagents::Child>) {
    let sink = shared.sink.as_ref();
    for (id, child) in children {
        let answered = child.items.iter().any(|(_, item)| {
            item["kind"] == "agentMessage"
                && item["text"].as_str().is_some_and(|text| !text.is_empty())
        });
        // A child whose transcript holds no answer still reports one.
        if let Some(result) = &child.result
            && child.terminal()
            && child.complete()
            && !answered
        {
            let item_id = format!("{id}/result");
            let item = json!({
                "itemId":item_id, "kind":"agentMessage", "status":"completed", "text":result,
            });
            child.items.push((item_id, item));
        }
        if let Some(session) = child.session.clone() {
            for launch in &mut child.launches {
                for (item_id, item) in &child.items {
                    launch.view.show(sink, &launch.row, &session, item_id, item);
                }
            }
        }
        child.publish(&shared.thread_id, sink);
    }
}
