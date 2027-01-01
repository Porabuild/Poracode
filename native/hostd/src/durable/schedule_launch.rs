//! Puts a scheduled run on a real GUI thread: a new one, or the heartbeat target.

use crate::native_supervisor::sessions::apply_reopen_worktree_location;
use crate::supervisor_bridge::SupervisorBridgeError;

use super::schedule_input::ExecutionMode;
use super::schedule_permissions::unrestricted_permissions;
use super::*;

/// The supervisor's refusal when a thread has no session, before any effect.
const NO_SESSION: &str = "Unknown thread session: ";

/// Why a recorded run could not start.
pub(super) struct LaunchError {
    pub(super) stop_reason: &'static str,
    pub(super) message: String,
    /// The supervisor gave no answer, so the agent may be running anyway.
    pub(super) unanswered: bool,
}

impl LaunchError {
    pub(super) fn configuration(message: impl Into<String>) -> Self {
        Self {
            stop_reason: "configuration-error",
            message: message.into(),
            unanswered: false,
        }
    }

    pub(super) fn launch(message: impl Into<String>) -> Self {
        Self {
            stop_reason: "launch-error",
            message: message.into(),
            unanswered: false,
        }
    }

    fn supervisor(error: SupervisorBridgeError) -> Self {
        Self {
            unanswered: !matches!(error, SupervisorBridgeError::Reply(_)),
            ..Self::launch(error.to_string())
        }
    }
}

impl DurableServices {
    pub(super) fn launch_schedule_run(
        &self,
        task: &Value,
        run: &ActiveScheduleRun,
    ) -> Result<(), LaunchError> {
        let project = self
            .schedule_project(task)
            .map_err(LaunchError::configuration)?;
        let thread_id = run.thread_id.as_str();
        match &run.automation.mode {
            ExecutionMode::NewThread => self.start_schedule_thread(task, &project, run),
            ExecutionMode::Heartbeat { .. } => {
                self.send_heartbeat(task, &project, &run.run_id, thread_id)
            }
        }
    }

    /// The task's project, or Home for a task without one.
    fn schedule_project(&self, task: &Value) -> Result<Value, String> {
        let Some(id) = task["projectId"].as_str().filter(|id| !id.is_empty()) else {
            return self.db.ensure_home_project(&self.events);
        };
        let project = self
            .db
            .execute_op("read_project", &json!({ "id": id }))
            .map_err(|e| e.message)?;
        if project.is_null() {
            return Err("Project no longer exists.".to_owned());
        }
        Ok(project)
    }

    /// Shells and agents use the same repository selection and rollback rules.
    /// Once started, keep the linked checkouts with any work the run produced.
    fn start_schedule_thread(
        &self,
        task: &Value,
        project: &Value,
        run: &ActiveScheduleRun,
    ) -> Result<(), LaunchError> {
        let thread_id = run.thread_id.as_str();
        let launch = |link: &Value| match &run.shell_exit {
            Some(exit) => self.start_schedule_shell(task, project, thread_id, exit, link),
            None => self.start_unattended_thread(task, project, thread_id, link),
        };
        let id = project["id"].as_str().unwrap_or_default();
        let stored = task.get("repositories").filter(|chosen| !chosen.is_null());
        let native = self.native_supervisor.as_deref();
        let folder = native
            .map(|native| native.make_scheduled_folder(id, stored, thread_id))
            .transpose()
            .map_err(|error| LaunchError::configuration(error.message))?
            .flatten();
        let (Some(native), Some(folder)) = (native, folder) else {
            if stored.is_some() {
                return Err(LaunchError::configuration(
                    "Cannot prepare the selected repositories.",
                ));
            }
            return launch(&json!({}));
        };
        if !self.is_live_schedule_run(&run.run_id) {
            return Err(LaunchError::launch(native.remove_thread_folder_of(
                &folder,
                "The run stopped while preparing repositories.".to_owned(),
            )));
        }
        let link = json!({ "worktreePath": folder.path, "worktreeBranch": folder.branch });
        launch(&link).map_err(|mut error| {
            // The agent may be running there, so nothing is removed.
            error.message = if error.unanswered {
                format!(
                    "{} The run's folder {} was kept.",
                    error.message, folder.path
                )
            } else {
                native.remove_thread_folder_of(&folder, error.message)
            };
            error
        })?;
        if let Err(error) = native.start_repository_setups(project, &folder.path) {
            eprintln!("poracode-hostd: a setup script of a scheduled run did not start: {error}");
        }
        Ok(())
    }

    /// Creates a native chat thread and starts its agent with `task`'s prompt,
    /// agent and config; removes the thread if the start fails. `link` adds
    /// thread fields such as the worktree the agent runs in.
    pub(super) fn start_unattended_thread(
        &self,
        task: &Value,
        project: &Value,
        thread_id: &str,
        link: &Value,
    ) -> Result<(), LaunchError> {
        let location = &thread_location(project, link);
        let config = self
            .unattended_config(task, location)
            .map_err(LaunchError::launch)?;
        let now = now_ms();
        let now_iso = format_iso_ms(now);
        let mut thread = json!({
            "id": thread_id,
            "projectId": project["id"],
            "title": task["name"],
            "agentKind": task["agentKind"],
            "config": config,
            "status": "launching",
            "attention": "none",
            "canResumeWithConfig": false,
            "archived": false,
            "done": false,
            "starred": false,
            "presentationMode": "gui",
            "threadStatusSource": "server",
            "createdAt": now_iso,
            "updatedAt": now_iso,
            "activeTurnStartedAt": now_iso,
        });
        for (key, value) in link.as_object().into_iter().flatten() {
            thread[key] = value.clone();
        }
        self.db
            .upsert_thread(&thread, -i64::try_from(now).unwrap_or(0), &self.events)
            .map_err(LaunchError::launch)?;
        self.events.publish(json!({
            "type": "remote-threads-changed",
            "threadIds": [thread_id],
        }));
        let started = self.supervisor_request(
            "startThread",
            start_payload(task, project, location, thread_id, &config, &task["prompt"]),
        );
        if let Err(error) = started {
            self.discard_schedule_thread(thread_id);
            return Err(LaunchError::supervisor(error));
        }
        Ok(())
    }

    /// Remove the thread of a run that never started.
    fn discard_schedule_thread(&self, thread_id: &str) {
        // A session may have opened before the prompt was refused.
        if let Err(error) = self.supervisor_request("closeThread", json!({ "threadId": thread_id }))
        {
            eprintln!("poracode-hostd: could not close unstarted scheduled thread: {error}");
        }
        match self.db.delete_thread(thread_id, &self.events) {
            Ok(_) => {
                self.events.publish(json!({
                    "type": "remote-threads-changed",
                    "threadIds": [thread_id],
                    "deleted": true,
                }));
            }
            Err(error) => {
                eprintln!("poracode-hostd: could not delete unstarted scheduled thread: {error}");
            }
        }
    }

    /// Send the prompt into the heartbeat target, resuming its session if needed.
    fn send_heartbeat(
        &self,
        task: &Value,
        project: &Value,
        run_id: &str,
        thread_id: &str,
    ) -> Result<(), LaunchError> {
        let target = self.heartbeat_target(task, project, thread_id)?;
        let location = thread_location(project, &target);
        let config = self
            .unattended_config(task, &location)
            .map_err(LaunchError::launch)?;
        let input = json!({ "threadId": thread_id, "prompt": task["prompt"], "config": config });
        match self.supervisor_request("sendThreadInput", input.clone()) {
            Ok(_) => return Ok(()),
            Err(SupervisorBridgeError::Reply(message)) if message.starts_with(NO_SESSION) => {}
            Err(error) => return Err(LaunchError::supervisor(error)),
        }

        let target = self.heartbeat_target(task, project, thread_id)?;
        if !target["sessionRef"].is_object() {
            return Err(LaunchError::launch(
                "The heartbeat conversation cannot be resumed.",
            ));
        }
        let mut resume = start_payload(task, project, &location, thread_id, &config, &json!(""));
        resume["sessionRef"] = target["sessionRef"].clone();
        self.set_schedule_run_resuming(run_id, true);
        self.supervisor_request("startThread", resume)
            .map_err(LaunchError::supervisor)?;
        // The target may have changed, or the run been cancelled, while resuming.
        if thread_location(project, &self.heartbeat_target(task, project, thread_id)?) != location {
            return Err(LaunchError::configuration(
                "The schedule changed while it was starting.",
            ));
        }
        if !self.is_live_schedule_run(run_id) {
            return Ok(());
        }
        self.set_schedule_run_resuming(run_id, false);
        self.supervisor_request("sendThreadInput", input)
            .map_err(LaunchError::supervisor)?;
        Ok(())
    }

    fn set_schedule_run_resuming(&self, run_id: &str, resuming: bool) {
        let mut state = lock_unpoisoned(&self.schedule_state);
        if let Some(run) = state
            .in_flight
            .values_mut()
            .find(|run| run.run_id == run_id)
        {
            run.resuming = resuming;
        }
    }

    /// The heartbeat conversation, if a run may use it now.
    fn heartbeat_target(
        &self,
        task: &Value,
        project: &Value,
        thread_id: &str,
    ) -> Result<Value, LaunchError> {
        let thread = self
            .db
            .execute_op("read_thread", &json!({ "id": thread_id }))
            .map_err(|e| LaunchError::configuration(e.message))?;
        let problem = if thread.is_null() {
            "The heartbeat conversation no longer exists."
        } else if thread["archived"] == true {
            "The heartbeat conversation is archived."
        } else if thread["presentationMode"] != "gui" {
            "Heartbeat automations require a native chat conversation."
        } else if thread["projectId"] != project["id"] {
            "The heartbeat conversation belongs to a different project."
        } else if thread["agentKind"] != task["agentKind"] {
            "The heartbeat conversation uses a different agent."
        } else if matches!(
            thread["status"].as_str(),
            Some("launching" | "working" | "needs_approval" | "needs_reply")
        ) {
            "The heartbeat conversation is currently busy."
        } else {
            return Ok(thread);
        };
        Err(LaunchError::configuration(problem))
    }

    /// The task's config with the agent's most permissive posture, as nobody
    /// is there to answer approval prompts.
    fn unattended_config(&self, task: &Value, location: &Value) -> Result<Value, String> {
        let distros: Vec<_> = location["distro"].as_str().into_iter().collect();
        // A failed lookup keeps the provider defaults rather than failing the run.
        let statuses = self
            .supervisor_request("getAgentStatuses", json!({ "wslDistros": distros }))
            .unwrap_or(Value::Null);
        let mut config = task["config"].as_object().cloned().unwrap_or_default();
        let permissions = unrestricted_permissions(
            &statuses,
            task["agentKind"].as_str().unwrap_or_default(),
            location,
            config.get("runtimeVariant").and_then(Value::as_str),
        )?;
        config.extend(permissions);
        Ok(Value::Object(config))
    }

    pub(super) fn supervisor_request(
        &self,
        method: &str,
        payload: Value,
    ) -> Result<Value, SupervisorBridgeError> {
        crate::native_supervisor::dispatch_native_or_bridge(
            self.native_supervisor.as_deref(),
            self.supervisor_bridge.as_deref(),
            method,
            payload,
        )
    }

    fn is_live_schedule_run(&self, run_id: &str) -> bool {
        lock_unpoisoned(&self.schedule_state)
            .in_flight
            .values()
            .any(|run| run.run_id == run_id)
    }
}

/// Where a thread of `project` runs: its worktree, or the project itself.
pub(super) fn thread_location(project: &Value, thread: &Value) -> Value {
    match thread["worktreePath"]
        .as_str()
        .filter(|path| !path.is_empty())
    {
        Some(path) => apply_reopen_worktree_location(&project["location"], path),
        None => project["location"].clone(),
    }
}

fn start_payload(
    task: &Value,
    project: &Value,
    location: &Value,
    thread_id: &str,
    config: &Value,
    prompt: &Value,
) -> Value {
    json!({
        "threadId": thread_id,
        "projectId": project["id"],
        "projectLocation": location,
        "agentKind": task["agentKind"],
        "config": config,
        "prompt": prompt,
        "presentationMode": "gui",
        "initialSize": { "cols": 120, "rows": 30 },
    })
}

#[cfg(test)]
pub(super) mod tests;
