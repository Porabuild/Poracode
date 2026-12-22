//! The retry, stop and misfire rules of a schedule's automation settings.

use super::schedule_input::{Automation, RetryPolicy};
use super::schedule_turn::Outcome;

/// How late a due run may be noticed before it counts as missed.
const MISFIRE_GRACE_MS: u64 = 1_000;

/// Seconds to wait before running a failed attempt again, if it gets another.
pub(super) fn retry_delay(policy: &RetryPolicy, attempt: u32, outcome: &Outcome) -> Option<u32> {
    // Repeating these would replay work that already happened.
    if outcome.status != "failed"
        || matches!(
            outcome.stop_reason,
            Some("completion-evaluation-error" | "result-unavailable")
        )
    {
        return None;
    }
    match *policy {
        RetryPolicy::None => None,
        RetryPolicy::Fixed {
            max_attempts,
            delay_seconds,
        } => (attempt < max_attempts).then_some(delay_seconds),
        RetryPolicy::Exponential {
            max_attempts,
            initial_delay_seconds,
            max_delay_seconds,
        } => (attempt < max_attempts).then(|| {
            let factor = 1_u32.checked_shl(attempt.saturating_sub(1));
            initial_delay_seconds
                .saturating_mul(factor.unwrap_or(u32::MAX))
                .min(max_delay_seconds)
        }),
    }
}

/// Whether how the run finally ended disables its schedule.
pub(super) fn stops_schedule(automation: &Automation, iteration: i64, outcome: &Outcome) -> bool {
    automation
        .max_iterations
        .is_some_and(|max| iteration >= i64::from(max))
        || (automation.stop_on_error && outcome.status == "failed")
        // A condition that was met, or that cannot be judged, ends the loop.
        || matches!(
            outcome.stop_reason,
            Some("completion-condition" | "completion-evaluation-error")
        )
}

/// Whether a run due at `due` was missed. Time the scheduler spent launching
/// other runs, `busy`, does not count against it.
pub(super) fn missed(due: u64, now: u64, busy: (u64, u64)) -> bool {
    now.saturating_sub(due) > MISFIRE_GRACE_MS && !(busy.0..=busy.1).contains(&due)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_failed_attempts_below_the_limit_are_retried() {
        let exponential = RetryPolicy::Exponential {
            max_attempts: 4,
            initial_delay_seconds: 10,
            max_delay_seconds: 25,
        };
        let failed = Outcome::new("failed", None, Some("runtime-error"));
        let delays: Vec<_> = (1..=4)
            .map(|attempt| retry_delay(&exponential, attempt, &failed))
            .collect();
        assert_eq!(delays, [Some(10), Some(20), Some(25), None]);
        for outcome in [
            Outcome::new("cancelled", None, Some("cancelled")),
            Outcome::new("interrupted", None, Some("thread-exited")),
            Outcome::new("failed", None, Some("result-unavailable")),
        ] {
            assert_eq!(retry_delay(&exponential, 1, &outcome), None);
        }
    }

    #[test]
    fn a_user_cancel_is_not_an_error_stop() {
        let automation = Automation {
            stop_on_error: true,
            max_iterations: Some(3),
            ..Automation::default()
        };
        let ended = |status| Outcome::new(status, None, None);
        assert!(stops_schedule(&automation, 1, &ended("failed")));
        assert!(!stops_schedule(&automation, 1, &ended("cancelled")));
        assert!(stops_schedule(&automation, 3, &ended("succeeded")));
    }

    #[test]
    fn a_run_delayed_by_another_launch_is_not_missed() {
        assert!(!missed(10_000, 11_000, (0, 0)));
        assert!(missed(10_000, 11_001, (0, 0)));
        assert!(!missed(10_000, 60_000, (9_000, 59_000)));
        assert!(missed(5_000, 60_000, (9_000, 59_000)));
    }
}
