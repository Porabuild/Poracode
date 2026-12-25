use super::*;
use crate::test_script::write_executable;

fn script(directory: &Path, body: &str) -> Command {
    let path = directory.join("hub");
    write_executable(&path, &format!("#!/bin/sh\n{body}\n"));
    Command::new(path)
}

fn ready_line() -> String {
    format!(
        "echo 'Local: http://localhost:4321/?token={}'",
        "a".repeat(43)
    )
}

fn launch(command: Command) -> Result<Hub, String> {
    let (cancel, receiver) = watch::channel(false);
    let hub = Hub::launch(command, Duration::from_secs(5), &receiver);
    drop(cancel);
    hub
}

fn exists(pid: &str) -> bool {
    Command::new("/bin/kill")
        .args(["-0", pid.trim()])
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success()
}

#[test]
fn stopping_a_hub_asks_first_and_ends_its_whole_process_group() {
    let directory = tempfile::tempdir().unwrap();
    let said = directory.path().join("said");
    let child = directory.path().join("child");
    // The background process stands for a helper the hub left behind.
    let mut hub = launch(script(
        directory.path(),
        &format!(
            "sleep 60 >/dev/null 2>&1 &\necho $! > '{}'\n{}\nread line\nprintf '%s' \"$line\" > '{}'",
            child.display(),
            ready_line(),
            said.display()
        ),
    ))
    .unwrap();
    assert_eq!(hub.origin, "http://127.0.0.1:4321");
    assert!(hub.alive());
    let temp = hub._temp.path().to_owned();
    let started = Instant::now();
    hub.stop();
    assert!(started.elapsed() < STOP_TIMEOUT);
    assert!(!hub.alive());
    drop(hub);
    assert_eq!(
        std::fs::read_to_string(said).unwrap(),
        r#"{"type":"device-hub-stop","version":1}"#
    );
    assert!(!temp.exists());
    let child = std::fs::read_to_string(child).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while exists(&child) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!exists(&child));
}

#[test]
fn a_hub_that_exits_or_floods_before_it_is_ready_is_refused() {
    let directory = tempfile::tempdir().unwrap();
    for body in ["exit 0", "yes | head -c 20000\nread line"] {
        assert_eq!(
            launch(script(directory.path(), body)).err().unwrap(),
            "The live-preview helper did not become ready."
        );
    }
}

#[test]
fn a_cancelled_launch_does_not_wait_for_readiness() {
    let directory = tempfile::tempdir().unwrap();
    let command = script(directory.path(), "read line");
    let (cancel, receiver) = watch::channel(false);
    let waiting = std::thread::spawn(move || {
        Hub::launch(command, Duration::from_secs(60), &receiver)
            .err()
            .unwrap()
    });
    std::thread::sleep(Duration::from_millis(200));
    cancel.send_replace(true);
    assert_eq!(waiting.join().unwrap(), CANCELLED);
}

#[test]
fn preview_and_fold_share_one_hub_until_the_last_lets_go() {
    let directory = tempfile::tempdir().unwrap();
    let key = (Uuid::new_v4().to_string(), Uuid::new_v4());
    let launches = std::cell::Cell::new(0);
    let acquire = || {
        acquire_with(pool(), key.clone(), || {
            launches.set(launches.get() + 1);
            launch(script(
                directory.path(),
                &format!("{}\nread line", ready_line()),
            ))
        })
    };
    let preview = acquire().unwrap();
    let fold = acquire().unwrap();
    assert!(Arc::ptr_eq(&preview, &fold));
    drop(fold);
    assert!(preview.alive() && active(&key.0, key.1));
    let stopped = preview.stopped();
    drop(preview);
    // Waits for the old process to end before it starts another.
    let next = acquire().unwrap();
    assert!(*stopped.borrow());
    assert_eq!(launches.get(), 2);
    drop(next);
}

#[test]
fn a_failed_launch_does_not_block_the_next() {
    let key = (Uuid::new_v4().to_string(), Uuid::new_v4());
    assert!(acquire_with(pool(), key.clone(), || Err("no".into())).is_err());
    assert!(!active(&key.0, key.1));
}

#[test]
fn hinge_answers_report_the_devices_reason() {
    assert_eq!(hinge_answer(b"\x8f{\"ok\":true,\"angle\":180}"), Ok(()));
    assert_eq!(
        hinge_answer(b"\x8f{\"ok\":false,\"error\":\"locked\"}"),
        Err("The device refused the fold: locked".into())
    );
    assert_eq!(
        hinge_answer(b"\x8f{\"ok\":false}"),
        Err("The device refused the fold.".into())
    );
    assert!(hinge_answer(b"\x82{\"ok\":true}").is_err());
    assert!(hinge_answer(b"\x8f{}").is_err());
}

#[test]
fn an_altered_hub_file_turns_the_hub_off_and_says_why() {
    use sha2::{Digest, Sha256};
    let root = tempfile::tempdir().unwrap();
    let hash: String = Sha256::digest(b"native")
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let files = std::collections::BTreeMap::from([("serve-sim.node".to_owned(), hash)]);
    let module = root.path().join("serve-sim.node");
    std::fs::write(&module, b"native").unwrap();
    let check = || offer(super::super::artifact::verify_tree(root.path(), &files));
    assert_eq!(check(), Ok(()));
    std::fs::write(&module, b"signed").unwrap();
    assert_eq!(
        check().unwrap_err(),
        "poracode-hostd: simulator live video and folding are off, snapshots still work: Device hub file hash mismatch"
    );
    // The same device without a hub is listed, with no pose to control.
    let mut device = json!({
        "id": format!("ios:{}", Uuid::new_v4()), "platform": "ios",
        "state": "running", "foldable": true,
    });
    let listed = device.clone();
    super::super::ios_fold::advertise(&mut device);
    assert_eq!(device, listed);
}
