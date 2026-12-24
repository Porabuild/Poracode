//! What an agent is shown of another thread's pending request: enough to answer
//! it, without raw tool input, browser links or prefilled secrets.

use serde_json::{Map, Value, json};

use super::{DEFAULT_APPROVAL_OPTION_IDS, is_secret_field, structured_candidate, supported_field};

const MAX_DESCRIPTION_CHARS: usize = 2_000;
const MAX_PLAN_CHARS: usize = 12_000;
const PLAN_TOOLS: [&str; 2] = ["ExitPlanMode", "exit_plan_mode"];

/// Field properties that only list choices; `options` carries those.
const CHOICE_KEYS: [&str; 5] = ["enum", "enumNames", "oneOf", "anyOf", "items"];
const QUESTION_KEYS: [&str; 7] = [
    "id",
    "header",
    "question",
    "options",
    "multiSelect",
    "isSecret",
    "allowCustom",
];

/// One entry of the supervisor's request list, reduced for an agent.
pub(crate) fn describe_request(request: &Value) -> Value {
    let payload = &request["payload"];
    let details = &payload["details"];
    let mut view = Map::new();
    copy(
        request,
        &["requestId", "requestToken", "requestType"],
        &mut view,
    );
    copy(payload, &["summary", "options", "multiSelect"], &mut view);

    let candidate = structured_candidate(details).map(|(candidate, _)| candidate);
    let (mode, shown) = if let Some(candidate) = candidate {
        let mode = if candidate["mode"] == "url" {
            "browser"
        } else {
            "structured_form"
        };
        (mode, Some(describe_form(candidate)))
    } else if let Some(questions) = questions(details) {
        ("questions", Some(json!({ "questions": questions })))
    } else {
        if !view.contains_key("options") {
            let [allow, deny] = DEFAULT_APPROVAL_OPTION_IDS;
            view.insert(
                "options".to_owned(),
                json!([
                    { "optionId": allow, "label": "Allow" },
                    { "optionId": deny, "label": "Deny" },
                ]),
            );
        }
        ("options", describe_approval(details, &mut view))
    };
    view.insert("responseMode".to_owned(), json!(mode));
    if let Some(shown) = shown {
        view.insert("details".to_owned(), shown);
    }
    Value::Object(view)
}

fn copy(from: &Value, keys: &[&str], into: &mut Map<String, Value>) {
    for key in keys {
        if let Some(value) = from.get(*key).filter(|value| !value.is_null()) {
            into.insert((*key).to_owned(), value.clone());
        }
    }
}

fn describe_form(candidate: &Value) -> Value {
    let mut shown = Map::new();
    copy(candidate, &["message"], &mut shown);
    let source = [&candidate["sourceText"], &candidate["serverName"]]
        .into_iter()
        .find(|value| value.is_string());
    if let Some(source) = source {
        shown.insert("source".to_owned(), source.clone());
    }
    if candidate["mode"] != "url" {
        let schema = &candidate["requestedSchema"];
        let required = |id: &str| {
            schema["required"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|known| known == id))
        };
        let fields: Vec<Value> = schema["properties"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(id, field)| describe_field(id, field, required(id)))
            .collect();
        shown.insert("fields".to_owned(), json!(fields));
    }
    Value::Object(shown)
}

fn describe_field(id: &str, field: &Value, required: bool) -> Value {
    let mut shown = match field.as_object().filter(|_| supported_field(field)) {
        Some(field) => field.clone(),
        None => return json!({ "id": id, "required": required, "unsupported": true }),
    };
    shown.retain(|key, _| !CHOICE_KEYS.contains(&key.as_str()));
    if is_secret_field(field) {
        shown.remove("default");
        shown.insert("isSecret".to_owned(), json!(true));
    }
    shown.insert("id".to_owned(), json!(id));
    shown.insert("required".to_owned(), json!(required));
    shown.insert("options".to_owned(), json!(choices(field)));
    Value::Object(shown)
}

fn choices(field: &Value) -> Vec<Value> {
    let source = if field["type"] == "array" {
        &field["items"]
    } else {
        field
    };
    let titled = ["oneOf", "anyOf"]
        .iter()
        .find_map(|key| source[*key].as_array())
        .filter(|list| !list.is_empty());
    if let Some(list) = titled {
        return list
            .iter()
            .map(|choice| {
                let label = choice.get("title").unwrap_or(&choice["const"]);
                json!({ "id": choice["const"], "label": label })
            })
            .collect();
    }
    source["enum"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(index, value)| {
            let label = source["enumNames"].get(index).unwrap_or(value);
            json!({ "id": value, "label": label })
        })
        .collect()
}

fn questions(details: &Value) -> Option<Vec<Value>> {
    ["userInputForm", "codexUserInput"]
        .iter()
        .filter_map(|key| details[*key]["questions"].as_array())
        .find(|questions| !questions.is_empty())
        .map(|questions| {
            questions
                .iter()
                .map(|question| {
                    let mut shown = Map::new();
                    copy(question, &QUESTION_KEYS, &mut shown);
                    if question["custom"] == true {
                        shown.insert("allowCustom".to_owned(), json!(true));
                    }
                    Value::Object(shown)
                })
                .collect()
        })
}

/// Adds what the approval is for, and returns its plan or description.
fn describe_approval(details: &Value, view: &mut Map<String, Value>) -> Option<Value> {
    let tool = details["toolName"].as_str()?;
    copy(
        details,
        &["toolName", "blockedPath", "decisionReason"],
        view,
    );
    if !PLAN_TOOLS.contains(&tool) {
        let text = details["description"].as_str()?;
        return Some(json!({ "description": cut(text, MAX_DESCRIPTION_CHARS) }));
    }
    view.insert("planReview".to_owned(), json!(true));
    let input = &details["input"];
    let text = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| input[*key].as_str().filter(|text| !text.is_empty()))
    };
    let mut shown = Map::new();
    if let Some(path) = text(&["planFilePath", "plan_filename"]) {
        shown.insert("planFilePath".to_owned(), json!(path));
    }
    if let Some(plan) = text(&["plan"]) {
        let kept = cut(plan, MAX_PLAN_CHARS);
        shown.insert("planTruncated".to_owned(), json!(kept.len() < plan.len()));
        shown.insert("plan".to_owned(), json!(kept));
    }
    Some(Value::Object(shown))
}

fn cut(text: &str, chars: usize) -> &str {
    text.char_indices()
        .nth(chars)
        .map_or(text, |(end, _)| &text[..end])
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn view(details: Value) -> Value {
        describe_request(&json!({
            "requestId": "r", "requestToken": "t", "requestType": "tool_user_input",
            "payload": { "summary": "Asks", "details": details },
        }))
    }

    #[test]
    fn an_approval_shows_its_choices_without_the_raw_input() {
        let shown = view(json!({
            "toolName": "Bash", "description": "é".repeat(2_500),
            "blockedPath": "/x", "input": { "command": "curl -H token" },
        }));
        assert_eq!(shown["requestToken"], "t");
        assert_eq!(shown["responseMode"], "options");
        assert_eq!(shown["options"][1]["optionId"], "deny");
        assert_eq!(shown["blockedPath"], "/x");
        let text = shown["details"]["description"].as_str().expect("text");
        assert_eq!(text.chars().count(), 2_000);
        assert!(!shown.to_string().contains("curl"));
    }

    #[test]
    fn a_browser_request_never_shows_its_link() {
        for key in ["mcpElicitation", "acpElicitation", "structuredElicitation"] {
            let shown = view(json!({ key: {
                "mode": "url", "message": "Sign in", "serverName": "docs",
                "url": "https://example.test/?code=private",
            }}));
            assert_eq!(shown["responseMode"], "browser", "{key}");
            assert_eq!(
                shown["details"],
                json!({"message": "Sign in", "source": "docs"})
            );
        }
    }

    #[test]
    fn a_form_lists_fields_and_withholds_prefilled_secrets() {
        let shown = view(json!({ "mcpElicitation": {
            "mode": "form", "message": "Fill", "serverName": "docs", "_meta": {"raw": "private"},
            "requestedSchema": { "type": "object", "required": ["color"], "properties": {
                "color": {"type": "string", "oneOf": [{"const": "r", "title": "Red"}]},
                "key": {"type": "string", "format": "password", "default": "private"},
                "odd": {"type": "object"},
            }},
        }}));
        assert_eq!(shown["responseMode"], "structured_form");
        let fields = shown["details"]["fields"].as_array().expect("fields");
        let field = |id: &str| fields.iter().find(|f| f["id"] == id).expect("field");
        assert_eq!(
            field("color")["options"],
            json!([{"id": "r", "label": "Red"}])
        );
        assert_eq!(field("color")["required"], true);
        assert_eq!(field("key")["isSecret"], true);
        assert_eq!(field("odd")["unsupported"], true);
        assert!(!shown.to_string().contains("private"));
    }

    #[test]
    fn questions_and_plans_keep_what_an_answer_needs() {
        let shown = view(json!({ "codexUserInput": { "raw": "private", "questions": [
            {"id": "q", "question": "Which?", "options": [{"label": "A"}], "other": "private"},
        ]}}));
        assert_eq!(shown["responseMode"], "questions");
        assert_eq!(shown["details"]["questions"][0]["question"], "Which?");
        assert!(!shown.to_string().contains("private"));

        let shown = view(json!({"toolName": "ExitPlanMode",
            "input": {"plan": "p".repeat(12_001), "extra": "private"}}));
        assert_eq!(shown["planReview"], true);
        assert_eq!(shown["details"]["planTruncated"], true);
        assert!(!shown.to_string().contains("private"));
    }
}
