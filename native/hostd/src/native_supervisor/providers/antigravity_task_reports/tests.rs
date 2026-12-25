//! Report shapes as recorded in the deleted adapter's tests.

use super::*;

const MARKDOWN: &str = "# Background Task Update: `442d457c/task-32`\n\nThe task exited with the following message:\n```text\nRUN  v4.0.18\n```\n\n<task_metadata>\ntask_id: 442d457c/task-32\nstatus: exited\nexit_code: 0\n</task_metadata>";

fn pieces(chunks: &[&str]) -> (String, Vec<Report>) {
    let mut scanner = Scanner::default();
    let mut all: Vec<Piece> = chunks
        .iter()
        .flat_map(|chunk| scanner.push(chunk))
        .collect();
    all.extend(scanner.flush());
    let mut text = String::new();
    let mut reports = Vec::new();
    for piece in all {
        match piece {
            Piece::Text(piece) => text.push_str(&piece),
            Piece::Report(report) => reports.push(report),
        }
    }
    (text, reports)
}

fn one(chunks: &[&str]) -> Report {
    let (text, mut reports) = pieces(chunks);
    assert_eq!(text.trim(), "", "{reports:?}");
    assert_eq!(reports.len(), 1, "{reports:?}");
    reports.remove(0)
}

#[test]
fn every_report_shape_is_taken_out_of_the_reply() {
    let report = one(&[MARKDOWN]);
    assert_eq!(report.task_id, "442d457c/task-32");
    assert_eq!(report.exit_code, Some(0));
    assert_eq!(report.output, "RUN  v4.0.18");
    assert_eq!(report.phase, Phase::Finish);

    let report = one(&[
        "<task_notification>\nTask 1bc6/task-304 completed with exit code 2.\nOutput:\nfailed\n</task_notification>",
    ]);
    assert_eq!(
        (report.task_id.as_str(), report.exit_code),
        ("1bc6/task-304", Some(2))
    );
    assert_eq!(report.output, "failed");

    let system = format!(
        "{PREAMBLE}\n\n<SYSTEM_MESSAGE>\n[Message] sender=7352/task-442 content=Task id \"7352/task-442\" finished with result:\n\nThe command exited with code 0.\nStdout:\ncommit created successfully\n\nStderr:\n\nLog: file:///C:/x/task-442.log\n</SYSTEM_MESSAGE>"
    );
    let report = one(&[&system]);
    assert_eq!(report.task_id, "7352/task-442");
    assert_eq!(report.output, "commit created successfully");
    assert_eq!(report.exit_code, Some(0));

    let report = one(&[
        "<received_message>\nTask 286e/task-890 finished with the following output:\nThe command exited with code 0.\nOutput:\ntest result: ok. 43 passed\n</received_message>",
    ]);
    assert_eq!(report.task_id, "286e/task-890");
    assert_eq!(report.output, "test result: ok. 43 passed");

    let report = one(&[
        "**Background task completed:** cargo test -p x (task id: 286e/task-688).\nExit code: 0.\nDuration: 13.91 seconds.\n\nOutput:\n```\n43 passed\n```\n",
    ]);
    assert_eq!(report.command.as_deref(), Some("cargo test -p x"));
    assert_eq!(report.duration_ms, Some(13_910));
    assert_eq!(report.output, "43 passed");

    let report = one(&["**Background task started:** cargo test (task id: 286e/task-688).\n"]);
    assert_eq!((report.phase, report.exit_code), (Phase::Start, None));
}

#[test]
fn a_report_split_across_chunks_is_whole_and_the_prose_around_it_stays() {
    let (head, tail) = MARKDOWN.split_at(9);
    let (middle, end) = tail.split_at(120);
    assert_eq!(one(&[head, middle, end]).task_id, "442d457c/task-32");
    let (text, reports) = pieces(&[
        "Before.\n<task_no",
        "tification>\nTask a/task-1 completed with exit code 0.\n</task_notification>\nAfter.",
    ]);
    assert_eq!(text, "Before.\n\nAfter.");
    assert_eq!(reports.len(), 1);
}

#[test]
fn a_report_the_turn_cuts_short_still_counts() {
    let report =
        one(&["<task_notification>\nTask a/task-9 completed with exit code 3.\nOutput:\nboom"]);
    assert_eq!(report.exit_code, Some(3));
    let report = one(&[
        "# Background Task Update: `a/task-2`\nThe task exited with the following message:\nx\n<task_metadata>\ntask_id: a/task-2\nexit_code: 1\n",
    ]);
    assert_eq!(report.exit_code, Some(1));
}

#[test]
fn ordinary_replies_are_left_alone() {
    for prose in [
        "# Heading\n\nSee <task_metadata>\n</task_metadata> for the format.",
        "<received_message>\nhello there\n</received_message>",
        "Background task completed: we should talk about the design.\nMore.",
        "é < b, and the",
        "# B",
    ] {
        let (text, reports) = pieces(&[prose]);
        assert_eq!(text, prose);
        assert!(reports.is_empty(), "{prose}: {reports:?}");
    }
    // A bare opener left at the end of a turn is dropped.
    assert_eq!(pieces(&["done\n<task_noti"]).0, "done\n");
}
