//! Provider-neutral cross-agent workflow DAG scheduling.
//!
//! This is the Rust counterpart of the TypeScript supervisor's workflow
//! validation and scheduling (`src/supervisor/crossagentMcp/
//! SubagentWorkflowManager.ts`). A workflow is a non-empty set of stages with
//! unique IDs whose `depends_on` edges form an acyclic graph. Two stages that
//! have no happens-before edge may run concurrently, so their declared write
//! scopes must not overlap. An empty write scope means the stage is read-only.
//!
//! Write scopes coordinate ownership between sibling agents; they are not
//! filesystem sandboxes.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;

use serde::{Deserialize, Serialize};

/// Maximum number of stages admitted by the cross-agent workflow tool.
pub const MAX_WORKFLOW_STAGES: usize = 128;

/// One stage of a cross-agent workflow.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct WorkflowStageSpec {
    /// Unique stage identifier within the workflow.
    pub id: String,
    /// IDs of stages that must complete before this stage may start.
    #[serde(default)]
    pub depends_on: Vec<String>,
    /// Project-relative paths this stage may write; empty means read-only.
    #[serde(default)]
    pub write_scope: Vec<String>,
}

/// Lifecycle state of one stage in a [`WorkflowExecution`].
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowStageStatus {
    /// Not started yet.
    Pending,
    /// Currently executing.
    Running,
    /// Finished successfully.
    Completed,
    /// Finished with an error.
    Failed,
    /// Never started because an ancestor failed.
    Skipped,
}

impl WorkflowStageStatus {
    /// Wire spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }

    /// Whether this status ends the stage's lifecycle.
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Skipped)
    }
}

impl fmt::Display for WorkflowStageStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A rejected workflow graph definition.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkflowDagError {
    /// A workflow must declare at least one stage.
    EmptyStages,
    /// A stage ID is empty or whitespace-only.
    EmptyStageId {
        /// Position of the offending stage in the input.
        index: usize,
    },
    /// A stage ID does not match the cross-agent workflow identifier format.
    InvalidStageId {
        /// Position of the offending stage in the input.
        index: usize,
    },
    /// The workflow exceeds the cross-agent stage limit.
    TooManyStages {
        /// Maximum number of stages.
        max: usize,
    },
    /// Two stages share an ID.
    DuplicateStageId(String),
    /// A stage lists the same dependency more than once.
    DuplicateDependency {
        /// The stage that repeats the dependency.
        stage: String,
        /// The repeated dependency.
        dependency: String,
    },
    /// A dependency names a stage that is not in the workflow.
    UnknownDependency {
        /// The stage that declares the dependency.
        stage: String,
        /// The unknown dependency ID.
        dependency: String,
    },
    /// The dependency edges form a cycle.
    DependencyCycle {
        /// IDs of the stages that could not be ordered.
        stages: Vec<String>,
    },
    /// A write scope entry is not a safe literal project-relative path.
    InvalidWriteScope {
        /// The stage that declares the scope.
        stage: String,
        /// The rejected scope entry.
        scope: String,
    },
    /// Two stages without a happens-before edge declare overlapping scopes.
    OverlappingWriteScopes {
        /// The first stage, in declaration order.
        first: String,
        /// The second stage, in declaration order.
        second: String,
    },
}

impl fmt::Display for WorkflowDagError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyStages => f.write_str("a workflow requires at least one stage"),
            Self::EmptyStageId { index } => {
                write!(f, "workflow stage at index {index} has an empty id")
            }
            Self::InvalidStageId { index } => {
                write!(f, "workflow stage at index {index} has an invalid id")
            }
            Self::TooManyStages { max } => {
                write!(f, "workflow has more than {max} stages")
            }
            Self::DuplicateStageId(stage) => write!(f, "workflow stage id {stage} is duplicated"),
            Self::DuplicateDependency { stage, dependency } => {
                write!(
                    f,
                    "stage {stage} declares dependency {dependency} more than once"
                )
            }
            Self::UnknownDependency { stage, dependency } => {
                write!(f, "stage {stage} depends on unknown stage {dependency}")
            }
            Self::DependencyCycle { stages } => write!(
                f,
                "workflow dependencies must not contain cycles (involving {})",
                stages.join(", ")
            ),
            Self::InvalidWriteScope { stage, scope } => write!(
                f,
                "stage {stage} has invalid write scope {scope:?}; write scopes must be literal \
                 project-relative file or directory paths"
            ),
            Self::OverlappingWriteScopes { first, second } => write!(
                f,
                "concurrent stages {first} and {second} have overlapping write scopes"
            ),
        }
    }
}

impl std::error::Error for WorkflowDagError {}

/// A validated, acyclic cross-agent workflow graph.
#[derive(Clone, Debug)]
pub struct WorkflowDag {
    stages: Vec<WorkflowStageSpec>,
    index_by_id: HashMap<String, usize>,
    dependencies: Vec<Vec<usize>>,
    dependents: Vec<Vec<usize>>,
}

impl WorkflowDag {
    /// Validate `stages` and build the scheduling graph.
    ///
    /// Rejects an empty workflow, empty or duplicate stage IDs, duplicate or
    /// unknown dependencies, dependency cycles, unsafe write-scope paths, and
    /// overlapping write scopes between stages that are not ordered by a
    /// dependency chain.
    pub fn new(stages: Vec<WorkflowStageSpec>) -> Result<Self, WorkflowDagError> {
        if stages.is_empty() {
            return Err(WorkflowDagError::EmptyStages);
        }
        if stages.len() > MAX_WORKFLOW_STAGES {
            return Err(WorkflowDagError::TooManyStages {
                max: MAX_WORKFLOW_STAGES,
            });
        }

        let mut index_by_id = HashMap::with_capacity(stages.len());
        for (index, stage) in stages.iter().enumerate() {
            if stage.id.trim().is_empty() {
                return Err(WorkflowDagError::EmptyStageId { index });
            }
            if !valid_stage_id(&stage.id) {
                return Err(WorkflowDagError::InvalidStageId { index });
            }
            if index_by_id.insert(stage.id.clone(), index).is_some() {
                return Err(WorkflowDagError::DuplicateStageId(stage.id.clone()));
            }
        }

        let mut dependencies = Vec::with_capacity(stages.len());
        let mut dependents = vec![Vec::new(); stages.len()];
        for (index, stage) in stages.iter().enumerate() {
            let mut seen = HashSet::new();
            let mut resolved = Vec::with_capacity(stage.depends_on.len());
            for dependency in &stage.depends_on {
                if !seen.insert(dependency.as_str()) {
                    return Err(WorkflowDagError::DuplicateDependency {
                        stage: stage.id.clone(),
                        dependency: dependency.clone(),
                    });
                }
                let Some(&dependency_index) = index_by_id.get(dependency) else {
                    return Err(WorkflowDagError::UnknownDependency {
                        stage: stage.id.clone(),
                        dependency: dependency.clone(),
                    });
                };
                dependents[dependency_index].push(index);
                resolved.push(dependency_index);
            }
            dependencies.push(resolved);
        }

        let mut indegree: Vec<usize> = dependencies.iter().map(Vec::len).collect();
        let mut queue: VecDeque<usize> = (0..stages.len())
            .filter(|&index| indegree[index] == 0)
            .collect();
        let mut topological_order = Vec::with_capacity(stages.len());
        while let Some(index) = queue.pop_front() {
            topological_order.push(index);
            for &dependent in &dependents[index] {
                indegree[dependent] -= 1;
                if indegree[dependent] == 0 {
                    queue.push_back(dependent);
                }
            }
        }
        if topological_order.len() != stages.len() {
            let stages = (0..stages.len())
                .filter(|&index| indegree[index] > 0)
                .map(|index| stages[index].id.clone())
                .collect();
            return Err(WorkflowDagError::DependencyCycle { stages });
        }

        let mut scopes = Vec::with_capacity(stages.len());
        for stage in &stages {
            let mut normalized = Vec::with_capacity(stage.write_scope.len());
            for scope in &stage.write_scope {
                normalized.push(normalize_write_scope(&stage.id, scope)?);
            }
            scopes.push(normalized);
        }

        // Kahn's order visits every dependency before its dependents, so each
        // ancestor set can be extended from the already-computed ones.
        let mut ancestors: Vec<HashSet<usize>> = vec![HashSet::new(); stages.len()];
        for &index in &topological_order {
            let mut inherited = HashSet::new();
            for &dependency in &dependencies[index] {
                inherited.insert(dependency);
                inherited.extend(ancestors[dependency].iter().copied());
            }
            ancestors[index] = inherited;
        }
        for first in 0..stages.len() {
            for second in (first + 1)..stages.len() {
                if ancestors[first].contains(&second) || ancestors[second].contains(&first) {
                    continue;
                }
                if scopes_overlap(&scopes[first], &scopes[second]) {
                    return Err(WorkflowDagError::OverlappingWriteScopes {
                        first: stages[first].id.clone(),
                        second: stages[second].id.clone(),
                    });
                }
            }
        }

        Ok(Self {
            stages,
            index_by_id,
            dependencies,
            dependents,
        })
    }

    /// The stages in declaration order.
    pub fn stages(&self) -> &[WorkflowStageSpec] {
        &self.stages
    }

    /// Look up a stage by ID.
    pub fn stage(&self, id: &str) -> Option<&WorkflowStageSpec> {
        self.index_by_id.get(id).map(|&index| &self.stages[index])
    }

    /// Number of stages in the workflow.
    pub fn stage_count(&self) -> usize {
        self.stages.len()
    }
}

/// Validate the same public invariants as the TypeScript workflow manager.
/// Runtime scheduling remains host-owned; this native entry is only the
/// authoritative preflight for graph structure, write scopes and retries.
pub fn validate_workflow_definition(
    stages: Vec<WorkflowStageSpec>,
    retry_modes: &[String],
) -> Result<(), String> {
    if stages.is_empty() || stages.len() > MAX_WORKFLOW_STAGES {
        return Err(format!("A workflow requires 1–{MAX_WORKFLOW_STAGES} tasks"));
    }
    if retry_modes.len() != stages.len()
        || retry_modes
            .iter()
            .any(|mode| mode != "startup" && mode != "any-failure")
    {
        return Err("Invalid workflow validation request".to_owned());
    }
    WorkflowDag::new(stages).map_err(workflow_error_for_typescript)?;
    if retry_modes.iter().any(|mode| mode == "any-failure") {
        return Err("Workflows allow only startup retries".to_owned());
    }
    Ok(())
}

fn valid_stage_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn workflow_error_for_typescript(error: WorkflowDagError) -> String {
    match error {
        WorkflowDagError::EmptyStages | WorkflowDagError::TooManyStages { .. } => {
            format!("A workflow requires 1–{MAX_WORKFLOW_STAGES} tasks")
        }
        WorkflowDagError::EmptyStageId { .. }
        | WorkflowDagError::InvalidStageId { .. }
        | WorkflowDagError::DuplicateStageId(_) => {
            "Workflow task IDs must be unique, with 1–64 letters, digits, underscores or hyphens"
                .to_owned()
        }
        WorkflowDagError::DuplicateDependency { stage, .. } => {
            format!("Duplicate dependency for {stage}")
        }
        WorkflowDagError::UnknownDependency { dependency, .. } => {
            format!("Unknown workflow dependency: {dependency}")
        }
        WorkflowDagError::DependencyCycle { .. } => {
            "Workflow dependencies must not contain cycles".to_owned()
        }
        WorkflowDagError::InvalidWriteScope { .. } => {
            "Write scopes must be literal project-relative file or directory paths".to_owned()
        }
        WorkflowDagError::OverlappingWriteScopes { first, second } => {
            format!("Concurrent tasks {first} and {second} have overlapping write scopes")
        }
    }
}

/// Normalize one write-scope entry to a lowercase, slash-separated,
/// project-relative path.
fn normalize_write_scope(stage: &str, scope: &str) -> Result<String, WorkflowDagError> {
    let invalid = || WorkflowDagError::InvalidWriteScope {
        stage: stage.to_owned(),
        scope: scope.to_owned(),
    };
    if scope.trim().is_empty()
        || scope.contains('\0')
        || scope.contains(['*', '?', '[', ']', '{', '}'])
    {
        return Err(invalid());
    }

    let replaced = scope.replace('\\', "/");
    if replaced.starts_with('/') {
        return Err(invalid());
    }

    let mut segments: Vec<&str> = Vec::new();
    for segment in replaced.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if segments.pop().is_none() {
                    return Err(invalid());
                }
            }
            segment => {
                if segments.is_empty() && is_windows_drive_prefix(segment) {
                    return Err(invalid());
                }
                segments.push(segment);
            }
        }
    }

    let normalized = if segments.is_empty() {
        ".".to_owned()
    } else {
        segments.join("/")
    };
    Ok(normalized.to_ascii_lowercase())
}

fn is_windows_drive_prefix(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Whether one normalized path is the other or one is a directory prefix of
/// the other.
fn scopes_overlap(left: &[String], right: &[String]) -> bool {
    left.iter().any(|a| {
        right
            .iter()
            .any(|b| a == "." || b == "." || path_covers(a, b) || path_covers(b, a))
    })
}

fn path_covers(parent: &str, child: &str) -> bool {
    child == parent
        || child
            .strip_prefix(parent)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// A rejected [`WorkflowExecution`] transition.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkflowExecutionError {
    /// No stage has this ID.
    UnknownStage(String),
    /// The stage is not pending.
    StageNotPending {
        /// The stage ID.
        stage: String,
        /// The stage's current status.
        status: WorkflowStageStatus,
    },
    /// The stage is not running.
    StageNotRunning {
        /// The stage ID.
        stage: String,
        /// The stage's current status.
        status: WorkflowStageStatus,
    },
    /// The stage still has incomplete dependencies.
    DependenciesIncomplete {
        /// The stage ID.
        stage: String,
    },
}

impl fmt::Display for WorkflowExecutionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownStage(stage) => write!(f, "unknown workflow stage {stage}"),
            Self::StageNotPending { stage, status } => {
                write!(f, "stage {stage} is {status}, expected pending")
            }
            Self::StageNotRunning { stage, status } => {
                write!(f, "stage {stage} is {status}, expected running")
            }
            Self::DependenciesIncomplete { stage } => {
                write!(
                    f,
                    "stage {stage} cannot run until its dependencies complete"
                )
            }
        }
    }
}

impl std::error::Error for WorkflowExecutionError {}

/// Mutable execution state for one validated [`WorkflowDag`].
#[derive(Clone, Debug)]
pub struct WorkflowExecution {
    dag: WorkflowDag,
    statuses: Vec<WorkflowStageStatus>,
}

impl WorkflowExecution {
    /// Start every stage as pending.
    pub fn new(dag: WorkflowDag) -> Self {
        let statuses = vec![WorkflowStageStatus::Pending; dag.stage_count()];
        Self { dag, statuses }
    }

    /// The graph being executed.
    pub fn dag(&self) -> &WorkflowDag {
        &self.dag
    }

    /// Current status of one stage.
    pub fn status(&self, id: &str) -> Option<WorkflowStageStatus> {
        self.dag
            .index_by_id
            .get(id)
            .map(|&index| self.statuses[index])
    }

    /// Statuses of every stage in declaration order.
    pub fn statuses(&self) -> Vec<(&str, WorkflowStageStatus)> {
        self.dag
            .stages
            .iter()
            .zip(&self.statuses)
            .map(|(stage, status)| (stage.id.as_str(), *status))
            .collect()
    }

    /// Pending stages whose dependencies all completed.
    ///
    /// At most `max_parallel` stages in total may be running, so the result
    /// also excludes slots already occupied by running stages and never
    /// exceeds the remaining capacity. Stages are returned in declaration
    /// order.
    #[must_use]
    pub fn ready_stages(&self, max_parallel: usize) -> Vec<&WorkflowStageSpec> {
        let running = self
            .statuses
            .iter()
            .filter(|status| **status == WorkflowStageStatus::Running)
            .count();
        let mut available = max_parallel.saturating_sub(running);
        let mut ready = Vec::new();
        for (index, stage) in self.dag.stages.iter().enumerate() {
            if available == 0 {
                break;
            }
            if self.statuses[index] != WorkflowStageStatus::Pending {
                continue;
            }
            if self.dependencies_completed(index) {
                ready.push(stage);
                available -= 1;
            }
        }
        ready
    }

    /// Move a ready pending stage to running.
    pub fn mark_running(&mut self, id: &str) -> Result<(), WorkflowExecutionError> {
        let index = self.stage_index(id)?;
        let status = self.statuses[index];
        if status != WorkflowStageStatus::Pending {
            return Err(WorkflowExecutionError::StageNotPending {
                stage: id.to_owned(),
                status,
            });
        }
        if !self.dependencies_completed(index) {
            return Err(WorkflowExecutionError::DependenciesIncomplete {
                stage: id.to_owned(),
            });
        }
        self.statuses[index] = WorkflowStageStatus::Running;
        Ok(())
    }

    /// Finish a running stage successfully.
    pub fn mark_completed(&mut self, id: &str) -> Result<(), WorkflowExecutionError> {
        let index = self.stage_index(id)?;
        let status = self.statuses[index];
        if status != WorkflowStageStatus::Running {
            return Err(WorkflowExecutionError::StageNotRunning {
                stage: id.to_owned(),
                status,
            });
        }
        self.statuses[index] = WorkflowStageStatus::Completed;
        Ok(())
    }

    /// Fail a running stage and skip every transitive dependent that has not
    /// started yet.
    pub fn mark_failed(&mut self, id: &str) -> Result<(), WorkflowExecutionError> {
        let index = self.stage_index(id)?;
        let status = self.statuses[index];
        if status != WorkflowStageStatus::Running {
            return Err(WorkflowExecutionError::StageNotRunning {
                stage: id.to_owned(),
                status,
            });
        }
        self.statuses[index] = WorkflowStageStatus::Failed;

        let mut queue: VecDeque<usize> = self.dag.dependents[index].iter().copied().collect();
        let mut visited = vec![false; self.statuses.len()];
        visited[index] = true;
        while let Some(current) = queue.pop_front() {
            if visited[current] {
                continue;
            }
            visited[current] = true;
            if self.statuses[current] == WorkflowStageStatus::Pending {
                self.statuses[current] = WorkflowStageStatus::Skipped;
            }
            queue.extend(self.dag.dependents[current].iter().copied());
        }
        Ok(())
    }

    /// Whether every stage reached a terminal status.
    #[must_use]
    pub fn is_finished(&self) -> bool {
        self.statuses.iter().all(|status| status.is_terminal())
    }

    fn stage_index(&self, id: &str) -> Result<usize, WorkflowExecutionError> {
        self.dag
            .index_by_id
            .get(id)
            .copied()
            .ok_or_else(|| WorkflowExecutionError::UnknownStage(id.to_owned()))
    }

    fn dependencies_completed(&self, index: usize) -> bool {
        self.dag.dependencies[index]
            .iter()
            .all(|dependency| self.statuses[*dependency] == WorkflowStageStatus::Completed)
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn stage(id: &str, depends_on: &[&str], write_scope: &[&str]) -> WorkflowStageSpec {
        WorkflowStageSpec {
            id: id.to_owned(),
            depends_on: depends_on.iter().map(|value| (*value).to_owned()).collect(),
            write_scope: write_scope
                .iter()
                .map(|value| (*value).to_owned())
                .collect(),
        }
    }

    fn diamond() -> WorkflowDag {
        WorkflowDag::new(vec![
            stage("prepare", &[], &["src/prepare"]),
            stage("left", &["prepare"], &["src/left"]),
            stage("right", &["prepare"], &["src/right"]),
            stage("join", &["left", "right"], &["src/join"]),
        ])
        .expect("valid diamond")
    }

    fn ids(stages: Vec<&WorkflowStageSpec>) -> Vec<String> {
        stages.into_iter().map(|stage| stage.id.clone()).collect()
    }

    #[test]
    fn rejects_empty_duplicate_and_unknown_shapes() {
        assert_eq!(
            WorkflowDag::new(Vec::new()).expect_err("empty workflow"),
            WorkflowDagError::EmptyStages
        );
        assert_eq!(
            WorkflowDag::new(vec![stage(" ", &[], &[])]).expect_err("empty id"),
            WorkflowDagError::EmptyStageId { index: 0 }
        );
        assert_eq!(
            WorkflowDag::new(vec![stage("a", &[], &[]), stage("a", &[], &[])])
                .expect_err("duplicate id"),
            WorkflowDagError::DuplicateStageId("a".to_owned())
        );
        assert_eq!(
            WorkflowDag::new(vec![stage("a", &["missing"], &[])]).expect_err("unknown dependency"),
            WorkflowDagError::UnknownDependency {
                stage: "a".to_owned(),
                dependency: "missing".to_owned(),
            }
        );
        assert_eq!(
            WorkflowDag::new(vec![stage("a", &["a", "a"], &[])]).expect_err("duplicate dependency"),
            WorkflowDagError::DuplicateDependency {
                stage: "a".to_owned(),
                dependency: "a".to_owned(),
            }
        );
    }

    #[test]
    fn native_preflight_matches_public_workflow_validation_errors() {
        assert_eq!(
            validate_workflow_definition(
                vec![
                    stage("build", &[], &["src"]),
                    stage("test", &["build"], &["tests"]),
                ],
                &["startup".to_owned(), "startup".to_owned()],
            ),
            Ok(())
        );
        assert_eq!(
            validate_workflow_definition(
                vec![stage("bad.id", &[], &[])],
                &["startup".to_owned()],
            ),
            Err(
                "Workflow task IDs must be unique, with 1–64 letters, digits, underscores or hyphens"
                    .to_owned()
            )
        );
        assert_eq!(
            validate_workflow_definition(
                vec![
                    stage("a", &[], &[]),
                    stage("b", &[], &["src"]),
                    stage("c", &[], &["src/file"]),
                ],
                &["startup"; 3].map(str::to_owned),
            ),
            Err("Concurrent tasks b and c have overlapping write scopes".to_owned())
        );
        assert_eq!(
            validate_workflow_definition(vec![stage("a", &[], &[])], &["any-failure".to_owned()],),
            Err("Workflows allow only startup retries".to_owned())
        );
    }

    #[test]
    fn rejects_dependency_cycles() {
        let error = WorkflowDag::new(vec![
            stage("a", &[], &[]),
            stage("b", &["c"], &[]),
            stage("c", &["b"], &[]),
        ])
        .expect_err("cycle");
        assert_eq!(
            error,
            WorkflowDagError::DependencyCycle {
                stages: vec!["b".to_owned(), "c".to_owned()],
            }
        );

        let error = WorkflowDag::new(vec![stage("self", &["self"], &[])]).expect_err("self cycle");
        assert!(matches!(error, WorkflowDagError::DependencyCycle { .. }));
    }

    #[test]
    fn rejects_overlapping_write_scopes_without_ordering() {
        let error = WorkflowDag::new(vec![
            stage("writer", &[], &["src/Workflows/"]),
            stage("reader", &[], &["src/workflows/stage.rs"]),
        ])
        .expect_err("overlap");
        assert_eq!(
            error,
            WorkflowDagError::OverlappingWriteScopes {
                first: "writer".to_owned(),
                second: "reader".to_owned(),
            }
        );

        let error = WorkflowDag::new(vec![
            stage("everything", &[], &["."]),
            stage("docs", &[], &["docs"]),
        ])
        .expect_err("root overlaps");
        assert!(matches!(
            error,
            WorkflowDagError::OverlappingWriteScopes { .. }
        ));

        let error = WorkflowDag::new(vec![
            stage("first", &[], &["src/./nested\\"]),
            stage("second", &[], &["SRC/nested/file.rs"]),
        ])
        .expect_err("normalized paths overlap");
        assert!(matches!(
            error,
            WorkflowDagError::OverlappingWriteScopes { .. }
        ));
    }

    #[test]
    fn accepts_write_scopes_separated_by_dependency_edges() {
        let dag = WorkflowDag::new(vec![
            stage("plan", &[], &["."]),
            stage("implement", &["plan"], &["src"]),
            stage("verify", &["implement"], &["src"]),
        ])
        .expect("happens-before ordering permits shared scopes");
        assert_eq!(dag.stage_count(), 3);
        assert_eq!(dag.stage("verify").expect("verify").id, "verify");
    }

    #[test]
    fn empty_write_scopes_are_read_only() {
        let dag = WorkflowDag::new(vec![
            stage("first_read", &[], &[]),
            stage("second_read", &[], &[]),
            stage("writer", &[], &["src"]),
            stage("other_writer", &[], &["tests"]),
        ])
        .expect("read-only stages never conflict");
        assert_eq!(WorkflowExecution::new(dag).ready_stages(4).len(), 4);
    }

    #[test]
    fn rejects_unsafe_write_scopes() {
        for scope in [
            "/absolute",
            "../outside",
            "src/*.rs",
            "src/{a,b}",
            "C:/repo",
            "",
        ] {
            let error = WorkflowDag::new(vec![stage("a", &[], &[scope])])
                .expect_err("unsafe scope must be rejected");
            assert!(
                matches!(error, WorkflowDagError::InvalidWriteScope { .. }),
                "{scope:?} should be rejected"
            );
        }
    }

    #[test]
    fn diamond_runs_in_dependency_order() {
        let mut execution = WorkflowExecution::new(diamond());
        assert!(!execution.is_finished());
        assert_eq!(ids(execution.ready_stages(4)), ["prepare"]);
        execution.mark_running("prepare").expect("run prepare");
        assert!(execution.ready_stages(4).is_empty());
        execution
            .mark_completed("prepare")
            .expect("complete prepare");
        assert_eq!(ids(execution.ready_stages(4)), ["left", "right"]);

        execution.mark_running("left").expect("run left");
        execution.mark_running("right").expect("run right");
        assert!(
            execution.ready_stages(4).is_empty(),
            "join waits for both parents"
        );
        execution.mark_completed("left").expect("complete left");
        assert!(execution.ready_stages(4).is_empty());
        execution.mark_completed("right").expect("complete right");
        assert_eq!(ids(execution.ready_stages(4)), ["join"]);

        execution.mark_running("join").expect("run join");
        execution.mark_completed("join").expect("complete join");
        assert!(execution.is_finished());
        assert_eq!(
            execution.status("join"),
            Some(WorkflowStageStatus::Completed)
        );
    }

    #[test]
    fn scheduling_does_not_depend_on_declaration_order() {
        let mut execution = WorkflowExecution::new(
            WorkflowDag::new(vec![
                stage("join", &["left", "right"], &["out"]),
                stage("left", &["start"], &["left"]),
                stage("right", &["start"], &["right"]),
                stage("start", &[], &["start"]),
            ])
            .expect("declaration order is irrelevant"),
        );
        assert_eq!(ids(execution.ready_stages(8)), ["start"]);
        execution.mark_running("start").expect("run start");
        execution.mark_completed("start").expect("complete start");
        assert_eq!(ids(execution.ready_stages(8)), ["left", "right"]);
        assert_eq!(execution.statuses().len(), 4);
    }

    #[test]
    fn ready_stages_respects_the_parallel_cap() {
        let dag = WorkflowDag::new(vec![
            stage("a", &[], &["a"]),
            stage("b", &[], &["b"]),
            stage("c", &[], &["c"]),
        ])
        .expect("disjoint scopes");
        let mut execution = WorkflowExecution::new(dag);
        assert_eq!(ids(execution.ready_stages(2)), ["a", "b"]);
        execution.mark_running("a").expect("run a");
        execution.mark_running("b").expect("run b");
        assert!(
            execution.ready_stages(2).is_empty(),
            "two running stages fill the cap"
        );
        assert_eq!(ids(execution.ready_stages(3)), ["c"]);
        execution.mark_running("c").expect("run c");
        assert!(execution.ready_stages(8).is_empty());
        assert!(execution.ready_stages(0).is_empty());

        execution.mark_completed("a").expect("complete a");
        assert!(
            execution.ready_stages(8).is_empty(),
            "c is already running, not ready again"
        );
        execution.mark_completed("b").expect("complete b");
        execution.mark_completed("c").expect("complete c");
        assert!(execution.is_finished());
    }

    #[test]
    fn failure_skips_every_transitive_dependent() {
        let mut execution = WorkflowExecution::new(diamond());
        execution.mark_running("prepare").expect("run prepare");
        execution
            .mark_completed("prepare")
            .expect("complete prepare");
        execution.mark_running("left").expect("run left");
        execution.mark_failed("left").expect("fail left");

        assert_eq!(execution.status("left"), Some(WorkflowStageStatus::Failed));
        assert_eq!(execution.status("join"), Some(WorkflowStageStatus::Skipped));
        assert_eq!(
            execution.status("right"),
            Some(WorkflowStageStatus::Pending),
            "an independent sibling is unaffected"
        );
        assert_eq!(ids(execution.ready_stages(4)), ["right"]);
        execution.mark_running("right").expect("run right");
        execution.mark_completed("right").expect("complete right");
        assert!(execution.is_finished());
        assert_eq!(execution.status("join"), Some(WorkflowStageStatus::Skipped));
    }

    #[test]
    fn failure_skips_transitive_dependents_in_a_chain() {
        let mut execution = WorkflowExecution::new(
            WorkflowDag::new(vec![
                stage("a", &[], &["a"]),
                stage("b", &["a"], &["b"]),
                stage("c", &["b"], &["c"]),
            ])
            .expect("chain"),
        );
        execution.mark_running("a").expect("run a");
        execution.mark_failed("a").expect("fail a");
        assert_eq!(execution.status("b"), Some(WorkflowStageStatus::Skipped));
        assert_eq!(execution.status("c"), Some(WorkflowStageStatus::Skipped));
        assert!(execution.ready_stages(8).is_empty());
        assert!(execution.is_finished());
    }

    #[test]
    fn execution_rejects_invalid_transitions() {
        let mut execution = WorkflowExecution::new(diamond());
        assert_eq!(
            execution.mark_running("left"),
            Err(WorkflowExecutionError::DependenciesIncomplete {
                stage: "left".to_owned(),
            })
        );
        assert_eq!(
            execution.mark_completed("prepare"),
            Err(WorkflowExecutionError::StageNotRunning {
                stage: "prepare".to_owned(),
                status: WorkflowStageStatus::Pending,
            })
        );
        assert_eq!(
            execution.mark_failed("prepare"),
            Err(WorkflowExecutionError::StageNotRunning {
                stage: "prepare".to_owned(),
                status: WorkflowStageStatus::Pending,
            })
        );
        execution.mark_running("prepare").expect("run prepare");
        assert_eq!(
            execution.mark_running("prepare"),
            Err(WorkflowExecutionError::StageNotPending {
                stage: "prepare".to_owned(),
                status: WorkflowStageStatus::Running,
            })
        );
        assert_eq!(
            execution.mark_running("missing"),
            Err(WorkflowExecutionError::UnknownStage("missing".to_owned()))
        );
        assert_eq!(execution.status("missing"), None);
        assert_eq!(execution.dag().stage_count(), 4);
    }

    #[test]
    fn stage_specs_round_trip_through_json() {
        let spec = stage("draft", &["outline"], &["src/workflow_dag.rs"]);
        let json = serde_json::to_string(&spec).expect("serialize");
        let decoded: WorkflowStageSpec = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded, spec);

        let minimal: WorkflowStageSpec =
            serde_json::from_str(r#"{"id":"read-only"}"#).expect("defaults");
        assert!(minimal.depends_on.is_empty());
        assert!(minimal.write_scope.is_empty());
        assert_eq!(
            serde_json::to_string(&WorkflowStageStatus::Skipped).expect("status"),
            "\"skipped\""
        );
    }
}
