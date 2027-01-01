//! Reading threads and talking to their running agents.

use serde_json::{Map, Value, json};

use super::arg_values::page;
use super::host::{arg, object, refuse_self, text, truncate};
use super::thread_launch::launch_segments;
use super::*;
use crate::db::HOME_PROJECT_ID;
use crate::thread_commands::worktree_key;
use crate::worktree_location::directory_key;

/// Default and longest `wait_for_thread`, matching `appControlsMcpTiming.ts`.
const WAIT_DEFAULT_SECONDS: u64 = 600;
pub(crate) const WAIT_MAX_SECONDS: u64 = 1_800;
/// Bind client-supplied session and request IDs to the authenticated grant.
/// Keep string and number IDs distinct.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct WaitKey(
    pub(super) String,
    pub(super) String,
    pub(super) poracode_mcp_relay::messages::IdKey,
);

const WAIT_POLL: Duration = Duration::from_millis(500);
const READ_DEFAULT_LIMIT: u64 = 30;
const READ_DEFAULT_CHARS: u64 = 2_000;
const SCROLLBACK_MAX_CHARS: usize = 50_000;
const PAGE_MAX: u64 = 200;
const SETTLED: [&str; 6] = [
    "idle",
    "finished",
    "needs_approval",
    "needs_reply",
    "error",
    "inactive",
];

impl AppControlsMcpServer {
    pub(super) fn thread_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        let run: fn(&Self, &Value, &McpThreadIdentity) -> Result<Value, String> = match name {
            "get_current_thread" => Self::get_current_thread,
            "list_threads" => Self::list_threads,
            "get_thread" => Self::get_thread,
            "read_thread" => Self::read_thread,
            "send_to_thread" => Self::send_to_thread,
            "wait_for_thread" => Self::wait_for_thread,
            "interrupt_thread" => Self::interrupt_thread,
            "stop_thread" => Self::stop_thread,
            "update_thread" => Self::update_thread,
            "link_thread_pr" => Self::link_thread_pr,
            "unlink_thread_pr" => Self::unlink_thread_pr,
            "list_terminals" => Self::list_terminals,
            "read_terminal" => Self::read_terminal,
            _ => return None,
        };
        Some(run(self, args, identity))
    }

    fn get_current_thread(
        &self,
        _args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let Some(id) = identity.thread_id.as_deref() else {
            return Ok(json!({
                "threadId": null,
                "note": "This MCP request is not associated with a Poracode thread.",
            }));
        };
        let thread = self.require_thread(id)?;
        self.thread_view(&thread, &self.live_snapshots())
    }

    /// The live runtime state by thread id. Without a supervisor answer the
    /// saved rows are all there is.
    pub(super) fn live_snapshots(&self) -> HashMap<String, Value> {
        let Ok(Value::Array(snapshots)) = self.call_supervisor("getThreadSnapshots", json!({}))
        else {
            return HashMap::new();
        };
        snapshots
            .into_iter()
            .filter_map(|snapshot| Some((snapshot["threadId"].as_str()?.to_owned(), snapshot)))
            .collect()
    }

    fn thread_view(
        &self,
        thread: &Value,
        snapshots: &HashMap<String, Value>,
    ) -> Result<Value, String> {
        let project = self.read_op("read_project", json!({ "id": thread["projectId"] }))?;
        Ok(thread_view(thread, &project, snapshots))
    }

    fn list_threads(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let caller = if args["currentWorktree"] == true {
            Some(self.require_caller(identity)?)
        } else {
            None
        };
        let windows = match &caller {
            Some(caller) => {
                self.require_project(arg(caller, "projectId"))?["location"]["kind"] == "windows"
            }
            None => false,
        };
        let checkout = |thread: &Value| {
            thread["worktreePath"]
                .as_str()
                .filter(|path| !path.is_empty())
                .map(|path| worktree_key(path, windows))
        };
        let snapshots = self.live_snapshots();
        let status = |thread: &Value| {
            let live = snapshots.get(arg(thread, "id"));
            live.map_or(&thread["status"], |live| &live["status"])
                .clone()
        };
        let project = args["projectId"].as_str();
        let threads = match self.read_op("read_threads", json!({}))? {
            Value::Array(threads) => threads,
            _ => return Err("Threads could not be listed.".to_owned()),
        };
        let matches: Vec<&Value> = threads
            .iter()
            .filter(|thread| {
                project.is_none_or(|project| thread["projectId"] == project)
                    && caller.as_ref().is_none_or(|caller| {
                        thread["projectId"] == caller["projectId"]
                            && checkout(thread) == checkout(caller)
                    })
                    && args["status"]
                        .as_str()
                        .is_none_or(|wanted| status(thread) == wanted)
            })
            .collect();
        let projects: HashMap<String, Value> = match self.read_op("read_projects", json!({}))? {
            Value::Array(projects) => projects
                .into_iter()
                .filter_map(|project| Some((project["id"].as_str()?.to_owned(), project)))
                .collect(),
            _ => HashMap::new(),
        };
        Ok(page(args, "threads", &matches, None, |thread| {
            let project = projects.get(arg(thread, "projectId"));
            thread_view(thread, project.unwrap_or(&Value::Null), &snapshots)
        }))
    }

    pub(super) fn require_caller(&self, identity: &McpThreadIdentity) -> Result<Value, String> {
        let Some(id) = identity.thread_id.as_deref() else {
            return Err("This MCP request is not associated with a Poracode thread.".to_owned());
        };
        self.require_thread(id)
    }

    fn get_thread(&self, args: &Value, _: &McpThreadIdentity) -> Result<Value, String> {
        let thread = self.require_thread(arg(args, "threadId"))?;
        let snapshots = self.live_snapshots();
        let mut view = self.thread_view(&thread, &snapshots)?;
        view["config"] = public_config(&thread["config"]);
        if let Some(live) = snapshots.get(arg(args, "threadId")) {
            view["runtimeConfig"] = public_config(&live["config"]);
            for key in ["sessionConfigOptions", "slashCommands"] {
                if !live[key].is_null() {
                    view[key] = live[key].clone();
                }
            }
        }
        Ok(view)
    }

    /// A granted read of a thread on a paired host; `None` for a local id. It
    /// is a `read_thread`, so disabling that tool refuses it under any name.
    pub(super) fn cross_host_read(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        let id = arg(args, "threadId");
        if !id.starts_with("xhost-thread-read:v2.") || self.db.thread_exists(id) {
            return None;
        }
        if identity
            .disabled_tools
            .iter()
            .any(|tool| tool == "read_thread")
        {
            return Some(Err("Tool disabled: read_thread".to_owned()));
        }
        Some(match identity.thread_id.as_deref() {
            Some(target) => self.events.relay.read(&self.db, target, args),
            None => Err("Cross-host reads require a receiving thread.".to_owned()),
        })
    }

    fn read_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        if let Some(result) = self.cross_host_read(args, identity) {
            return result;
        }
        let id = arg(args, "threadId");
        let limit = args["limit"].as_u64().unwrap_or(READ_DEFAULT_LIMIT);
        let max_chars = args["maxChars"].as_u64().unwrap_or(READ_DEFAULT_CHARS);
        let max_chars = usize::try_from(max_chars).unwrap_or(usize::MAX);
        let (page, notice) = self.with_history(id, || {
            let caps = json!({
                "maxWireBytes": 32 * 1024 * 1024,
                "maxDecodeBytes": 64 * 1024 * 1024,
                "softPackWireBytes": 512 * 1024,
            });
            self.history_page(
                "read_bounded_history_items",
                json!({
                    "input": {
                        "threadId": id,
                        "limit": limit,
                        "beforePosition": args["before"],
                        "conversationOnly": true,
                    },
                    "caps": caps,
                }),
            )
        })?;
        let items: Vec<Value> = page["items"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|item| conversation_item(item, max_chars))
            .collect();
        let mut result = json!({ "threadId": id, "messageCount": items.len() });
        if items.is_empty() {
            result["note"] = json!("No transcript has been recorded for this thread yet.");
        } else {
            if !page["nextCursor"].is_null() {
                result["nextCursor"] = page["nextCursor"].clone();
            }
            result["items"] = Value::Array(items);
        }
        if let Some(notice) = notice {
            result["runtimeNotice"] = notice;
        }
        Ok(result)
    }

    /// Runs a history read of a thread whose saved transcript has no
    /// unacknowledged gap, and returns the notice about acknowledged ones.
    pub(super) fn with_history(
        &self,
        thread_id: &str,
        read: impl FnOnce() -> Result<Value, String>,
    ) -> Result<(Value, Option<Value>), String> {
        self.require_thread(thread_id)?;
        if let Some(native) = self.native_supervisor.as_ref().and_then(Weak::upgrade) {
            native.flush_runtime_events(thread_id);
        }
        let notice = || {
            let (gap, notice) = self.db.read_runtime_gap_and_notice(thread_id)?;
            if gap.is_some() {
                return Err(
                    "Thread has an unacknowledged runtime history gap; acknowledge the \
                            gap before reading."
                        .to_owned(),
                );
            }
            Ok(notice)
        };
        notice()?;
        let page = read()?;
        Ok((page, notice()?))
    }

    /// One byte-bounded history read, as the remote history routes serve it.
    pub(super) fn history_page(&self, op: &str, input: Value) -> Result<Value, String> {
        let value = self.read_op(op, input)?;
        let value = match value {
            Value::String(body) => serde_json::from_str(&body)
                .map_err(|_| "The history page could not be read.".to_owned())?,
            value => value,
        };
        if let Some(failure) = value.get("$poracodeReadFailure") {
            let detail = failure.get("body").unwrap_or(failure);
            return Err(format!("The history read was refused: {detail}"));
        }
        Ok(value)
    }

    fn send_to_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let (prompt, message) = (args["prompt"].as_str(), args["message"].as_str());
        if prompt.is_some() && message.is_some() {
            return Err("Pass prompt or message. Use one field per call.".to_owned());
        }
        let prompt = prompt.or(message).unwrap_or("");
        if prompt.trim().is_empty() && args["segments"].as_array().is_none_or(Vec::is_empty) {
            return Err("Provide a prompt or sendable segments.".to_owned());
        }
        let thread = self.require_thread(id)?;
        let interrupt = args["interruptFirst"] == true;
        if interrupt {
            refuse_self(identity, id, "interrupt")?;
        }
        let config = match args.get("config") {
            Some(config) => config.clone(),
            None => thread["config"].clone(),
        };
        if config.get("importedFrom").is_some() && args.get("config").is_some() {
            return Err("arguments.config.importedFrom is not a recognized argument.".to_owned());
        }
        let mut input = json!({ "threadId": id, "prompt": prompt, "config": config });
        if let Some(segments) = args.get("segments") {
            input["segments"] = json!(launch_segments(segments, prompt.trim())?);
        }
        if let Some(answer) = args.get("questionAnswer") {
            input["questionAnswer"] = answer.clone();
        }
        if interrupt {
            self.guarded("interruptThread", json!({ "threadId": id }))?;
        }
        match self.guarded("sendThreadInput", input.clone()) {
            Ok(_) => {
                return Ok(json!({
                    "threadId": id,
                    "delivered": true,
                    "interruptedFirst": interrupt,
                }));
            }
            Err(error) if error.contains("Unknown thread session") => {}
            Err(error) => return Err(error),
        }
        if !thread["sessionRef"].is_object() && thread["canResumeWithConfig"] != true {
            return Err(format!(
                "Thread {id} has no live or resumable session, so it cannot receive a message. \
                 Use create_thread to start a new thread instead."
            ));
        }
        let mut launch =
            crate::http_v3::threads::build_reopen_launch_payload(&self.db, id, &json!({}))
                .map_err(|_| format!("Cannot resume thread {id}: its project no longer exists."))?;
        launch["projectId"] = thread["projectId"].clone();
        for key in ["prompt", "config", "segments", "questionAnswer"] {
            if !input[key].is_null() {
                launch[key] = input[key].clone();
            }
        }
        self.guarded("startThread", launch)?;
        Ok(json!({
            "threadId": id,
            "delivered": true,
            "resumed": true,
            "interruptedFirst": false,
        }))
    }

    fn wait_for_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        // A missing ID prevents cancellation by ID, but the worker still
        // occupies a socket. Replaced waits also count until they return.
        self.active_waits
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                (count < crate::shutdown::MAX_INCOMING_SOCKETS / 2).then_some(count + 1)
            })
            .map_err(|_| "Too many active waits. Retry after a wait finishes.".to_owned())?;
        let _slot = std::mem::DropGuard::new(&self.active_waits, |count| {
            count.fetch_sub(1, Ordering::Relaxed);
        });
        let cancelled = Arc::new(AtomicBool::new(false));
        let Some(key) = &identity.wait_key else {
            return self.poll_threads(args, identity, &cancelled);
        };
        {
            let mut waits = self.waits.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(previous) = waits.insert(key.clone(), Arc::clone(&cancelled)) {
                previous.store(true, Ordering::Release);
            }
        }
        let _registration = std::mem::DropGuard::new((), |_| {
            let mut waits = self.waits.lock().unwrap_or_else(|p| p.into_inner());
            if waits
                .get(key)
                .is_some_and(|flag| Arc::ptr_eq(flag, &cancelled))
            {
                waits.remove(key);
            }
        });
        self.poll_threads(args, identity, &cancelled)
    }

    fn poll_threads(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
        cancelled: &AtomicBool,
    ) -> Result<Value, String> {
        let ids: Vec<&str> = args["threadIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        for id in &ids {
            self.require_thread(id)?;
            refuse_self(identity, id, "wait on")?;
        }
        let seconds = args["timeoutSeconds"]
            .as_u64()
            .unwrap_or(WAIT_DEFAULT_SECONDS)
            .min(identity.wait_seconds.unwrap_or(WAIT_MAX_SECONDS));
        let deadline = Instant::now() + Duration::from_secs(seconds);
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Err("Thread wait cancelled.".into());
            }
            if identity
                .revoked
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire))
            {
                return Err(
                    "App-controls session was revoked. Reopen the thread to reconnect.".into(),
                );
            }
            let snapshots = self.live_snapshots();
            let mut statuses = Map::new();
            let mut settled = Vec::new();
            for &id in &ids {
                let row = self.read_op("read_thread", json!({ "id": id }))?;
                let state = snapshots.get(id).unwrap_or(&row);
                let status = state["status"].as_str().unwrap_or("inactive").to_owned();
                if SETTLED.contains(&status.as_str()) {
                    settled.push(id);
                }
                statuses.insert(
                    id.to_owned(),
                    json!({
                        "status": status,
                        "attention": state["attention"].as_str().unwrap_or("none"),
                    }),
                );
            }
            let timed_out = settled.is_empty() && Instant::now() >= deadline;
            if !settled.is_empty() || timed_out {
                let mut result = json!({
                    "timedOut": timed_out,
                    "statuses": statuses,
                    "settled": settled,
                });
                if timed_out {
                    result["note"] = json!(
                        "The wait window elapsed. Work continues. Call wait_for_thread again with the same threadIds to keep waiting."
                    );
                }
                return Ok(result);
            }
            if self.stop.load(Ordering::SeqCst) {
                return Err("The host is shutting down.".to_owned());
            }
            thread::sleep(WAIT_POLL.min(deadline.saturating_duration_since(Instant::now())));
        }
    }

    fn interrupt_thread(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let id = arg(args, "threadId");
        self.require_thread(id)?;
        refuse_self(identity, id, "interrupt")?;
        self.guarded("interruptThread", json!({ "threadId": id }))?;
        Ok(json!({ "threadId": id, "interrupted": true }))
    }

    fn stop_thread(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        self.require_thread(id)?;
        refuse_self(identity, id, "stop")?;
        self.guarded("closeThread", json!({ "threadId": id }))?;
        Ok(json!({ "threadId": id, "stopped": true }))
    }

    fn update_thread(&self, args: &Value, _: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "threadId");
        let thread = self.require_thread(id)?;
        let group = args["group"].as_str().map(str::trim);
        let ungroup = args["ungroup"] == true;
        let ungroup_all = args["ungroupAll"] == true;
        let rename = args["rename"].as_str().map(str::trim);
        if rename == Some("") || group == Some("") {
            return Err("rename and group cannot be blank.".to_owned());
        }
        let flags = ["workspaceId", "done", "starred", "archived"];
        if rename.is_none()
            && group.is_none()
            && !ungroup
            && !ungroup_all
            && args["acknowledge"] != true
            && flags.iter().all(|key| args.get(*key).is_none())
        {
            return Err("Provide at least one field to update.".to_owned());
        }
        if group.is_some() && (ungroup || ungroup_all) {
            return Err(
                "Pass group to assign a sidebar group, or ungroup/ungroupAll to remove one — not \
                 both."
                    .to_owned(),
            );
        }
        if ungroup && ungroup_all {
            return Err("Pass ungroup or ungroupAll, not both.".to_owned());
        }
        let group_id = thread["groupId"].as_str().filter(|id| !id.is_empty());
        if (ungroup || ungroup_all) && group_id.is_none() {
            return Err("Thread is not in a sidebar group.".to_owned());
        }
        let workspace = match args.get("workspaceId") {
            None => None,
            Some(value) => {
                if thread["projectId"] != HOME_PROJECT_ID {
                    return Err(
                        "workspaceId on update_thread only applies to Home threads. File \
                                a project with update_project instead."
                            .to_owned(),
                    );
                }
                match value.as_str() {
                    Some(wanted) => Some(json!(self.require_workspace(wanted)?)),
                    None => Some(Value::Null),
                }
            }
        };
        let done = args["done"].as_bool();
        let archived = args["archived"].as_bool();
        let finishes = done == Some(true) || archived == Some(true);
        if finishes || group.is_some() || ungroup || ungroup_all {
            // Refuse before the first change, so a refusal changes nothing.
            let experiments = crate::experiment_guard::Experiments::read(&self.db, Some(id))
                .map_err(|error| error.message)?;
            if finishes {
                crate::experiment_guard::refuse_candidates(&self.db, [id])
                    .map_err(|error| error.message)?;
            }
            if group.is_some() || ungroup || ungroup_all {
                experiments
                    .check_group_change(group)
                    .map_err(|error| error.message)?;
            }
        }

        let mut applied = Vec::new();
        let mut changed = vec![id.to_owned()];
        if ungroup || ungroup_all {
            changed.extend(self.group_members(group_id.unwrap_or_default())?);
        }
        self.with_thread_commands(|commands| {
            if let Some(title) = rename {
                commands.edit(id, json!({ "kind": "rename", "title": title }))?;
                applied.push("rename");
            }
            if let Some(group) = group {
                commands.set_group(id, Some((group, Some(group))))?;
                applied.push("group");
            }
            if ungroup {
                commands.set_group(id, None)?;
                applied.push("ungroup");
            }
            if ungroup_all {
                commands.dissolve_group(id)?;
                applied.push("ungroupAll");
            }
            Ok(())
        })?;
        if let Some(workspace) = workspace {
            self.catalog_intent(json!({
                "kind": "thread-workspace",
                "threadId": id,
                "workspaceId": workspace,
            }))?;
            self.publish_threads_changed(&[id]);
            applied.push("workspace");
        }
        self.with_thread_commands(|commands| {
            if let Some(done) = done {
                commands.edit(id, json!({ "kind": "set-done", "done": done }))?;
                applied.push("done");
            }
            if let Some(starred) = args["starred"].as_bool() {
                commands.edit(id, json!({ "kind": "set-starred", "starred": starred }))?;
                applied.push("starred");
            }
            if let Some(archived) = archived {
                let kind = if archived { "archive" } else { "unarchive" };
                commands.edit(id, json!({ "kind": kind }))?;
                applied.push("archived");
            }
            if args["acknowledge"] == true {
                commands.edit(id, json!({ "kind": "acknowledge" }))?;
                applied.push("acknowledge");
            }
            Ok(())
        })?;
        if changed.len() > 1 {
            let changed: Vec<&str> = changed.iter().map(String::as_str).collect();
            self.publish_threads_changed(&changed);
        }
        Ok(json!({ "threadId": id, "applied": applied }))
    }

    fn group_members(&self, group_id: &str) -> Result<Vec<String>, String> {
        let threads = self.db.threads(None)?;
        Ok(threads
            .as_array()
            .into_iter()
            .flatten()
            .filter(|thread| thread["groupId"] == group_id)
            .filter_map(|thread| thread["id"].as_str().map(str::to_owned))
            .collect())
    }

    /// The shells open on the calling thread's exact checkout.
    fn worktree_terminals(&self, identity: &McpThreadIdentity) -> Result<Vec<Value>, String> {
        let caller = self.require_caller(identity)?;
        let project = self.require_project(arg(&caller, "projectId"))?;
        let location = crate::worktree_location::thread_location(&project["location"], &caller);
        let snapshots = self.call_supervisor("getTerminalShellSnapshots", json!({}))?;
        Ok(snapshots
            .as_array()
            .into_iter()
            .flatten()
            .filter(|terminal| {
                arg(terminal, "terminalId").starts_with("shell:")
                    && same_checkout(terminal, &location, &caller["worktreePath"])
            })
            .cloned()
            .collect())
    }

    fn list_terminals(&self, _: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let terminals = self.worktree_terminals(identity)?;
        Ok(json!({ "count": terminals.len(), "terminals": terminals }))
    }

    fn read_terminal(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let id = arg(args, "terminalId");
        let terminals = self.worktree_terminals(identity)?;
        if !terminals
            .iter()
            .any(|terminal| terminal["terminalId"] == id)
        {
            return Err(format!(
                "Terminal {id} is not a running terminal attached to this worktree. Call \
                 list_terminals to get a valid terminalId."
            ));
        }
        let scrollback =
            self.call_supervisor("readTerminalScrollback", json!({ "threadId": id }))?;
        let scrollback = scrollback.as_str().unwrap_or("");
        if scrollback.is_empty() {
            return Ok(json!({
                "terminalId": id,
                "length": 0,
                "note": "This terminal is running but has not produced any output yet.",
            }));
        }
        let skip = scrollback
            .chars()
            .count()
            .saturating_sub(SCROLLBACK_MAX_CHARS);
        let tail: String = scrollback.chars().skip(skip).collect();
        let mut result = json!({
            "terminalId": id,
            "length": tail.chars().count(),
            "text": tail,
        });
        if skip > 0 {
            result["truncated"] = json!(true);
            result["note"] = json!(format!(
                "Showing the last {SCROLLBACK_MAX_CHARS} characters of the scrollback."
            ));
        }
        Ok(result)
    }
}

/// Mirrors `matchesWorkspaceTerminal` for the host's own shells.
pub(super) fn same_checkout(terminal: &Value, location: &Value, worktree_path: &Value) -> bool {
    let left = &terminal["projectLocation"];
    let windows = location["kind"] == "windows";
    let key = |value: &Value| value.as_str().map(|path| worktree_key(path, windows));
    let path = |location: &Value| key(&location[directory_key(location)]);
    let lower = |value: &Value| value.as_str().map(str::to_lowercase);
    left["kind"] == location["kind"]
        && left["remoteServerId"] == location["remoteServerId"]
        && lower(&left["distro"]) == lower(&location["distro"])
        && path(left) == path(location)
        && key(&terminal["worktreePath"]) == key(worktree_path)
}

fn public_config(config: &Value) -> Value {
    let mut config = config.clone();
    if let Some(config) = config.as_object_mut() {
        config.remove("importedFrom");
    }
    config
}

fn thread_view(thread: &Value, project: &Value, snapshots: &HashMap<String, Value>) -> Value {
    let live = snapshots.get(arg(thread, "id")).unwrap_or(&Value::Null);
    let current = |key: &str| {
        if live[key].is_null() {
            thread[key].clone()
        } else {
            live[key].clone()
        }
    };
    let mut view = json!({
        "threadId": thread["id"],
        "title": thread["title"],
        "projectId": thread["projectId"],
        "agentKind": thread["agentKind"],
        "model": thread["config"]["model"],
        "status": current("status"),
        "attention": current("attention"),
        "presentationMode": thread["presentationMode"].as_str().unwrap_or("terminal"),
        "archived": thread["archived"],
        "done": thread["done"],
        "starred": thread["starred"],
        "createdAt": thread["createdAt"],
        "updatedAt": thread["updatedAt"],
    });
    let optional = [
        ("projectName", project["name"].clone()),
        ("effort", thread["config"]["effort"].clone()),
        ("group", thread["groupName"].clone()),
        ("workspaceId", thread["workspaceId"].clone()),
        ("worktreePath", thread["worktreePath"].clone()),
        ("worktreeBranch", thread["worktreeBranch"].clone()),
        ("errorMessage", current("errorMessage")),
        ("activeTurnStartedAt", thread["activeTurnStartedAt"].clone()),
        ("lastTurnStartedAt", thread["lastTurnStartedAt"].clone()),
        ("lastTurnEndedAt", thread["lastTurnEndedAt"].clone()),
    ];
    for (key, value) in optional {
        if !value.is_null() && value != "" {
            view[key] = value;
        }
    }
    view
}

/// The text a transcript item displays. Mirrors `projectConversationItem` in
/// `src/shared/threadConversation.ts`.
fn conversation_item(item: &Value, max_chars: usize) -> Value {
    let assistant = item["type"] == "assistant_message";
    let streamed: String = item["streams"]
        .as_object()
        .into_iter()
        .flat_map(Map::values)
        .filter_map(Value::as_str)
        .collect();
    let payload = &item["payload"];
    let blocks = payload["content"].as_array().map_or(&[][..], Vec::as_slice);
    let block_text = |block: &Value| {
        let name = |key: &str| arg(block, key).to_owned();
        match arg(block, "kind") {
            "text" => name("text"),
            "skill" => match block["pluginName"].as_str() {
                Some(plugin) => format!("@{plugin}"),
                None => name("invocation"),
            },
            "mcp" => format!("@{}", name("name")),
            "thread" => format!("@{}", name("title")),
            "diff_comment" => format!(
                "Review comment on {}:{}{} ({}):\n{}",
                name("path"),
                if block["side"] == "old" { "-" } else { "+" },
                block["lineNumber"],
                if block["staged"] == true {
                    "staged"
                } else {
                    "unstaged"
                },
                arg(block, "body").trim()
            ),
            "file" => format!("@{}", name("path")),
            "image" => format!(
                "[image: {}]",
                block["path"]
                    .as_str()
                    .or(block["name"].as_str())
                    .unwrap_or("attachment")
            ),
            _ => String::new(),
        }
    };
    let text = if assistant {
        // A completed payload replaces the stream only when the provider says so.
        let authoritative = item["state"] == "completed" && payload["displayAuthoritative"] == true;
        let stream = item["streams"]["assistant_text"].as_str();
        let saved: Vec<String> = blocks
            .iter()
            .filter(|block| block["kind"] == "text")
            .map(block_text)
            .filter(|part| !part.is_empty())
            .collect();
        let shown = match stream {
            Some(stream) if !authoritative && !stream.is_empty() => stream.to_owned(),
            _ => saved.join("\n"),
        };
        let attached: String = blocks
            .iter()
            .filter(|block| block["kind"] != "text")
            .map(block_text)
            .collect();
        [shown.trim(), attached.trim()]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    } else if streamed.trim().is_empty() {
        blocks
            .iter()
            .map(block_text)
            .collect::<String>()
            .trim()
            .to_owned()
    } else {
        streamed.trim().to_owned()
    };
    let mut result = json!({
        "itemId": item["id"],
        "role": if item["type"] == "user_message" { "user" } else { "assistant" },
        "type": item["type"],
        "state": item["state"],
    });
    if !text.is_empty() {
        let (kept, cut) = truncate(&text, max_chars);
        if cut {
            result["text"] = json!(format!("{kept}…"));
            result["truncated"] = json!(true);
        } else {
            result["text"] = json!(kept);
        }
    }
    result
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let thread_id = || object(&["threadId"], json!({ "threadId": text() }));
    let read = |name, description, schema| tool(name, "threads", description, true, true, schema);
    let write = |name, description, schema| tool(name, "threads", description, false, true, schema);
    vec![
        read(
            "get_current_thread",
            "Identify the Poracode thread making this MCP call. Returns its threadId, project, presentation mode, status, and worktreePath/branch when it uses a separate worktree; an absent worktreePath means the project's main checkout. Call this before work that depends on 'this thread' or 'this worktree'; do not ask the user to provide an id. Takes no arguments.",
            object(&[], json!({})),
        ),
        read(
            "list_threads",
            "List threads with their live status, project, provider, model and checkout. Filter by projectId, status or currentWorktree:true for the caller's exact checkout, including the project root. Set limit for a page and pass nextOffset as offset with the same filters. count is the total number of matches.",
            object(
                &[],
                json!({
                    "offset": { "type": "integer", "minimum": 0 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": PAGE_MAX },
                    "projectId": text(),
                    "status": text(),
                    "currentWorktree": { "type": "boolean" },
                }),
            ),
        ),
        read(
            "get_thread",
            "Inspect a thread's saved composer config, live runtime config, provider-advertised session options and slash commands, and turn timing.",
            thread_id(),
        ),
        read(
            "read_thread",
            "Read the latest user/assistant messages from a thread's recorded transcript. limit is the maximum number of messages (default 30), before pages backward with nextCursor, and tool/reasoning rows are excluded to keep context bounded. nextCursor points to older conversation messages. Message text defaults to 2000 characters; raise maxChars only when a truncated result needs more detail. Works even when the session is inactive.",
            object(
                &["threadId"],
                json!({
                    "threadId": text(),
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                    "before": { "type": "integer", "minimum": 0 },
                    "maxChars": { "type": "integer", "minimum": 500, "maximum": 10_000 },
                }),
            ),
        ),
        write(
            "send_to_thread",
            "Send a message to a thread. Pass the composer prompt, segments and optional config, or use the legacy message field. Use questionAnswer to relay the user’s structured reply to a form. Set interruptFirst to interrupt an active turn before sending. If the session is inactive, the host resumes it in the same checkout and sends the input.",
            object(
                &["threadId"],
                json!({
                    "threadId": text(),
                    "prompt": { "type": "string", "maxLength": 50_000 },
                    "message": { "type": "string", "minLength": 1, "maxLength": 50_000 },
                    "segments": { "type": "array", "items": { "type": "object" } },
                    "questionAnswer": { "type": "object" },
                    "config": super::thread_launch::minimal_thread_config_schema(),
                    "interruptFirst": { "type": "boolean" },
                }),
            ),
        ),
        read(
            "wait_for_thread",
            "Wait until a thread settles or needs attention (idle, finished, needs_approval, needs_reply, error, or inactive). Returns current statuses. The client may limit the wait window. If timedOut is true, work continues and you can call wait_for_thread again.",
            object(
                &["threadIds"],
                json!({
                    "threadIds": { "type": "array", "minItems": 1, "maxItems": 8, "items": text() },
                    "timeoutSeconds": { "type": "integer", "minimum": 1, "maximum": WAIT_MAX_SECONDS },
                }),
            ),
        ),
        tool(
            "interrupt_thread",
            "threads",
            "Interrupt another thread's current turn. The thread stays open and addressable.",
            false,
            false,
            thread_id(),
        ),
        write(
            "stop_thread",
            "Stop another thread's runtime session (frees resources). The thread row and its transcript remain in the app.",
            thread_id(),
        ),
        write(
            "update_thread",
            "Update thread metadata. Rename, group, ungroup, ungroupAll, file a Home thread into a workspace (null unfiles it), mark done, pin, archive, or acknowledge completion. The host applies the same lifecycle effects as the sidebar.",
            object(
                &["threadId"],
                json!({
                    "threadId": text(),
                    "rename": { "type": "string", "minLength": 1, "maxLength": 200 },
                    "group": { "type": "string", "minLength": 1, "maxLength": 200 },
                    "ungroup": { "type": "boolean" },
                    "ungroupAll": { "type": "boolean" },
                    "workspaceId": { "type": ["string", "null"], "minLength": 1 },
                    "done": { "type": "boolean" },
                    "starred": { "type": "boolean" },
                    "archived": { "type": "boolean" },
                    "acknowledge": { "type": "boolean" },
                }),
            ),
        ),
        tool(
            "list_terminals",
            "terminals",
            "List live integrated Terminal-panel panes attached to the calling agent's exact project and worktree. This resolves caller scope automatically and returns panes oldest to newest. Each entry has a terminalId accepted by read_terminal and outputLength, the number of characters emitted by that live shell. These are user workspace shells, not agent TUI sessions, chat transcripts, or thread ids. Takes no arguments.",
            true,
            true,
            object(&[], json!({})),
        ),
        tool(
            "read_terminal",
            "terminals",
            "Read raw user-visible scrollback from one live integrated Terminal-panel pane in the calling agent's exact project and worktree. terminalId must come from list_terminals; never pass an agent threadId or use this for agent TUI/chat output. An empty result means the pane is running but has not emitted output. Returns at most the trailing 50000 characters and flags truncation. Output may contain ANSI control sequences or repainting terminal UI, so extract the relevant evidence instead of repeating the full transcript.",
            true,
            true,
            object(&["terminalId"], json!({ "terminalId": text() })),
        ),
        write(
            "link_thread_pr",
            "Link a pull request to a thread so it appears in the thread's sidebar badge and Changes panel. Defaults to the caller's thread when threadId is omitted. Manual links clear any previous unlink tombstone.",
            object(
                &["projectId", "repository", "prNumber", "url"],
                json!({
                    "threadId": text(),
                    "projectId": text(),
                    "repository": text(),
                    "prNumber": { "type": "integer", "minimum": 1 },
                    "url": text(),
                    "title": { "type": "string" },
                    "headBranch": text(),
                    "baseBranch": text(),
                    "state": { "type": "string", "enum": ["open", "draft", "merged", "closed"] },
                    "isDraft": { "type": "boolean" },
                    "isInMergeQueue": { "type": "boolean" },
                    "source": { "type": "string", "enum": ["manual", "created", "agent", "branch", "stack"] },
                }),
            ),
        ),
        write(
            "unlink_thread_pr",
            "Unlink a pull request from a thread and record a dismiss tombstone so automatic branch/stack discovery does not re-add it. Defaults to the caller's thread when threadId is omitted.",
            object(
                &["projectId", "repository", "prNumber"],
                json!({
                    "threadId": text(),
                    "projectId": text(),
                    "repository": text(),
                    "prNumber": { "type": "integer", "minimum": 1 },
                }),
            ),
        ),
    ]
}

impl AppControlsMcpServer {
    fn link_thread_pr(&self, args: &Value, identity: &McpThreadIdentity) -> Result<Value, String> {
        let thread_id = args["threadId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or(identity.thread_id.as_deref())
            .ok_or_else(|| "threadId is required.".to_owned())?;
        let now = now_iso_utc();
        let source = args["source"].as_str().unwrap_or("manual");
        let mut link = json!({
            "projectId": arg(args, "projectId"),
            "repository": arg(args, "repository"),
            "number": args["prNumber"],
            "url": arg(args, "url"),
            "source": source,
            "linkedAt": now,
            "updatedAt": now,
        });
        for key in [
            "title",
            "headBranch",
            "baseBranch",
            "state",
            "isDraft",
            "isInMergeQueue",
        ] {
            if let Some(v) = args.get(key).filter(|v| !v.is_null()) {
                link[key] = v.clone();
            }
        }
        let result = self
            .db
            .execute_op(
                "link_thread_pull_request",
                &json!({
                    "threadId": thread_id,
                    "link": link,
                    "force": matches!(source, "manual" | "created"),
                }),
            )
            .map_err(|e| e.message)?;
        self.events.publish(json!({
            "type": "remote-threads-changed",
            "threadIds": [thread_id],
        }));
        Ok(result)
    }

    fn unlink_thread_pr(
        &self,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let thread_id = args["threadId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or(identity.thread_id.as_deref())
            .ok_or_else(|| "threadId is required.".to_owned())?;
        let result = self
            .db
            .execute_op(
                "unlink_thread_pull_request",
                &json!({
                    "threadId": thread_id,
                    "projectId": arg(args, "projectId"),
                    "repository": arg(args, "repository"),
                    "prNumber": args["prNumber"],
                }),
            )
            .map_err(|e| e.message)?;
        self.events.publish(json!({
            "type": "remote-threads-changed",
            "threadIds": [thread_id],
        }));
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
