//! Ported from `src/shared/schedules.test.ts`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::*;
use serde_json::json;

fn ms(text: &str) -> i64 {
    text.parse::<Timestamp>().unwrap().as_millisecond()
}

fn iso(at: Option<i64>) -> Option<String> {
    at.map(|at| Timestamp::from_millisecond(at).unwrap().to_string())
}

fn next(recurrence: &Value, after: &str) -> Result<Option<String>, String> {
    Recurrence::parse_in(recurrence, || TimeZone::UTC)?
        .next_after(ms(after))
        .map(iso)
}

fn local_next(recurrence: &Value, zone: &str, after: &str) -> Option<String> {
    let parsed = Recurrence::parse_in(recurrence, || TimeZone::get(zone).unwrap()).unwrap();
    iso(parsed.next_after(ms(after)).unwrap())
}

fn expect(recurrence: Value, after: &str, at: &str) {
    assert_eq!(
        next(&recurrence, after).unwrap().as_deref(),
        Some(at),
        "{recurrence} after {after}"
    );
}

fn cron(expression: &str, zone: &str) -> Value {
    json!({"kind":"cron","expression":expression,"timeZone":zone})
}

#[test]
fn a_one_time_run_exists_only_while_it_is_ahead() {
    let once = json!({"kind":"once","runAt":"2026-01-02T09:00:00.000Z"});
    expect(once.clone(), "2026-01-01T00:00:00Z", "2026-01-02T09:00:00Z");
    assert_eq!(next(&once, "2026-01-02T09:00:00Z").unwrap(), None);
    assert_eq!(next(&once, "2026-02-01T00:00:00Z").unwrap(), None);
}

#[test]
fn intervals_count_from_now_and_advance_from_their_anchor() {
    let every = json!({"kind":"interval","every":30,"unit":"minutes"});
    expect(
        every.clone(),
        "2026-01-01T12:47:00Z",
        "2026-01-01T13:17:00Z",
    );
    let parsed = Recurrence::parse(&every).unwrap();
    let advance = |after: &str| {
        iso(parsed
            .advance(ms("2026-01-01T12:30:00Z"), ms(after))
            .unwrap())
    };
    assert_eq!(
        advance("2026-01-01T12:47:00Z").as_deref(),
        Some("2026-01-01T13:00:00Z")
    );
    assert_eq!(
        advance("2026-01-01T13:05:00Z").as_deref(),
        Some("2026-01-01T13:30:00Z")
    );
    // Claimed a little early: the same slot is never handed out twice.
    assert_eq!(
        advance("2026-01-01T12:29:59Z").as_deref(),
        Some("2026-01-01T13:00:00Z")
    );
    expect(
        json!({"kind":"interval","every":2,"unit":"days"}),
        "2026-01-01T00:00:00Z",
        "2026-01-03T00:00:00Z",
    );
}

#[test]
fn zoned_weekly_runs_keep_their_wall_time_across_seasons() {
    let weekly = json!({"kind":"weekly","days":[1],"time":"09:00","timeZone":"America/New_York"});
    expect(
        weekly.clone(),
        "2026-01-04T12:00:00Z",
        "2026-01-05T14:00:00Z",
    );
    expect(weekly, "2026-07-05T12:00:00Z", "2026-07-06T13:00:00Z");
}

#[test]
fn cron_follows_weekdays_in_its_zone() {
    expect(
        cron("0 9 * * 1-5", "Europe/London"),
        "2026-07-03T09:00:00Z",
        "2026-07-06T08:00:00Z",
    );
}

#[test]
fn skipped_wall_times_never_fire() {
    let weekly = json!({"kind":"weekly","days":[0],"time":"02:30","timeZone":"America/New_York"});
    expect(weekly, "2026-03-07T12:00:00Z", "2026-03-15T06:30:00Z");
    expect(
        cron("* 2 * * *", "America/New_York"),
        "2026-03-07T12:00:00Z",
        "2026-03-09T06:00:00Z",
    );
}

#[test]
fn repeated_wall_times_fire_once() {
    let weekly = json!({"kind":"weekly","days":[0],"time":"01:30","timeZone":"America/New_York"});
    expect(
        weekly.clone(),
        "2026-10-31T12:00:00Z",
        "2026-11-01T05:30:00Z",
    );
    expect(weekly, "2026-11-01T06:00:00Z", "2026-11-08T06:30:00Z");
    // Between the two 01:30 instants the first is already past.
    expect(
        cron("30 1 * * *", "America/New_York"),
        "2026-11-01T05:45:00Z",
        "2026-11-02T06:30:00Z",
    );
}

#[test]
fn sparse_and_day_of_month_or_weekday_expressions() {
    expect(
        cron("0 9 29 2 *", "UTC"),
        "2096-03-01T00:00:00Z",
        "2104-02-29T09:00:00Z",
    );
    // Both day fields restricted: either matches. 2026-01-02 is a Friday.
    expect(
        cron("0 9 15 * 5", "UTC"),
        "2026-01-01T00:00:00Z",
        "2026-01-02T09:00:00Z",
    );
    expect(
        cron("0 9 15 * *", "UTC"),
        "2026-01-01T00:00:00Z",
        "2026-01-15T09:00:00Z",
    );
    // Seven is Sunday, and a stepped start runs to the field maximum.
    expect(
        cron("0 9 * * 7", "utc"),
        "2026-01-01T00:00:00Z",
        "2026-01-04T09:00:00Z",
    );
    expect(
        cron("  5/20   *  * * * ", "UTC"),
        "2026-01-01T00:06:00Z",
        "2026-01-01T00:25:00Z",
    );
    expect(
        cron("0 9 * * *", "+05:30"),
        "2026-01-01T00:00:00Z",
        "2026-01-01T03:30:00Z",
    );
}

#[test]
fn invalid_recurrences_are_refused() {
    for recurrence in [
        cron("30 2 * 3 0#2", "UTC"),
        cron("0 9 * *", "UTC"),
        cron("61 * * * *", "UTC"),
        cron("0 9 * 2 1#5", "UTC"),
        cron("*/0 * * * *", "UTC"),
        cron("0 9 31 2 *", "UTC"),
        cron("0 9 * * *", "Mars/Olympus"),
        json!({"kind":"interval","every":0,"unit":"minutes"}),
        json!({"kind":"interval","every":1000,"unit":"minutes"}),
        json!({"kind":"interval","everyMinutes":5}),
        json!({"kind":"weekly","days":[],"time":"09:00"}),
        json!({"kind":"weekly","days":[1],"time":"24:00"}),
        json!({"kind":"once","runAt":"soon"}),
        json!({"kind":"daily","hour":9}),
    ] {
        assert!(
            next(&recurrence, "2026-01-01T00:00:00Z").is_err(),
            "{recurrence}"
        );
    }
}

#[test]
fn every_vocabulary_zone_resolves() {
    let zones: Vec<&str> = ZONE_TABLE
        .lines()
        .filter_map(|line| line.strip_prefix("  ")?.split_once(": \""))
        .map(|(key, _)| key.trim_matches('"'))
        .collect();
    assert!(zones.len() > 500);
    for name in zones {
        time_zone(name).unwrap_or_else(|e| panic!("{name}: {e}"));
    }
}

#[test]
fn hourly_and_zoneless_weekly_use_host_local_time() {
    let hourly = json!({"kind":"hourly","minute":15});
    assert_eq!(
        local_next(&hourly, "Asia/Kolkata", "2026-01-01T00:00:00Z").as_deref(),
        Some("2026-01-01T00:45:00Z")
    );
    // Across the repeated hour JavaScript moves to the next wall hour.
    assert_eq!(
        local_next(&hourly, "America/New_York", "2026-11-01T05:20:00Z").as_deref(),
        Some("2026-11-01T07:15:00Z")
    );
    let weekly = json!({"kind":"weekly","days":[0],"time":"02:30"});
    // A skipped local time moves forward instead of being lost.
    assert_eq!(
        local_next(&weekly, "America/New_York", "2026-03-07T12:00:00Z").as_deref(),
        Some("2026-03-08T07:30:00Z")
    );
    assert_eq!(
        local_next(&weekly, "America/New_York", "2026-03-08T07:30:00Z").as_deref(),
        Some("2026-03-15T06:30:00Z")
    );
}
