use super::*;

fn pending_relaunch(stop: bool) {
    let (h, cli) = fake_provider("gemini");
    let id = "pending-resume";
    create_thread(&h, id, "gemini");
    let payload = start_payload(id, "gemini", json!({}));
    let inner = &h.service.inner;
    let admission = h.service.admit_agent_start(id, "").expect("admission");
    let (waiting, entered) = std::sync::mpsc::channel();
    let (failed, exit) = std::sync::mpsc::channel();
    let generation = new_generation();
    {
        let mut state = lock_unpoisoned(&inner.state);
        state.rejected_resumes.insert(id.into(), generation);
        state.relaunch_waiter = Some(waiting);
    }
    ThreadSessionService::relaunch_terminal(
        Arc::clone(inner),
        id.into(),
        generation,
        payload.clone(),
        move |_| failed.send(()).expect("exit receiver"),
    );
    // The replacement is inside the wait predicate while the original
    // admission still owns the slot. Neither scheduling nor SQLite speed matters.
    entered
        .recv_timeout(Duration::from_secs(5))
        .expect("waiting for admission");
    if stop {
        h.service
            .close_thread(&payload)
            .expect("close during launch");
    }
    drop(admission);
    if stop {
        exit.recv_timeout(Duration::from_secs(5))
            .expect("original exit");
        assert!(!cli.started());
    } else {
        h.wait_for_cli_exit(&payload);
        assert!(cli.args().contains("--session-id"));
        assert!(matches!(
            exit.recv_timeout(Duration::from_secs(5)),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        ));
    }
    let state = lock_unpoisoned(&inner.state);
    assert!(!state.rejected_resumes.contains_key(id));
    assert!(!state.stopped_starts.contains(id));
}

#[test]
fn rejected_resume_waits_for_the_exiting_launch() {
    pending_relaunch(false);
}

#[test]
fn closing_a_pending_rejected_resume_reports_exit_without_restarting() {
    pending_relaunch(true);
}

#[test]
fn interrupt_cancels_the_gap_before_replacement_admission() {
    let (h, cli) = fake_provider("gemini");
    let id = "interrupted-resume";
    let payload = start_payload(id, "gemini", json!({}));
    let inner = &h.service.inner;
    let generation = new_generation();
    lock_unpoisoned(&inner.state)
        .rejected_resumes
        .insert(id.into(), generation);
    h.service.interrupt_thread(&payload).expect("interrupt");
    let (failed, exit) = std::sync::mpsc::channel();
    ThreadSessionService::relaunch_terminal(
        Arc::clone(inner),
        id.into(),
        generation,
        payload,
        move |_| failed.send(()).expect("exit receiver"),
    );
    exit.recv_timeout(Duration::from_secs(5))
        .expect("original exit");
    assert!(!cli.started());
}

#[test]
fn rejected_resume_keeps_the_thread_starting_between_admissions() {
    let h = Harness::new(Vec::new());
    let id = "between-admissions";
    create_thread(&h, id, "gemini");
    lock_unpoisoned(&h.service.inner.state)
        .rejected_resumes
        .insert(id.into(), new_generation());
    h.drain_events();
    h.service.settle_orphaned_thread_inactive(id);
    let status =
        h.db.execute_op("read_thread", &json!({"id": id}))
            .expect("thread");
    assert_eq!(status["status"], "idle");
    assert!(
        !h.drain_events()
            .iter()
            .any(|e| e["type"] == "thread-state" && e["threadId"] == id)
    );
    let input = json!({"threadId": id, "prompt": "hello", "config": {}});
    assert!(matches!(
        h.service.send_thread_input(&input),
        Err(ThreadCommandError::Other(_))
    ));
    lock_unpoisoned(&h.service.inner.state)
        .rejected_resumes
        .remove(id);
    assert!(matches!(
        h.service.send_thread_input(&input),
        Err(ThreadCommandError::MissingSession(_))
    ));
}
