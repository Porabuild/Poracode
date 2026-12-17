//! B7 process-local Git admission scheduler for `poracode-hostd`.
//!
//! Mirrors `GitProcessAdmissionScheduler` from `src/supervisor/git/gitProcessAdmission.ts`:
//! enforces bounded concurrent execution across three explicit subcommand pools
//! (`short`, `long`, `checkout`), strict-FIFO bounded queuing (`maxQueuedEntries`),
//! typed bounded refusals (`git_admission_queue_full`, `git_admission_wait_timeout`,
//! `git_admission_cancelled`), queue-wait vs execution timing splits, `slowFetches`,
//! and per-environment live gauges (`posix`, `windows`, `wsl`) surfaced on loopback
//! `/metrics` via `hostResourceAdmission.gitProcesses`.

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

pub const GIT_ADMISSION_QUEUE_FULL_CODE: &str = "git_admission_queue_full";
pub const GIT_ADMISSION_WAIT_TIMEOUT_CODE: &str = "git_admission_wait_timeout";
pub const GIT_ADMISSION_CANCELLED_CODE: &str = "git_admission_cancelled";

pub const DEFAULT_SHORT_PERMITS: usize = 8;
pub const DEFAULT_LONG_PERMITS: usize = 2;
pub const DEFAULT_CHECKOUT_PERMITS: usize = 2;
pub const DEFAULT_MAX_QUEUED_ENTRIES: usize = 64;
pub const DEFAULT_ADMISSION_WAIT_TIMEOUT_MS: u64 = 10_000;
pub const DEFAULT_CHECKOUT_WAIT_TIMEOUT_MS: u64 = 60_000;
pub const GIT_SLOW_FETCH_EXECUTION_MS: f64 = 10_000.0;

const LONG_GIT_SUBCOMMANDS: &[&str] = &[
    "clone",
    "fetch",
    "pull",
    "push",
    "ls-remote",
    "commit",
    "merge",
    "rebase",
    "revert",
    "cherry-pick",
    "am",
    "stash",
];

const LONG_GIT_WORKTREE_SUBCOMMANDS: &[&str] = &["remove", "prune"];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GitProcessClass {
    Short,
    Long,
    Checkout,
}

impl GitProcessClass {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Short => "short",
            Self::Long => "long",
            Self::Checkout => "checkout",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GitProcessEnvironment {
    Posix,
    Windows,
    Wsl,
}

impl GitProcessEnvironment {
    #[must_use]
    pub fn from_kind(kind: &str) -> Self {
        match kind {
            "windows" => Self::Windows,
            "wsl" => Self::Wsl,
            _ => Self::Posix,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct GitProcessAdmissionPolicy {
    pub short_permits: usize,
    pub long_permits: usize,
    pub checkout_permits: usize,
    pub max_queued_entries: usize,
    pub admission_wait_timeout_ms: u64,
    pub checkout_wait_timeout_ms: u64,
}

impl Default for GitProcessAdmissionPolicy {
    fn default() -> Self {
        Self {
            short_permits: DEFAULT_SHORT_PERMITS,
            long_permits: DEFAULT_LONG_PERMITS,
            checkout_permits: DEFAULT_CHECKOUT_PERMITS,
            max_queued_entries: DEFAULT_MAX_QUEUED_ENTRIES,
            admission_wait_timeout_ms: DEFAULT_ADMISSION_WAIT_TIMEOUT_MS,
            checkout_wait_timeout_ms: DEFAULT_CHECKOUT_WAIT_TIMEOUT_MS,
        }
    }
}

/// Returns the first non-option argv token (`!arg.starts_with('-')`) and its next index.
fn first_subcommand_with_index<'a>(args: &'a [&'a str]) -> Option<(&'a str, usize)> {
    for (idx, arg) in args.iter().enumerate() {
        if !arg.starts_with('-') {
            return Some((*arg, idx + 1));
        }
    }
    None
}

/// First non-option argv token (the git subcommand).
#[must_use]
pub fn first_git_subcommand_token<'a>(args: &'a [&'a str]) -> Option<&'a str> {
    first_subcommand_with_index(args).map(|(tok, _)| tok)
}

/// Declared admission class for a Git argv slice.
#[must_use]
pub fn classify_git_process(args: &[&str]) -> GitProcessClass {
    let Some((sub, next)) = first_subcommand_with_index(args) else {
        return GitProcessClass::Short;
    };
    if sub == "worktree" {
        return match first_subcommand_with_index(&args[next..]).map(|(tok, _)| tok) {
            Some("add") => GitProcessClass::Checkout,
            Some(action) if LONG_GIT_WORKTREE_SUBCOMMANDS.contains(&action) => {
                GitProcessClass::Long
            }
            _ => GitProcessClass::Short,
        };
    }
    if LONG_GIT_SUBCOMMANDS.contains(&sub) {
        GitProcessClass::Long
    } else {
        GitProcessClass::Short
    }
}

/// Whether an error message originated from a typed Git admission refusal.
#[must_use]
pub fn is_git_admission_error(msg: &str) -> bool {
    msg.starts_with("git_admission_queue_full:")
        || msg.starts_with("git_admission_wait_timeout:")
        || msg.starts_with("git_admission_cancelled:")
}

#[derive(Clone, Debug)]
struct ClassPool {
    limit: usize,
    active: usize,
    max_active: usize,
    queue_wait_ms: f64,
    max_queue_wait_ms: f64,
    execution_ms: f64,
    max_execution_ms: f64,
    queue: VecDeque<u64>,
}

impl ClassPool {
    fn new(limit: usize) -> Self {
        Self {
            limit: limit.max(1),
            active: 0,
            max_active: 0,
            queue_wait_ms: 0.0,
            max_queue_wait_ms: 0.0,
            execution_ms: 0.0,
            max_execution_ms: 0.0,
            queue: VecDeque::new(),
        }
    }

    fn diagnostics_json(&self) -> Value {
        json!({
            "limit": self.limit,
            "active": self.active,
            "queued": self.queue.len(),
            "maxActive": self.max_active,
            "queueWaitMs": self.queue_wait_ms,
            "maxQueueWaitMs": self.max_queue_wait_ms,
            "executionMs": self.execution_ms,
            "maxExecutionMs": self.max_execution_ms,
        })
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct EnvironmentUsage {
    active: usize,
    queued: usize,
}

impl EnvironmentUsage {
    fn to_json(self) -> Value {
        json!({
            "active": self.active,
            "queued": self.queued,
        })
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct EnvironmentsState {
    posix: EnvironmentUsage,
    windows: EnvironmentUsage,
    wsl: EnvironmentUsage,
}

impl EnvironmentsState {
    fn get_mut(&mut self, env: GitProcessEnvironment) -> &mut EnvironmentUsage {
        match env {
            GitProcessEnvironment::Posix => &mut self.posix,
            GitProcessEnvironment::Windows => &mut self.windows,
            GitProcessEnvironment::Wsl => &mut self.wsl,
        }
    }

    fn to_json(self) -> Value {
        json!({
            "posix": self.posix.to_json(),
            "windows": self.windows.to_json(),
            "wsl": self.wsl.to_json(),
        })
    }
}

struct SchedulerState {
    policy: GitProcessAdmissionPolicy,
    short: ClassPool,
    long: ClassPool,
    checkout: ClassPool,
    environments: EnvironmentsState,
    admitted: u64,
    queue_full_refusals: u64,
    wait_timeout_refusals: u64,
    cancellations: u64,
    slow_fetches: u64,
    next_waiter_id: u64,
}

impl SchedulerState {
    fn new(policy: GitProcessAdmissionPolicy) -> Self {
        Self {
            short: ClassPool::new(policy.short_permits),
            long: ClassPool::new(policy.long_permits),
            checkout: ClassPool::new(policy.checkout_permits),
            policy,
            environments: EnvironmentsState::default(),
            admitted: 0,
            queue_full_refusals: 0,
            wait_timeout_refusals: 0,
            cancellations: 0,
            slow_fetches: 0,
            next_waiter_id: 1,
        }
    }

    fn pool(&self, class: GitProcessClass) -> &ClassPool {
        match class {
            GitProcessClass::Short => &self.short,
            GitProcessClass::Long => &self.long,
            GitProcessClass::Checkout => &self.checkout,
        }
    }

    fn pool_mut(&mut self, class: GitProcessClass) -> &mut ClassPool {
        match class {
            GitProcessClass::Short => &mut self.short,
            GitProcessClass::Long => &mut self.long,
            GitProcessClass::Checkout => &mut self.checkout,
        }
    }

    fn total_queued_entries(&self) -> usize {
        self.short.queue.len() + self.long.queue.len() + self.checkout.queue.len()
    }

    fn wait_timeout_ms(&self, class: GitProcessClass, subcommand: Option<&str>) -> u64 {
        let base = match class {
            GitProcessClass::Checkout => self.policy.checkout_wait_timeout_ms,
            GitProcessClass::Short | GitProcessClass::Long => self.policy.admission_wait_timeout_ms,
        };
        if matches!(subcommand, Some("commit" | "push")) {
            base.max(DEFAULT_CHECKOUT_WAIT_TIMEOUT_MS)
        } else {
            base
        }
    }
}

pub struct GitProcessAdmissionScheduler {
    state: Mutex<SchedulerState>,
    wake: Condvar,
    slow_fetch_threshold_ms: f64,
}

impl GitProcessAdmissionScheduler {
    #[must_use]
    pub fn new(policy: GitProcessAdmissionPolicy) -> Self {
        Self::with_slow_fetch_threshold(policy, GIT_SLOW_FETCH_EXECUTION_MS)
    }

    #[must_use]
    pub fn with_slow_fetch_threshold(
        policy: GitProcessAdmissionPolicy,
        slow_fetch_threshold_ms: f64,
    ) -> Self {
        Self {
            state: Mutex::new(SchedulerState::new(policy)),
            wake: Condvar::new(),
            slow_fetch_threshold_ms,
        }
    }

    fn lock_state(&self) -> MutexGuard<'_, SchedulerState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Admit `units` permit units for `class` in `env`, blocking in strict FIFO
    /// order until granted or returning a typed refusal string (`git_admission_*`).
    pub fn admit(
        &self,
        class: GitProcessClass,
        units: usize,
        env: GitProcessEnvironment,
        subcommand: Option<&str>,
    ) -> Result<GitAdmissionGuard<'_>, String> {
        if units == 0 {
            return Err("Git process admission units must be a positive integer.".to_owned());
        }

        let mut state = self.lock_state();
        let limit = state.pool(class).limit;
        if units > limit {
            state.queue_full_refusals += 1;
            let active = state.pool(class).active;
            let queued = state.pool(class).queue.len();
            return Err(format!(
                "{GIT_ADMISSION_QUEUE_FULL_CODE}: Git process admission queue is full (class {}, units {units}, limit {limit}, active {active}, queued {queued}).",
                class.as_str(),
            ));
        }

        let immediate = {
            let pool = state.pool(class);
            pool.queue.is_empty() && pool.active + units <= pool.limit
        };
        if immediate {
            return Ok(self.grant_locked(&mut state, class, units, env, subcommand, 0.0));
        }

        if state.total_queued_entries() >= state.policy.max_queued_entries {
            state.queue_full_refusals += 1;
            let active = state.pool(class).active;
            let queued = state.pool(class).queue.len();
            return Err(format!(
                "{GIT_ADMISSION_QUEUE_FULL_CODE}: Git process admission queue is full (class {}, units {units}, limit {limit}, active {active}, queued {queued}).",
                class.as_str(),
            ));
        }

        let waiter_id = state.next_waiter_id;
        state.next_waiter_id = state.next_waiter_id.saturating_add(1);
        let enqueued_at = Instant::now();
        let wait_timeout_ms = state.wait_timeout_ms(class, subcommand);
        let deadline = enqueued_at + Duration::from_millis(wait_timeout_ms);

        state.pool_mut(class).queue.push_back(waiter_id);
        state.environments.get_mut(env).queued += units;

        loop {
            let can_grant_head = {
                let pool = state.pool(class);
                pool.queue.front().copied() == Some(waiter_id) && pool.active + units <= pool.limit
            };
            if can_grant_head {
                state.pool_mut(class).queue.pop_front();
                let env_usage = state.environments.get_mut(env);
                env_usage.queued = env_usage.queued.saturating_sub(units);
                let queue_wait_ms = enqueued_at.elapsed().as_secs_f64() * 1000.0;
                let guard =
                    self.grant_locked(&mut state, class, units, env, subcommand, queue_wait_ms);
                // Wake the next waiter in case its units also fit now.
                self.wake.notify_all();
                return Ok(guard);
            }

            let now = Instant::now();
            if now >= deadline {
                Self::remove_waiter_locked(&mut state, class, env, waiter_id, units);
                state.wait_timeout_refusals += 1;
                let pool = state.pool(class);
                let msg = format!(
                    "{GIT_ADMISSION_WAIT_TIMEOUT_CODE}: Git process admission timed out after {wait_timeout_ms}ms (class {}, units {units}, limit {}, active {}, queued {}).",
                    class.as_str(),
                    pool.limit,
                    pool.active,
                    pool.queue.len(),
                );
                self.wake.notify_all();
                return Err(msg);
            }

            let remaining = deadline.saturating_duration_since(now);
            let (next_state, _) = self
                .wake
                .wait_timeout(state, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state = next_state;
        }
    }

    fn remove_waiter_locked(
        state: &mut SchedulerState,
        class: GitProcessClass,
        env: GitProcessEnvironment,
        waiter_id: u64,
        units: usize,
    ) {
        let queue = &mut state.pool_mut(class).queue;
        if let Some(pos) = queue.iter().position(|&id| id == waiter_id) {
            queue.remove(pos);
            let env_usage = state.environments.get_mut(env);
            env_usage.queued = env_usage.queued.saturating_sub(units);
        }
    }

    fn grant_locked(
        &self,
        state: &mut SchedulerState,
        class: GitProcessClass,
        units: usize,
        env: GitProcessEnvironment,
        subcommand: Option<&str>,
        queue_wait_ms: f64,
    ) -> GitAdmissionGuard<'_> {
        state.admitted += 1;
        state.environments.get_mut(env).active += units;
        {
            let pool = state.pool_mut(class);
            pool.active += units;
            pool.max_active = pool.max_active.max(pool.active);
            pool.queue_wait_ms += queue_wait_ms;
            pool.max_queue_wait_ms = pool.max_queue_wait_ms.max(queue_wait_ms);
        }
        GitAdmissionGuard {
            scheduler: self,
            class,
            units,
            env,
            is_fetch: subcommand == Some("fetch"),
            granted_at: Instant::now(),
        }
    }

    fn release(
        &self,
        class: GitProcessClass,
        units: usize,
        env: GitProcessEnvironment,
        is_fetch: bool,
        granted_at: Instant,
    ) {
        let execution_ms = granted_at.elapsed().as_secs_f64() * 1000.0;
        let mut state = self.lock_state();
        {
            let pool = state.pool_mut(class);
            pool.active = pool.active.saturating_sub(units);
            pool.execution_ms += execution_ms;
            pool.max_execution_ms = pool.max_execution_ms.max(execution_ms);
        }
        let env_usage = state.environments.get_mut(env);
        env_usage.active = env_usage.active.saturating_sub(units);
        if is_fetch && execution_ms > self.slow_fetch_threshold_ms {
            state.slow_fetches += 1;
        }
        self.wake.notify_all();
    }

    /// Snapshot matching `gitProcessAdmissionDiagnosticsSchema` in
    /// `src/shared/hostResourceAdmission.ts`.
    #[must_use]
    pub fn usage_json(&self) -> Value {
        let state = self.lock_state();
        json!({
            "short": state.short.diagnostics_json(),
            "long": state.long.diagnostics_json(),
            "checkout": state.checkout.diagnostics_json(),
            "admitted": state.admitted,
            "queueFullRefusals": state.queue_full_refusals,
            "waitTimeoutRefusals": state.wait_timeout_refusals,
            "cancellations": state.cancellations,
            "slowFetches": state.slow_fetches,
            "environments": state.environments.to_json(),
        })
    }
}

pub struct GitAdmissionGuard<'a> {
    scheduler: &'a GitProcessAdmissionScheduler,
    class: GitProcessClass,
    units: usize,
    env: GitProcessEnvironment,
    is_fetch: bool,
    granted_at: Instant,
}

impl Drop for GitAdmissionGuard<'_> {
    fn drop(&mut self) {
        self.scheduler.release(
            self.class,
            self.units,
            self.env,
            self.is_fetch,
            self.granted_at,
        );
    }
}

static GLOBAL_GIT_ADMISSION: OnceLock<GitProcessAdmissionScheduler> = OnceLock::new();

#[must_use]
pub fn global_git_admission() -> &'static GitProcessAdmissionScheduler {
    GLOBAL_GIT_ADMISSION
        .get_or_init(|| GitProcessAdmissionScheduler::new(GitProcessAdmissionPolicy::default()))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;

    use super::*;

    #[test]
    fn classifies_git_subcommands_and_worktrees() {
        assert_eq!(
            classify_git_process(&["status", "-s"]),
            GitProcessClass::Short
        );
        assert_eq!(
            classify_git_process(&["--no-pager", "diff"]),
            GitProcessClass::Short
        );
        assert_eq!(
            classify_git_process(&["fetch", "origin"]),
            GitProcessClass::Long
        );
        assert_eq!(
            classify_git_process(&["commit", "-m", "hi"]),
            GitProcessClass::Long
        );
        assert_eq!(
            classify_git_process(&["worktree", "add", "/tmp/wt"]),
            GitProcessClass::Checkout
        );
        assert_eq!(
            classify_git_process(&["worktree", "remove", "/tmp/wt"]),
            GitProcessClass::Long
        );
        assert_eq!(
            classify_git_process(&["worktree", "list"]),
            GitProcessClass::Short
        );
        assert_eq!(
            first_git_subcommand_token(&["--literal-pathspecs", "fetch", "origin"]),
            Some("fetch")
        );
    }

    #[test]
    fn tracks_environments_slow_fetches_and_drains_to_zero() {
        let sched = GitProcessAdmissionScheduler::with_slow_fetch_threshold(
            GitProcessAdmissionPolicy::default(),
            10.0,
        );
        {
            let _short = sched
                .admit(
                    GitProcessClass::Short,
                    1,
                    GitProcessEnvironment::Posix,
                    Some("status"),
                )
                .expect("short permit");
            let _long = sched
                .admit(
                    GitProcessClass::Long,
                    1,
                    GitProcessEnvironment::Wsl,
                    Some("fetch"),
                )
                .expect("long permit");
            let usage = sched.usage_json();
            assert_eq!(usage["short"]["active"], 1);
            assert_eq!(usage["short"]["maxActive"], 1);
            assert_eq!(usage["long"]["active"], 1);
            assert_eq!(usage["admitted"], 2);
            assert_eq!(usage["environments"]["posix"]["active"], 1);
            assert_eq!(usage["environments"]["wsl"]["active"], 1);
            thread::sleep(Duration::from_millis(25));
        }

        let after = sched.usage_json();
        assert_eq!(after["short"]["active"], 0);
        assert_eq!(after["long"]["active"], 0);
        assert_eq!(after["environments"]["posix"]["active"], 0);
        assert_eq!(after["environments"]["wsl"]["active"], 0);
        assert_eq!(after["slowFetches"], 1);
        assert!(after["long"]["executionMs"].as_f64().unwrap() >= 20.0);
    }

    #[test]
    fn refuses_queue_full_and_wait_timeout() {
        let sched = Arc::new(GitProcessAdmissionScheduler::new(
            GitProcessAdmissionPolicy {
                short_permits: 1,
                long_permits: 1,
                checkout_permits: 1,
                max_queued_entries: 1,
                admission_wait_timeout_ms: 40,
                checkout_wait_timeout_ms: 80,
            },
        ));

        let _held = sched
            .admit(
                GitProcessClass::Short,
                1,
                GitProcessEnvironment::Posix,
                Some("status"),
            )
            .expect("initial permit");

        let sched_waiter = Arc::clone(&sched);
        let waiter_handle = thread::spawn(move || {
            sched_waiter
                .admit(
                    GitProcessClass::Short,
                    1,
                    GitProcessEnvironment::Posix,
                    Some("status"),
                )
                .err()
                .expect("queued waiter should time out")
        });

        // Wait until the waiter is queued before testing queue-full refusal.
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if sched.usage_json()["short"]["queued"] == 1 {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(sched.usage_json()["short"]["queued"], 1);

        let full_err = sched
            .admit(
                GitProcessClass::Short,
                1,
                GitProcessEnvironment::Posix,
                Some("status"),
            )
            .err()
            .expect("queue full");
        assert!(full_err.starts_with("git_admission_queue_full:"));
        assert!(is_git_admission_error(&full_err));

        let timeout_err = waiter_handle.join().expect("waiter join");
        assert!(timeout_err.starts_with("git_admission_wait_timeout:"));
        assert!(is_git_admission_error(&timeout_err));

        drop(_held);
        let usage = sched.usage_json();
        assert_eq!(usage["queueFullRefusals"], 1);
        assert_eq!(usage["waitTimeoutRefusals"], 1);
        assert_eq!(usage["short"]["active"], 0);
        assert_eq!(usage["short"]["queued"], 0);
    }

    #[test]
    fn enforces_fifo_order_when_queued_permits_drain() {
        let sched = Arc::new(GitProcessAdmissionScheduler::new(
            GitProcessAdmissionPolicy {
                short_permits: 2,
                long_permits: 1,
                checkout_permits: 1,
                max_queued_entries: 8,
                admission_wait_timeout_ms: 2_000,
                checkout_wait_timeout_ms: 2_000,
            },
        ));

        let first = sched
            .admit(
                GitProcessClass::Short,
                2,
                GitProcessEnvironment::Posix,
                None,
            )
            .expect("hold both");

        let sched_2u = Arc::clone(&sched);
        let seq = Arc::new(AtomicUsize::new(0));
        let seq_a = Arc::clone(&seq);
        let h_a = thread::spawn(move || {
            let _g = sched_2u
                .admit(
                    GitProcessClass::Short,
                    2,
                    GitProcessEnvironment::Posix,
                    None,
                )
                .expect("2-unit waiter granted");
            seq_a.fetch_add(1, Ordering::SeqCst)
        });

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && sched.usage_json()["short"]["queued"] == 0 {
            thread::sleep(Duration::from_millis(5));
        }

        let sched_1u = Arc::clone(&sched);
        let seq_b = Arc::clone(&seq);
        let h_b = thread::spawn(move || {
            let _g = sched_1u
                .admit(
                    GitProcessClass::Short,
                    1,
                    GitProcessEnvironment::Posix,
                    None,
                )
                .expect("1-unit waiter granted after 2-unit head");
            seq_b.fetch_add(1, Ordering::SeqCst)
        });

        while Instant::now() < deadline
            && sched.usage_json()["short"]["queued"].as_u64().unwrap_or(0) < 2
        {
            thread::sleep(Duration::from_millis(5));
        }

        drop(first);
        let order_a = h_a.join().expect("a join");
        let order_b = h_b.join().expect("b join");
        assert_eq!(order_a, 0);
        assert_eq!(order_b, 1);
    }
}
