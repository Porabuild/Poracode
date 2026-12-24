//! Writing review guides, against real temporary repositories, a local stand-in
//! for the source host and a scripted writer.

use std::sync::mpsc;
use std::time::{Duration, Instant};

use super::super::ReviewGuideWriter;
use super::super::mock_http::{MockHttpServer, MockReply};
use super::*;
use crate::native_supervisor::binary_exec;

const REMOTE: &str = "https://gitlab.com/acme/app.git";
const RAW_DIFF: &str =
    "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,3 @@\n one\n+two\n three\n";
const PLACEHOLDER_HEAD: &str = "0123456789abcdef0123456789abcdef01234567";

fn git(dir: &Path, args: &[&str]) -> String {
    let output = binary_exec::hidden_command("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q"]);
    for (key, value) in [
        ("user.email", "guide@example.test"),
        ("user.name", "Guide test"),
        ("core.autocrlf", "false"),
        ("commit.gpgsign", "false"),
    ] {
        git(dir, &["config", key, value]);
    }
}

fn commit(dir: &Path, content: &str) -> String {
    fs::write(dir.join("a.txt"), content).unwrap();
    git(dir, &["add", "a.txt"]);
    git(dir, &["commit", "-q", "-m", "change"]);
    git(dir, &["rev-parse", "HEAD"])
}

/// Real git, except that the project's remote is a forge the test stands in for.
struct Remote {
    real: SystemRuntime,
}

impl ForgeRuntime for Remote {
    fn run(&self, place: &Place, invocation: &Invocation) -> Result<ToolOutput, RunError> {
        let args: Vec<&str> = invocation.args.iter().map(String::as_str).collect();
        match args.as_slice() {
            ["remote", "-v"] => ok(&format!("origin\t{REMOTE} (fetch)\n")),
            ["remote", "get-url", ..] => ok(REMOTE),
            ["rev-parse", "--abbrev-ref", ..] => fail(128, "fatal: no upstream configured"),
            _ => self.real.run(place, invocation),
        }
    }

    fn environment(&self, _place: &Place) -> BTreeMap<String, String> {
        BTreeMap::new()
    }

    fn read_file(&self, _place: &Place, _path: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
}

type Script = dyn Fn(&Path, &str) -> Result<String, String> + Send + Sync;

struct Writer {
    script: Mutex<Box<Script>>,
    /// The agent, directory and selection of every run.
    runs: Mutex<Vec<(String, PathBuf, Value)>>,
}

impl Writer {
    fn answering(
        &self,
        script: impl Fn(&Path, &str) -> Result<String, String> + Send + Sync + 'static,
    ) {
        *self.script.lock().unwrap() = Box::new(script);
    }

    fn run_count(&self) -> usize {
        self.runs.lock().unwrap().len()
    }
}

impl ReviewGuideWriter for Writer {
    fn check(&self, agent_kind: &str) -> Result<(), String> {
        match agent_kind {
            "writer" => Ok(()),
            _ => Err("cannot be held to reading".to_owned()),
        }
    }

    fn write(
        &self,
        agent_kind: &str,
        cwd: &str,
        selection: &Value,
        prompt: String,
    ) -> Result<String, String> {
        self.runs.lock().unwrap().push((
            agent_kind.to_owned(),
            PathBuf::from(cwd),
            selection.clone(),
        ));
        (self.script.lock().unwrap())(Path::new(cwd), &prompt)
    }
}

fn answer_json() -> Value {
    json!({
        "summary": "Adds a line.",
        "stops": [{
            "title": "The new line",
            "body": "Check it.",
            "lookClosely": true,
            "files": ["a.txt"],
            "excerpts": [{ "path": "a.txt", "side": "RIGHT", "startLine": 2, "endLine": 2, "text": "two" }],
            "questions": ["Why?"],
        }],
    })
}

struct Review {
    service: ForgeService,
    writer: Arc<Writer>,
    /// The user's checkout, at the base and with uncommitted work.
    project: PathBuf,
    head: String,
    served_head: Arc<Mutex<String>>,
    title: Arc<Mutex<String>>,
    host: MockHttpServer,
    dir: tempfile::TempDir,
}

impl Review {
    /// `head_is_local` is false when only the remote has the reviewed commit.
    fn new(head_is_local: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let upstream = dir.path().join("upstream");
        let project = dir.path().join("project");
        init(&upstream);
        commit(&upstream, "one\nthree\n");
        git(dir.path(), &["clone", "-q", "upstream", "project"]);
        for (key, value) in [("user.email", "g@example.test"), ("core.autocrlf", "false")] {
            git(&project, &["config", key, value]);
        }
        let head = commit(&upstream, "one\ntwo\nthree\n");
        if head_is_local {
            git(&project, &["fetch", "-q", "origin", &head]);
        }
        fs::write(project.join("a.txt"), "uncommitted work\n").unwrap();

        let title = Arc::new(Mutex::new("Add feature".to_owned()));
        let served_head = Arc::new(Mutex::new(head.clone()));
        let (host_head, served_title) = (Arc::clone(&served_head), Arc::clone(&title));
        let host = MockHttpServer::start_routed(move |request| {
            let target = request.target.as_str();
            if target == "/user" {
                return Some(MockReply::json(200, &json!({ "username": "me" })));
            }
            if target.ends_with("/raw_diffs") {
                return Some(MockReply::text(200, RAW_DIFF));
            }
            Some(match super::gitlab_api::answer(&request.method, target) {
                Some(body) => {
                    let body = body
                        .to_string()
                        .replace(PLACEHOLDER_HEAD, &host_head.lock().unwrap())
                        .replace("Add feature", &served_title.lock().unwrap());
                    MockReply::text(200, &body)
                }
                None => MockReply::json(404, &json!({ "message": "not found" })),
            })
        });
        let writer = Arc::new(Writer {
            script: Mutex::new(Box::new(|_, _| Ok(answer_json().to_string()))),
            runs: Mutex::default(),
        });
        let service = Self::service(dir.path(), &host, &writer);
        Self {
            service,
            writer,
            project,
            head,
            served_head,
            title,
            host,
            dir,
        }
    }

    fn service(root: &Path, host: &MockHttpServer, writer: &Arc<Writer>) -> ForgeService {
        let mut service = ForgeService::with_runtime(
            root.join("data"),
            Arc::new(Remote {
                real: SystemRuntime::default(),
            }),
        );
        service.api_root_override = Some(host.base_url.clone());
        service.api_auth_override = Some("Bearer test".to_owned());
        service.set_review_guide_writer(Arc::clone(writer) as _);
        service
    }

    fn payload(&self, extra: Value) -> Value {
        let kind = if cfg!(windows) { "windows" } else { "posix" };
        let mut payload = json!({
            "projectLocation": { "kind": kind, "path": self.project },
            "prNumber": 7,
        });
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        payload
    }

    fn get(&self) -> Value {
        self.service
            .dispatch("forgeGetPrReviewGuide", &self.payload(json!({})))
            .unwrap()
    }

    fn write(&self) -> Value {
        self.write_as(json!({ "agentKind": "writer" }))
    }

    fn write_as(&self, extra: Value) -> Value {
        self.service
            .dispatch("forgeWritePrReviewGuide", &self.payload(extra))
            .unwrap()
    }

    fn settled(&self) -> Value {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let result = self.get();
            if result["status"] != "generating" {
                return result;
            }
            assert!(Instant::now() < deadline, "still generating");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn assert_no_checkout_is_left(&self) {
        let listed = git(&self.project, &["worktree", "list", "--porcelain"]);
        assert_eq!(listed.matches("worktree ").count(), 1, "{listed}");
        for (_, checkout, _) in self.writer.runs.lock().unwrap().iter() {
            assert!(!checkout.exists(), "{}", checkout.display());
        }
        assert_eq!(
            fs::read_to_string(self.project.join("a.txt")).unwrap(),
            "uncommitted work\n"
        );
    }
}

#[test]
fn a_guide_is_written_from_a_detached_checkout_of_the_reviewed_head() {
    let review = Review::new(true);
    let (release, released) = mpsc::channel::<()>();
    let released = Mutex::new(released);
    let head = review.head.clone();
    review.writer.answering(move |checkout, prompt| {
        assert_eq!(
            fs::read_to_string(checkout.join("a.txt")).unwrap(),
            "one\ntwo\nthree\n"
        );
        assert_eq!(git(checkout, &["rev-parse", "HEAD"]), head);
        // Detached: no branch is checked out or moved.
        assert_eq!(git(checkout, &["branch", "--show-current"]), "");
        let artifact = prompt
            .split_whitespace()
            .find(|word| word.starts_with(".poracode-review-"))
            .unwrap();
        let material: Value =
            serde_json::from_str(&fs::read_to_string(checkout.join(artifact)).unwrap()).unwrap();
        assert_eq!(material["title"], "Add feature");
        assert_eq!(material["body"], "Body");
        assert_eq!(material["files"][0]["path"], "a.txt");
        assert!(material["diff"].as_str().unwrap().contains("+two"));
        assert_eq!(
            material["unresolvedThreads"][0]["comments"][0]["body"],
            "Why?"
        );
        assert!(prompt.contains("Write prose in French;"), "{prompt}");
        assert!(
            prompt.ends_with(r#"response layout): "Start \"here\"""#),
            "{prompt}"
        );
        released.lock().unwrap().recv().unwrap();
        let mut answer = answer_json();
        answer["stops"][0]["confidence"] = json!("high");
        Ok(format!("```json\n{answer}\n```"))
    });

    assert_eq!(review.get()["status"], "empty");
    let selection = json!({ "model": "writer-model", "effort": "", "fast": false });
    let request = json!({
        "agentKind": "writer",
        "selection": selection,
        "language": "French",
        "instructions": "Start \"here\"",
    });
    let started = review.write_as(request.clone());
    assert_eq!(started["status"], "generating");
    assert_eq!(started["guide"], Value::Null);
    assert_eq!(review.get()["status"], "generating");
    assert_eq!(review.write_as(request)["status"], "generating");
    release.send(()).unwrap();

    let result = review.settled();
    assert_eq!(result["status"], "ready", "{result}");
    assert_eq!(result["stale"], false);
    assert_eq!(result["diffHash"], started["diffHash"]);
    let guide = &result["guide"];
    assert_eq!(guide["version"], 1);
    assert_eq!(guide["model"], "writer-model");
    assert_eq!(guide["stops"], answer_json()["stops"]);
    assert_eq!(review.writer.run_count(), 1);
    assert_eq!(review.writer.runs.lock().unwrap()[0].2, selection);
    review.assert_no_checkout_is_left();
}

#[test]
fn a_head_only_the_remote_has_is_fetched() {
    let review = Review::new(false);
    review.write();
    let result = review.settled();
    assert_eq!(result["status"], "ready", "{result}");
    assert_eq!(result["guide"]["model"], "writer");
    review.assert_no_checkout_is_left();
}

#[test]
fn a_failed_rewrite_keeps_the_guide_and_a_changed_review_makes_it_stale() {
    let review = Review::new(true);
    review.write();
    assert_eq!(review.settled()["status"], "ready");

    review
        .writer
        .answering(|_, _| Err("unavailable".to_owned()));
    review.write();
    let failed = review.settled();
    assert_eq!(failed["status"], "failed");
    assert_eq!(failed["guide"]["summary"], "Adds a line.");
    assert_eq!(failed["stale"], false);

    // Invented code is refused like a failed run.
    review.writer.answering(|_, _| {
        let mut answer = answer_json();
        answer["summary"] = json!("Another");
        answer["stops"][0]["excerpts"][0]["text"] = json!("invented");
        Ok(answer.to_string())
    });
    review.write();
    let refused = review.settled();
    assert_eq!(refused["status"], "failed");
    assert_eq!(refused["guide"]["summary"], "Adds a line.");
    review.assert_no_checkout_is_left();

    *review.title.lock().unwrap() = "New requirements".to_owned();
    assert_eq!(review.get()["stale"], true);
}

#[test]
fn an_agent_that_cannot_be_held_to_reading_gets_no_checkout() {
    let review = Review::new(true);
    review.write_as(json!({ "agentKind": "other" }));
    assert_eq!(review.settled()["status"], "failed");
    assert_eq!(review.writer.run_count(), 0);
    assert!(!review.dir.path().join("data").join("worktrees").exists());
}

#[test]
fn shutdown_waits_for_the_checkout_to_be_removed_and_a_restart_forgets_the_job() {
    let review = Review::new(true);
    let (started, running) = mpsc::channel::<()>();
    let started = Mutex::new(started);
    review.writer.answering(move |_, _| {
        started.lock().unwrap().send(()).unwrap();
        // Stands for a run whose process is being cancelled.
        std::thread::sleep(Duration::from_millis(300));
        Err("cancelled".to_owned())
    });
    review.write();
    running.recv_timeout(Duration::from_secs(60)).unwrap();

    review.service.clean_shutdown();
    review.assert_no_checkout_is_left();
    let refused = review.service.dispatch(
        "forgeWritePrReviewGuide",
        &review.payload(json!({ "agentKind": "writer" })),
    );
    assert_eq!(refused, Err("Native supervisor has shut down.".to_owned()));

    let restarted = Review::service(review.dir.path(), &review.host, &review.writer);
    let result = restarted
        .dispatch("forgeGetPrReviewGuide", &review.payload(json!({})))
        .unwrap();
    assert_eq!(result["status"], "empty");
}

#[test]
fn a_stored_guide_of_another_release_is_read_and_a_newer_document_is_left_alone() {
    let review = Review::new(true);
    let document = review.dir.path().join("data").join("review-guides.json");
    fs::create_dir_all(document.parent().unwrap()).unwrap();
    let key = json!(["gitlab", "https://gitlab.com", "acme/app", 7]).to_string();
    let mut guide = answer_json();
    for (name, value) in [
        ("version", json!(1)),
        ("fingerprint", json!("written-by-another-release")),
        ("createdAt", json!("2026-10-19T00:00:00Z")),
        ("model", json!("previous-model")),
    ] {
        guide[name] = value;
    }
    let bytes = json!({ "version": 1, "guides": { key: guide } }).to_string();
    fs::write(&document, &bytes).unwrap();
    let result = review.get();
    assert_eq!(result["status"], "ready");
    assert_eq!(result["stale"], true);
    assert_eq!(result["guide"], guide);
    assert_eq!(fs::read_to_string(&document).unwrap(), bytes);

    let future = json!({ "version": 2, "guides": {} }).to_string();
    fs::write(&document, &future).unwrap();
    let error = review
        .service
        .dispatch(
            "forgeWritePrReviewGuide",
            &review.payload(json!({ "agentKind": "writer" })),
        )
        .unwrap_err();
    assert!(error.contains("could not be read"), "{error}");
    assert_eq!(review.writer.run_count(), 0);
    assert_eq!(fs::read_to_string(&document).unwrap(), future);
}

#[test]
fn a_link_in_the_pull_request_cannot_lead_the_writer_out_of_the_checkout() {
    let review = Review::new(true);
    let upstream = review.dir.path().join("upstream");
    fs::write(upstream.join("target"), "../../outside").unwrap();
    let blob = git(&upstream, &["hash-object", "-w", "target"]);
    let entry = format!("120000,{blob},escape");
    git(&upstream, &["update-index", "--add", "--cacheinfo", &entry]);
    git(&upstream, &["commit", "-q", "-m", "link"]);
    let head = git(&upstream, &["rev-parse", "HEAD"]);
    git(&review.project, &["fetch", "-q", "origin", &head]);
    git(&review.project, &["config", "core.symlinks", "true"]);
    // The host now reports the commit that adds the link.
    *review.served_head.lock().unwrap() = head;
    review.writer.answering(|checkout, _| {
        let link = checkout.join("escape");
        assert!(!fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(fs::read_to_string(link).unwrap(), "../../outside");
        Ok(answer_json().to_string())
    });
    review.write();
    let result = review.settled();
    assert_eq!(result["status"], "ready", "{result}");
    review.assert_no_checkout_is_left();
}
