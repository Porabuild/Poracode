//! The background-task reports `agy` writes into its reply.
//!
//! A command or timer that finishes later is told to the model, which streams
//! the report back as reply text in one of several shapes. They are taken out
//! of the text here; a block split across chunks is held until it closes.

use std::sync::LazyLock;

use regex::Regex;

/// A block this long is not a report; it is shown as text.
const MAX_HELD_BYTES: usize = 256 * 1024;
const EXITED_LINE: &str = "The task exited with the following message:";
const PREAMBLE: &str = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
const UPDATE_HEADING: &str = "Background Task Update:";
const OPEN_TASK: &str = "<task_notification>";
const OPEN_SYSTEM: &str = "<SYSTEM_MESSAGE>";
const OPEN_RECEIVED: &str = "<received_message>";
const OPEN_METADATA: &str = "<task_metadata>";
const CLOSE_METADATA: &str = "</task_metadata>";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    Start,
    Progress,
    Finish,
}

#[derive(Debug, PartialEq)]
pub(super) struct Report {
    pub(super) task_id: String,
    /// Set for a finished task: 0 unless the report says otherwise.
    pub(super) exit_code: Option<i64>,
    pub(super) output: String,
    pub(super) command: Option<String>,
    pub(super) duration_ms: Option<u64>,
    pub(super) phase: Phase,
}

#[derive(Debug, PartialEq)]
pub(super) enum Piece {
    Text(String),
    Report(Report),
}

#[derive(Default)]
struct Body {
    task_id: Option<String>,
    exit_code: Option<i64>,
    failed: bool,
    output: String,
    command: Option<String>,
    duration_ms: Option<u64>,
    phase: Option<Phase>,
}

impl Body {
    fn report(self) -> Option<Report> {
        let phase = self.phase.unwrap_or(Phase::Finish);
        let exit_code = (phase == Phase::Finish || self.exit_code.is_some())
            .then(|| self.exit_code.unwrap_or(i64::from(self.failed)));
        Some(Report {
            task_id: self.task_id?,
            exit_code,
            output: self.output,
            command: self.command,
            duration_ms: self.duration_ms,
            phase,
        })
    }
}

macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new($source).ok());
    };
}

pattern!(TASK_ID, r#"(?i)Task\s+id\s*["']?([^"'\s]+)["']?"#);
pattern!(SENDER, r"(?i)sender=(\S+)");
pattern!(HEADER_TASK, r"(?i)Task\s+(\S+)");
pattern!(
    EXIT,
    r"(?i)(?:exited\s+with\s+code|exit\s+code|code)\s+(\d+)"
);
pattern!(LOG_LINE, r"(?m)^Log:\s*file://[^\r\n]*$");
pattern!(FAIL_WORD, r"(?i)fail|error");
pattern!(
    FINISHED_WORD,
    r"(?i)\b(?:finished|completed|failed|exited)\b"
);
pattern!(PROGRESS_WORD, r"(?i)\b(?:updated|still running)\b");
pattern!(STARTED_WORD, r"(?i)\b(?:started|is running)\b");
pattern!(
    CLASSIC_HEADER,
    r"(?i)^Task\s+\S+\s+(?:started|updated|is running|finished|completed|failed|exited)\b|finished with the following output"
);
pattern!(UPDATE_LINE, r"(?im)^#{1,6}\s*Background Task Update:");
pattern!(
    REPORT_LINE,
    r"(?im)^(?:\*\*)?background task (?:started|updated|update|completed):"
);
pattern!(
    REPORT_HEADING,
    r"(?i)^\*{0,2}Background task (started|updated|update|completed):\*{0,2}"
);
pattern!(REPORT_ID, r"(?i)\(\s*task id:\s*([^)]+?)\s*\)\.?");
pattern!(REPORT_EXIT, r"(?i)^Exit code:\s*(-?\d+)\.?$");
pattern!(REPORT_DURATION, r"(?i)^Duration:\s*([\d.]+)\s*seconds?\.?$");
pattern!(REPORT_OUTPUT, r"(?i)^Output:\s*(.*)$");
pattern!(FENCE_CLOSE, r"(?m)^```[ \t]*\r?$");
pattern!(META_ID, r"(?im)^\s*task_id:\s*(\S+)");
pattern!(HEADING_TICKED, r"(?i)Background Task Update:\s*`([^`]+)`");
pattern!(HEADING_ID, r"(?i)Background Task Update:\s*(\S+)");
pattern!(META_STATUS, r"(?im)^\s*status:\s*(\S+)");
pattern!(META_EXIT, r"(?im)^\s*exit_code:\s*(-?\d+)");
pattern!(
    SUCCESS_STATUS,
    r"(?i)^(exited|completed|success|ok|succeeded)$"
);
pattern!(
    FAILED_STATUS,
    r"(?i)^(failed|error|cancelled|canceled|killed)$"
);
pattern!(
    RUNNING_STATUS,
    r"(?i)^(running|in_progress|started|pending|background)$"
);
pattern!(FENCE_END, r"(?:\r?\n)?```[ \t]*(?:\r?\n)*$");
pattern!(
    TRUNCATED_BODY,
    r"(?i)completed with|failed with|Output:|exited with code|finished with result|finished with the following output|content=Task id"
);
pattern!(
    TRUNCATED_UPDATE,
    r"(?i)The task exited|task_id:|exit_code:|<task_metadata>"
);

fn is_match(pattern: &LazyLock<Option<Regex>>, text: &str) -> bool {
    pattern.as_ref().is_some_and(|regex| regex.is_match(text))
}

fn capture<'a>(pattern: &LazyLock<Option<Regex>>, text: &'a str) -> Option<&'a str> {
    let found = pattern.as_ref()?.captures(text)?;
    found.get(1).map(|group| group.as_str())
}

fn find(pattern: &LazyLock<Option<Regex>>, text: &str) -> Option<usize> {
    pattern.as_ref()?.find(text).map(|found| found.start())
}

/// Where `needle`, in ASCII, first occurs in any case.
fn find_folded(text: &str, needle: &str) -> Option<usize> {
    text.as_bytes()
        .windows(needle.len())
        .position(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
}

/// The text under a `label` line, up to the first of `ends` at a line start.
fn section<'a>(text: &'a str, label: &str, ends: &[&str]) -> &'a str {
    let at_line = |text: &str, label: &str| {
        std::iter::once(0)
            .chain(text.match_indices('\n').map(|(at, _)| at + 1))
            .find(|at| text[*at..].starts_with(label))
    };
    let Some(start) = at_line(text, label) else {
        return "";
    };
    let rest = text[start..].split_once('\n').map_or("", |(_, rest)| rest);
    let end = ends
        .iter()
        .filter_map(|end| at_line(rest, end))
        .min()
        .unwrap_or(rest.len());
    rest[..end].trim()
}

/// The inside of a `<task_notification>`, `<SYSTEM_MESSAGE>` or
/// `<received_message>` block.
fn parse_body(body: &str) -> Body {
    let body = body.trim();
    let header = body.split(['\r', '\n']).next().unwrap_or("");
    let system_id = capture(&TASK_ID, body);
    let sender = capture(&SENDER, body);
    let classic = capture(&HEADER_TASK, header);
    let task_id = system_id
        .or_else(|| classic.filter(|id| !id.eq_ignore_ascii_case("id")))
        .or(sender)
        .map(str::to_owned);
    let exit_code = capture(&EXIT, body).and_then(|code| code.parse().ok());
    let system = system_id.is_some() || sender.is_some() || body.contains("[Message]");

    let output = if body.contains("Stdout:") || body.contains("Stderr:") {
        let out = section(body, "Stdout:", &["Stderr:", "Log:"]);
        let err = section(body, "Stderr:", &["Log:"]);
        match (out.is_empty(), err.is_empty()) {
            (false, false) => format!("{out}\n{err}"),
            (false, true) => out.to_owned(),
            _ => err.to_owned(),
        }
    } else if let Some((_, rest)) = body.split_once("Output:") {
        match find(&LOG_LINE, rest) {
            Some(log) => rest[..log].trim().to_owned(),
            None => rest.to_owned(),
        }
    } else if system {
        String::new()
    } else if classic.is_some() {
        body.lines().skip(1).collect::<Vec<_>>().join("\n")
    } else {
        body.to_owned()
    };
    let output = LOG_LINE.as_ref().map_or_else(
        || output.clone(),
        |log| log.replace_all(&output, "").into_owned(),
    );

    let failed = match exit_code {
        Some(code) => code != 0,
        None => is_match(&FAIL_WORD, if system { body } else { header }),
    };
    let phase = if is_match(&FINISHED_WORD, header) {
        Some(Phase::Finish)
    } else if is_match(&PROGRESS_WORD, header) {
        Some(Phase::Progress)
    } else {
        is_match(&STARTED_WORD, header).then_some(Phase::Start)
    };
    Body {
        task_id,
        exit_code,
        failed,
        output: output.trim().to_owned(),
        phase,
        ..Body::default()
    }
}

/// Whether a `<received_message>` body is a task report rather than prose.
fn is_classic_report(body: &str) -> bool {
    let header = body.trim_start().split(['\r', '\n']).next().unwrap_or("");
    is_match(&CLASSIC_HEADER, header.trim())
}

/// The command output of a markdown update: between the exit line and the
/// metadata, without one wrapping fence.
fn update_output(block: &str) -> String {
    let Some(at) = find_folded(block, EXITED_LINE) else {
        return String::new();
    };
    let mut rest = block[at + EXITED_LINE.len()..].trim_start();
    let meta = find_folded(rest, OPEN_METADATA);
    if let Some(meta) = meta {
        rest = &rest[..meta];
    }
    let fenced = rest.trim_start();
    if fenced.starts_with("```")
        && let Some((opener, body)) = fenced.split_once('\n')
        && !opener[3..].contains('`')
    {
        rest = body;
        // Without the footer the last fence may belong to the output.
        if meta.is_some()
            && let Some(end) = find(&FENCE_END, rest)
        {
            rest = &rest[..end];
        }
    }
    let rest = rest.strip_suffix('\n').unwrap_or(rest);
    rest.strip_suffix('\r').unwrap_or(rest).to_owned()
}

/// A `# Background Task Update` block, which may still be missing pieces.
fn parse_update(block: &str) -> Body {
    let meta = find_folded(block, OPEN_METADATA).map_or("", |at| {
        let after = &block[at + OPEN_METADATA.len()..];
        find_folded(after, CLOSE_METADATA).map_or(after, |end| &after[..end])
    });
    let task_id = capture(&META_ID, meta)
        .or_else(|| capture(&HEADING_TICKED, block))
        .or_else(|| capture(&HEADING_ID, block))
        .map(str::to_owned);
    let status = capture(&META_STATUS, meta).unwrap_or("");
    let success = is_match(&SUCCESS_STATUS, status);
    let failed_status = is_match(&FAILED_STATUS, status);
    let exit_code: Option<i64> = capture(&META_EXIT, meta)
        .and_then(|code| code.parse().ok())
        .or_else(|| success.then_some(0));
    let phase = if find_folded(block, EXITED_LINE).is_some() {
        Phase::Finish
    } else if is_match(&RUNNING_STATUS, status) {
        Phase::Progress
    } else if success || failed_status || exit_code.is_some() {
        Phase::Finish
    } else {
        Phase::Progress
    };
    Body {
        task_id,
        exit_code,
        failed: exit_code.map_or(failed_status, |code| code != 0),
        output: update_output(block),
        phase: Some(phase),
        ..Body::default()
    }
}

/// The first line of `text` without its ending, and where the next one starts.
fn line(text: &str) -> (&str, usize) {
    match text.find(['\r', '\n']) {
        Some(end) => {
            let width = if text[end..].starts_with("\r\n") {
                2
            } else {
                1
            };
            (&text[..end], end + width)
        }
        None => (text, text.len()),
    }
}

/// The `Output:` of a report, fenced or running to the end of what has come.
fn report_output(text: &str) -> (&str, usize, bool) {
    let mut start = 0;
    while start < text.len() {
        let (first, next) = line(&text[start..]);
        if !first.trim().is_empty() {
            break;
        }
        start += next;
    }
    let (opener, next) = line(&text[start..]);
    if !opener.starts_with("```") || opener[3..].contains('`') {
        return (&text[start..], text.len(), false);
    }
    let body = start + next;
    let Some(closer) = find(&FENCE_CLOSE, &text[body..]) else {
        return (&text[body..], text.len(), false);
    };
    let output = &text[body..body + closer];
    let output = output.strip_suffix('\n').unwrap_or(output);
    let output = output.strip_suffix('\r').unwrap_or(output);
    let (_, after) = line(&text[body + closer..]);
    (output, body + closer + after, true)
}

/// A `**Background task started|update|completed:**` report at the start of
/// `text`: what it says, where it ends and whether all of it has come.
fn parse_report(text: &str) -> (Body, usize, bool) {
    let (first, next) = line(text);
    let Some(verb) = capture(&REPORT_HEADING, first.trim_start()) else {
        return (Body::default(), 0, false);
    };
    let phase = match verb.to_ascii_lowercase().as_str() {
        "started" => Phase::Start,
        "update" | "updated" => Phase::Progress,
        _ => Phase::Finish,
    };
    let command = REPORT_HEADING.as_ref().map(|heading| {
        let rest = heading.replace(first.trim_start(), "");
        let rest = REPORT_ID
            .as_ref()
            .map_or_else(|| rest.to_string(), |id| id.replace(&rest, "").into_owned());
        rest.trim()
            .trim_end_matches(|c: char| c == '.' || c.is_whitespace())
            .to_owned()
    });
    let mut body = Body {
        task_id: capture(&REPORT_ID, first).map(|id| id.trim().to_owned()),
        command: command.filter(|command| !command.is_empty()),
        phase: Some(phase),
        ..Body::default()
    };
    let mut at = next;
    while at < text.len() {
        let (current, width) = line(&text[at..]);
        if current.trim().is_empty() {
        } else if let Some(code) = capture(&REPORT_EXIT, current) {
            body.exit_code = code.parse().ok();
            body.failed = body.exit_code.is_some_and(|code| code != 0);
        } else if let Some(seconds) = capture(&REPORT_DURATION, current) {
            body.duration_ms = seconds
                .parse::<f64>()
                .ok()
                .and_then(|seconds| std::time::Duration::try_from_secs_f64(seconds).ok())
                .and_then(|duration| u64::try_from(duration.as_millis()).ok());
        } else if let Some(inline) = capture(&REPORT_OUTPUT, current) {
            let start = if inline.is_empty() {
                at + width
            } else {
                at + current.len() - inline.len()
            };
            let (output, end, complete) = report_output(&text[start..]);
            body.output = output.to_owned();
            return (body, start + end, complete);
        } else {
            let complete = body.task_id.is_some();
            return (body, at, complete);
        }
        at += width;
    }
    let complete = phase == Phase::Start && body.task_id.is_some();
    (body, at, complete)
}

/// Where a markdown update starts. Metadata alone, as in an example, is prose;
/// with its exit line before it the heading was only lost.
fn update_start(text: &str) -> Option<usize> {
    if let Some(at) = find(&UPDATE_LINE, text) {
        return Some(at);
    }
    let meta = find_folded(text, OPEN_METADATA)?;
    let exited = find_folded(&text[..meta], EXITED_LINE)?;
    (exited == 0 || text[..exited].ends_with('\n')).then_some(exited)
}

/// The start of a report opener that the end of `text` may be cut inside.
fn partial_opener(text: &str) -> Option<usize> {
    const OPENERS: [(&str, usize, bool); 12] = [
        (OPEN_TASK, 2, false),
        (OPEN_SYSTEM, 2, false),
        (OPEN_RECEIVED, 2, false),
        (PREAMBLE, 2, false),
        (OPEN_METADATA, 2, true),
        ("# Background Task Update:", 5, true),
        ("**Background task completed:", 6, true),
        ("Background task completed:", 18, true),
        ("**Background task started:", 6, true),
        ("Background task started:", 18, true),
        ("**Background task update:", 6, true),
        ("Background task update:", 18, true),
    ];
    let bytes = text.as_bytes();
    let mut best: Option<usize> = OPENERS
        .iter()
        .filter_map(|(opener, least, folded)| {
            let longest = bytes.len().min(opener.len() - 1);
            (*least..=longest).rev().find_map(|length| {
                let tail = &bytes[bytes.len() - length..];
                let head = &opener.as_bytes()[..length];
                let same = if *folded {
                    tail.eq_ignore_ascii_case(head)
                } else {
                    tail == head
                };
                same.then(|| bytes.len() - length)
            })
        })
        .min();
    // `# Bac` of a heading with more than one `#`.
    let last = text.rfind('\n').map_or(0, |at| at + 1);
    let line = &text[last..];
    let marks = line.len() - line.trim_start_matches('#').len();
    let rest = line[marks..].trim_start();
    if (1..=6).contains(&marks)
        && line[marks..].starts_with(char::is_whitespace)
        && rest.len() >= 3
        && UPDATE_HEADING
            .get(..rest.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(rest))
    {
        best = Some(best.map_or(last, |best| best.min(last)));
    }
    best
}

fn may_report(text: &str) -> bool {
    text.contains("<task")
        || text.contains("<SYSTEM_MESSAGE")
        || text.contains("<received")
        || find_folded(text, "Background Task ").is_some()
        || partial_opener(text).is_some()
}

#[derive(Clone, Copy)]
enum Block {
    Task,
    System,
    Received,
    Update,
    Report,
}

fn push_text(pieces: &mut Vec<Piece>, text: &str) {
    if text.is_empty() {
        return;
    }
    match pieces.last_mut() {
        Some(Piece::Text(held)) => held.push_str(text),
        _ => pieces.push(Piece::Text(text.to_owned())),
    }
}

/// Splits `text` into prose and complete reports, and returns where a block
/// that has not closed starts.
fn scan(text: &str, pieces: &mut Vec<Piece>) -> Option<usize> {
    let lead = &PREAMBLE[..PREAMBLE.find(OPEN_SYSTEM).unwrap_or(0)];
    let mut cursor = 0;
    while cursor < text.len() {
        let rest = &text[cursor..];
        let system = rest.find(OPEN_SYSTEM).map(|open| {
            // The preamble quotes the tag; its words belong to the report.
            let start = if rest[..open].ends_with(lead) {
                open - lead.len()
            } else {
                open
            };
            (start, open + OPEN_SYSTEM.len(), Block::System)
        });
        let candidates = [
            rest.find(OPEN_TASK)
                .map(|at| (at, at + OPEN_TASK.len(), Block::Task)),
            system,
            rest.find(OPEN_RECEIVED)
                .map(|at| (at, at + OPEN_RECEIVED.len(), Block::Received)),
            update_start(rest).map(|at| (at, at, Block::Update)),
            find(&REPORT_LINE, rest).map(|at| (at, at, Block::Report)),
        ];
        let Some((start, body, block)) = candidates.into_iter().flatten().min_by_key(|c| c.0)
        else {
            break;
        };
        push_text(pieces, &rest[..start]);
        let (report, end) = match block {
            Block::Report => {
                let (parsed, end, complete) = parse_report(&rest[start..]);
                if !complete {
                    return Some(cursor + start);
                }
                (parsed.report(), start + end)
            }
            Block::Update => {
                let Some(close) = find_folded(&rest[body..], CLOSE_METADATA) else {
                    return Some(cursor + start);
                };
                let end = body + close + CLOSE_METADATA.len();
                (parse_update(&rest[start..end]).report(), end)
            }
            Block::Task | Block::System | Block::Received => {
                let close = match block {
                    Block::Task => "</task_notification>",
                    Block::System => "</SYSTEM_MESSAGE>",
                    _ => "</received_message>",
                };
                let Some(found) = rest[body..].find(close) else {
                    return Some(cursor + start);
                };
                let inner = &rest[body..body + found];
                let report = (!matches!(block, Block::Received) || is_classic_report(inner))
                    .then(|| parse_body(inner).report())
                    .flatten();
                (report, body + found + close.len())
            }
        };
        match report {
            Some(report) => pieces.push(Piece::Report(report)),
            // A system or task block without a task is the harness's, not the
            // reply's; the other shapes can be prose.
            None if matches!(block, Block::Task | Block::System) => {}
            None => push_text(pieces, &rest[start..end]),
        }
        cursor += end;
    }
    push_text(pieces, &text[cursor..]);
    None
}

#[derive(Default)]
pub(super) struct Scanner {
    held: String,
}

impl Scanner {
    pub(super) fn push(&mut self, chunk: &str) -> Vec<Piece> {
        if self.held.is_empty() && !may_report(chunk) {
            return vec![Piece::Text(chunk.to_owned())];
        }
        let text = std::mem::take(&mut self.held) + chunk;
        let mut pieces = Vec::new();
        if let Some(open) = scan(&text, &mut pieces) {
            if text.len() - open > MAX_HELD_BYTES {
                push_text(&mut pieces, &text[open..]);
            } else {
                text[open..].clone_into(&mut self.held);
            }
        } else if let Some(Piece::Text(tail)) = pieces.last_mut()
            && let Some(start) = partial_opener(tail)
        {
            tail[start..].clone_into(&mut self.held);
            tail.truncate(start);
            if tail.is_empty() {
                pieces.pop();
            }
        }
        pieces
    }

    /// Reads what is still held at the end of a turn: a cut report with a task
    /// id counts, anything else is shown, but not a bare opener.
    pub(super) fn flush(&mut self) -> Vec<Piece> {
        let held = std::mem::take(&mut self.held);
        if held.is_empty() {
            return Vec::new();
        }
        let system = held
            .find(OPEN_SYSTEM)
            .filter(|_| held.starts_with(OPEN_SYSTEM) || held.starts_with("The following is a "));
        let report_at = find(&REPORT_LINE, &held).filter(|at| held[..*at].trim().is_empty());
        let update = find(&UPDATE_LINE, &held) == Some(0)
            || find_folded(held.trim_start(), OPEN_METADATA) == Some(0)
            || find_folded(held.trim_start(), EXITED_LINE) == Some(0);
        let mut pieces = Vec::new();
        let text: &str = if let Some(body) = held.strip_prefix(OPEN_RECEIVED) {
            match is_classic_report(body)
                .then(|| parse_body(body).report())
                .flatten()
            {
                Some(report) => return vec![Piece::Report(report)],
                None => &held,
            }
        } else if let Some(body) = held
            .strip_prefix(OPEN_TASK)
            .or_else(|| system.map(|open| &held[open + OPEN_SYSTEM.len()..]))
        {
            if is_match(&TRUNCATED_BODY, body) {
                return parse_body(body)
                    .report()
                    .map(Piece::Report)
                    .into_iter()
                    .collect();
            }
            if system.is_some() { "" } else { body }
        } else if let Some(at) = report_at {
            let (parsed, end, complete) = parse_report(&held[at..]);
            match parsed.report() {
                Some(report) => {
                    pieces.push(Piece::Report(report));
                    if complete {
                        &held[at + end..]
                    } else {
                        &held[..at]
                    }
                }
                None => &held,
            }
        } else if update {
            let cut =
                find_folded(&held, CLOSE_METADATA).is_some() || is_match(&TRUNCATED_UPDATE, &held);
            match cut.then(|| parse_update(&held).report()).flatten() {
                Some(report) => return vec![Piece::Report(report)],
                None => &held,
            }
        } else {
            &held
        };
        let opener = partial_opener(text) == Some(0)
            && (text.starts_with('<')
                || text.starts_with('#')
                || find_folded(text.trim_start_matches('*'), "Background task ") == Some(0)
                || text.starts_with("The following is a "));
        if !text.trim().is_empty() && !opener {
            push_text(&mut pieces, text);
        }
        pieces
    }
}

#[cfg(test)]
mod tests;
