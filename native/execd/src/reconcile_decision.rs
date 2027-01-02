//! Platform-independent decision helpers for Windows job retirement and
//! process-identity reconciliation. Keeping these rules pure lets every OS run
//! unit tests over the exact state-machine branches used by `windows_runtime`.

/// Outcome of polling a terminated Windows job object.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum JobCompletion {
    /// At least one captured process or active job member has not exited yet.
    Pending,
    /// Every captured handle signaled, active processes is zero, and the
    /// lifetime process count matches captured + settled members.
    Proven,
    /// Every captured handle signaled and active processes is zero, but at
    /// least one historic short-lived member was missed by `job_capture`
    /// (`TotalProcesses != captured + ended`). The caller may drop its own
    /// `KILL_ON_JOB_CLOSE` job handle and prove kernel absence instead.
    CaptureMismatchActiveZero,
    /// Accounting or handle wait failed; fail closed.
    Failed,
}

/// Evaluate one poll of a terminated Windows job object.
pub(crate) fn classify_job_completion(
    all_captured_signaled: bool,
    active_processes: u32,
    total_processes: u32,
    captured_count: usize,
    ended_count: usize,
    capture_incomplete: bool,
) -> JobCompletion {
    if !all_captured_signaled {
        return JobCompletion::Pending;
    }
    if active_processes != 0 {
        return JobCompletion::Pending;
    }
    if capture_incomplete {
        return JobCompletion::CaptureMismatchActiveZero;
    }
    let Some(accounted) = captured_count.checked_add(ended_count) else {
        return JobCompletion::Failed;
    };
    if total_processes as usize == accounted {
        JobCompletion::Proven
    } else {
        JobCompletion::CaptureMismatchActiveZero
    }
}

/// Compute the wait deadline for one record inside `classify()` given a shared
/// overall wait budget and a per-record wait cap. Returns `None` once the
/// shared wait budget is exhausted so remaining records still run non-blocking
/// kernel-absence / reboot checks instead of being starved into `unresolved`.
pub(crate) fn classify_record_wait_deadline(
    now: std::time::Instant,
    shared_wait_budget: std::time::Instant,
    per_record_cap: std::time::Duration,
) -> Option<std::time::Instant> {
    if now >= shared_wait_budget {
        None
    } else {
        Some(shared_wait_budget.min(now + per_record_cap))
    }
}

/// Result of inspecting a recorded root PID without signaling foreign processes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RootPidState {
    /// No process currently holds the PID.
    Gone,
    /// A live process holds the PID, but its creation time differs (PID reused).
    Reused,
    /// The recorded root process is still alive with the exact creation time.
    LiveMatch,
    /// Process identity could not be verified safely; fail closed.
    Unverifiable,
}

/// Classify a PID's observed creation time (from `GetProcessTimes` or
/// `NtQuerySystemInformation(SystemProcessInformation)`) against the recorded
/// creation ticks.
pub(crate) fn classify_root_pid_creation(
    expected_creation: &str,
    observed_creation: Option<&str>,
    is_live: bool,
) -> RootPidState {
    let Some(actual) = observed_creation else {
        return RootPidState::Gone;
    };
    if actual != expected_creation {
        return RootPidState::Reused;
    }
    if is_live {
        RootPidState::LiveMatch
    } else {
        RootPidState::Gone
    }
}

/// What an absent (`ERROR_FILE_NOT_FOUND`) named `KILL_ON_JOB_CLOSE` job proves
/// during same-boot, same-session Windows reconciliation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AbsentJobDecision {
    /// Proven retired (job vanished and root is gone or PID was reused).
    Retired,
    /// Job vanished, recorded root is still tearing down asynchronously; wait
    /// boundedly for root exit.
    WaitRoot,
    /// Cannot prove safe teardown (missing recorded root identity or
    /// unverifiable PID access); fail closed.
    Unresolved,
}

pub(crate) fn classify_absent_job(
    has_recorded_identity: bool,
    root_state: RootPidState,
) -> AbsentJobDecision {
    if !has_recorded_identity {
        return AbsentJobDecision::Unresolved;
    }
    match root_state {
        RootPidState::Gone | RootPidState::Reused => AbsentJobDecision::Retired,
        RootPidState::LiveMatch => AbsentJobDecision::WaitRoot,
        RootPidState::Unverifiable => AbsentJobDecision::Unresolved,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_completion_distinguishes_pending_proven_and_capture_mismatch() {
        assert_eq!(
            classify_job_completion(false, 0, 1, 1, 0, false),
            JobCompletion::Pending
        );
        assert_eq!(
            classify_job_completion(false, 0, 1, 1, 0, true),
            JobCompletion::Pending
        );
        assert_eq!(
            classify_job_completion(true, 1, 2, 1, 0, false),
            JobCompletion::Pending
        );
        assert_eq!(
            classify_job_completion(true, 1, 2, 1, 0, true),
            JobCompletion::Pending
        );
        assert_eq!(
            classify_job_completion(true, 0, 5, 2, 3, false),
            JobCompletion::Proven
        );
        // Incomplete capture (e.g. a short-lived child exited between
        // job_process_ids and OpenProcess) never claims exact Proven; it
        // requires the caller to drop its KILL_ON_JOB_CLOSE handle and prove
        // kernel absence instead.
        assert_eq!(
            classify_job_completion(true, 0, 5, 2, 3, true),
            JobCompletion::CaptureMismatchActiveZero
        );
        // Missed historic short-lived child with ActiveProcesses == 0 allows
        // the caller to drop its job handle and verify kernel absence.
        assert_eq!(
            classify_job_completion(true, 0, 6, 1, 3, false),
            JobCompletion::CaptureMismatchActiveZero
        );
        assert_eq!(
            classify_job_completion(true, 0, 2, 1, 0, false),
            JobCompletion::CaptureMismatchActiveZero
        );
    }

    #[test]
    fn classify_wait_deadline_caps_per_record_and_falls_back_to_non_blocking_checks() {
        use std::time::{Duration, Instant};

        let start = Instant::now();
        let budget = start + Duration::from_secs(15);
        let cap = Duration::from_secs(5);
        assert_eq!(
            classify_record_wait_deadline(start, budget, cap),
            Some(start + cap)
        );
        let near_end = start + Duration::from_secs(13);
        assert_eq!(
            classify_record_wait_deadline(near_end, budget, cap),
            Some(budget)
        );
        // Once the shared wait budget expires, return None so remaining records
        // still run non-blocking kernel-absence and reboot checks without waiting.
        assert_eq!(classify_record_wait_deadline(budget, budget, cap), None);
        assert_eq!(
            classify_record_wait_deadline(budget + Duration::from_secs(1), budget, cap),
            None
        );
    }

    #[test]
    fn root_pid_creation_and_absent_job_fail_closed_on_missing_or_unverifiable() {
        assert_eq!(
            classify_root_pid_creation("12345", None, false),
            RootPidState::Gone
        );
        assert_eq!(
            classify_root_pid_creation("12345", Some("99999"), true),
            RootPidState::Reused
        );
        assert_eq!(
            classify_root_pid_creation("12345", Some("12345"), true),
            RootPidState::LiveMatch
        );
        assert_eq!(
            classify_root_pid_creation("12345", Some("12345"), false),
            RootPidState::Gone
        );

        assert_eq!(
            classify_absent_job(false, RootPidState::Gone),
            AbsentJobDecision::Unresolved
        );
        assert_eq!(
            classify_absent_job(true, RootPidState::Gone),
            AbsentJobDecision::Retired
        );
        assert_eq!(
            classify_absent_job(true, RootPidState::Reused),
            AbsentJobDecision::Retired
        );
        assert_eq!(
            classify_absent_job(true, RootPidState::LiveMatch),
            AbsentJobDecision::WaitRoot
        );
        assert_eq!(
            classify_absent_job(true, RootPidState::Unverifiable),
            AbsentJobDecision::Unresolved
        );
    }
}
