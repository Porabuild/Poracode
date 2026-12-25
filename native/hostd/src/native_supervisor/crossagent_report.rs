//! What a lead reads back about a run.

use poracode_supervisor::{SubagentRun, SubagentRunStatus};
use serde_json::{Value, json};

use super::subagent_runs::record::RunRecord;

/// Tail of a working run's output a check returns.
const RUNNING_TAIL: usize = 1_000;
/// Tail of a settled run's output.
const SETTLED_TAIL: usize = 16_000;
/// Tail of each attempt echoed in `attempts`.
const ATTEMPT_TAIL: usize = 2_000;

/// How much of a run one read asks for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ReadOptions {
    pub(crate) full: bool,
    /// `output_mode=progress`: show narration while the run works, and the
    /// output of a compact run instead of its report.
    pub(crate) progress: bool,
    /// UTF-16 units the caller has already read.
    pub(crate) after: usize,
    pub(crate) trace: bool,
}

/// The read options of a call. `run_id` picks that run's own cursor.
pub(crate) fn read_options(args: &Value, run_id: Option<&str>) -> Result<ReadOptions, String> {
    let progress = match args.get("output_mode") {
        None => false,
        Some(mode) => match mode.as_str() {
            Some("quiet") => false,
            Some("progress") => true,
            _ => return Err("output_mode must be quiet or progress".into()),
        },
    };
    if args
        .get("include_trace")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err("include_trace must be a boolean".into());
    }
    let full = args["full_output"] == true;
    let cursor = |value: &Value| value.as_u64().map(|value| value as usize);
    Ok(ReadOptions {
        full,
        progress,
        after: if full {
            0
        } else {
            run_id
                .and_then(|id| cursor(&args["after_output_chars_by_run"][id]))
                .or_else(|| cursor(&args["after_output_chars"]))
                .unwrap_or(0)
        },
        trace: args["include_trace"] == true,
    })
}

/// The last `max` UTF-16 units of `text`, and how many units that is.
fn tail(text: &str, max: usize) -> (&str, usize) {
    let mut units = 0;
    let mut start = text.len();
    for (index, ch) in text.char_indices().rev() {
        if units + ch.len_utf16() > max {
            break;
        }
        units += ch.len_utf16();
        start = index;
    }
    (&text[start..], units)
}

fn omitted(count: usize, shown: &str) -> String {
    format!(
        "[…{count} earlier chars omitted — pass full_output=true for the complete output]\n{shown}"
    )
}

fn clip(text: &str, max: usize) -> String {
    let total = text.encode_utf16().count();
    let (shown, units) = tail(text, max);
    if units < total {
        omitted(total - units, shown)
    } else {
        shown.to_owned()
    }
}

/// `run` carries as much of the transcript as the caller fetched; `budget`
/// bounds what one answer may hold for this run.
pub(crate) fn report(
    run: &SubagentRun,
    record: Option<&RunRecord>,
    pending: usize,
    options: ReadOptions,
    budget: usize,
) -> Value {
    let status = run.status();
    let running = status == SubagentRunStatus::Running;
    let retained = run.transcript_tail();
    let retained_units = retained.encode_utf16().count();
    let total = record.map_or(retained_units, |record| record.total.max(retained_units));
    let mut value = json!({"run_id":run.run_id(),"status":status.as_str()});
    let attempts = record
        .filter(|record| record.planned.len() > 1)
        .map(|record| record.attempts(status))
        .unwrap_or_default();
    let compact =
        record.is_some_and(|record| record.spec.compact) && !options.full && !options.progress;
    let quiet = !options.full && !options.progress && running;
    if compact || quiet {
        value["output"] = json!("");
        value["total_output_chars"] = json!(options.after.min(total));
        if compact && let Some(report) = record.and_then(|record| record.report(status)) {
            match report {
                Ok(result) => value["result"] = result,
                Err(error) => value["result_error"] = json!(error),
            }
        }
    } else if options.full {
        let cap = budget.max(1);
        let mut output = clip(retained, cap);
        if run.transcript_truncated() && retained_units <= cap {
            output.insert_str(0, "[Earlier output is no longer retained.]\n");
        }
        value["output"] = json!(output);
    } else {
        let cap = budget.min(if running { RUNNING_TAIL } else { SETTLED_TAIL });
        // A read from the start shows the output as it reads now; a later one
        // continues from what the caller has already counted.
        let wanted = match options.after {
            0 => record.map_or(total, RunRecord::shown),
            after => total.saturating_sub(after),
        };
        let (shown, units) = tail(retained, cap.min(wanted));
        value["output"] = json!(if units < wanted {
            omitted(wanted - units, shown)
        } else {
            shown.to_owned()
        });
        value["total_output_chars"] = json!(total);
    }
    if pending > 0 {
        value["pending_requests"] = json!(pending);
    }
    if let Some(error) = record.and_then(|record| record.error(status)) {
        value["error"] = error;
    }
    if !attempts.is_empty() {
        value["attempts"] = attempts
            .iter()
            .enumerate()
            .map(|(index, attempt)| {
                let output = if options.full {
                    attempt.output.clone()
                } else if compact || quiet {
                    String::new()
                } else {
                    clip(&attempt.output, ATTEMPT_TAIL)
                };
                let mut entry = json!({"attempt":index + 1,"provider":attempt.provider,
                    "model":attempt.model,"status":attempt.status.as_str(),"output":output});
                if let Some(error) = &attempt.error {
                    entry["error"] = json!(error);
                }
                if attempt.side_effects {
                    entry["may_have_side_effects"] = json!(true);
                }
                entry
            })
            .collect();
    }
    if options.trace
        && let Some(record) = record
    {
        value["trace"] = record.trace(status);
    }
    value
}
