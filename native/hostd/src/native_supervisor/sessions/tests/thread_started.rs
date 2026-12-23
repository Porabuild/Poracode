use super::*;

fn started(h: &Harness) -> Vec<(String, String, String)> {
    let conn = rusqlite::Connection::open(h._dir.path().join("host.db")).expect("database");
    let mut query = conn
        .prepare("SELECT provider, model, mode FROM usage_events WHERE kind='thread_started'")
        .expect("query");
    query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .expect("rows")
        .collect::<Result<_, _>>()
        .expect("events")
}

#[test]
fn only_the_first_launch_of_a_new_thread_is_counted() {
    let h = Harness::new(Vec::new());
    let mut payload = gui_start_payload("new", "codex", "hello");
    payload["config"]["model"] = json!("model-x");
    for _ in 0..2 {
        h.service
            .dispatch("startThread", &payload)
            .expect("start thread");
    }
    payload["threadId"] = json!("resumed");
    payload["sessionRef"] = json!({"providerSessionId":"earlier"});
    h.service
        .dispatch("startThread", &payload)
        .expect("resume thread");
    assert_eq!(
        started(&h),
        [("codex".to_owned(), "model-x".to_owned(), "chat".to_owned())]
    );
}
