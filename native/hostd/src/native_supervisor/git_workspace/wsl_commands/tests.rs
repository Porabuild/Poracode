#![allow(clippy::expect_used)]

use std::io::pipe;

use super::*;

const IDLE: Duration = Duration::from_secs(30);

/// A connection to a helper that answers each request with `answer`, or hangs
/// up when it returns nothing.
fn connect(
    idle_close: Duration,
    mut answer: impl FnMut(&Value) -> Option<Value> + Send + 'static,
) -> (Arc<Connection>, mpsc::Receiver<Value>) {
    let (requests, input) = pipe().expect("input");
    let (output, mut replies) = pipe().expect("output");
    let (send, seen) = mpsc::channel();
    thread::spawn(move || {
        let hello = json!({"helper":"poracode-wslexec","protocolVersion":1,"mode":"commands"});
        writeln!(replies, "{hello}").expect("hello");
        for line in BufReader::new(requests).lines().map_while(Result::ok) {
            let request: Value = serde_json::from_str(&line).expect("request");
            let Some(mut reply) = answer(&request) else {
                return;
            };
            reply["id"] = request["id"].clone();
            let _ = send.send(request);
            writeln!(replies, "{reply}").expect("reply");
        }
    });
    let connection = Connection::open(output, input, None, idle_close).expect("connection");
    (connection, seen)
}

fn ran(code: i32, stdout: &str, error: Option<&str>) -> Value {
    let mut data = json!({"ok":code == 0, "stdout":stdout, "stderr":"", "exitCode":code});
    if let Some(error) = error {
        data["error"] = json!(error);
    }
    json!({"ok":true, "data":data})
}

fn status(connection: &Connection) -> Result<Finished, Failure> {
    let args = ["status".to_owned()];
    connection.git(
        "/work",
        &args,
        &[("GIT_OPTIONAL_LOCKS", "0")],
        None,
        Duration::from_secs(10),
    )
}

#[test]
fn commands_share_one_connection_and_keep_their_exit_codes() {
    let mut turn = 0;
    let (connection, seen) = connect(IDLE, move |_| {
        turn += 1;
        Some(if turn == 1 {
            ran(0, "clean\n", None)
        } else {
            ran(128, "", Some("Command failed with exit code 128"))
        })
    });
    let done = status(&connection).expect("first");
    assert_eq!((done.code, done.stdout.as_str()), (0, "clean\n"));
    assert_eq!(status(&connection).expect("second").code, 128);
    let request = seen.recv().expect("request");
    assert_eq!(request["op"], "/v1/git/exec");
    assert_eq!(
        request["body"],
        json!({"cwd":"/work", "args":["status"], "env":{"GIT_OPTIONAL_LOCKS":"0"},
            "timeoutMs":10_000})
    );
}

#[test]
fn only_a_command_that_never_started_may_run_another_way() {
    for (reply, expected) in [
        (
            json!({"ok":false, "code":"EBUSY", "message":"full"}),
            Failure::NotRun,
        ),
        (
            ran(1, "", Some("No such file or directory (os error 2)")),
            Failure::NotRun,
        ),
        (
            json!({"ok":false, "code":"EOVERFLOW", "message":"too large"}),
            Failure::Lost("too large".into()),
        ),
        (
            ran(1, "partial", Some("maxBuffer exceeded")),
            Failure::Lost("maxBuffer exceeded".into()),
        ),
    ] {
        let (connection, _seen) = connect(IDLE, move |_| Some(reply.clone()));
        assert_eq!(status(&connection), Err(expected));
    }
    let mut late = ran(1, "", Some("Command timed out after 10 ms"));
    late["data"]["timedOut"] = json!(true);
    let (connection, _seen) = connect(IDLE, move |_| Some(late.clone()));
    assert_eq!(status(&connection), Err(Failure::TimedOut));
}

#[test]
fn a_connection_lost_mid_command_is_reported_and_then_replaced() {
    let (connection, _seen) = connect(IDLE, |_| None);
    assert!(matches!(status(&connection), Err(Failure::Lost(_))));
    assert!(connection.is_closed());
    // Nothing was sent, so the caller may open another connection.
    assert_eq!(status(&connection), Err(Failure::NotRun));
}

#[test]
fn an_unused_connection_closes_itself() {
    let (connection, _seen) = connect(Duration::from_millis(50), |_| Some(ran(0, "", None)));
    assert!(status(&connection).is_ok());
    let deadline = Instant::now() + Duration::from_secs(10);
    while !connection.is_closed() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert!(connection.is_closed());
}

#[test]
fn another_program_on_the_pipe_is_refused() {
    let (output, mut replies) = pipe().expect("output");
    let (_requests, input) = pipe().expect("input");
    writeln!(replies, r#"{{"mode":"watch","protocolVersion":1}}"#).expect("hello");
    assert!(Connection::open(output, input, None, IDLE).is_err());
}
