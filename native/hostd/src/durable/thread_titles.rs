//! AI titles for threads the host started without one. Composers title their
//! own threads; nobody else does for a phone, an agent or any other caller
//! that only sends a prompt.

use super::*;
use crate::thread_title::{strip_title_command, title_prompt};
use crate::utility_generation;

/// A new thread whose title is still the one cut from its first prompt.
pub(crate) struct UntitledThread<'a> {
    pub id: &'a str,
    /// The prompt-derived title; anything else on the row means it was renamed.
    pub title: &'a str,
    pub agent_kind: &'a str,
    pub location: &'a Value,
    pub prompt: &'a str,
    pub segments: &'a Value,
}

struct TitleJob {
    db: Arc<EmbeddedDb>,
    events: Arc<EventBus>,
    settings: Arc<SettingsAuthority>,
    native_supervisor: Option<Arc<crate::native_supervisor::NativeSupervisor>>,
    supervisor_bridge: Option<Arc<SupervisorBridgeClient>>,
    id: String,
    title: String,
    agent_kind: String,
    location: Value,
    prompt: String,
}

impl DurableServices {
    /// Generate a title in the background and apply it if the row kept the
    /// derived one. A failure keeps that title.
    pub(crate) fn generate_thread_title(&self, thread: UntitledThread<'_>) {
        let Some(settings) = &self.settings else {
            return;
        };
        let job = TitleJob {
            db: Arc::clone(&self.db),
            events: Arc::clone(&self.events),
            settings: Arc::clone(settings),
            native_supervisor: self.native_supervisor.clone(),
            supervisor_bridge: self.supervisor_bridge.clone(),
            id: thread.id.to_owned(),
            title: thread.title.to_owned(),
            agent_kind: thread.agent_kind.to_owned(),
            location: thread.location.clone(),
            prompt: title_prompt(thread.prompt, thread.segments),
        };
        let spawned = std::thread::Builder::new()
            .name("thread-title".to_owned())
            .spawn(move || {
                if let Err(error) = job.run() {
                    eprintln!(
                        "poracode-hostd: thread {} keeps its prompt title: {error}",
                        job.id
                    );
                }
            });
        if let Err(error) = spawned {
            eprintln!("poracode-hostd: could not start title generation: {error}");
        }
    }
}

impl TitleJob {
    fn supervisor(&self, method: &str, payload: Value) -> Result<Value, String> {
        crate::native_supervisor::dispatch_native_or_bridge(
            self.native_supervisor.as_deref(),
            self.supervisor_bridge.as_deref(),
            method,
            payload,
        )
        .map_err(|error| error.to_string())
    }

    fn run(&self) -> Result<(), String> {
        let (settings, _) = crate::settings_authority::read_compat_shared_object(
            Some(&self.settings),
            Some(&self.db),
        )?;
        let prefix = if self.location["kind"] == "wsl" {
            "wslTitleGen"
        } else {
            "titleGen"
        };
        let provider = settings[format!("{prefix}Provider").as_str()]
            .as_str()
            .unwrap_or("auto");
        if provider == "disabled" {
            return Ok(());
        }
        let distros: Vec<&Value> = self.location.get("distro").into_iter().collect();
        let statuses = self.supervisor("getAgentStatuses", json!({ "wslDistros": distros }))?;
        let commands = agent_status(&statuses, &self.location, &self.agent_kind)
            .map(|status| status["capabilities"]["threadTitleCommands"].clone())
            .unwrap_or_default();
        let prompt = strip_title_command(&self.prompt, &commands);
        if prompt.trim().is_empty() {
            return Ok(());
        }
        let saved = utility_generation::saved_selection(&settings, prefix, provider);
        let explicit = !settings[format!("{prefix}Selection").as_str()].is_null();
        let status = |agent: &str| agent_status(&statuses, &self.location, agent);
        let agents = if provider == "auto" {
            let mut agents: Vec<String> =
                utility_generation::candidates(&statuses, &self.location, &saved)
                    .into_iter()
                    .map(|(kind, _)| kind)
                    .collect();
            let offers =
                |agent: &String| status(agent).is_some_and(utility_generation::offers_title_model);
            if agents.iter().any(offers) {
                agents.retain(offers);
            }
            agents
        } else {
            vec![provider.to_owned()]
        };
        let mut request = json!({ "projectLocation": self.location, "prompt": prompt });
        if let Some(language) = settings["locale"]
            .as_str()
            .and_then(utility_generation::language_name)
        {
            request["language"] = json!(language);
        }
        let mut failure = "no available provider can generate a title".to_owned();
        for agent in agents {
            request["selection"] = status(&agent).map_or_else(
                || saved.clone(),
                |status| utility_generation::title_selection(&saved, explicit, status),
            );
            request["agentKind"] = json!(agent);
            match self.supervisor("generateTitle", request.clone()) {
                Ok(reply) => {
                    let title = reply["title"].as_str().unwrap_or_default();
                    return self.rename(title);
                }
                Err(error) => failure = format!("{agent}: {error}"),
            }
        }
        Err(failure)
    }

    fn rename(&self, title: &str) -> Result<(), String> {
        let row = self
            .db
            .execute_op("read_thread", &json!({ "id": self.id }))
            .map_err(|error| error.message)?;
        if title.is_empty() || row["title"] != self.title.as_str() {
            return Ok(());
        }
        let edit = json!({
            "threadId": self.id,
            "changes": [{ "kind": "rename", "title": title }],
            "now": poracode_hostdb_writer::writer::now_iso(),
        });
        self.db
            .execute_op("catalog_thread_edit", &edit)
            .map_err(|error| error.message)?;
        self.events.publish(json!({
            "type": "remote-threads-changed",
            "threadIds": [self.id],
        }));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;
    use crate::durable::schedule_launch::tests::launching;

    fn statuses() -> Value {
        let agent = |kind: &str, rank: u64| {
            json!({
                "kind": kind, "installed": true, "authState": "authenticated",
                "capabilities": {
                    "supportsOneShot": true, "utilityRank": rank,
                    "models": [{"id": "m"}],
                    "threadTitleCommands": [{"command": "plan"}],
                },
            })
        };
        json!({"windows": [agent("second", 2), agent("first", 1)], "wsl": []})
    }

    fn untitled(svc: &DurableServices, title: &str) {
        let project = svc.db.ensure_home_project(&svc.events).expect("home");
        svc.db
            .upsert_thread(
                &json!({
                    "id": "t", "projectId": project["id"], "title": title,
                    "agentKind": "first", "config": {}, "status": "launching",
                    "attention": "none", "canResumeWithConfig": false, "archived": false,
                    "done": false, "starred": false, "presentationMode": "gui",
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z",
                }),
                0,
                &svc.events,
            )
            .expect("thread");
    }

    fn title_of(svc: &DurableServices) -> Value {
        svc.db
            .execute_op("read_thread", &json!({"id": "t"}))
            .expect("thread")["title"]
            .clone()
    }

    fn generate(svc: &DurableServices) {
        let location = json!({"kind": "windows", "path": "C:\\p"});
        svc.generate_thread_title(UntitledThread {
            id: "t",
            title: "Derived",
            agent_kind: "first",
            location: &location,
            prompt: "/plan fix the login",
            segments: &Value::Null,
        });
    }

    #[test]
    fn a_host_started_thread_gets_a_generated_title_from_the_next_provider() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let mut attempts = 0;
        let (svc, _lease, requests) = launching(tmp.path(), move |method| match method {
            "getAgentStatuses" => Ok(statuses()),
            _ => {
                attempts += 1;
                if attempts == 1 {
                    Err("signed out")
                } else {
                    Ok(json!({"title": "Fix login"}))
                }
            }
        });
        untitled(&svc, "Derived");
        let (subscription, events) = svc.events.subscribe();
        generate(&svc);
        let changed = loop {
            let (_, event) = events
                .recv_timeout(Duration::from_secs(10))
                .expect("rename event");
            if event.contains("remote-threads-changed") {
                break event;
            }
        };
        svc.events.unsubscribe(&subscription);
        assert!(changed.contains("\"t\""), "{changed}");
        assert_eq!(title_of(&svc), "Fix login");
        let sent: Vec<(String, Value)> = requests.try_iter().collect();
        let asked: Vec<&Value> = sent
            .iter()
            .filter(|(method, _)| method == "generateTitle")
            .map(|(_, payload)| payload)
            .collect();
        assert_eq!(asked[0]["agentKind"], "first");
        assert_eq!(asked[1]["agentKind"], "second");
        assert_eq!(asked[1]["prompt"], "fix the login");
    }

    #[test]
    fn a_title_is_asked_of_the_model_a_composer_would_pick() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease, requests) = launching(tmp.path(), |method| {
            Ok(match method {
                "getAgentStatuses" => {
                    let agent = |kind: &str, rank: u64, models: &[&str]| {
                        let models: Vec<Value> =
                            models.iter().map(|id| json!({ "id": id })).collect();
                        json!({"kind": kind, "installed": true, "authState": "authenticated",
                            "capabilities": {"supportsOneShot": true, "utilityRank": rank,
                                "models": models, "efforts": ["high", "low"]}})
                    };
                    json!({"wsl": [], "windows": [
                        // Its title model is not offered, so it waits its turn.
                        agent("codex", 1, &["other"]),
                        agent("claude", 2, &["opus", "haiku"]),
                        agent("unlisted", 3, &["large", "tiny-mini"]),
                    ]})
                }
                _ => return Err("signed out"),
            })
        });
        untitled(&svc, "Derived");
        generate(&svc);
        let mut asked = Vec::new();
        while asked.len() < 2 {
            let (method, payload) = requests
                .recv_timeout(Duration::from_secs(10))
                .expect("request");
            if method == "generateTitle" {
                asked.push((payload["agentKind"].clone(), payload["selection"].clone()));
            }
        }
        assert_eq!(
            asked[0],
            (
                json!("claude"),
                json!({"model": "haiku", "effort": "low", "fast": false})
            )
        );
        assert_eq!(asked[1].0, "unlisted");
        assert_eq!(asked[1].1["model"], "tiny-mini");
    }

    #[test]
    fn a_rename_made_meanwhile_wins() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (svc, _lease, requests) = launching(tmp.path(), |method| {
            Ok(if method == "getAgentStatuses" {
                statuses()
            } else {
                json!({"title": "Generated"})
            })
        });
        untitled(&svc, "Mine");
        generate(&svc);
        while requests
            .recv_timeout(Duration::from_secs(10))
            .expect("request")
            .0
            != "generateTitle"
        {}
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(title_of(&svc), "Mine");
    }
}
