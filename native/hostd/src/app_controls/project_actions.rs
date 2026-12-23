//! `project_action`: a project's saved scripts, run in shells the host owns.
//!
//! The host keeps the runs, so an MCP connection or a window can come and go.
//! Each run is one shell that ends with the action's own exit status. Nothing
//! watches it in the background: a run's state is read from its shell when
//! somebody asks.

use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use serde_json::{Value, json};

use super::host::{AppReceipt, arg, object, text};
use super::*;
use crate::native_supervisor::NativeSupervisor;
use crate::native_supervisor::terminal::{
    ProjectScript, ShellExit, WORKSPACE_TERMINAL_READ_LIMIT, script_lines,
};

const ROUTE: &str = "app-controls:project-action";
/// Finished runs kept for later `status` calls, oldest dropped first.
const MAX_FINISHED_RUNS: usize = 64;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Starting,
    Running,
    Stopping,
    Exited,
    Stopped,
    Failed,
    /// The host no longer has the shell and never saw it exit.
    Lost,
}

impl Status {
    fn is_active(self) -> bool {
        matches!(self, Self::Starting | Self::Running | Self::Stopping)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunView {
    terminal_id: String,
    project_id: String,
    worktree_path: Option<String>,
    action_id: String,
    name: String,
    status: Status,
    exit_code: Option<i32>,
}

struct Run {
    view: RunView,
    /// The shell's checkout, as terminal control commands name it.
    scope: Value,
    exit: ShellExit,
    /// Held while the shell starts, so a stop waits for something to close.
    launch: Arc<Mutex<()>>,
}

/// The runs this host started since it came up, oldest first.
#[derive(Default)]
pub(super) struct ProjectActionRuns(Mutex<Vec<Run>>);

impl ProjectActionRuns {
    fn lock(&self) -> MutexGuard<'_, Vec<Run>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The runs with their state brought up to date from their shells.
    fn current(&self, native: &NativeSupervisor) -> MutexGuard<'_, Vec<Run>> {
        let mut runs = self.lock();
        for run in runs.iter_mut() {
            if !matches!(run.view.status, Status::Running | Status::Stopping) {
                continue;
            }
            // Asked first: the status is written before the shell is dropped.
            let tracked = native.terminal().tracks_shell(&run.view.terminal_id);
            if let Some(code) = run.exit.get() {
                run.view.status = if run.view.status == Status::Stopping {
                    Status::Stopped
                } else {
                    Status::Exited
                };
                run.view.exit_code = *code;
            } else if !tracked {
                run.view.status = Status::Lost;
            }
        }
        let finished = runs
            .iter()
            .filter(|run| !run.view.status.is_active())
            .count();
        let mut excess = finished.saturating_sub(MAX_FINISHED_RUNS);
        runs.retain(|run| {
            let drop = excess > 0 && !run.view.status.is_active();
            excess -= usize::from(drop);
            !drop
        });
        runs
    }

    fn update(&self, terminal_id: &str, change: impl FnOnce(&mut RunView)) {
        if let Some(run) = self
            .lock()
            .iter_mut()
            .find(|run| run.view.terminal_id == terminal_id)
        {
            change(&mut run.view);
        }
    }
}

/// Whether a failed `run` had any effect, which decides what a retry may do.
enum RunFailure {
    Refused(String),
    /// A shell start was attempted.
    Attempted(String),
}

impl From<String> for RunFailure {
    fn from(message: String) -> Self {
        Self::Refused(message)
    }
}

impl AppControlsMcpServer {
    pub(super) fn project_action_tool(
        &self,
        name: &str,
        args: &Value,
    ) -> Option<Result<Value, String>> {
        (name == "project_action").then(|| self.project_action(args))
    }

    fn project_action(&self, args: &Value) -> Result<Value, String> {
        let native = self
            .native_supervisor
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or("This host cannot run project actions.")?;
        match arg(args, "action") {
            "list" => self.list_project_actions(&native, args),
            "run" => self.run_project_action_once(&native, args),
            "stop" => self.stop_project_action(&native, arg(args, "terminalId")),
            action => {
                let terminal_id = arg(args, "terminalId");
                let view = self.project_action_run(&native, terminal_id)?;
                if action == "status" {
                    return Ok(json!(view));
                }
                self.read_project_action(view)
            }
        }
    }

    fn project_action_run(
        &self,
        native: &NativeSupervisor,
        terminal_id: &str,
    ) -> Result<RunView, String> {
        self.project_actions
            .current(native)
            .iter()
            .find(|run| run.view.terminal_id == terminal_id)
            .map(|run| run.view.clone())
            .ok_or_else(|| "Project action run not found on this host.".to_owned())
    }

    fn action_checkout(&self, args: &Value) -> Result<(Value, Option<String>), String> {
        let project = self.require_project(arg(args, "projectId"))?;
        let path = match args["worktreePath"].as_str() {
            Some(path) => {
                let tree = self.registered_worktree(&project["location"], path)?;
                Some(arg(&tree, "path").to_owned())
            }
            None => None,
        };
        Ok((project, path))
    }

    fn list_project_actions(
        &self,
        native: &NativeSupervisor,
        args: &Value,
    ) -> Result<Value, String> {
        let (project, path) = self.action_checkout(args)?;
        let actions: Vec<Value> = saved_actions(&project)
            .map(|action| json!({ "id": action["id"], "name": action["name"] }))
            .collect();
        let runs: Vec<RunView> = self
            .project_actions
            .current(native)
            .iter()
            .filter(|run| {
                project["id"] == run.view.project_id.as_str() && run.view.worktree_path == path
            })
            .map(|run| run.view.clone())
            .collect();
        Ok(json!({
            "projectId": project["id"],
            "worktreePath": path,
            "actions": actions,
            "runs": runs,
        }))
    }

    /// Starts at most one run per `operationKey`: a retry gets the first answer.
    fn run_project_action_once(
        &self,
        native: &NativeSupervisor,
        args: &Value,
    ) -> Result<Value, String> {
        let command = format!("{ROUTE}:{}", arg(args, "operationKey"));
        let request = json!({
            "projectId": args["projectId"],
            "worktreePath": args["worktreePath"],
            "actionId": args["actionId"],
        });
        let receipt = match self.claim_app_command(&command, ROUTE, &request)? {
            AppReceipt::Run(receipt) => receipt,
            AppReceipt::Replayed(answer) => return Ok(answer),
        };
        match self.start_project_action(native, args) {
            Ok(view) => {
                let answer = json!(view);
                receipt.complete(&answer);
                Ok(answer)
            }
            Err(RunFailure::Refused(message)) => {
                receipt.reset();
                Err(message)
            }
            Err(RunFailure::Attempted(message)) => {
                receipt.uncertain();
                Err(message)
            }
        }
    }

    fn start_project_action(
        &self,
        native: &NativeSupervisor,
        args: &Value,
    ) -> Result<RunView, RunFailure> {
        let (before, path) = self.action_checkout(args)?;
        // Listing worktrees takes a while; the project may have moved meanwhile.
        let project = self.require_project(arg(args, "projectId"))?;
        if project["location"] != before["location"] {
            return Err(RunFailure::Refused(
                "Project location changed. Refresh the project before running the action."
                    .to_owned(),
            ));
        }
        let action = saved_actions(&project)
            .find(|action| action["id"] == args["actionId"])
            .ok_or_else(|| "Project action not found.".to_owned())?;
        let script = arg(action, "command");
        if script_lines(script).is_empty() {
            return Err(RunFailure::Refused(
                "The project action has no executable commands.".to_owned(),
            ));
        }
        let location = crate::worktree_location::thread_location(
            &project["location"],
            &json!({ "worktreePath": path }),
        );
        let mut scope = json!({ "projectLocation": location });
        if let Some(path) = &path {
            scope["worktreePath"] = json!(path);
        }
        let view = RunView {
            terminal_id: format!("shell:{}", uuid::Uuid::new_v4()),
            project_id: arg(args, "projectId").to_owned(),
            worktree_path: path,
            action_id: arg(args, "actionId").to_owned(),
            name: arg(action, "name").to_owned(),
            status: Status::Starting,
            exit_code: None,
        };
        let terminal_id = view.terminal_id.clone();
        let exit = ShellExit::default();
        let launch = Arc::new(Mutex::new(()));
        let launching = launch
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        {
            let mut runs = self.project_actions.current(native);
            if let Some(active) = runs.iter().find(|run| {
                run.view.status.is_active()
                    && run.view.project_id == view.project_id
                    && run.view.worktree_path == view.worktree_path
                    && run.view.action_id == view.action_id
            }) {
                return Ok(active.view.clone());
            }
            runs.push(Run {
                view: view.clone(),
                scope: scope.clone(),
                exit: Arc::clone(&exit),
                launch: Arc::clone(&launch),
            });
        }
        let mut request = scope;
        request["shellId"] = json!(terminal_id);
        if request["projectLocation"]["kind"] == "windows" {
            request["windowsShellRuntime"] = json!("powershell");
        }
        let started = native
            .terminal()
            .start_shell(&request, Some(ProjectScript::Action(script, &exit)));
        self.project_actions.update(&terminal_id, |view| {
            view.status = if started.is_ok() {
                Status::Running
            } else {
                Status::Failed
            };
        });
        drop(launching);
        started.map_err(RunFailure::Attempted)?;
        Ok(self.project_action_run(native, &terminal_id)?)
    }

    fn stop_project_action(
        &self,
        native: &NativeSupervisor,
        terminal_id: &str,
    ) -> Result<Value, String> {
        let launch = self
            .project_actions
            .lock()
            .iter()
            .find(|run| run.view.terminal_id == terminal_id)
            .map(|run| Arc::clone(&run.launch))
            .ok_or("Project action run not found on this host.")?;
        drop(
            launch
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        let scope = {
            let mut runs = self.project_actions.current(native);
            let run = runs
                .iter_mut()
                .find(|run| run.view.terminal_id == terminal_id)
                .ok_or("Project action run not found on this host.")?;
            if !run.view.status.is_active() {
                return Ok(json!(run.view));
            }
            run.view.status = Status::Stopping;
            run.scope.clone()
        };
        let mut request = scope;
        request["version"] = json!(1);
        request["terminalId"] = json!(terminal_id);
        request["command"] = json!({ "action": "close" });
        match self.call_supervisor("controlWorkspaceTerminal", request) {
            Ok(closed) if closed["confirmed"] == true => {
                self.project_actions.update(terminal_id, |view| {
                    view.status = Status::Stopped;
                    view.exit_code = None;
                });
            }
            Ok(_) => {}
            // The shell ended on its own while this stop was on its way.
            Err(error) => {
                if self
                    .project_action_run(native, terminal_id)?
                    .status
                    .is_active()
                {
                    return Err(error);
                }
            }
        }
        Ok(json!(self.project_action_run(native, terminal_id)?))
    }

    fn read_project_action(&self, view: RunView) -> Result<Value, String> {
        let snapshot = self.call_supervisor(
            "readTerminalSnapshot",
            json!({ "threadId": view.terminal_id }),
        )?;
        let data = utf16_tail(
            snapshot["data"].as_str().unwrap_or_default(),
            WORKSPACE_TERMINAL_READ_LIMIT,
        );
        let written = snapshot["toCursor"].as_u64().unwrap_or(0);
        let returned = data.encode_utf16().count() as u64;
        let mut result = json!(view);
        result["data"] = json!(data);
        result["outputAvailable"] = json!(!snapshot.is_null());
        result["truncated"] = json!(!snapshot.is_null() && written > returned);
        Ok(result)
    }
}

fn saved_actions(project: &Value) -> impl Iterator<Item = &Value> {
    project["scripts"]["actions"]
        .as_array()
        .into_iter()
        .flatten()
}

/// The last `max` UTF-16 units of `text`, never starting inside a character.
fn utf16_tail(text: &str, max: usize) -> &str {
    let mut units = 0;
    let start = text
        .char_indices()
        .rev()
        .take_while(|(_, character)| {
            units += character.len_utf16();
            units <= max
        })
        .last()
        .map_or(text.len(), |(index, _)| index);
    &text[start..]
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let checkout = |action: &str, required: &[&str], mut properties: Value| {
        properties["action"] = json!({ "type": "string", "const": action });
        properties["projectId"] = text();
        properties["worktreePath"] = json!({ "type": ["string", "null"], "minLength": 1 });
        let mut required = required.to_vec();
        required.extend(["action", "projectId"]);
        object(&required, properties)
    };
    let existing = |action: &str| {
        object(
            &["action", "terminalId"],
            json!({
                "action": { "type": "string", "const": action },
                "terminalId": text(),
            }),
        )
    };
    vec![tool(
        "project_action",
        "terminals",
        "List saved project actions and recent runs, or run a named action in the project root or an explicit registered worktree. Use projectId and the actionId returned by list. Use a fresh operationKey for each intended invocation and reuse the same key after a lost reply. An action already active in the checkout returns its existing run. Use its terminalId with status, read, or stop. Exit code zero means success. Run and stop act on the user's workspace and require authorization.",
        false,
        false,
        json!({ "type": "object", "oneOf": [
            checkout("list", &[], json!({})),
            checkout("run", &["actionId", "operationKey"], json!({
                "actionId": text(),
                "operationKey": { "type": "string", "minLength": 8, "maxLength": 128 },
            })),
            existing("status"),
            existing("read"),
            existing("stop"),
        ]}),
    )]
}

#[cfg(test)]
mod tests;
