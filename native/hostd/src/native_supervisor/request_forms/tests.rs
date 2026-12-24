use serde_json::{Value, json};

use super::{BROWSER_REFUSAL, SECRET_REFUSAL, build_app_thread_reply};

fn answer(details: &Value, reply: &Value) -> Result<Value, String> {
    build_app_thread_reply(&json!({ "summary": "?", "details": details }), reply)
}

fn questions(answers: Value) -> Value {
    json!({ "kind": "questions", "answers": answers })
}

fn form(values: Value) -> Value {
    json!({ "kind": "form", "values": values })
}

fn dismiss() -> Value {
    json!({ "kind": "dismiss" })
}

fn pick_questions() -> Value {
    json!([
        {"id": "q1", "question": "Which?", "options": [
            {"optionId": "red", "label": "Red"}, {"label": "Blue"}
        ]},
        {"id": "q2", "question": "Any?", "multiSelect": true, "allowCustom": true,
         "options": [{"label": "A"}]},
    ])
}

fn name_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "name": {"type": "string", "minLength": 2},
            "count": {"type": "integer", "minimum": 1, "maximum": 3},
            "color": {"type": "string", "oneOf": [{"const": "r", "title": "Red"}]},
            "why": {"type": "string", "visibleWhen": [{"field": "count", "equals": 2}]},
        },
        "required": ["name", "why"],
    })
}

/// Each elicitation key with the request the provider puts under it.
fn elicitations(request: &Value) -> Vec<(&'static str, Value)> {
    [
        ("mcpElicitation", json!({"serverName": "docs"})),
        ("acpElicitation", json!({})),
        ("structuredElicitation", json!({"sourceText": "OpenCode"})),
    ]
    .into_iter()
    .map(|(key, mut source)| {
        for (name, value) in request.as_object().expect("request") {
            source[name] = value.clone();
        }
        (key, json!({ key: source }))
    })
    .collect()
}

#[test]
fn user_input_form_answers_are_keyed_by_question_id() {
    let details = json!({"userInputForm": {"questions": pick_questions()}});
    assert_eq!(
        answer(
            &details,
            &questions(json!({"q1": "Blue", "q2": ["A", "other"]}))
        ),
        Ok(json!({"answers": {"q1": "Blue", "q2": ["A", "other"]}}))
    );
    assert_eq!(
        answer(&details, &dismiss()),
        Ok(json!({"action": "cancel"}))
    );
    for (reply, error) in [
        (
            questions(json!({"q1": "Green", "q2": ["A"]})),
            "Question q1",
        ),
        (
            questions(json!({"q1": ["red"], "q2": ["A"]})),
            "Question q1",
        ),
        (questions(json!({"q1": "red", "q2": "A"})), "Question q2"),
        (questions(json!({"q1": "red", "q2": [" "]})), "Question q2"),
        (questions(json!({"q1": "red"})), "Question q2"),
        (
            questions(json!({"q1": "red", "q2": ["A"], "q3": "x"})),
            "did not ask",
        ),
        (
            json!({"kind": "options", "optionIds": ["allow"]}),
            "question ID",
        ),
        (form(json!({})), "question ID"),
    ] {
        let refused = answer(&details, &reply).expect_err(error);
        assert!(refused.contains(error), "{reply}: {refused}");
    }
}

#[test]
fn codex_answers_are_wrapped_per_question() {
    let details = json!({"codexUserInput": {"questions": pick_questions()}});
    assert_eq!(
        answer(&details, &questions(json!({"q1": "red", "q2": ["A"]}))),
        Ok(json!({"answers": {"q1": {"answers": ["red"]}, "q2": {"answers": ["A"]}}}))
    );
}

#[test]
fn each_elicitation_key_takes_a_validated_form() {
    let request = json!({"mode": "form", "message": "Who?", "requestedSchema": name_schema(),
        "_meta": {"trace": 1}});
    for (key, details) in elicitations(&request) {
        assert_eq!(
            answer(
                &details,
                &form(json!({"name": "Ada", "count": 2, "color": "r", "why": "x"}))
            ),
            Ok(json!({"action": "accept", "_meta": {"trace": 1},
                "content": {"name": "Ada", "count": 2, "color": "r", "why": "x"}})),
            "{key}"
        );
        // A hidden field is neither required nor sent; an empty optional one is left out.
        assert_eq!(
            answer(
                &details,
                &form(json!({"name": "Ada", "color": "", "why": "x"}))
            ),
            Ok(json!({"action": "accept", "_meta": {"trace": 1}, "content": {"name": "Ada"}})),
            "{key}"
        );
        assert_eq!(
            answer(&details, &dismiss()),
            Ok(json!({"action": "decline"}))
        );
        for (values, error) in [
            (json!({}), "field name"),
            (json!({"name": "A"}), "field name"),
            (json!({"name": "Ada", "count": 4}), "field count"),
            (json!({"name": "Ada", "count": 1.5}), "field count"),
            (json!({"name": "Ada", "color": "g"}), "field color"),
            (json!({"name": "Ada", "count": 2}), "field why"),
            (json!({"name": "Ada", "extra": "x"}), "did not request"),
        ] {
            let refused = answer(&details, &form(values.clone())).expect_err(error);
            assert!(refused.contains(error), "{key} {values}: {refused}");
        }
        assert!(
            answer(
                &details,
                &json!({"kind": "options", "optionIds": ["allow"]})
            )
            .is_err()
        );
    }
}

#[test]
fn a_browser_request_is_answered_in_the_app_only() {
    let request = json!({"mode": "url", "message": "Sign in", "url": "https://example.test",
        "elicitationId": "e"});
    for (key, details) in elicitations(&request) {
        for reply in [
            dismiss(),
            form(json!({})),
            json!({"kind": "options", "optionIds": ["allow"]}),
        ] {
            assert_eq!(
                answer(&details, &reply),
                Err(BROWSER_REFUSAL.to_owned()),
                "{key}"
            );
        }
    }
}

#[test]
fn a_form_with_a_secret_field_is_answered_in_the_app_only() {
    for secret in [
        json!({"type": "string", "isSecret": true}),
        json!({"type": "string", "writeOnly": true}),
        json!({"type": "string", "format": "password"}),
    ] {
        let request = json!({"mode": "form", "message": "Key?", "requestedSchema": {
            "type": "object", "properties": {"note": {"type": "string"}, "key": secret}}});
        for (key, details) in elicitations(&request) {
            // Even a reply that leaves the secret out.
            for values in [json!({"key": "s"}), json!({"note": "n"})] {
                assert_eq!(
                    answer(&details, &form(values)),
                    Err(SECRET_REFUSAL.to_owned()),
                    "{key}"
                );
            }
        }
    }
    for key in ["userInputForm", "codexUserInput"] {
        let details = json!({key: {"questions": [
            {"id": "a", "question": "Name?"},
            {"id": "b", "question": "Token?", "isSecret": true},
        ]}});
        for reply in [
            questions(json!({"a": "x", "b": "s"})),
            json!({"kind": "options", "optionIds": ["allow"]}),
        ] {
            assert_eq!(
                answer(&details, &reply),
                Err(SECRET_REFUSAL.to_owned()),
                "{key}"
            );
        }
    }
}

#[test]
fn a_field_the_host_cannot_check_is_refused() {
    for field in [
        json!({"type": "object"}),
        json!({"type": "string", "enum": [1]}),
        json!({"type": "string", "writeOnly": "yes"}),
    ] {
        let details = json!({"acpElicitation": {"mode": "form", "message": "?",
            "requestedSchema": {"properties": {"f": field}}}});
        let refused = answer(&details, &form(json!({}))).expect_err("unsupported");
        assert!(refused.contains("not supported"), "{refused}");
    }
}

#[test]
fn formats_are_checked() {
    let check = |format: &str, value: &str| {
        let details = json!({"acpElicitation": {"mode": "form", "message": "?",
            "requestedSchema": {"properties": {"f": {"type": "string", "format": format}}}}});
        answer(&details, &form(json!({"f": value}))).is_ok()
    };
    assert!(check("email", "a@b.test"));
    assert!(!check("email", "a b@c.test"));
    assert!(check("uri", "https://example.test/x"));
    assert!(!check("uri", "example"));
    assert!(check("date", "2026-02-28"));
    assert!(!check("date", "2026-02-30"));
    assert!(check("date-time", "2026-02-28T10:00:00Z"));
    assert!(!check("date-time", "soon"));
}

#[test]
fn options_must_be_offered_once() {
    let payload = json!({"options": [{"optionId": "a"}, {"optionId": "b"}], "multiSelect": true});
    let reply = |ids: Value| json!({"kind": "options", "optionIds": ids});
    assert_eq!(
        build_app_thread_reply(&payload, &reply(json!(["a", "b"]))),
        Ok(json!({"optionId": "a", "optionIds": ["a", "b"]}))
    );
    for ids in [json!(["a", "a"]), json!(["c"])] {
        assert!(build_app_thread_reply(&payload, &reply(ids)).is_err());
    }
    let single = json!({"options": [{"optionId": "a"}, {"optionId": "b"}]});
    assert!(build_app_thread_reply(&single, &reply(json!(["a", "b"]))).is_err());
    // A request without options takes the two default answers.
    assert_eq!(
        build_app_thread_reply(&json!({}), &reply(json!(["deny"]))),
        Ok(json!({"optionId": "deny"}))
    );
    assert!(build_app_thread_reply(&json!({}), &reply(json!(["always"]))).is_err());
    assert!(build_app_thread_reply(&json!({}), &reply(json!([]))).is_err());
    let extra = json!({"kind": "options", "optionIds": ["deny"], "answers": {}});
    assert!(build_app_thread_reply(&json!({}), &extra).is_err());
}
