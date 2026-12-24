//! Sub-agent run registry with the S5 retention bounds.
//!
//! A parent thread may keep at most [`MAX_ACTIVE_CHILDREN_PER_PARENT`] live
//! children. A settled run stops accumulating work, keeps only the bounded
//! tail of its transcript ([`MAX_RETAINED_TRANSCRIPT_CHARS`], counted in
//! UTF-16 code units like the TypeScript supervisor), and is retained until
//! the parent closes — up to [`MAX_RETAINED_SETTLED_RUNS_PER_PARENT`] runs.
//! Eviction prefers runs whose result the lead already collected, oldest
//! first, then the oldest uncollected runs.

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;

/// Maximum live children per parent thread.
pub const MAX_ACTIVE_CHILDREN_PER_PARENT: usize = 128;
/// Maximum settled runs retained per parent thread (a full fan-out plus
/// follow-ups, so a lead that waits late still finds every result).
pub const MAX_RETAINED_SETTLED_RUNS_PER_PARENT: usize = 2 * MAX_ACTIVE_CHILDREN_PER_PARENT;
/// S5: a settled transcript keeps only this many trailing UTF-16 units.
pub const MAX_RETAINED_TRANSCRIPT_CHARS: usize = 512 * 1024;

/// Lifecycle state of one sub-agent run.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SubagentRunStatus {
    /// The child is live and may still emit transcript.
    Running,
    /// The child finished successfully.
    Completed,
    /// The child failed.
    Failed,
    /// The child was cancelled.
    Cancelled,
}

impl SubagentRunStatus {
    /// Whether this status is terminal.
    pub const fn is_terminal(self) -> bool {
        !matches!(self, Self::Running)
    }

    /// Wire spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

impl fmt::Display for SubagentRunStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Retention and concurrency bounds for one [`SubagentRegistry`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SubagentRegistryLimits {
    /// Live children per parent.
    pub max_active_per_parent: usize,
    /// Settled runs retained per parent.
    pub max_retained_settled_per_parent: usize,
    /// Trailing transcript units kept per run.
    pub max_transcript_chars: usize,
}

impl SubagentRegistryLimits {
    /// Explicit bounds.
    pub const fn new(
        max_active_per_parent: usize,
        max_retained_settled_per_parent: usize,
        max_transcript_chars: usize,
    ) -> Self {
        Self {
            max_active_per_parent,
            max_retained_settled_per_parent,
            max_transcript_chars,
        }
    }
}

impl Default for SubagentRegistryLimits {
    fn default() -> Self {
        Self {
            max_active_per_parent: MAX_ACTIVE_CHILDREN_PER_PARENT,
            max_retained_settled_per_parent: MAX_RETAINED_SETTLED_RUNS_PER_PARENT,
            max_transcript_chars: MAX_RETAINED_TRANSCRIPT_CHARS,
        }
    }
}

/// A rejected registry operation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SubagentError {
    /// A required identifier is empty or whitespace-only.
    EmptyId {
        /// Name of the offending identifier.
        field: &'static str,
    },
    /// A run id is already registered.
    DuplicateRun(String),
    /// No run with this id is registered.
    UnknownRun(String),
    /// The parent already has the maximum number of live children.
    TooManyActive {
        /// Parent thread id.
        parent_thread_id: String,
        /// Live children currently registered.
        active: usize,
        /// Configured bound.
        max: usize,
    },
    /// Transcript updates require a running child.
    RunNotActive(String),
    /// A settle request passed a non-terminal status.
    InvalidStatus,
}

impl fmt::Display for SubagentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyId { field } => write!(f, "{field} must not be empty"),
            Self::DuplicateRun(run_id) => write!(f, "sub-agent run {run_id} is already registered"),
            Self::UnknownRun(run_id) => write!(f, "unknown sub-agent run {run_id}"),
            Self::TooManyActive {
                parent_thread_id,
                active,
                max,
            } => write!(
                f,
                "parent thread {parent_thread_id} already has {active} live children (max {max})"
            ),
            Self::RunNotActive(run_id) => write!(f, "sub-agent run {run_id} is not running"),
            Self::InvalidStatus => write!(f, "settle requires a terminal sub-agent status"),
        }
    }
}

impl std::error::Error for SubagentError {}

/// One registered sub-agent run.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SubagentRun {
    run_id: String,
    parent_thread_id: String,
    child_thread_id: String,
    label: String,
    status: SubagentRunStatus,
    transcript_tail: String,
    transcript_truncated: bool,
    sequence: u64,
    collected: bool,
}

/// A run summary that does not copy its retained transcript.
pub struct SubagentRunSummary {
    /// Stable run identifier.
    pub run_id: String,
    /// Caller-supplied label.
    pub label: String,
    /// Current lifecycle status.
    pub status: SubagentRunStatus,
}

impl SubagentRun {
    /// Stable run id chosen by the caller.
    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    /// Parent thread that owns the run.
    pub fn parent_thread_id(&self) -> &str {
        &self.parent_thread_id
    }

    /// Child thread the run executes in.
    pub fn child_thread_id(&self) -> &str {
        &self.child_thread_id
    }

    /// Caller-supplied label.
    pub fn label(&self) -> &str {
        &self.label
    }

    /// Lifecycle status.
    pub const fn status(&self) -> SubagentRunStatus {
        self.status
    }

    /// The retained transcript tail.
    pub fn transcript_tail(&self) -> &str {
        &self.transcript_tail
    }

    /// Whether older transcript text was dropped by the retention cap.
    pub const fn transcript_truncated(&self) -> bool {
        self.transcript_truncated
    }

    /// Registration order (strictly increasing).
    pub const fn sequence(&self) -> u64 {
        self.sequence
    }

    /// Whether a consumer already collected the result.
    pub const fn collected(&self) -> bool {
        self.collected
    }
}

struct RegistryState {
    runs: HashMap<String, SubagentRun>,
    next_sequence: u64,
}

/// Tracks active and settled sub-agent runs with bounded retention.
pub struct SubagentRegistry {
    state: Mutex<RegistryState>,
    limits: SubagentRegistryLimits,
}

impl Default for SubagentRegistry {
    fn default() -> Self {
        Self::new(SubagentRegistryLimits::default())
    }
}

impl SubagentRegistry {
    /// A registry with explicit bounds.
    pub fn new(limits: SubagentRegistryLimits) -> Self {
        Self {
            state: Mutex::new(RegistryState {
                runs: HashMap::new(),
                next_sequence: 0,
            }),
            limits,
        }
    }

    /// The configured bounds.
    pub const fn limits(&self) -> SubagentRegistryLimits {
        self.limits
    }

    /// Register one new live child.
    pub fn register(
        &self,
        parent_thread_id: &str,
        run_id: &str,
        child_thread_id: &str,
        label: &str,
    ) -> Result<(), SubagentError> {
        for (field, value) in [
            ("run id", run_id),
            ("parent thread id", parent_thread_id),
            ("child thread id", child_thread_id),
        ] {
            if value.trim().is_empty() {
                return Err(SubagentError::EmptyId { field });
            }
        }
        let mut state = self.lock();
        if state.runs.contains_key(run_id) {
            return Err(SubagentError::DuplicateRun(run_id.to_owned()));
        }
        let active = active_for_parent(&state, parent_thread_id);
        if active >= self.limits.max_active_per_parent {
            return Err(SubagentError::TooManyActive {
                parent_thread_id: parent_thread_id.to_owned(),
                active,
                max: self.limits.max_active_per_parent,
            });
        }
        state.next_sequence += 1;
        let sequence = state.next_sequence;
        state.runs.insert(
            run_id.to_owned(),
            SubagentRun {
                run_id: run_id.to_owned(),
                parent_thread_id: parent_thread_id.to_owned(),
                child_thread_id: child_thread_id.to_owned(),
                label: label.to_owned(),
                status: SubagentRunStatus::Running,
                transcript_tail: String::new(),
                transcript_truncated: false,
                sequence,
                collected: false,
            },
        );
        Ok(())
    }

    /// Append transcript output to a live run, keeping only the bounded tail.
    pub fn append_transcript(&self, run_id: &str, delta: &str) -> Result<(), SubagentError> {
        let mut state = self.lock();
        let Some(run) = state.runs.get_mut(run_id) else {
            return Err(SubagentError::UnknownRun(run_id.to_owned()));
        };
        if run.status != SubagentRunStatus::Running {
            return Err(SubagentError::RunNotActive(run_id.to_owned()));
        }
        run.transcript_tail.push_str(delta);
        if trim_tail(&mut run.transcript_tail, self.limits.max_transcript_chars) {
            run.transcript_truncated = true;
        }
        Ok(())
    }

    /// Replace `len` bytes of a live run's transcript that end `from_end`
    /// bytes before its end, as far as they are still retained.
    pub fn replace_transcript(
        &self,
        run_id: &str,
        from_end: usize,
        len: usize,
        replacement: &str,
    ) -> Result<(), SubagentError> {
        let mut state = self.lock();
        let Some(run) = state.runs.get_mut(run_id) else {
            return Err(SubagentError::UnknownRun(run_id.to_owned()));
        };
        if run.status != SubagentRunStatus::Running {
            return Err(SubagentError::RunNotActive(run_id.to_owned()));
        }
        splice_tail(&mut run.transcript_tail, from_end, len, replacement);
        if trim_tail(&mut run.transcript_tail, self.limits.max_transcript_chars) {
            run.transcript_truncated = true;
        }
        Ok(())
    }

    /// Mark a run terminal, freeze its transcript tail, and prune this
    /// parent's settled runs beyond the retention cap. Idempotent once the
    /// run is terminal.
    pub fn settle(&self, run_id: &str, status: SubagentRunStatus) -> Result<(), SubagentError> {
        if !status.is_terminal() {
            return Err(SubagentError::InvalidStatus);
        }
        let mut state = self.lock();
        let Some(run) = state.runs.get_mut(run_id) else {
            return Err(SubagentError::UnknownRun(run_id.to_owned()));
        };
        if run.status.is_terminal() {
            return Ok(());
        }
        run.status = status;
        if trim_tail(&mut run.transcript_tail, self.limits.max_transcript_chars) {
            run.transcript_truncated = true;
        }
        let parent_thread_id = run.parent_thread_id.clone();
        prune_settled(
            &mut state,
            &parent_thread_id,
            self.limits.max_retained_settled_per_parent,
        );
        Ok(())
    }

    /// Record that a consumer collected this run's result. Returns whether
    /// the run exists.
    pub fn mark_collected(&self, run_id: &str) -> bool {
        let mut state = self.lock();
        let Some(run) = state.runs.get_mut(run_id) else {
            return false;
        };
        run.collected = true;
        true
    }

    /// One run snapshot.
    pub fn run(&self, run_id: &str) -> Option<SubagentRun> {
        self.lock().runs.get(run_id).cloned()
    }

    /// One run snapshot with at most `max_utf16_units` of trailing transcript.
    pub fn run_tail(&self, run_id: &str, max_utf16_units: usize) -> Option<SubagentRun> {
        let state = self.lock();
        let run = state.runs.get(run_id)?;
        let mut units = 0;
        let mut start = run.transcript_tail.len();
        for (index, ch) in run.transcript_tail.char_indices().rev() {
            let width = ch.len_utf16();
            if width > max_utf16_units - units {
                break;
            }
            units += width;
            start = index;
        }
        Some(SubagentRun {
            run_id: run.run_id.clone(),
            parent_thread_id: run.parent_thread_id.clone(),
            child_thread_id: run.child_thread_id.clone(),
            label: run.label.clone(),
            status: run.status,
            transcript_tail: run.transcript_tail[start..].to_owned(),
            transcript_truncated: run.transcript_truncated || start > 0,
            sequence: run.sequence,
            collected: run.collected,
        })
    }

    /// Every run owned by `parent_thread_id`, in registration order.
    pub fn runs_for_parent(&self, parent_thread_id: &str) -> Vec<SubagentRun> {
        let mut runs: Vec<SubagentRun> = self
            .lock()
            .runs
            .values()
            .filter(|run| run.parent_thread_id == parent_thread_id)
            .cloned()
            .collect();
        runs.sort_by_key(|run| run.sequence);
        runs
    }

    /// List owned runs without copying transcript contents.
    pub fn summaries_for_parent(&self, parent_thread_id: &str) -> Vec<SubagentRunSummary> {
        let state = self.lock();
        let mut runs: Vec<_> = state
            .runs
            .values()
            .filter(|run| run.parent_thread_id == parent_thread_id)
            .collect();
        runs.sort_by_key(|run| run.sequence);
        runs.into_iter()
            .map(|run| SubagentRunSummary {
                run_id: run.run_id.clone(),
                label: run.label.clone(),
                status: run.status,
            })
            .collect()
    }

    /// Number of live children for one parent.
    pub fn active_count_for_parent(&self, parent_thread_id: &str) -> usize {
        active_for_parent(&self.lock(), parent_thread_id)
    }

    /// Number of settled runs retained for one parent.
    pub fn settled_count_for_parent(&self, parent_thread_id: &str) -> usize {
        self.lock()
            .runs
            .values()
            .filter(|run| run.parent_thread_id == parent_thread_id && run.status.is_terminal())
            .count()
    }

    /// Drop every run for a parent that is closing. Returns how many were
    /// removed.
    pub fn remove_parent(&self, parent_thread_id: &str) -> usize {
        let mut state = self.lock();
        let before = state.runs.len();
        state
            .runs
            .retain(|_, run| run.parent_thread_id != parent_thread_id);
        before - state.runs.len()
    }

    /// Number of tracked runs.
    pub fn len(&self) -> usize {
        self.lock().runs.len()
    }

    /// Whether no runs are tracked.
    pub fn is_empty(&self) -> bool {
        self.lock().runs.is_empty()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, RegistryState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn active_for_parent(state: &RegistryState, parent_thread_id: &str) -> usize {
    state
        .runs
        .values()
        .filter(|run| {
            run.parent_thread_id == parent_thread_id && run.status == SubagentRunStatus::Running
        })
        .count()
}

/// S5 eviction: collected settled runs go first, oldest first; then the
/// oldest uncollected runs, so a late wait still finds recent results.
fn prune_settled(state: &mut RegistryState, parent_thread_id: &str, max_retained: usize) {
    let mut settled: Vec<(bool, u64, String)> = state
        .runs
        .values()
        .filter(|run| run.parent_thread_id == parent_thread_id && run.status.is_terminal())
        .map(|run| (run.collected, run.sequence, run.run_id.clone()))
        .collect();
    if settled.len() <= max_retained {
        return;
    }
    settled.sort_by_key(|(collected, sequence, _)| (!*collected, *sequence));
    let remove = settled.len() - max_retained;
    for (_, _, run_id) in settled.into_iter().take(remove) {
        state.runs.remove(&run_id);
    }
}

/// Replace `len` bytes of `text` that end `from_end` bytes before its end. `text`
/// may have lost its start since they were written; what is left of them goes.
pub fn splice_tail(text: &mut String, from_end: usize, len: usize, replacement: &str) {
    let end = text.floor_char_boundary(text.len().saturating_sub(from_end));
    if end == 0 {
        return;
    }
    let start = text.floor_char_boundary(end.saturating_sub(len));
    text.replace_range(start..end, replacement);
}

/// Trim `text` to its trailing `max_units` UTF-16 code units. Returns whether
/// anything was removed.
fn trim_tail(text: &mut String, max_units: usize) -> bool {
    let total: usize = text.encode_utf16().count();
    if total <= max_units {
        return false;
    }
    let mut units = 0usize;
    let mut cut = text.len();
    for (index, ch) in text.char_indices().rev() {
        let width = ch.len_utf16();
        if units + width > max_units {
            break;
        }
        units += width;
        cut = index;
    }
    text.drain(..cut);
    true
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn limits() -> SubagentRegistryLimits {
        SubagentRegistryLimits::new(2, 2, 8)
    }

    #[test]
    fn active_children_are_capped_per_parent_and_freed_on_settle() {
        let registry = SubagentRegistry::new(limits());
        registry
            .register("parent", "r1", "c1", "first")
            .expect("r1");
        registry
            .register("parent", "r2", "c2", "second")
            .expect("r2");
        registry
            .register("other", "r3", "c3", "other parent")
            .expect("r3");
        assert_eq!(
            registry.register("parent", "r4", "c4", "third"),
            Err(SubagentError::TooManyActive {
                parent_thread_id: "parent".to_owned(),
                active: 2,
                max: 2,
            })
        );
        assert_eq!(registry.active_count_for_parent("parent"), 2);
        registry
            .settle("r1", SubagentRunStatus::Completed)
            .expect("settle r1");
        assert_eq!(registry.active_count_for_parent("parent"), 1);
        registry
            .register("parent", "r5", "c5", "third")
            .expect("r5");
        assert_eq!(registry.active_count_for_parent("parent"), 2);
    }

    #[test]
    fn transcript_tail_is_bounded_in_utf16_units() {
        let registry = SubagentRegistry::new(SubagentRegistryLimits::new(10, 10, 8));
        registry.register("p", "r1", "c1", "").expect("register");
        registry.append_transcript("r1", "abcdef").expect("append");
        registry.append_transcript("r1", "ghij").expect("append");
        let run = registry.run("r1").expect("run");
        assert_eq!(run.transcript_tail(), "cdefghij");
        assert!(run.transcript_truncated());

        let registry = SubagentRegistry::new(SubagentRegistryLimits::new(10, 10, 3));
        registry.register("p", "r2", "c2", "").expect("register");
        registry.append_transcript("r2", "a😀b").expect("append");
        assert_eq!(
            registry.run("r2").expect("run").transcript_tail(),
            "😀b",
            "a non-BMP scalar is two UTF-16 units"
        );
    }

    #[test]
    fn run_tail_copies_only_requested_utf16_suffix() {
        let registry = SubagentRegistry::new(limits());
        registry.register("p", "r", "c", "label").expect("register");
        registry.append_transcript("r", "a😀b").expect("append");
        let full = registry.run_tail("r", 4).expect("run");
        assert_eq!(full.transcript_tail(), "a😀b");
        assert!(!full.transcript_truncated());
        let tail = registry.run_tail("r", 2).expect("run");
        assert_eq!(tail.transcript_tail(), "b");
        assert!(tail.transcript_truncated());
        assert_eq!(tail.label(), "label");
        assert_eq!(
            registry.run_tail("r", 0).expect("run").transcript_tail(),
            ""
        );
        assert!(registry.run_tail("missing", 2).is_none());
    }

    #[test]
    fn settled_transcripts_are_frozen_and_updates_are_refused() {
        let registry = SubagentRegistry::new(limits());
        registry.register("p", "r1", "c1", "").expect("register");
        registry.append_transcript("r1", "before").expect("append");
        registry
            .settle("r1", SubagentRunStatus::Failed)
            .expect("settle");
        assert_eq!(
            registry.append_transcript("r1", "after"),
            Err(SubagentError::RunNotActive("r1".to_owned()))
        );
        assert_eq!(
            registry.run("r1").expect("run").status(),
            SubagentRunStatus::Failed
        );
        assert_eq!(
            registry.settle("r1", SubagentRunStatus::Completed),
            Ok(()),
            "settle is idempotent"
        );
        assert_eq!(
            registry.run("r1").expect("run").status(),
            SubagentRunStatus::Failed
        );
        assert_eq!(
            registry.settle("r2", SubagentRunStatus::Running),
            Err(SubagentError::InvalidStatus)
        );
    }

    #[test]
    fn settled_runs_are_retained_up_to_the_cap_with_collected_first_eviction() {
        let registry = SubagentRegistry::new(SubagentRegistryLimits::new(10, 2, 8));
        for run_id in ["r1", "r2", "r3"] {
            registry.register("p", run_id, "c", "").expect("register");
        }
        registry
            .settle("r1", SubagentRunStatus::Completed)
            .expect("settle r1");
        assert!(registry.mark_collected("r1"));
        registry
            .settle("r2", SubagentRunStatus::Completed)
            .expect("settle r2");
        registry
            .settle("r3", SubagentRunStatus::Completed)
            .expect("settle r3");
        assert_eq!(registry.settled_count_for_parent("p"), 2);
        assert!(
            registry.run("r1").is_none(),
            "collected run is evicted first"
        );
        assert!(registry.run("r2").is_some());
        assert!(registry.run("r3").is_some());

        registry.register("p", "r4", "c", "").expect("register r4");
        registry
            .settle("r4", SubagentRunStatus::Cancelled)
            .expect("settle r4");
        assert_eq!(registry.settled_count_for_parent("p"), 2);
        assert!(
            registry.run("r2").is_none(),
            "oldest uncollected is evicted next"
        );
        assert!(registry.run("r3").is_some());
        assert!(registry.run("r4").is_some());
    }

    #[test]
    fn ids_duplicates_and_parent_removal_are_enforced() {
        let registry = SubagentRegistry::new(limits());
        assert_eq!(
            registry.register("p", " ", "c", ""),
            Err(SubagentError::EmptyId { field: "run id" })
        );
        assert_eq!(
            registry.register(" ", "r1", "c", ""),
            Err(SubagentError::EmptyId {
                field: "parent thread id"
            })
        );
        registry
            .register("p", "r1", "c1", "label")
            .expect("register");
        assert_eq!(
            registry.register("p", "r1", "c2", ""),
            Err(SubagentError::DuplicateRun("r1".to_owned()))
        );
        registry
            .register("p2", "r2", "c2", "")
            .expect("register p2");
        assert_eq!(registry.len(), 2);
        assert_eq!(registry.remove_parent("p"), 1);
        assert!(registry.run("r1").is_none());
        assert!(registry.run("r2").is_some());
        assert_eq!(registry.remove_parent("missing"), 0);
        assert_eq!(registry.runs_for_parent("p2").len(), 1);
        assert!(!registry.mark_collected("missing"));
        assert_eq!(
            registry.settle("missing", SubagentRunStatus::Completed),
            Err(SubagentError::UnknownRun("missing".to_owned()))
        );
    }
}
