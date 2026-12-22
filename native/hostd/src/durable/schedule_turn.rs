//! Reads thread events into the state of the turn a scheduled run waits on.

use serde_json::Value;

/// What a bus event says about one thread.
#[derive(Debug, PartialEq)]
pub(super) enum Signal {
    Working,
    Waiting(Wait),
    Idle,
    /// The turn was closed from outside: Stop, retirement or a dead session.
    Stopped,
    Exited,
    Errored(Option<String>),
    TurnStarted(String),
    TurnCompleted {
        turn_id: Option<String>,
        state: String,
    },
}

/// What a run is blocked on.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Wait {
    Approval,
    Reply,
}

impl Wait {
    pub(super) fn message(self) -> &'static str {
        match self {
            Wait::Approval => "The automation needs approval before it can continue.",
            Wait::Reply => "The automation needs a reply before it can continue.",
        }
    }

    pub(super) fn stop_reason(self) -> &'static str {
        match self {
            Wait::Approval => "approval-required",
            Wait::Reply => "reply-required",
        }
    }
}

/// How a run ended.
#[derive(Debug, PartialEq)]
pub(super) struct Outcome {
    pub(super) status: &'static str,
    pub(super) error: Option<String>,
    pub(super) stop_reason: Option<&'static str>,
}

impl Outcome {
    pub(super) fn new(
        status: &'static str,
        error: Option<&str>,
        stop_reason: Option<&'static str>,
    ) -> Self {
        Self {
            status,
            error: error.map(str::to_owned),
            stop_reason,
        }
    }

    fn exited(stop_reason: &'static str) -> Self {
        Self::new(
            "interrupted",
            Some("The automation conversation exited before the turn completed."),
            Some(stop_reason),
        )
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Step {
    Waiting(Wait),
    Resumed,
    Finished(Outcome),
}

#[derive(Clone, Debug, Default)]
pub(super) struct TurnProgress {
    /// The thread has been seen working, so going idle means the turn ended.
    active: bool,
    turn_id: Option<String>,
    waiting: Option<Wait>,
}

impl TurnProgress {
    pub(super) fn apply(&mut self, signal: Signal) -> Option<Step> {
        match signal {
            Signal::Working => self.working(),
            Signal::TurnStarted(turn_id) => {
                self.turn_id.get_or_insert(turn_id);
                self.working()
            }
            Signal::Waiting(wait) => {
                self.active = true;
                (self.waiting.replace(wait) != Some(wait)).then_some(Step::Waiting(wait))
            }
            // A new session reports idle before the prompt is sent.
            Signal::Idle => self
                .active
                .then(|| Step::Finished(Outcome::new("succeeded", None, None))),
            Signal::Stopped => self
                .active
                .then(|| Step::Finished(Outcome::exited("interrupted"))),
            Signal::Exited => Some(Step::Finished(Outcome::exited("thread-exited"))),
            Signal::Errored(error) => Some(Step::Finished(Outcome::new(
                "failed",
                Some(error.as_deref().unwrap_or(FAILED)),
                Some("runtime-error"),
            ))),
            Signal::TurnCompleted { turn_id, state } => {
                let other_turn = matches!(
                    (&self.turn_id, &turn_id),
                    (Some(ours), Some(theirs)) if ours != theirs
                );
                if !self.active || other_turn {
                    return None;
                }
                Some(Step::Finished(match state.as_str() {
                    "completed" => Outcome::new("succeeded", None, None),
                    "cancelled" => Outcome::new("cancelled", None, Some("cancelled")),
                    "interrupted" => Outcome::new("interrupted", None, Some("interrupted")),
                    _ => Outcome::new("failed", Some(FAILED), Some("failed")),
                }))
            }
        }
    }

    fn working(&mut self) -> Option<Step> {
        self.active = true;
        self.waiting.take().map(|_| Step::Resumed)
    }
}

const FAILED: &str = "The scheduled automation failed.";

/// The thread signals one bus event carries, in order.
pub(super) fn thread_signals(event: &Value) -> Vec<(&str, Signal)> {
    let thread_id = event["threadId"].as_str().unwrap_or_default();
    match event["type"].as_str() {
        Some("thread-state") => state_signal(event)
            .map(|signal| (thread_id, signal))
            .into_iter()
            .collect(),
        Some("thread-exited") => vec![(thread_id, Signal::Exited)],
        Some("thread-runtime-event") => runtime_signal(&event["event"])
            .map(|signal| (thread_id, signal))
            .into_iter()
            .collect(),
        Some("thread-runtime-events") => runtime_signals(thread_id, &event["events"]).collect(),
        Some("thread-runtime-events-multi") => event["batches"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|batch| {
                runtime_signals(
                    batch["threadId"].as_str().unwrap_or_default(),
                    &batch["events"],
                )
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn state_signal(event: &Value) -> Option<Signal> {
    Some(match event["status"].as_str()? {
        "working" => Signal::Working,
        "needs_approval" => Signal::Waiting(Wait::Approval),
        "needs_reply" => Signal::Waiting(Wait::Reply),
        "idle" | "finished" | "inactive" if event["forceCloseActiveTurn"] == true => {
            Signal::Stopped
        }
        "idle" | "finished" | "inactive" => Signal::Idle,
        "error" => Signal::Errored(event["errorMessage"].as_str().map(str::to_owned)),
        _ => return None,
    })
}

fn runtime_signals<'a>(
    thread_id: &'a str,
    events: &'a Value,
) -> impl Iterator<Item = (&'a str, Signal)> {
    events
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(move |event| runtime_signal(event).map(|signal| (thread_id, signal)))
}

fn runtime_signal(event: &Value) -> Option<Signal> {
    let turn_id = event["turnId"].as_str().map(str::to_owned);
    Some(match event["type"].as_str()? {
        "turn.started" => Signal::TurnStarted(turn_id?),
        "turn.completed" => Signal::TurnCompleted {
            turn_id,
            state: event["state"].as_str().unwrap_or_default().to_owned(),
        },
        "error" => Signal::Errored(event["message"].as_str().map(str::to_owned)),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn finish(events: &[Value]) -> Option<(&'static str, Option<&'static str>)> {
        let mut progress = TurnProgress::default();
        events
            .iter()
            .flat_map(thread_signals)
            .find_map(|(_, signal)| match progress.apply(signal) {
                Some(Step::Finished(outcome)) => Some((outcome.status, outcome.stop_reason)),
                _ => None,
            })
    }

    fn state(status: &str) -> Value {
        json!({"type": "thread-state", "threadId": "t", "status": status})
    }

    fn turn(kind: &str, turn_id: &str, state: &str) -> Value {
        json!({"type": "thread-runtime-events", "threadId": "t",
               "events": [{"type": kind, "turnId": turn_id, "state": state}]})
    }

    #[test]
    fn a_run_finishes_only_after_its_own_turn() {
        // The session is idle before the prompt reaches it.
        assert_eq!(finish(&[state("launching"), state("idle")]), None);
        assert_eq!(finish(&[turn("turn.completed", "a", "completed")]), None);
        assert_eq!(
            finish(&[
                turn("turn.started", "a", ""),
                turn("turn.completed", "old", "completed")
            ]),
            None
        );
        assert_eq!(
            finish(&[state("working"), state("idle")]),
            Some(("succeeded", None))
        );
        assert_eq!(
            finish(&[
                turn("turn.started", "a", ""),
                turn("turn.completed", "a", "completed")
            ]),
            Some(("succeeded", None))
        );
    }

    #[test]
    fn an_unfinished_turn_is_not_a_success() {
        for (turn_state, status) in [
            ("failed", "failed"),
            ("cancelled", "cancelled"),
            ("interrupted", "interrupted"),
            ("", "failed"),
        ] {
            assert_eq!(
                finish(&[
                    turn("turn.started", "a", ""),
                    turn("turn.completed", "a", turn_state)
                ])
                .map(|done| done.0),
                Some(status),
                "{turn_state}"
            );
        }
        let stopped = json!({"type": "thread-state", "threadId": "t", "status": "idle",
                             "forceCloseActiveTurn": true});
        assert_eq!(
            finish(&[state("working"), stopped]),
            Some(("interrupted", Some("interrupted")))
        );
        for exit_code in [0, 1] {
            assert_eq!(
                finish(&[json!({"type": "thread-exited", "threadId": "t", "exitCode": exit_code})]),
                Some(("interrupted", Some("thread-exited")))
            );
        }
        assert_eq!(
            finish(&[state("error")]),
            Some(("failed", Some("runtime-error")))
        );
    }

    #[test]
    fn a_blocked_run_waits_once_and_resumes() {
        let mut progress = TurnProgress::default();
        let mut apply = |status| {
            thread_signals(&state(status))
                .into_iter()
                .find_map(|(_, signal)| progress.apply(signal))
        };
        assert_eq!(apply("needs_approval"), Some(Step::Waiting(Wait::Approval)));
        assert_eq!(apply("needs_approval"), None);
        assert_eq!(apply("needs_reply"), Some(Step::Waiting(Wait::Reply)));
        assert_eq!(apply("working"), Some(Step::Resumed));
        assert_eq!(apply("working"), None);
    }
}
