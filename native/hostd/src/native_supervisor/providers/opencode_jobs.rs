//! OpenCode's background jobs: the rows shown for them, Stop, and the output of
//! a background shell. A subagent job has a row of its own already.

use super::*;
use crate::native_supervisor::detection::providers::opencode::{OpenCodeApi, legacy};

pub(super) const STOP_ACTION: &str = "background-task.stop.v1";
pub(super) const OUTPUT_ACTION: &str = "background-task.output.v1";

const UNAVAILABLE: &str = "Session actions are unavailable for this thread.";
const FAILED: &str = "The session action failed. Try again or reopen the session.";
const UNCONFIRMED: &str = "The task has not confirmed that it stopped. Try again.";

const MAX_JOBS: usize = 128;
const MAX_NOTES: usize = 256;
const MAX_COMMAND: usize = 16_384;
const MAX_LABEL: usize = 256;
/// The contract's limit on a task's output, in UTF-16 units.
const MAX_OUTPUT: u64 = 16_384;
const OUTPUT_PAGE: u64 = 65_536;
/// A cursor past every output, which answers with its size alone.
const END: u64 = 9_007_199_254_740_991;
const STOP_SETTLE: Duration = Duration::from_millis(500);

struct Job {
    info: Value,
    /// Names this run of the job; an action for an earlier one is refused.
    token: String,
    started: u64,
    directory: Option<String>,
    revision: u64,
}

/// The running jobs of a thread.
#[derive(Default)]
pub(super) struct OpenCodeJobs {
    thread_id: String,
    jobs: Vec<(String, Job)>,
    /// Counts observations, so that a list read before one does not undo it.
    revision: u64,
    ended: VecDeque<(String, u64)>,
    /// The first line of a script tool's code, by call and then by job.
    scripts: VecDeque<((String, String), String)>,
    labels: VecDeque<(String, String)>,
    published: Vec<Value>,
}

impl OpenCodeJobs {
    pub(super) fn new(thread_id: &str) -> Self {
        Self {
            thread_id: thread_id.to_owned(),
            ..Self::default()
        }
    }

    pub(super) fn tracks(&self, id: &str) -> bool {
        self.jobs.iter().any(|(known, _)| known == id)
    }

    /// Follow one `experimental.job.updated`.
    pub(super) fn observe(&mut self, info: &Value, directory: Option<&str>) -> Option<Value> {
        let id = info["id"].as_str().filter(|id| !id.is_empty())?;
        self.revision += 1;
        if info["kind"] == "subagent" {
            return None;
        }
        if info["status"] == "running" {
            self.upsert(id, info, directory);
        } else {
            push_bounded(&mut self.ended, (id.to_owned(), self.revision));
            self.remove(id);
        }
        self.changed()
    }

    /// The label of a script job is the first line of the script that
    /// started it.
    pub(super) fn observe_tool(&mut self, kind: &str, data: &Value) -> Option<Value> {
        let call = (
            data["assistantMessageID"].as_str()?.to_owned(),
            data["id"].as_str()?.to_owned(),
        );
        if kind == "session.tool.called" {
            let line = data["input"]["code"]
                .as_str()?
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())?;
            push_bounded(
                &mut self.scripts,
                (call, bound_head(line, MAX_LABEL).to_owned()),
            );
            return None;
        }
        if !matches!(kind, "session.tool.progress" | "session.tool.success") {
            return None;
        }
        let job = data["metadata"]["jobID"].as_str()?;
        let label = self
            .scripts
            .iter()
            .rev()
            .find(|(known, _)| *known == call)
            .map(|(_, label)| label.clone())?;
        self.labels.retain(|(known, _)| known != job);
        push_bounded(&mut self.labels, (job.to_owned(), label));
        self.changed()
    }

    pub(super) fn revision(&self) -> u64 {
        self.revision
    }

    /// Take the server's list of running jobs, read when `since` was current.
    pub(super) fn sync(&mut self, listed: &[Value], since: u64) -> Option<Value> {
        let mut running = HashSet::new();
        for info in listed {
            let Some(id) = info["id"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            if info["kind"] == "subagent" || info["status"] != "running" {
                continue;
            }
            running.insert(id);
            let ended = self
                .ended
                .iter()
                .any(|(known, revision)| known == id && *revision > since);
            if !ended {
                self.upsert(id, info, None);
            }
        }
        self.jobs
            .retain(|(id, job)| running.contains(id.as_str()) || job.revision > since);
        self.changed()
    }

    pub(super) fn reset(&mut self) -> Option<Value> {
        self.jobs.clear();
        self.scripts.clear();
        self.labels.clear();
        self.changed()
    }

    fn upsert(&mut self, id: &str, info: &Value, directory: Option<&str>) {
        let revision = self.revision;
        let directory = directory.filter(|d| !d.is_empty()).map(str::to_owned);
        if let Some((_, job)) = self.jobs.iter_mut().find(|(known, _)| known == id) {
            let restarted = job.info["kind"] != info["kind"]
                || matches!(
                    (job.info["time"]["started"].as_u64(), info["time"]["started"].as_u64()),
                    (Some(before), Some(now)) if before != now
                );
            if restarted {
                job.token = Uuid::new_v4().to_string();
                job.started = info["time"]["started"].as_u64().unwrap_or_else(now_ms);
            }
            job.info = info.clone();
            job.revision = revision;
            if directory.is_some() {
                job.directory = directory;
            }
        } else if self.jobs.len() < MAX_JOBS {
            let job = Job {
                info: info.clone(),
                token: Uuid::new_v4().to_string(),
                started: info["time"]["started"].as_u64().unwrap_or_else(now_ms),
                directory,
                revision,
            };
            self.jobs.push((id.to_owned(), job));
        }
    }

    fn remove(&mut self, id: &str) {
        self.jobs.retain(|(known, _)| known != id);
        self.labels.retain(|(known, _)| known != id);
    }

    fn row(&self, id: &str, job: &Job) -> Value {
        let info = &job.info;
        let text = |key: &str, limit: usize| {
            info[key]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(|text| bound_head(text, limit).to_owned())
        };
        let action = |name: &str| json!({"id": name, "payload": {"jobId": id, "token": job.token}});
        let mut row =
            json!({"taskId": id, "startedAt": job.started, "stopAction": action(STOP_ACTION)});
        let (kind, category, description) = match info["kind"].as_str() {
            Some("shell") => {
                let command = text("command", MAX_COMMAND);
                let title = text("title", MAX_COMMAND);
                if let Some(command) = &command {
                    row["command"] = json!(command);
                }
                if info["shellID"].as_str().is_some_and(|id| !id.is_empty()) {
                    row["outputAction"] = action(OUTPUT_ACTION);
                }
                ("command", "command", title.or(command).unwrap_or_default())
            }
            Some("codemode") => {
                let title = text("title", MAX_LABEL).filter(|title| title != "Code Mode script");
                let label = title.or_else(|| {
                    let known = self.labels.iter().find(|(known, _)| known == id);
                    known.map(|(_, label)| label.clone())
                });
                let label = label.unwrap_or_else(|| "Code Mode script".to_owned());
                ("other", "tool", label)
            }
            Some(media @ ("image" | "video")) => {
                let label = text("title", MAX_LABEL).unwrap_or_else(|| {
                    let prefix = format!("Generate {media}");
                    match text("path", MAX_LABEL) {
                        Some(path) => {
                            bound_head(&format!("{prefix}: {path}"), MAX_LABEL).to_owned()
                        }
                        None => prefix,
                    }
                });
                ("other", "tool", label)
            }
            _ => (
                "other",
                "other",
                text("title", MAX_LABEL).unwrap_or_default(),
            ),
        };
        row["kind"] = json!(kind);
        row["category"] = json!(category);
        row["description"] = json!(description);
        row
    }

    /// The event that publishes the rows, when they differ from the last one.
    fn changed(&mut self) -> Option<Value> {
        let tasks: Vec<Value> = self
            .jobs
            .iter()
            .map(|(id, job)| self.row(id, job))
            .collect();
        if tasks == self.published {
            return None;
        }
        self.published.clone_from(&tasks);
        Some(json!({
            "type": "background_tasks.changed", "threadId": self.thread_id, "tasks": tasks,
        }))
    }

    fn current(&self, id: &str, token: &str) -> Option<&Job> {
        self.jobs
            .iter()
            .find(|(known, job)| known == id && job.token == token)
            .map(|(_, job)| job)
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

fn push_bounded<T>(queue: &mut VecDeque<T>, value: T) {
    if queue.len() >= MAX_NOTES {
        queue.pop_front();
    }
    queue.push_back(value);
}

/// At most `limit` UTF-16 units from the start of `text`.
fn bound_head(text: &str, limit: usize) -> &str {
    let mut units = 0;
    for (index, c) in text.char_indices() {
        units += c.len_utf16();
        if units > limit {
            return &text[..index];
        }
    }
    text
}

/// At most `limit` UTF-16 units from the end of `text`.
fn bound_tail(text: &str, limit: u64) -> &str {
    let mut units = 0;
    for (index, c) in text.char_indices().rev() {
        units += c.len_utf16() as u64;
        if units > limit {
            return &text[index + c.len_utf8()..];
        }
    }
    text
}

struct OutputPage {
    output: String,
    cursor: u64,
    size: u64,
    truncated: bool,
}

/// What a thread's job actions and resyncs reach the server with.
pub(super) struct OpenCodeJobControl {
    pub(super) api: Arc<OpenCodeApi>,
    pub(super) session_id: String,
    pub(super) cwd: String,
    pub(super) jobs: Arc<Mutex<OpenCodeJobs>>,
    pub(super) sink: Arc<dyn ProviderEventSink>,
}

impl OpenCodeJobControl {
    pub(super) fn publish(&self, event: Option<Value>) {
        if let Some(event) = event {
            self.sink.on_runtime_event(event);
        }
    }

    /// Reconcile with the server's list, after events may have been missed.
    pub(super) fn resync(&self) -> Result<(), String> {
        let since = lock_unpoisoned(&self.jobs).revision();
        let listed = self.api.get_query(
            "/api/experimental/job",
            &[
                ("sessionID", self.session_id.clone()),
                ("descendants", "true".to_owned()),
                ("status", "running".to_owned()),
            ],
        )?;
        let listed = listed["data"]
            .as_array()
            .ok_or("OpenCode sent an unreadable answer.")?;
        let event = lock_unpoisoned(&self.jobs).sync(listed, since);
        self.publish(event);
        Ok(())
    }

    pub(super) fn invoke(&self, action: &str, payload: &Value) -> Result<Value, String> {
        let id = payload["jobId"].as_str().unwrap_or_default();
        let token = payload["token"].as_str().unwrap_or_default();
        match action {
            STOP_ACTION => self.stop(id, token),
            OUTPUT_ACTION => self.output(id, token),
            _ => Err(UNAVAILABLE.to_owned()),
        }
    }

    fn running(&self, id: &str, token: &str) -> bool {
        lock_unpoisoned(&self.jobs).current(id, token).is_some()
    }

    fn stop(&self, id: &str, token: &str) -> Result<Value, String> {
        if !self.running(id, token) || !legacy::is_path_segment(id) {
            return Err(UNAVAILABLE.to_owned());
        }
        self.api
            .post_empty(&format!("/api/experimental/job/{id}/cancel"))
            .map_err(|_| FAILED)?;
        let deadline = Instant::now() + STOP_SETTLE;
        while self.running(id, token) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        if self.running(id, token) {
            // The event may be late: ask what still runs.
            let _ = self.resync();
        }
        if self.running(id, token) {
            return Err(UNCONFIRMED.to_owned());
        }
        Ok(json!({}))
    }

    fn output(&self, id: &str, token: &str) -> Result<Value, String> {
        let (shell, directory) = {
            let jobs = lock_unpoisoned(&self.jobs);
            let job = jobs.current(id, token).ok_or(UNAVAILABLE)?;
            let shell = job.info["shellID"]
                .as_str()
                .filter(|shell| job.info["kind"] == "shell" && legacy::is_path_segment(shell))
                .ok_or(UNAVAILABLE)?;
            (
                shell.to_owned(),
                job.directory.clone().unwrap_or_else(|| self.cwd.clone()),
            )
        };
        let read = |cursor: u64, limit: Option<u64>| -> Result<OutputPage, String> {
            let mut query = vec![("cursor", cursor.to_string())];
            if let Some(limit) = limit {
                query.push(("limit", limit.to_string()));
            }
            let answer = self
                .api
                .get_in(&directory, &format!("/api/shell/{shell}/output"), &query)
                .map_err(|_| FAILED)?;
            if !self.running(id, token) {
                return Err(UNAVAILABLE.to_owned());
            }
            let data = &answer["data"];
            (|| {
                Some(OutputPage {
                    output: data["output"].as_str()?.to_owned(),
                    cursor: data["cursor"].as_u64()?,
                    size: data["size"].as_u64()?,
                    truncated: data["truncated"].as_bool()?,
                })
            })()
            .ok_or_else(|| FAILED.to_owned())
        };
        let size = read(END, None)?.size;
        if size == 0 {
            return Ok(json!({"output": "", "totalBytes": 0, "truncated": false}));
        }
        let mut start = size.saturating_sub(MAX_OUTPUT);
        let mut page = read(start, Some(OUTPUT_PAGE))?;
        if page.cursor < page.size {
            // It grew past one page meanwhile: take the new end.
            start = page.size.saturating_sub(MAX_OUTPUT);
            page = read(start, Some(OUTPUT_PAGE))?;
        }
        let output = bound_tail(&page.output, MAX_OUTPUT);
        let truncated = start > 0
            || page.truncated
            || page.cursor < page.size
            || output.len() < page.output.len();
        Ok(json!({"output": output, "totalBytes": page.size, "truncated": truncated}))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn shell(id: &str, status: &str, started: u64) -> Value {
        json!({"kind":"shell","id":id,"sessionID":"ses_main","status":status,
            "time":{"started":started},"shellID":id,"command":"  bun run dev  "})
    }

    fn tasks(event: &Value) -> &Vec<Value> {
        assert_eq!(event["type"], "background_tasks.changed");
        event["tasks"].as_array().unwrap()
    }

    #[test]
    fn jobs_become_rows_and_subagents_do_not() {
        let mut jobs = OpenCodeJobs::new("thread-1");
        let subagent = json!({"kind":"subagent","id":"job_sub","sessionID":"ses_main",
            "status":"running","time":{"started":100}});
        assert_eq!(jobs.observe(&subagent, None), None);

        let event = jobs
            .observe(&shell("sh_1", "running", 1_000), Some("/repo/sub"))
            .unwrap();
        let row = &tasks(&event)[0];
        assert_eq!(
            (
                &row["kind"],
                &row["category"],
                &row["description"],
                &row["command"]
            ),
            (
                &json!("command"),
                &json!("command"),
                &json!("bun run dev"),
                &json!("bun run dev")
            )
        );
        assert_eq!(row["startedAt"], 1_000);
        assert_eq!(row["stopAction"]["id"], STOP_ACTION);
        assert_eq!(row["outputAction"]["payload"], row["stopAction"]["payload"]);
        assert_eq!(jobs.observe(&shell("sh_1", "running", 1_000), None), None);

        // A script job is named after the script that started it.
        jobs.observe(
            &json!({"kind":"codemode","id":"cm_1","status":"running","time":{"started":2}}),
            None,
        );
        let called =
            json!({"assistantMessageID":"m","id":"call","input":{"code":"\n// Build it\nrun()"}});
        assert_eq!(jobs.observe_tool("session.tool.called", &called), None);
        let done = json!({"assistantMessageID":"m","id":"call","metadata":{"jobID":"cm_1"}});
        let event = jobs.observe_tool("session.tool.success", &done).unwrap();
        assert_eq!(tasks(&event)[1]["description"], "// Build it");
        assert!(tasks(&event)[1]["outputAction"].is_null());

        jobs.observe(
            &json!({"kind":"image","id":"img","status":"running","path":"a.png","time":{"started":3}}),
            None,
        );
        let event = jobs
            .observe(&shell("sh_1", "completed", 1_000), None)
            .unwrap();
        assert_eq!(tasks(&event).len(), 2);
        assert_eq!(tasks(&event)[1]["description"], "Generate image: a.png");
        assert!(tasks(&jobs.reset().unwrap()).is_empty());
    }

    #[test]
    fn a_list_read_earlier_does_not_undo_later_events() {
        let mut jobs = OpenCodeJobs::new("thread-1");
        jobs.observe(&shell("gone", "running", 1), None);
        let since = jobs.revision();
        jobs.observe(&shell("ended", "completed", 2), None);
        jobs.observe(&shell("new", "running", 3), None);
        let listed = [shell("ended", "running", 2), shell("listed", "running", 4)];
        let event = jobs.sync(&listed, since).unwrap();
        let ids: Vec<_> = tasks(&event).iter().map(|t| t["taskId"].clone()).collect();
        assert_eq!(ids, [json!("new"), json!("listed")]);
    }

    #[test]
    fn output_is_cut_on_character_boundaries() {
        assert_eq!(bound_head("ab\u{1F600}c", 3), "ab");
        assert_eq!(bound_tail("a\u{1F600}bc", 3), "bc");
        assert_eq!(bound_tail("abc", 3), "abc");
    }
}
