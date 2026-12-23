//! `/compact` and `/goal`, which Muse runs as session commands and would
//! otherwise read as ordinary prompts.

use poracode_supervisor::muse_client::MuseRpcError;

use super::muse::{MuseView, map_muse_event, muse_turn_state};
use super::*;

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
                    if let Some(error) = &turn.error {
                        self.mapper.emit_error(self.sink, &error.message);
                    }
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
