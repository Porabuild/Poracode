//! Judges a heartbeat's stop condition after a successful turn. The run stays
//! in flight meanwhile, so Cancel and delete still reach it.

use super::schedule_input::CompletionPolicy;
use super::schedule_launch::thread_location;
use super::schedule_turn::Outcome;
use super::*;

impl DurableServices {
    /// Hold a successful run until its condition is judged. False when the run
    /// has none. Callers hold `schedule_settle`.
    pub(super) fn defer_for_evaluation(
        &self,
        schedule_id: &str,
        run: &ActiveScheduleRun,
        outcome: &Outcome,
        items: &Value,
    ) -> bool {
        if outcome.status != "succeeded"
            || matches!(run.automation.completion_policy, CompletionPolicy::None)
            || self.shutdown.is_triggered()
        {
            return false;
        }
        let mut state = lock_unpoisoned(&self.schedule_state);
        if state.in_flight.contains_key(schedule_id) {
            return false;
        }
        let mut run = run.clone();
        run.evaluation = Some(items.clone());
        // The time limit bounds the agent's turn, which is over.
        run.deadline_ms = None;
        state
            .evaluations
            .push((schedule_id.to_owned(), run.run_id.clone()));
        state.in_flight.insert(schedule_id.to_owned(), run);
        true
    }

    /// Judge the deferred runs off the observer thread; an evaluation is slow.
    pub(super) fn spawn_schedule_evaluations(self: &Arc<Self>) {
        let pending = std::mem::take(&mut lock_unpoisoned(&self.schedule_state).evaluations);
        for (schedule_id, run_id) in pending {
            let svc = Arc::clone(self);
            let spawned = thread::Builder::new()
                .name("hostd-schedule-evaluation".to_owned())
                .spawn(move || svc.evaluate_schedule_run(&schedule_id, &run_id));
            if let Err(error) = spawned {
                eprintln!("poracode-hostd: could not judge a scheduled run: {error}");
            }
        }
    }

    pub(super) fn evaluate_schedule_run(&self, schedule_id: &str, run_id: &str) {
        let waiting = |state: &ScheduleLoopState| {
            state
                .in_flight
                .get(schedule_id)
                .filter(|run| run.run_id == run_id)
                .cloned()
        };
        let Some(run) = waiting(&lock_unpoisoned(&self.schedule_state)) else {
            return;
        };
        let verdict = self.judge_completion(schedule_id, &run);
        let _settle = lock_unpoisoned(&self.schedule_settle);
        // Cancel, delete or shutdown may have taken the run meanwhile.
        let run = {
            let mut state = lock_unpoisoned(&self.schedule_state);
            let run = waiting(&state);
            if run.is_some() {
                state.in_flight.remove(schedule_id);
            }
            run
        };
        let Some(mut run) = run else {
            return;
        };
        let mut items = run.evaluation.take().unwrap_or_default();
        let outcome = match verdict {
            Ok((evaluation, matched)) => {
                items["completionEvaluation"] = evaluation;
                let reason = matched.then_some("completion-condition");
                Outcome::new("succeeded", None, reason)
            }
            Err(error) => Outcome::new(
                "failed",
                Some(&format!("Completion evaluation failed: {error}")),
                Some("completion-evaluation-error"),
            ),
        };
        self.conclude_run(schedule_id.to_owned(), run, outcome, &items, Value::Null);
    }

    /// The stored evaluation, and whether it is confident enough to stop.
    fn judge_completion(
        &self,
        schedule_id: &str,
        run: &ActiveScheduleRun,
    ) -> Result<(Value, bool), String> {
        let CompletionPolicy::AiEvaluated {
            stop_when,
            confidence_threshold,
        } = &run.automation.completion_policy
        else {
            return Err("The run has no completion condition.".to_owned());
        };
        let task = self
            .db
            .schedule(schedule_id)?
            .ok_or("The schedule no longer exists.")?;
        let read = |op: &str, id: &Value| {
            self.db
                .execute_op(op, &json!({ "id": id }))
                .map_err(|e| e.message)
        };
        let thread = read("read_thread", &json!(run.thread_id))?;
        let project = read("read_project", &thread["projectId"])?;
        if project.is_null() {
            return Err("The heartbeat conversation no longer exists.".to_owned());
        }
        let items = run.evaluation.as_ref().unwrap_or(&Value::Null);
        let mut evaluation = self
            .supervisor_request(
                "evaluateScheduleCompletion",
                json!({
                    "evaluationId": run.run_id,
                    "projectLocation": thread_location(&project, &thread),
                    "agentKind": task["agentKind"],
                    "config": task["config"],
                    "condition": stop_when,
                    "summary": items["summary"],
                    "changedFiles": items["changedFiles"].as_array().cloned().unwrap_or_default(),
                }),
            )
            .map_err(|error| error.to_string())?;
        let matched = evaluation["stopMatched"] == true
            && evaluation["confidence"]
                .as_f64()
                .is_some_and(|confidence| confidence >= *confidence_threshold);
        if !evaluation.is_object() {
            return Err("The evaluator returned no verdict.".to_owned());
        }
        evaluation["condition"] = json!(stop_when);
        evaluation["evaluatedAt"] = json!(format_iso_ms(now_ms()));
        Ok((evaluation, matched))
    }

    /// Stop whatever a run that was taken away is still doing.
    pub(super) fn stop_schedule_run(&self, run: &ActiveScheduleRun) {
        if run.evaluation.is_none() {
            self.interrupt_schedule_thread(&run.thread_id);
            return;
        }
        // Its turn is over; interrupting could stop a newer one of the user's.
        if let Err(error) = self.supervisor_request(
            "cancelScheduleCompletionEvaluation",
            json!({ "id": run.run_id }),
        ) {
            eprintln!("poracode-hostd: could not cancel a completion evaluation: {error}");
        }
    }
}

#[cfg(test)]
mod tests;
