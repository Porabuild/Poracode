//! `turn/interrupt` leaves the background terminals a turn started running, so
//! Stop ends them too. Everything here is best effort.

use super::*;

const PAGE_LIMIT: u32 = 100;
const MAX_PAGES: usize = 4;
/// Rows can appear shortly after the turn settles.
const SCAN_DELAYS_MS: [u64; 3] = [0, 75, 200];
const BUDGET: Duration = Duration::from_millis(1_200);
const RPC_WAIT: Duration = Duration::from_millis(350);

struct Terminals {
    writer: ExecdPipeWriter,
    waiters: OobResponseWaiters,
    thread_id: String,
    deadline: Instant,
}

/// Ends the terminals owned by `commands` of `thread_id`. The session reader
/// delivers the replies, so this runs on a thread of its own.
pub(super) fn terminate_codex_terminals(
    writer: ExecdPipeWriter,
    waiters: OobResponseWaiters,
    thread_id: String,
    commands: HashSet<String>,
) {
    if commands.is_empty() {
        return;
    }
    let cleanup = move || {
        let started = Instant::now();
        let terminals = Terminals {
            writer,
            waiters,
            thread_id,
            deadline: started + BUDGET,
        };
        let mut ended = HashSet::new();
        for delay in SCAN_DELAYS_MS {
            let wait =
                (started + Duration::from_millis(delay)).saturating_duration_since(Instant::now());
            thread::sleep(wait);
            for (item_id, process_id) in terminals.list() {
                if commands.contains(&item_id)
                    && !ended.contains(&item_id)
                    && terminals.terminate(&process_id)
                {
                    ended.insert(item_id);
                }
            }
            if ended.len() == commands.len() {
                break;
            }
        }
    };
    if let Err(error) = thread::Builder::new()
        .name("codex-terminals".into())
        .spawn(cleanup)
    {
        eprintln!("poracode-hostd: could not end Codex background terminals: {error}");
    }
}

impl Terminals {
    fn request(&self, method: &str, params: Value) -> Option<Value> {
        let wait = self
            .deadline
            .saturating_duration_since(Instant::now())
            .min(RPC_WAIT);
        if wait.is_zero() {
            return None;
        }
        // A reply after the wait is expected under this prefix.
        let id = format!("poracode-steer-terminals-{}", Uuid::new_v4());
        let line = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}).to_string();
        let (tx, rx) = mpsc::channel();
        lock_unpoisoned(&self.waiters).insert(id.clone(), tx);
        let reply = self
            .writer
            .write_line(&line)
            .ok()
            .and_then(|()| rx.recv_timeout(wait).ok());
        lock_unpoisoned(&self.waiters).remove(&id);
        reply?.ok()
    }

    /// `(item id, process id)` of every listed terminal.
    fn list(&self) -> Vec<(String, String)> {
        let mut rows = Vec::new();
        let mut cursors = HashSet::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut params = json!({"threadId":self.thread_id, "limit":PAGE_LIMIT});
            if let Some(cursor) = &cursor {
                params["cursor"] = json!(cursor);
            }
            let Some(page) = self.request("thread/backgroundTerminals/list", params) else {
                break;
            };
            for row in page["data"].as_array().into_iter().flatten() {
                if let (Some(item), Some(process)) =
                    (row["itemId"].as_str(), row["processId"].as_str())
                    && !item.is_empty()
                    && !process.is_empty()
                {
                    rows.push((item.to_owned(), process.to_owned()));
                }
            }
            match page["nextCursor"].as_str() {
                Some(next) if !next.trim().is_empty() && cursors.insert(next.to_owned()) => {
                    cursor = Some(next.to_owned());
                }
                _ => break,
            }
        }
        rows
    }

    fn terminate(&self, process_id: &str) -> bool {
        self.request(
            "thread/backgroundTerminals/terminate",
            json!({"threadId":self.thread_id, "processId":process_id}),
        )
        .is_some_and(|reply| reply["terminated"] == true)
    }
}
