use serde_json::json;

use super::*;

fn procedure(name: &str, mut payload: Value) -> Result<Value, Malformed> {
    check_procedure(name, &mut payload).map(|_| payload)
}

#[test]
fn every_embedded_schema_parses_and_can_be_found() {
    for table in [ROUTES, PROCEDURES] {
        assert!(table.len() > 50, "{}", table.len());
        assert!(table.is_sorted_by_key(|(name, _)| *name));
        for (name, schema) in table {
            assert!(serde_json::from_str::<Value>(schema).is_ok(), "{name}");
        }
    }
    assert_eq!(procedure("noSuchProcedure", json!(1)), Ok(json!(1)));
}

#[test]
fn values_the_host_could_not_use_later_are_refused() {
    for settings in [
        json!({"hiddenModels": ["a"]}),
        json!({"disabledBuiltInMcpServers": ["browser"]}),
    ] {
        let mut body = json!({ "settings": settings });
        let direct = check_route("settings-write", &BTreeMap::new(), &mut settings.clone());
        let wrapped = check_route("settings-write", &BTreeMap::new(), &mut body);
        assert!(direct.is_err() || wrapped.is_err(), "{settings}");
    }
    assert!(procedure("gitAddWorktree", json!({})).is_err());
}

#[test]
fn a_body_may_leave_what_the_path_already_says_to_the_path() {
    let route = "thread-runtime-gap-acknowledge";
    let path = BTreeMap::from([("threadId".to_owned(), "t".to_owned())]);
    let mut body = json!({"episodeToken": "gap2:s1"});
    assert!(check_route(route, &BTreeMap::new(), &mut body).is_err());
    assert_eq!(check_route(route, &path, &mut body), Ok(true));
    assert_eq!(body, json!({"episodeToken": "gap2:s1", "threadId": "t"}));
    assert!(check_route(route, &path, &mut json!({})).is_err());
}

#[test]
fn rules_and_defaults_follow_the_contract() {
    let root = json!({
        "$defs": {"name": {"type": "string", "minLength": 1, "maxLength": 3,
            "x-poracode-transforms": ["string.trim"]}},
        "type": "object",
        "required": ["name"],
        "additionalProperties": false,
        "properties": {
            "name": {"$ref": "#/$defs/name"},
            "limit": {"type": "integer", "minimum": 1, "default": 20},
            "url": {"type": "string", "x-poracode-semanticValidators": ["mcp.valid-url"]},
            "kind": {"oneOf": [
                {"type": "object", "required": ["a"], "properties": {"a": {"const": 1}}},
                {"type": "object", "required": ["b"], "properties": {
                    "b": {"enum": ["x", "y"]}, "on": {"type": "boolean", "default": true}}},
            ]},
        },
    });
    let schema = Schema { root: &root };
    for refused in [
        json!([]),
        json!({}),
        json!({"name": "   "}),
        json!({"name": "four"}),
        json!({"name": "a", "limit": 0}),
        json!({"name": "a", "limit": 1.5}),
        json!({"name": "a", "extra": 1}),
        json!({"name": "a", "kind": {"b": "z"}}),
        json!({"name": "a", "url": "file:///etc/passwd"}),
        json!({"name": "a", "url": "https://user:secret@example.com"}),
        json!({"name": "a", "url": "https://example.com/#part"}),
    ] {
        assert!(!schema.accepts(&root, &refused), "{refused}");
    }
    let mut value = json!({"name": " abc ", "kind": {"b": "x"}, "url": "https://example.com/mcp"});
    assert!(schema.accepts(&root, &value));
    assert!(schema.fill(&root, &mut value));
    assert_eq!(
        value,
        json!({"name": "abc", "limit": 20, "kind": {"b": "x", "on": true},
            "url": "https://example.com/mcp"})
    );
    assert!(!schema.fill(&root, &mut value));
}

#[test]
fn unknown_keys_are_kept_and_a_partial_settings_group_is_completed() {
    let mut reply = json!({"settings": {"usage": {"showInSidebar": false}, "later": 1}});
    fill_settings_reply(&mut reply);
    let settings = &reply["settings"];
    assert_eq!(settings["later"], 1);
    assert_eq!(settings["followUpBehavior"], "steer");
    assert_eq!(settings["usage"]["showInSidebar"], false);
    assert_eq!(settings["usage"]["autoRefresh"], true);
    assert!(settings.get("memory").is_none());
}
