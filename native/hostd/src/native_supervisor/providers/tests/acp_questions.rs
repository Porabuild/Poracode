//! Questions an ACP agent asks reach the user as a form, and the answers reach
//! the agent.

use std::path::Path;

use super::super::*;
use crate::native_supervisor::ExecdClientConfig;

/// Records every event and answers each request as the user would.
struct User {
    events: Mutex<Vec<Value>>,
    broker: OnceLock<Weak<PendingRequestBroker>>,
    reply: Value,
}

impl ProviderEventSink for User {
    fn on_runtime_event(&self, event: Value) {
        let opened = (event["type"] == "request.opened")
            .then(|| event["requestId"].as_str().map(str::to_owned))
            .flatten();
        lock_unpoisoned(&self.events).push(event);
        if let Some(request) = opened
            && let Some(broker) = self.broker.get().and_then(Weak::upgrade)
        {
            broker
                .resolve(&request, self.reply.clone())
                .expect("pending request");
        }
    }
}

struct Asking {
    _dir: tempfile::TempDir,
    user: Arc<User>,
    handler: HostAcpHandler,
}

impl Asking {
    fn new(reply: Value) -> Self {
        let dir = tempfile::tempdir().expect("temporary directory");
        let user = Arc::new(User {
            events: Mutex::new(Vec::new()),
            broker: OnceLock::new(),
            reply,
        });
        let broker = PendingRequestBroker::new("thread", user.clone());
        let _ = user.broker.set(Arc::downgrade(&broker));
        let execd = ExecdClient::new(ExecdClientConfig::direct_only(dir.path())).expect("execd");
        let project: &Path = dir.path();
        let handler = HostAcpHandler {
            services: AcpClientCapabilities::all(),
            broker,
            terminals: AcpTerminalRegistry::new(
                Arc::new(execd),
                project.to_string_lossy().into_owned(),
                None,
            ),
            auto_approve: true,
            agent_dirs: Vec::new(),
            call_args: Default::default(),
            normalize_request: None,
            normalize_call: None,
            elicitation: None,
            reply_watch: None,
            extension: None,
        };
        Self {
            _dir: dir,
            user,
            handler,
        }
    }

    fn ask(&mut self, request: Value) -> Value {
        self.handler
            .request_permission(request)
            .expect("permission response")
    }

    fn opened(&self) -> Value {
        self.event("request.opened")
    }

    fn event(&self, kind: &str) -> Value {
        lock_unpoisoned(&self.user.events)
            .iter()
            .find(|event| event["type"] == kind)
            .cloned()
            .unwrap_or_else(|| panic!("no {kind} event"))
    }
}

fn options(ids: &[(&str, &str, &str)]) -> Value {
    ids.iter()
        .map(|(id, name, kind)| json!({"optionId":id, "name":name, "kind":kind}))
        .collect()
}

#[test]
fn structured_questions_become_a_form_and_return_answers() {
    let mut asking = Asking::new(json!({"answers":{"0":"tea","1":["ci","docs"]}}));
    let response = asking.ask(json!({
        "toolCall":{"toolCallId":"q", "title":"Ask user 2 questions", "rawInput":{"questions":[
            {"header":"Drink", "question":"Tea or coffee?",
             "options":[{"label":"Tea", "optionId":"tea", "description":"Leaves"}]},
            {"question":"Which checks?", "multiSelect":true,
             "options":[{"label":"CI", "optionId":"ci"}, {"label":"Docs", "optionId":"docs"}]},
        ]}},
        "options": options(&[
            ("proceed_once", "Submit", "allow_once"),
            ("cancel", "Cancel", "reject_once"),
        ]),
    }));
    assert_eq!(
        response,
        json!({
            "outcome":{"outcome":"selected", "optionId":"proceed_once"},
            "answers":{"0":"Tea", "1":"CI, Docs"},
        })
    );
    let opened = asking.opened();
    assert_eq!(opened["requestType"], "tool_user_input");
    assert_eq!(opened["payload"]["summary"], "Tea or coffee?");
    let form = &opened["payload"]["details"]["userInputForm"]["questions"];
    assert_eq!(form[0]["header"], "Drink");
    assert_eq!(form[1]["header"], "Which checks?");
    assert_eq!(form[1]["multiSelect"], true);
    assert_eq!(asking.event("request.resolved")["outcome"], "answered");
    let row = asking.event("item.started");
    assert_eq!(row["itemType"], "question_answer");
    assert_eq!(
        row["payload"]["questions"][0]["selected"],
        json!([{"label":"Tea", "description":"Leaves"}])
    );
}

#[test]
fn a_text_questionnaire_is_split_into_questions() {
    let mut asking = Asking::new(json!({"answers":{"0":["Rust","Go"]}}));
    let response = asking.ask(json!({
        "toolCall":{"toolCallId":"q", "rawInput":{"questionnaire":
            "1. [question] Which languages? (multi)\n[topic] Stack\n[option] Rust\n[option] Go\n"}},
        "options": options(&[("proceed_once", "Submit", "allow_once")]),
    }));
    let question = &asking.opened()["payload"]["details"]["userInputForm"]["questions"][0];
    assert_eq!(
        *question,
        json!({"id":"0", "header":"Stack", "question":"Which languages?", "multiSelect":true,
            "options":[{"optionId":"Rust","label":"Rust"}, {"optionId":"Go","label":"Go"}]})
    );
    assert_eq!(response["answers"]["0"], "Rust, Go");
}

#[test]
fn a_question_in_the_call_content_answers_with_the_picked_option() {
    let request = json!({
        "toolCall":{"toolCallId":"q", "title":"AskUserQuestion",
            "content":[{"type":"content", "content":{"type":"text", "text":"Which branch?"}}]},
        "options": options(&[
            ("a", "main", "allow_once"),
            ("b", "dev", "allow_once"),
            ("skip", "Skip", "reject_once"),
        ]),
    });
    let mut picked = Asking::new(json!({"answers":{"0":"b"}}));
    assert_eq!(picked.ask(request.clone())["outcome"]["optionId"], "b");
    assert_eq!(picked.opened()["payload"]["summary"], "Which branch?");
    // Free text is not one of the agent's choices, so none is picked for the user.
    let mut typed = Asking::new(json!({"answers":{"0":"release"}}));
    assert_eq!(typed.ask(request.clone())["outcome"]["optionId"], "skip");
    let mut closed = Asking::new(json!({"action":"cancel"}));
    assert_eq!(
        closed.ask(request),
        json!({"outcome":{"outcome":"cancelled"}})
    );
    assert_eq!(closed.event("request.resolved")["outcome"], "cancelled");
}

#[test]
fn bare_choices_are_a_question_and_approvals_stay_approvals() {
    let mut choice = Asking::new(json!({"answers":{"0":"b"}}));
    let response = choice.ask(json!({
        "toolCall":{"toolCallId":"q", "title":"Pick a region"},
        "options": options(&[("a", "Europe", "allow_once"), ("b", "Asia", "allow_once")]),
    }));
    assert_eq!(response["outcome"]["optionId"], "b");
    assert_eq!(choice.opened()["requestType"], "tool_user_input");

    let mut approval = Asking::new(json!({"optionId":"once"}));
    approval.handler.auto_approve = false;
    let response = approval.ask(json!({
        "toolCall":{"toolCallId":"t", "title":"Run tests", "kind":"execute"},
        "options": options(&[("once", "Allow", "allow_once"), ("no", "Reject", "reject_once")]),
    }));
    assert_eq!(response["outcome"]["optionId"], "once");
    assert_eq!(
        approval.opened()["requestType"],
        "command_execution_approval"
    );
}

#[test]
fn the_ask_user_call_gets_no_tool_row() {
    let asking = Asking::new(Value::Null);
    let mut mapper = CanonicalTurnMapper::new("thread");
    for (first, payload) in [
        (true, json!({"title":"AskUserQuestion", "status":"pending"})),
        (false, json!({"status":"completed"})),
    ] {
        let tool_call_id = "q".to_owned();
        let kind = if first {
            SessionUpdateKind::ToolCall { tool_call_id }
        } else {
            SessionUpdateKind::ToolCallUpdate { tool_call_id }
        };
        let update = SessionUpdate {
            session_id: "session".to_owned(),
            kind,
            payload,
        };
        map_acp_session_update(
            &update,
            &mut mapper,
            &*asking.user,
            &asking.handler.terminals,
        );
    }
    assert!(lock_unpoisoned(&asking.user.events).is_empty());
}

#[test]
fn an_elicitation_form_returns_typed_content() {
    let mut asking = Asking::new(json!({
        "action":"accept",
        "content":{"colour":"#f00", "count":2, "force":true, "extra":"x", "name":7},
    }));
    let response = asking
        .handler
        .elicitation(
            json!({"mode":"form", "message":"Settings", "requestedSchema":{
                "type":"object", "properties":{
                    "colour":{"type":"string", "title":"Colour",
                        "oneOf":[{"const":"#f00", "title":"Red"}]},
                    "count":{"type":"integer"},
                    "force":{"type":"boolean"},
                    "name":{"type":"string"},
                },
            }}),
        )
        .expect("elicitation response");
    assert_eq!(
        response,
        json!({"action":"accept", "content":{"colour":"#f00", "count":2, "force":true}})
    );
    let opened = asking.opened();
    assert_eq!(opened["requestType"], "tool_user_input");
    assert_eq!(opened["payload"]["summary"], "Settings");
    assert_eq!(
        opened["payload"]["details"]["acpElicitation"]["message"],
        "Settings"
    );
    assert_eq!(asking.event("request.resolved")["outcome"], "answered");
    let rows = &asking.event("item.started")["payload"]["questions"];
    assert_eq!(rows[0]["header"], "Colour");
    assert_eq!(rows[0]["selected"], json!([{"label":"Red"}]));
    assert_eq!(rows[2]["customAnswer"], "Yes");

    let mut declined = Asking::new(json!({"action":"decline"}));
    let response = declined
        .handler
        .elicitation(json!({"mode":"url", "message":"Sign in", "url":"https://example.invalid"}))
        .expect("elicitation response");
    assert_eq!(response, json!({"action":"decline"}));
    assert_eq!(declined.event("request.resolved")["outcome"], "declined");
}
