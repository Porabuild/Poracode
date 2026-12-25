//! `/compact` and `/goal`, which Muse runs as session commands and would
//! otherwise read as ordinary prompts, and the session handle that says so to
//! the host.

use poracode_supervisor::muse_client::MuseRpcError;

use super::muse::{MuseView, map_muse_event, muse_turn_state, report_failed_turn};
use super::*;

/// The turn and prompt the user typed, before the host put anything before it.
pub(super) type MusePrompt = Arc<Mutex<Option<(String, String)>>>;

/// A Muse session over its relaunching process.
pub(super) struct MuseSession {
    pub(super) process: relaunch::Relaunching,
    pub(super) typed: MusePrompt,
}

impl ProviderSessionHandle for MuseSession {
    fn accepts_turn_context(&self, turn_id: &str, prompt: &str) -> bool {
        // The first question about a turn has what the user typed. A later one
        // already carries what the host added.
        let mut typed = lock_unpoisoned(&self.typed);
        if typed.as_ref().is_none_or(|(id, _)| id != turn_id) {
            *typed = Some((turn_id.to_owned(), prompt.to_owned()));
        }
        muse_command(prompt).is_none()
    }

    fn provider_id(&self) -> &str {
        self.process.provider_id()
    }

    fn thread_id(&self) -> &str {
        self.process.thread_id()
    }

    fn session_id(&self) -> Option<String> {
        self.process.session_id()
    }

    fn lane(&self) -> RuntimeLane {
        self.process.lane()
    }

    fn send_prompt(&self, turn_id: &str, prompt: &str) -> Result<(), String> {
        self.process.send_prompt(turn_id, prompt)
    }

    fn start_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.process.start_turn(turn_id, prompt, config)
    }

    fn start_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        self.process
            .start_segmented_turn(turn_id, prompt, config, segments)
    }

    fn needs_relaunch(&self, config: &Value) -> bool {
        self.process.needs_relaunch(config)
    }

    fn supports_native_steer(&self) -> bool {
        self.process.supports_native_steer()
    }

    fn steer_keeps_message(&self) -> bool {
        self.process.steer_keeps_message()
    }

    fn steer_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
    ) -> Result<(), String> {
        self.process.steer_turn(turn_id, prompt, config)
    }

    fn steer_segmented_turn(
        &self,
        turn_id: &str,
        prompt: &str,
        config: Option<&Value>,
        segments: Option<&Value>,
    ) -> Result<(), String> {
        self.process
            .steer_segmented_turn(turn_id, prompt, config, segments)
    }

    fn cancel(&self) -> Result<(), String> {
        self.process.cancel()
    }

    fn interrupt(&self, turn_id: Option<&str>) -> Result<(), String> {
        self.process.interrupt(turn_id)
    }

    fn respond_server_request(&self, request_id: &str, response: Value) -> Result<(), String> {
        self.process.respond_server_request(request_id, response)
    }

    fn create_revert_anchor(&self, num_turns: u64) -> Result<Option<Value>, String> {
        self.process.create_revert_anchor(num_turns)
    }

    fn restore_revert_anchor(&self, anchor: &Value) -> Result<(), String> {
        self.process.restore_revert_anchor(anchor)
    }

    fn rollback(&self, num_turns: u64) -> Result<(), String> {
        self.process.rollback(num_turns)
    }

    fn session_actions(&self) -> Vec<Value> {
        self.process.session_actions()
    }

    fn control_goal(&self, action: &str, objective: Option<&str>) -> Option<Result<(), String>> {
        self.process.control_goal(action, objective)
    }

    fn invoke_session_action(&self, action_id: &str, payload: &Value) -> Result<Value, String> {
        self.process.invoke_session_action(action_id, payload)
    }

    fn close(&self) -> Result<(), String> {
        self.process.close()
    }
}

/// How long `/compact` waits for Muse to report the compaction.
const COMPACT_TIMEOUT: Duration = Duration::from_secs(30);
/// How often that wait checks for Stop.
const COMPACT_POLL: Duration = Duration::from_millis(200);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) type MusePipeClient = MuseClient<ExecdPipeReader, ExecdPipeWriter>;

#[derive(Debug, PartialEq)]
pub(super) enum MuseCommand<'a> {
    Compact,
    Goal {
        method: &'static str,
        objective: Option<&'a str>,
    },
    ViewGoal,
    EditGoalUsage,
}

pub(super) fn muse_command(prompt: &str) -> Option<MuseCommand<'_>> {
    let prompt = prompt.trim();
    if prompt.eq_ignore_ascii_case("/compact") {
        return Some(MuseCommand::Compact);
    }
    let rest = prompt
        .get(..5)
        .filter(|head| head.eq_ignore_ascii_case("/goal"))
        .map(|_| &prompt[5..])?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = rest.trim();
    let goal = |method, objective| Some(MuseCommand::Goal { method, objective });
    let is = |verb: &str| rest.eq_ignore_ascii_case(verb);
    if rest.is_empty() {
        return Some(MuseCommand::ViewGoal);
    }
    if ["clear", "reset", "off", "none"].into_iter().any(is) {
        return goal("goal/clear", None);
    }
    if is("pause") {
        return goal("goal/pause", None);
    }
    if is("resume") {
        return goal("goal/resume", None);
    }
    let (verb, objective) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    if verb.eq_ignore_ascii_case("edit") {
        return match objective.trim() {
            "" => Some(MuseCommand::EditGoalUsage),
            objective => goal("goal/edit", Some(objective)),
        };
    }
    goal("goal/set", Some(rest))
}

pub(super) struct MuseCommandContext<'a> {
    pub(super) client: &'a mut MusePipeClient,
    pub(super) session_id: &'a str,
    pub(super) mapper: &'a mut CanonicalTurnMapper,
    pub(super) sink: &'a dyn ProviderEventSink,
    pub(super) view: &'a mut MuseView,
    pub(super) cancel: &'a AtomicBool,
    pub(super) muse_turn: &'a Mutex<Option<String>>,
}

impl MuseCommandContext<'_> {
    /// Runs one command inside the host turn already open for it and returns
    /// how that turn ended. An error means the session is unusable.
    pub(super) fn run(
        &mut self,
        command: MuseCommand<'_>,
    ) -> Result<&'static str, MuseClientError> {
        match command {
            MuseCommand::Compact => self.compact(),
            MuseCommand::Goal { method, objective } => self.goal(method, objective),
            MuseCommand::ViewGoal => {
                if self.mapper.goal.is_none() {
                    self.warn("No active goal in this session.");
                }
                Ok("completed")
            }
            MuseCommand::EditGoalUsage => {
                self.warn("Usage: /goal edit <objective>");
                Ok("completed")
            }
        }
    }

    fn call(&mut self, method: &str, mut params: Value) -> Result<Value, MuseClientError> {
        params["commandId"] = json!(poracode_supervisor::muse_client::mint_command_id());
        params["sessionId"] = json!(self.session_id);
        self.client.reader_mut().deadline = Some(Instant::now() + COMMAND_TIMEOUT);
        let result = self.client.session_command(method, params);
        self.client.reader_mut().deadline = None;
        result
    }

    fn compact(&mut self) -> Result<&'static str, MuseClientError> {
        let result = match self.call("session/compact", json!({})) {
            Ok(result) => result,
            Err(MuseClientError::Rpc(error)) => {
                let error = MuseClientError::Rpc(error).to_string();
                self.mapper.emit_error(self.sink, &error);
                return Ok("failed");
            }
            Err(error) => return Err(error),
        };
        if result["status"] == "noop" {
            let reason = result["reason"]
                .as_str()
                .filter(|reason| !reason.is_empty());
            self.warn(
                reason
                    .unwrap_or("Nothing to compact yet \u{2014} the conversation is still small."),
            );
            return Ok("completed");
        }
        // The compaction arrives as an item after the acknowledgement; keep the
        // turn open so its row lands inside it.
        let deadline = Instant::now() + COMPACT_TIMEOUT;
        while Instant::now() < deadline {
            // Muse knows no turn to interrupt here, so Stop ends the wait.
            if self.cancel.load(Ordering::Acquire) {
                return Ok("cancelled");
            }
            self.client.reader_mut().deadline = Some(deadline.min(Instant::now() + COMPACT_POLL));
            let event = self.client.next_event();
            self.client.reader_mut().deadline = None;
            match event {
                Ok(Some(event)) => {
                    let settled = compaction_settled(&event);
                    map_muse_event(&event, self.mapper, self.sink, self.view);
                    if settled {
                        break;
                    }
                }
                Ok(None) => return Err(MuseClientError::Closed),
                Err(MuseClientError::Io(error)) if error.kind() == std::io::ErrorKind::TimedOut => {
                }
                Err(error) => return Err(error),
            }
        }
        Ok("completed")
    }

    fn goal(
        &mut self,
        method: &str,
        objective: Option<&str>,
    ) -> Result<&'static str, MuseClientError> {
        let params =
            objective.map_or_else(|| json!({}), |objective| json!({"objective":objective}));
        let result = match self.call(method, params) {
            Ok(result) => result,
            Err(MuseClientError::Rpc(error)) => {
                self.mapper.emit_error(self.sink, &goal_error(error));
                return Ok("completed");
            }
            Err(error) => return Err(error),
        };
        // `set`, `edit` and `resume` can wake a turn that works on the goal.
        let Some(turn_id) = result["turnId"].as_str().filter(|id| !id.is_empty()) else {
            return Ok("completed");
        };
        *lock_unpoisoned(self.muse_turn) = Some(turn_id.to_owned());
        loop {
            match self.client.next_event()? {
                Some(MuseEvent::TurnCompleted(turn)) if turn.turn_id == turn_id => {
                    report_failed_turn(&turn, self.mapper, self.sink);
                    return Ok(muse_turn_state(&turn.status));
                }
                Some(event) => map_muse_event(&event, self.mapper, self.sink, self.view),
                None => return Err(MuseClientError::Closed),
            }
        }
    }

    fn warn(&self, message: &str) {
        self.sink.on_runtime_event(
            json!({"type":"warning", "threadId":self.mapper.thread_id, "message":message}),
        );
    }
}

fn compaction_settled(event: &MuseEvent) -> bool {
    let MuseEvent::Item(item) = event else {
        return false;
    };
    // The started item already reads completed, and closing the turn then
    // would leave its own completion outside it.
    item.kind == "compaction"
        && match item.phase {
            MuseItemPhase::Completed => true,
            MuseItemPhase::Updated => {
                item.status.as_deref() == Some("completed") || item.raw.get("outcome").is_some()
            }
            MuseItemPhase::Started => false,
        }
}

fn goal_error(error: Box<MuseRpcError>) -> String {
    let reason = error.data.as_ref().and_then(|data| data["reason"].as_str());
    let kind = error.kind.as_deref();
    if kind == Some("methodNotFound") || error.code == -32601 {
        return "This version of Muse Code does not support session goals. Update Muse Code and try again."
            .to_owned();
    }
    match (kind, reason) {
        (Some("commandRejected"), Some("missing_goal")) => {
            "No active goal in this session.".to_owned()
        }
        (Some("commandRejected"), Some("invalid_goal_state")) => {
            "The goal can't do that in its current state.".to_owned()
        }
        _ => MuseClientError::Rpc(error).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_session_command_gestures_are_commands() {
        let goal = |method, objective| Some(MuseCommand::Goal { method, objective });
        assert_eq!(muse_command(" /COMPACT "), Some(MuseCommand::Compact));
        assert_eq!(muse_command("/compact now"), None);
        assert_eq!(muse_command("/goals"), None);
        assert_eq!(muse_command("/goal"), Some(MuseCommand::ViewGoal));
        assert_eq!(muse_command("/goal Off"), goal("goal/clear", None));
        assert_eq!(muse_command("/goal pause"), goal("goal/pause", None));
        assert_eq!(muse_command("/goal resume"), goal("goal/resume", None));
        assert_eq!(muse_command("/goal edit"), Some(MuseCommand::EditGoalUsage));
        assert_eq!(
            muse_command("/goal edit ship it"),
            goal("goal/edit", Some("ship it"))
        );
        assert_eq!(
            muse_command("/goal pause for thought"),
            goal("goal/set", Some("pause for thought"))
        );
    }
}
