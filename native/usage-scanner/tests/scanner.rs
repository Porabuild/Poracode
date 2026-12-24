//! End-to-end tests for the streaming scanner, the offset cache, and the CLI.

#![allow(clippy::expect_used)]

use std::fs::{self, File, FileTimes, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, UNIX_EPOCH};

use poracode_usage_scanner::{
    FieldSpec, RecordTypeFilter, SCANNER_PROTOCOL_VERSION, ScanRequest, TokenFieldPaths,
    TokenTotals, cache, run,
};
use serde_json::{Value, json};

const NOW_MS: i64 = 1_796_951_100_000; // 2026-12-11T01:05:00Z
const SINCE_MS: i64 = NOW_MS - 30 * 24 * 60 * 60 * 1000;

fn scan(request: &ScanRequest) -> poracode_usage_scanner::ScanResponse {
    poracode_usage_scanner::scan(request).expect("scan usage logs")
}

fn spec() -> FieldSpec {
    FieldSpec {
        timestamp_field: Some("timestamp".into()),
        dedup_key_fields: vec!["message.id".into(), "requestId".into()],
        model_field: "message.model".into(),
        token_fields: TokenFieldPaths {
            input: "message.usage.input_tokens".into(),
            output: "message.usage.output_tokens".into(),
            cache_read: "message.usage.cache_read_input_tokens".into(),
            cache_write: "message.usage.cache_creation_input_tokens".into(),
        },
        usage_field: Some("message.usage".into()),
        record_type: Some(RecordTypeFilter {
            field: "type".into(),
            value: json!("assistant"),
        }),
    }
}

fn request(roots: &[&Path], cache_path: Option<&Path>) -> ScanRequest {
    ScanRequest {
        roots: roots
            .iter()
            .map(|root| root.to_string_lossy().into_owned())
            .collect(),
        since_ms: SINCE_MS,
        now_ms: NOW_MS,
        previous_signature: None,
        cache_path: cache_path.map(|path| path.to_string_lossy().into_owned()),
        field_spec: spec(),
    }
}

fn line_at(id: &str, request_id: &str, model: &str, input: u64, timestamp: &str) -> String {
    json!({
        "type": "assistant",
        "timestamp": timestamp,
        "requestId": request_id,
        "message": {
            "id": id,
            "model": model,
            "usage": {
                "input_tokens": input,
                "output_tokens": 1,
                "cache_read_input_tokens": 2,
                "cache_creation_input_tokens": 3
            }
        }
    })
    .to_string()
}

fn line(id: &str, request_id: &str, model: &str, input: u64) -> String {
    line_at(id, request_id, model, input, "2026-12-10T00:00:00Z")
}

fn ms(text: &str) -> i64 {
    poracode_usage_scanner::fields::parse_rfc3339_ms(text).expect("timestamp")
}

fn write_file(path: &Path, lines: &[String]) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create fixture dir");
    }
    let mut content = lines.join("\n");
    if !content.is_empty() {
        content.push('\n');
    }
    fs::write(path, content).expect("write fixture");
}

fn append_line(path: &Path, line: &str) {
    let mut file = OpenOptions::new()
        .append(true)
        .open(path)
        .expect("open for append");
    writeln!(file, "{line}").expect("append line");
}

fn totals(tokens: Option<&TokenTotals>) -> u64 {
    tokens.map_or(0, TokenTotals::total)
}

fn cached_entry(cache_path: &Path, file: &Path) -> Value {
    let cache: Value =
        serde_json::from_slice(&fs::read(cache_path).expect("cache file")).expect("cache JSON");
    let path = file.to_string_lossy();
    cache["files"]
        .as_array()
        .expect("files array")
        .iter()
        .find(|entry| entry["path"] == Value::String(path.to_string()))
        .expect("cached file entry")
        .clone()
}

#[test]
fn streams_multiple_files_and_aggregates_per_model() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    write_file(
        &root.join("project-a").join("one.jsonl"),
        &[
            line("m1", "r1", "model-sonnet", 100),
            line("m2", "r2", "model-sonnet", 50),
        ],
    );
    write_file(
        &root.join("project-b").join("nested").join("two.jsonl"),
        &[line("m3", "r3", "model-opus", 200)],
    );

    let response = scan(&request(&[root], None));

    assert_eq!(response.files_scanned, 2);
    assert_eq!(response.files_cached, 0);
    assert_eq!(totals(response.per_model.get("model-sonnet")), 162);
    assert_eq!(totals(response.per_model.get("model-opus")), 206);
    assert_eq!(response.per_model.len(), 2);
}

#[test]
fn discovers_nested_recent_and_future_mtime_logs_once_and_ignores_old_and_cache_files() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path().join("logs");
    let nested = root.join("project").join("sessions");
    let recent = nested.join("recent.jsonl");
    let future_mtime = nested.join("future-mtime.jsonl");
    let old = root.join("old.jsonl");
    let cache_path = root.join(".cache").join("usage-scanner-cache.json");
    write_file(&recent, &[line("recent", "r1", "model-sonnet", 10)]);
    write_file(
        &future_mtime,
        &[line("future-mtime", "r4", "model-sonnet", 20)],
    );
    write_file(&old, &[line("old", "r2", "model-opus", 999)]);
    write_file(
        &root.join("project").join("uppercase.JSONL"),
        &[line("upper", "r3", "model-opus", 500)],
    );
    write_file(&cache_path, &["not a usage log".to_owned()]);
    OpenOptions::new()
        .write(true)
        .open(&old)
        .expect("open old fixture")
        .set_times(FileTimes::new().set_modified(
            UNIX_EPOCH + Duration::from_millis((SINCE_MS - 24 * 60 * 60 * 1000) as u64),
        ))
        .expect("set old fixture mtime");
    OpenOptions::new()
        .write(true)
        .open(&future_mtime)
        .expect("open future-mtime fixture")
        .set_times(
            FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_millis(1_830_297_600_000)),
        )
        .expect("set future fixture mtime");

    let missing_root = root.join("missing");
    let response = scan(&request(
        &[&root, &nested, &root, &missing_root],
        Some(&cache_path),
    ));

    assert_eq!(
        response.files_scanned, 2,
        "nested duplicate roots scan once"
    );
    assert_eq!(response.files_ignored, 1, "old log is ignored by mtime");
    assert_eq!(totals(response.per_model.get("model-sonnet")), 42);
    assert!(!response.per_model.contains_key("model-opus"));
}

#[cfg(unix)]
#[test]
fn does_not_follow_symlinked_log_files_or_nested_directories() {
    use std::os::unix::fs::symlink;

    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path().join("root");
    let outside = directory.path().join("outside");
    fs::create_dir_all(&root).expect("create root");
    fs::create_dir_all(&outside).expect("create outside");
    write_file(
        &root.join("owned.jsonl"),
        &[line("owned", "r1", "model-sonnet", 10)],
    );
    write_file(
        &outside.join("external.jsonl"),
        &[line("external", "r2", "model-opus", 999)],
    );
    symlink(outside.join("external.jsonl"), root.join("linked.jsonl")).expect("link file");
    symlink(&outside, root.join("linked-dir")).expect("link directory");

    let response = scan(&request(&[&root], None));

    assert_eq!(response.files_scanned, 1);
    assert_eq!(totals(response.per_model.get("model-sonnet")), 16);
    assert!(!response.per_model.contains_key("model-opus"));
}

#[cfg(unix)]
#[test]
fn accepts_a_symlink_as_the_requested_root() {
    use std::os::unix::fs::symlink;

    let directory = tempfile::tempdir().expect("tempdir");
    let real_root = directory.path().join("real-root");
    let linked_root = directory.path().join("linked-root");
    write_file(
        &real_root.join("nested").join("session.jsonl"),
        &[line("linked", "r1", "model-sonnet", 10)],
    );
    symlink(&real_root, &linked_root).expect("link root");

    let response = scan(&request(&[&linked_root], None));

    assert_eq!(response.files_scanned, 1);
    assert_eq!(totals(response.per_model.get("model-sonnet")), 16);
}

#[test]
fn reports_a_stable_inventory_signature_and_detects_new_nested_logs() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let nested_root = root.join("nested");
    let first = root.join("one.jsonl");
    write_file(&first, &[line("first", "r1", "model-sonnet", 10)]);

    let baseline = scan(&request(&[root, &nested_root], None));
    assert!(!baseline.signature.is_empty());
    assert!(!baseline.unchanged);

    let mut repeated_request = request(&[root, &nested_root], None);
    repeated_request.previous_signature = Some(baseline.signature.clone());
    let repeated = scan(&repeated_request);
    assert_eq!(repeated.signature, baseline.signature);
    assert!(repeated.unchanged);
    assert_eq!(repeated.files_scanned, 0);
    assert_eq!(repeated.files_cached, 0);
    assert_eq!(repeated.bytes_read, 0);

    let nested = nested_root.join("two.jsonl");
    write_file(&nested, &[line("second", "r2", "model-opus", 20)]);
    let changed = scan(&repeated_request);
    assert_ne!(changed.signature, baseline.signature);
    assert!(!changed.unchanged);
    assert_eq!(totals(changed.per_model.get("model-sonnet")), 16);
    assert_eq!(totals(changed.per_model.get("model-opus")), 26);
}

#[test]
fn invalidates_memo_and_cache_when_the_request_changes() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    write_file(&root.join("events.jsonl"), &[line("id", "r1", "model", 13)]);
    let mut req = request(&[root], Some(&root.join("cache.json")));
    let original = scan(&req);
    req.previous_signature = Some(original.signature);
    req.since_ms = ms("2026-12-10T01:00:00Z");
    let narrowed = scan(&req);
    assert!(!narrowed.unchanged);
    assert!(narrowed.per_model.is_empty());
    req.since_ms = SINCE_MS;
    req.field_spec.token_fields.input = "message.usage.output_tokens".to_owned();
    let remapped = scan(&req);
    assert!(!remapped.unchanged);
    assert_eq!(remapped.per_model["model"].input, 1);
    assert_eq!(remapped.files_scanned, 1);
}

#[test]
fn deduplicates_first_wins_on_the_configured_key() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let path = root.join("session.jsonl");
    write_file(
        &path,
        &[
            line("m1", "r1", "model-sonnet", 100),
            line("m1", "r1", "model-sonnet", 999),
            line("m2", "r2", "model-sonnet", 500),
        ],
    );

    let response = scan(&request(&[root], None));

    assert_eq!(totals(response.per_model.get("model-sonnet")), 612);
}

#[test]
fn skips_records_outside_the_window_and_wrong_record_types() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let too_old = line_at("old", "r0", "model-sonnet", 100, "2026-01-01T00:00:00Z");
    let future = line_at("future", "r9", "model-sonnet", 100, "2026-12-12T00:00:00Z");
    let user = json!({
        "type": "user",
        "timestamp": "2026-12-10T00:00:00Z",
        "message": { "id": "u", "model": "model-opus", "usage": { "input_tokens": 100 } }
    })
    .to_string();
    write_file(
        &root.join("session.jsonl"),
        &[too_old, future, user, line("m1", "r1", "model-sonnet", 10)],
    );

    let response = scan(&request(&[root], None));

    assert_eq!(totals(response.per_model.get("model-sonnet")), 16);
    assert!(!response.per_model.contains_key("model-opus"));
}

#[test]
fn incremental_append_reads_only_new_bytes() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let path = root.join("session.jsonl");
    let first = line("m1", "r1", "model-sonnet", 100);
    write_file(&path, std::slice::from_ref(&first));

    let cold = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(cold.per_model.get("model-sonnet")), 106);
    assert_eq!(cold.bytes_read, first.len() as u64 + 1);
    let entry = cached_entry(&cache_path, &path);
    assert_eq!(
        entry["offset"],
        json!(fs::metadata(&path).expect("stat").len())
    );

    let second = line("m2", "r2", "model-sonnet", 50);
    append_line(&path, &second);
    let warm = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(warm.per_model.get("model-sonnet")), 162);
    assert_eq!(warm.files_scanned, 1);
    assert_eq!(warm.bytes_read, second.len() as u64 + 1);
    assert_eq!(warm.files_cached, 0);

    let unchanged = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(unchanged.per_model.get("model-sonnet")), 162);
    assert_eq!(unchanged.files_scanned, 0);
    assert_eq!(unchanged.files_cached, 1);
    assert_eq!(unchanged.bytes_read, 0);
}

#[test]
fn replacement_with_shared_header_rescans_before_appending() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let path = root.join("session.jsonl");
    let header = " ".repeat(300);
    let first = format!("{header}{}", line("m1", "r1", "model-sonnet", 100));
    write_file(&path, std::slice::from_ref(&first));
    let cold = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(cold.per_model.get("model-sonnet")), 106);

    let replacement = format!("{header}{}", line("m2", "r2", "model-sonnet", 200));
    let extra = line("m3", "r3", "model-sonnet", 50);
    write_file(&path, &[replacement, extra]);
    let replaced = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(replaced.per_model.get("model-sonnet")), 262);
    assert_eq!(
        replaced.bytes_read,
        fs::metadata(&path).expect("stat").len()
    );

    let appended = line("m4", "r4", "model-sonnet", 10);
    append_line(&path, &appended);
    let warm = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(warm.per_model.get("model-sonnet")), 278);
    assert_eq!(warm.bytes_read, appended.len() as u64 + 1);
}

#[test]
fn retries_a_partial_trailing_line_on_the_next_scan() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let path = root.join("session.jsonl");
    let first = line("m1", "r1", "model-sonnet", 100);
    let second = line("m2", "r2", "model-sonnet", 50);
    let split = second.len() / 2;
    fs::write(
        &path,
        format!("{first}\nnot json\n!!!\n{}", &second[..split]),
    )
    .expect("write partial");

    let cold = scan(&request(&[root], Some(&cache_path)));
    // Only the complete, valid line counts; the trailing fragment waits.
    assert_eq!(totals(cold.per_model.get("model-sonnet")), 106);
    let entry = cached_entry(&cache_path, &path);
    assert_eq!(
        entry["offset"],
        json!((first.len() + 1 + "not json\n".len() + "!!!\n".len()) as u64)
    );

    let mut file = OpenOptions::new()
        .append(true)
        .open(&path)
        .expect("append partial tail");
    writeln!(file, "{}", &second[split..]).expect("complete partial line");
    drop(file);

    let warm = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(warm.per_model.get("model-sonnet")), 162);
    assert_eq!(
        warm.bytes_read,
        second.len() as u64 + 1,
        "the completed line is read once it has its newline"
    );
}

#[test]
fn shrinking_and_rewriting_a_file_invalidates_the_offset() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let path = root.join("session.jsonl");
    write_file(
        &path,
        &[
            line("m1", "r1", "model-sonnet", 100),
            line("m2", "r2", "model-sonnet", 200),
        ],
    );
    let cold = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(cold.per_model.get("model-sonnet")), 312);

    write_file(&path, &[line("m1", "r1", "model-sonnet", 7)]);
    let shrunk = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(shrunk.per_model.get("model-sonnet")), 13);
    assert_eq!(shrunk.files_scanned, 1);

    write_file(
        &path,
        &[
            line("m1", "r1", "model-sonnet", 7),
            line("m3", "r3", "model-opus", 11),
        ],
    );
    let rewritten = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(rewritten.per_model.get("model-sonnet")), 13);
    assert_eq!(totals(rewritten.per_model.get("model-opus")), 17);
}

#[test]
fn drops_totals_for_deleted_files() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let first = root.join("one.jsonl");
    let second = root.join("two.jsonl");
    write_file(&first, &[line("m1", "r1", "model-sonnet", 100)]);
    write_file(&second, &[line("m2", "r2", "model-opus", 200)]);
    assert_eq!(
        scan(&request(&[root], Some(&cache_path))).per_model.len(),
        2
    );

    fs::remove_file(&first).expect("remove fixture");
    let response = scan(&request(&[root], Some(&cache_path)));
    assert!(!response.per_model.contains_key("model-sonnet"));
    assert_eq!(totals(response.per_model.get("model-opus")), 206);
}

#[test]
fn deduplicates_across_files_and_cache_keeps_corrected_totals() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let first = root.join("a.jsonl");
    let second = root.join("b.jsonl");
    write_file(&first, &[line("shared", "r1", "model-sonnet", 100)]);
    write_file(&second, &[line("shared", "r1", "model-sonnet", 999)]);

    let cold = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(cold.per_model.get("model-sonnet")), 106);

    let second_entry = cached_entry(&cache_path, &second);
    assert_eq!(
        second_entry["perModelTokens"]["model-sonnet"]["input"], 999,
        "the cached entry keeps its self-deduped totals; cross-file dedup runs when combining"
    );

    let unchanged = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(unchanged.per_model.get("model-sonnet")), 106);

    append_line(&second, &line("fresh", "r2", "model-sonnet", 50));
    let warm = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(warm.per_model.get("model-sonnet")), 162);
    assert_eq!(
        cached_entry(&cache_path, &second)["perModelTokens"]["model-sonnet"]["input"],
        1049
    );
}

#[test]
fn re_evaluates_cached_cross_file_duplicates_when_an_earlier_file_changes() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let first = root.join("a.jsonl");
    let second = root.join("b.jsonl");
    let shared = line("shared", "r1", "model-sonnet", 100);
    write_file(&first, std::slice::from_ref(&shared));
    write_file(&second, std::slice::from_ref(&shared));

    let cold = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(cold.per_model.get("model-sonnet")), 106);

    // Deleting the earlier owner must let the cached later file contribute the
    // shared record instead of losing it for good.
    fs::remove_file(&first).expect("remove first");
    let deleted = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(deleted.per_model.get("model-sonnet")), 106);
    assert_eq!(deleted.files_scanned, 0);
    assert_eq!(deleted.files_cached, 1);

    // Recreating it with a different key must not leave the later key dropped.
    write_file(&first, &[line("other", "r2", "model-sonnet", 10)]);
    let recreated = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(recreated.per_model.get("model-sonnet")), 122);
    assert_eq!(recreated.files_scanned, 1);
    assert_eq!(recreated.files_cached, 1);
}

#[test]
fn suppresses_a_cached_later_duplicate_when_an_earlier_file_gains_its_key() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let first = root.join("a.jsonl");
    let second = root.join("b.jsonl");
    write_file(&first, &[line("a-only", "r1", "model-sonnet", 100)]);
    write_file(&second, &[line("shared", "r2", "model-sonnet", 500)]);

    let cold = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(cold.per_model.get("model-sonnet")), 612);

    // The earlier file now owns the later file's key. The cached later entry
    // still carries that contribution and must be suppressed, not added twice.
    write_file(
        &first,
        &[
            line("a-only", "r1", "model-sonnet", 100),
            line("shared", "r2", "model-sonnet", 700),
        ],
    );
    let warm = scan(&request(&[root], Some(&cache_path)));
    assert_eq!(totals(warm.per_model.get("model-sonnet")), 812);
    assert_eq!(warm.files_scanned, 1);
    assert_eq!(warm.files_cached, 1);
}

#[test]
fn widening_a_cached_empty_window_recounts_newly_visible_records() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let path = root.join("session.jsonl");
    write_file(
        &path,
        &[
            line_at("old", "r1", "model-sonnet", 100, "2026-01-01T00:00:00Z"),
            line_at("new", "r2", "model-opus", 200, "2026-12-10T00:00:00Z"),
        ],
    );

    // Cache the file under a window that contains neither record.
    let mut empty_window = request(&[root], Some(&cache_path));
    empty_window.since_ms = ms("2026-12-10T12:00:00Z");
    empty_window.now_ms = ms("2026-12-10T18:00:00Z");
    let empty = scan(&empty_window);
    assert!(empty.per_model.is_empty());
    assert_eq!(empty.files_scanned, 1);
    let cached = scan(&empty_window);
    assert!(cached.per_model.is_empty());
    assert_eq!(cached.files_scanned, 0);
    assert_eq!(cached.files_cached, 1);

    // Shift the window over the old record only: the cached entry must not keep
    // contributing its empty in-window totals.
    let mut shifted = empty_window;
    shifted.since_ms = ms("2026-01-01T00:00:00Z");
    shifted.now_ms = ms("2026-01-02T00:00:00Z");
    let response = scan(&shifted);
    assert_eq!(totals(response.per_model.get("model-sonnet")), 106);
    assert!(!response.per_model.contains_key("model-opus"));
    assert_eq!(response.files_scanned, 1);
    assert_eq!(response.files_cached, 0);
}

#[test]
fn counts_a_record_when_a_widened_window_fully_contains_a_cached_empty_file() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let path = root.join("session.jsonl");
    write_file(
        &path,
        &[line_at(
            "old",
            "r1",
            "model-sonnet",
            100,
            "2026-12-10T00:00:00Z",
        )],
    );

    let mut empty_window = request(&[root], Some(&cache_path));
    empty_window.since_ms = ms("2026-12-10T12:00:00Z");
    empty_window.now_ms = ms("2026-12-10T18:00:00Z");
    assert!(scan(&empty_window).per_model.is_empty());

    let mut widened = empty_window;
    widened.since_ms = ms("2026-12-09T00:00:00Z");
    widened.now_ms = ms("2026-12-11T00:00:00Z");
    let response = scan(&widened);
    assert_eq!(totals(response.per_model.get("model-sonnet")), 106);
    assert_eq!(response.files_scanned + response.files_cached, 1);
}

#[test]
fn appended_expired_key_does_not_hide_later_in_window_duplicate() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let first = root.join("a.jsonl");
    write_file(&first, &[line("seed", "r0", "model-sonnet", 1)]);
    write_file(
        &root.join("b.jsonl"),
        &[line("shared", "r1", "model-sonnet", 30)],
    );
    let request = request(&[root], Some(&cache_path));
    assert_eq!(scan(&request).per_model["model-sonnet"].input, 31);

    append_line(
        &first,
        &line_at("shared", "r1", "model-sonnet", 900, "2026-10-01T00:00:00Z"),
    );
    append_line(&first, &line("shared", "r1", "model-sonnet", 10));
    assert_eq!(scan(&request).per_model["model-sonnet"].input, 11);

    fs::remove_file(&cache_path).expect("remove cache");
    assert_eq!(scan(&request).per_model["model-sonnet"].input, 11);
}

#[test]
fn oversized_append_streams_selected_fields_and_retries_incomplete_tail() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let path = root.join("log.jsonl");
    write_file(&path, &[line("m1", "r1", "model", 7)]);
    let req = request(&[root], Some(&cache_path));
    assert_eq!(scan(&req).per_model["model"].input, 7);
    let mut file = OpenOptions::new()
        .append(true)
        .open(&path)
        .expect("open log");
    write!(file, "{{\"unrelated\":\"").expect("write prefix");
    let chunk = [b'x'; 8192];
    for _ in 0..(17 * 1024 * 1024 / chunk.len()) {
        file.write_all(&chunk).expect("write large value");
    }
    file.flush().expect("flush partial");
    assert_eq!(scan(&req).per_model["model"].input, 7);
    write!(file, "\",{}", &line("m2", "r2", "model", 13)[1..]).expect("finish record");
    writeln!(file).expect("finish line");
    file.flush().expect("flush record");
    assert_eq!(scan(&req).per_model["model"].input, 20);
    assert_eq!(scan(&req).per_model["model"].input, 20);
}

#[test]
fn counts_every_line_across_read_buffer_boundaries() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    // Uneven sizes exercise the shared work queue. Padding moves the 256 KiB
    // read boundary through records, and two lines are longer than the buffer.
    let mut expected = 0;
    for file in 0..20_usize {
        let mut lines = Vec::new();
        for index in 0..(file + 1) * 40 {
            let id = format!("m{file}-{index}");
            let padding = match (file, index) {
                (0 | 19, 7) => 600 * 1024,
                _ => (index * 37) % 1500,
            };
            lines.push(json!({ "type": "user", "content": "x".repeat(padding) }).to_string());
            let mut record: Value =
                serde_json::from_str(&line(&id, "r", "model-a", 1)).expect("record");
            record["content"] = Value::String("y".repeat(padding));
            lines.push(record.to_string());
            expected += 1;
        }
        write_file(&root.join(format!("{file}.jsonl")), &lines);
    }
    let size: u64 = fs::read_dir(root)
        .expect("read fixtures")
        .map(|entry| entry.expect("entry").metadata().expect("metadata").len())
        .sum();

    let response = scan(&request(&[root], None));

    assert_eq!(response.bytes_read, size);
    assert_eq!(response.files_scanned, 20);
    assert_eq!(response.per_model["model-a"].input, expected);
}

#[test]
fn cache_publication_preserves_unrelated_files_and_existing_temporaries() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let sidecars = root.join("cache.json.keyed");
    fs::create_dir(&sidecars).expect("create sidecar directory");
    let other = sidecars.join("notes.json");
    fs::write(&other, "keep").expect("write unrelated file");
    let log = root.join("session.jsonl");
    write_file(&log, &[line("id", "r1", "model", 1)]);
    let req = request(&[root], Some(&cache_path));
    scan(&req);
    assert_eq!(fs::read(&other).expect("unrelated file"), b"keep");
    let previous = fs::read(&cache_path).expect("cache");
    let temporary = root.join(format!("cache.json.tmp-{}", std::process::id()));
    fs::write(&temporary, "busy").expect("reserve temporary");
    append_line(&log, &line("id2", "r2", "model", 2));
    assert_eq!(scan(&req).per_model["model"].input, 3);
    assert_eq!(fs::read(&temporary).expect("temporary"), b"busy");
    assert_eq!(fs::read(&cache_path).expect("previous cache"), previous);
}

#[test]
fn interrupted_field_change_preserves_previous_dedup_contributions() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    write_file(&root.join("a.jsonl"), &[line("same", "id", "model", 7)]);
    write_file(&root.join("b.jsonl"), &[line("same", "id", "model", 13)]);
    let req = request(&[root], Some(&cache_path));
    let original = scan(&req);
    assert_eq!(original.per_model["model"].input, 7);
    let temporary = root.join(format!("cache.json.tmp-{}", std::process::id()));
    fs::write(&temporary, "busy").expect("block main cache publication");
    let mut changed = req.clone();
    changed.field_spec.token_fields.input = changed.field_spec.token_fields.output.clone();
    assert_eq!(scan(&changed).per_model["model"].input, 1);
    assert_eq!(
        fs::read_dir(root.join("cache.json.keyed"))
            .expect("sidecars")
            .count(),
        2
    );
    let recovered = scan(&req);
    assert_eq!(recovered.files_cached, 2);
    assert_eq!(recovered.per_model, original.per_model);
}

#[test]
fn corrupt_sidecar_rolls_back_new_keys_before_rescan() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let cache_path = root.join("cache.json");
    let path = root.join("b.jsonl");
    write_file(&root.join("a.jsonl"), &[line("z", "r", "model", 5)]);
    write_file(
        &path,
        &[
            line("a:猫\0", "x:y", "model", 7),
            line("z", "r", "model", 41),
        ],
    );
    let req = request(&[root], Some(&cache_path));
    let original = scan(&req);
    assert_eq!(original.per_model["model"].input, 12);
    assert_eq!(scan(&req).per_model, original.per_model);
    let id = cached_entry(&cache_path, &path)["sidecarId"]
        .as_u64()
        .expect("id");
    fs::write(root.join(format!("cache.json.keyed/{id:016x}.json")), "{").expect("corrupt");
    let recovered = scan(&req);
    assert_eq!(recovered.files_scanned, 1);
    assert_eq!(recovered.files_cached, 1);
    assert_eq!(recovered.per_model, original.per_model);
    append_line(&path, &line("a:猫\0", "x:y", "model", 42));
    assert_eq!(scan(&req).per_model, original.per_model);
}

#[test]
fn malformed_key_lengths_discard_cache() {
    for invalid in ["1:猫", "9:x", "x:y", "999999999999999999999999:a", "123"] {
        assert!(serde_json::from_value::<cache::SeenKeys>(json!(invalid)).is_err());
    }
}

#[test]
fn scans_more_than_the_former_64_mib_cap() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let path = root.join("large.jsonl");
    let file = File::create(&path).expect("create large fixture");
    let mut writer = BufWriter::new(file);
    let template = line("m0", "r0", "model-sonnet", 1);
    let line_count = 400_000_u64;
    let mut written = 0_u64;
    for index in 0..line_count {
        let text = template
            .replace("\"m0\"", &format!("\"m{index}\""))
            .replace("\"r0\"", &format!("\"r{index}\""));
        writeln!(writer, "{text}").expect("write large line");
        written += text.len() as u64 + 1;
    }
    writer.flush().expect("flush large fixture");
    drop(writer);
    assert!(
        written > 64 * 1024 * 1024,
        "fixture must exceed the old cap"
    );

    let response = scan(&request(&[root], None));

    assert_eq!(response.bytes_read, written);
    let tokens = response.per_model.get("model-sonnet").expect("model");
    assert_eq!(tokens.input, line_count);
    assert_eq!(tokens.output, line_count);
    assert_eq!(tokens.cache_read, line_count * 2);
}

#[test]
fn cli_handshake_and_scan_round_trip() {
    let binary = env!("CARGO_BIN_EXE_poracode-usage-scanner");
    let hello = Command::new(binary)
        .arg("--hello")
        .output()
        .expect("run --hello");
    assert!(hello.status.success());
    let hello: Value = serde_json::from_slice(&hello.stdout).expect("hello JSON");
    assert_eq!(hello["helper"], "poracode-usage-scanner");
    assert_eq!(hello["protocolVersion"], SCANNER_PROTOCOL_VERSION);
    let expected_platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        std::env::consts::OS
    };
    assert_eq!(hello["platform"], expected_platform);

    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path().join("root");
    let path = root.join("session.jsonl");
    write_file(&path, &[line("m1", "r1", "model-sonnet", 42)]);
    let request = json!({
        "roots": [root.to_string_lossy()],
        "sinceMs": SINCE_MS,
        "nowMs": NOW_MS,
        "fieldSpec": {
            "timestampField": "timestamp",
            "dedupKeyFields": ["message.id", "requestId"],
            "modelField": "message.model",
            "usageField": "message.usage",
            "recordType": { "field": "type", "value": "assistant" },
            "tokenFields": {
                "input": "message.usage.input_tokens",
                "output": "message.usage.output_tokens",
                "cacheRead": "message.usage.cache_read_input_tokens",
                "cacheWrite": "message.usage.cache_creation_input_tokens"
            }
        }
    })
    .to_string();
    let mut child = Command::new(binary)
        .arg("--scan")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn scanner");
    child
        .stdin
        .as_mut()
        .expect("stdin")
        .write_all(request.as_bytes())
        .expect("write request");
    let output = child.wait_with_output().expect("scan output");
    assert!(output.status.success());
    let response: Value = serde_json::from_slice(&output.stdout).expect("response JSON");
    assert_eq!(response["perModel"]["model-sonnet"]["input"], 42);
}

#[test]
fn rejects_a_malformed_request_without_panicking() {
    let mut output = Vec::new();
    let mut errors = Vec::new();
    let code = run(
        &["--scan".to_string()],
        &mut std::io::Cursor::new(b"{".to_vec()),
        &mut output,
        &mut errors,
    );
    assert_eq!(code, 2);
    assert!(output.is_empty());
    assert!(!errors.is_empty());
}

#[test]
fn cache_file_version_mismatch_is_discarded() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path: PathBuf = directory.path().join("cache.json");
    fs::write(
        &path,
        br#"{"version":999,"files":[{"path":"/x","mtimeMs":0,"size":0,"offset":0,"perModelTokens":{},"seenKeys":[]}]}"#,
    )
    .expect("write cache");
    let loaded = cache::load(&path);
    assert!(loaded.files.is_empty());
    assert_eq!(loaded.version, 0);
}
