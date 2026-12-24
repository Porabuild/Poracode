//! The shapes of a pending request's form, and the reply another thread may give
//! to one.
//!
//! Providers put forms under `details`, keyed by the shared request contract.
//! A reply built here has the shape the app's own cards send. Secrets and
//! browser requests are answered in the app only, never by an agent.

use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;

use serde_json::{Map, Value, json};

mod preview;

pub(crate) use preview::describe_request;

const BROWSER_REFUSAL: &str = "Complete this browser request in Poracode.";
const SECRET_REFUSAL: &str = "Answer this secret-bearing request in Poracode.";

/// Answers to a request without its own options.
const DEFAULT_APPROVAL_OPTION_IDS: [&str; 2] = ["allow", "deny"];

/// A structured (JSON schema) request and how the reply echoes it.
struct Structured<'a> {
    fields: &'a Map<String, Value>,
    required: HashSet<&'a str>,
    meta: Option<&'a Value>,
}

/// The candidate under `details`, and whether it names who is asking.
fn structured_candidate(details: &Value) -> Option<(&Value, bool)> {
    let named_server = |value: &Value| value["serverName"].as_str().is_some_and(|s| !s.is_empty());
    for (key, value) in [
        ("structuredElicitation", &details["structuredElicitation"]),
        ("mcpElicitation", &details["mcpElicitation"]),
        ("acpElicitation", &details["acpElicitation"]),
    ] {
        if value.is_object() {
            let sourced = match key {
                "structuredElicitation" => {
                    value["sourceText"].as_str().is_some_and(|s| !s.is_empty())
                }
                "mcpElicitation" => named_server(value),
                _ => true,
            };
            return Some((value, sourced));
        }
    }
    // Unwrapped parameters count only when they name their server.
    named_server(details).then_some((details, true))
}

/// `Err` for a browser request, `None` when `details` holds no usable form.
fn structured_form(details: &Value) -> Result<Option<Structured<'_>>, String> {
    let Some((candidate, sourced)) = structured_candidate(details) else {
        return Ok(None);
    };
    // Refused however incomplete the rest of the request is.
    if candidate["mode"] == "url" {
        return Err(BROWSER_REFUSAL.to_owned());
    }
    if candidate["mode"] != "form" || !candidate["message"].is_string() || !sourced {
        return Ok(None);
    }
    let schema = &candidate["requestedSchema"];
    let object_schema = schema.is_object()
        && schema.get("type").is_none_or(|kind| kind == "object")
        && schema
            .get("properties")
            .is_none_or(|p| p.is_object() || p.is_null());
    if !object_schema {
        return Ok(None);
    }
    static NO_FIELDS: LazyLock<Map<String, Value>> = LazyLock::new(Map::new);
    Ok(Some(Structured {
        fields: schema["properties"].as_object().unwrap_or(&NO_FIELDS),
        required: schema["required"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect(),
        meta: candidate.get("_meta"),
    }))
}

fn is_secret_field(field: &Value) -> bool {
    field["isSecret"] == true || field["writeOnly"] == true || field["format"] == "password"
}

fn valid_choices(source: &Value) -> bool {
    let strings = |key: &str| {
        source.get(key).is_none_or(|list| {
            list.as_array()
                .is_some_and(|list| list.iter().all(Value::is_string))
        })
    };
    let consts = |key: &str| {
        source.get(key).is_none_or(|list| {
            list.as_array().is_some_and(|list| {
                list.iter().all(|choice| {
                    choice["const"].is_string() && choice.get("title").is_none_or(Value::is_string)
                })
            })
        })
    };
    strings("enum") && strings("enumNames") && consts("oneOf") && consts("anyOf")
}

/// Whether the host understands a field well enough to check an answer to it.
fn supported_field(field: &Value) -> bool {
    let kind = matches!(
        field["type"].as_str(),
        Some("string" | "integer" | "number" | "boolean" | "array")
    );
    let typed = |keys: &[&str], test: fn(&Value) -> bool| {
        keys.iter().all(|key| field.get(key).is_none_or(test))
    };
    let conditions = field.get("visibleWhen").is_none_or(|list| {
        let scalar = |v: &Value| v.is_string() || v.is_number() || v.is_boolean();
        list.as_array().is_some_and(|list| {
            list.iter().all(|condition| {
                condition["field"].is_string()
                    && condition.get("equals").is_none_or(scalar)
                    && condition.get("notEquals").is_none_or(scalar)
            })
        })
    });
    kind && valid_choices(field)
        && field
            .get("items")
            .is_none_or(|items| items.is_object() && valid_choices(items))
        && typed(
            &["title", "description", "pattern", "format"],
            Value::is_string,
        )
        && typed(&["allowCustom", "writeOnly", "isSecret"], Value::is_boolean)
        && typed(
            &[
                "minimum",
                "maximum",
                "minLength",
                "maxLength",
                "minItems",
                "maxItems",
            ],
            Value::is_number,
        )
        && conditions
}

/// JavaScript's `===` over the values a form holds.
fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => match (a.as_f64(), b.as_f64()) {
            (Some(a), Some(b)) => a == b,
            _ => !a.is_array() && !a.is_object() && a == b,
        },
        _ => false,
    }
}

fn visible(field: &Value, values: &Map<String, Value>) -> bool {
    field["visibleWhen"]
        .as_array()
        .into_iter()
        .flatten()
        .all(|condition| {
            let value = values.get(condition["field"].as_str().unwrap_or_default());
            match condition.get("equals") {
                Some(expected) => same(value, Some(expected)),
                None => !same(value, condition.get("notEquals")),
            }
        })
}

fn empty(value: Option<&Value>) -> bool {
    match value {
        None => true,
        Some(Value::String(text)) => text.is_empty(),
        Some(Value::Array(list)) => list.is_empty(),
        Some(_) => false,
    }
}

/// The values a field lists, empty when it takes any.
fn listed_values(field: &Value) -> Vec<&str> {
    let source = if field["type"] == "array" {
        &field["items"]
    } else {
        field
    };
    let consts = ["oneOf", "anyOf"]
        .iter()
        .find_map(|key| source[*key].as_array())
        .filter(|list| !list.is_empty());
    match consts {
        Some(list) => list.iter().filter_map(|c| c["const"].as_str()).collect(),
        None => source["enum"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect(),
    }
}

fn valid_format(format: &str, value: &str) -> bool {
    static EMAIL: LazyLock<Option<regex::Regex>> =
        LazyLock::new(|| regex::Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").ok());
    match format {
        "email" => EMAIL.as_ref().is_some_and(|email| email.is_match(value)),
        "uri" => url::Url::parse(value).is_ok(),
        "date" | "date-time" => {
            value.parse::<jiff::Timestamp>().is_ok()
                || value.parse::<jiff::civil::DateTime>().is_ok()
        }
        _ => true,
    }
}

/// A provider's `pattern` is left for the provider to check on submission.
fn valid_value(field: &Value, value: Option<&Value>, required: bool) -> bool {
    if empty(value) {
        return !required;
    }
    let Some(value) = value else {
        return false;
    };
    let kind = field["type"].as_str().unwrap_or_default();
    let within = |amount: f64, low: &str, high: &str| {
        field[low].as_f64().is_none_or(|low| amount >= low)
            && field[high].as_f64().is_none_or(|high| amount <= high)
    };
    if kind == "number" || kind == "integer" {
        return value.as_f64().is_some_and(|number| {
            (kind != "integer" || number.fract() == 0.0) && within(number, "minimum", "maximum")
        });
    }
    if kind == "boolean" {
        return value.is_boolean();
    }
    let choices = listed_values(field);
    let allowed = |entry: &str| {
        field["allowCustom"] == true || choices.is_empty() || choices.contains(&entry)
    };
    #[allow(clippy::cast_precision_loss)]
    if kind == "array" {
        return value.as_array().is_some_and(|list| {
            list.iter().all(|entry| entry.as_str().is_some_and(allowed))
                && within(list.len() as f64, "minItems", "maxItems")
        });
    }
    #[allow(clippy::cast_precision_loss)]
    let text = value.as_str().filter(|text| {
        allowed(text) && within(text.encode_utf16().count() as f64, "minLength", "maxLength")
    });
    text.is_some_and(|text| valid_format(field["format"].as_str().unwrap_or_default(), text))
}

struct Question<'a> {
    id: &'a str,
    secret: bool,
    multi_select: bool,
    custom: bool,
    /// `None` for free text.
    options: Option<Vec<&'a str>>,
}

/// The questions of a user input form, and whether each answer is wrapped.
fn question_form(details: &Value) -> Option<(Vec<Question<'_>>, bool)> {
    let text = |value: &'_ Value| value.as_str().is_some_and(|s| !s.is_empty());
    for (key, wrapped) in [("userInputForm", false), ("codexUserInput", true)] {
        let questions: Vec<Question<'_>> = details[key]["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| text(&entry["question"]))
            .map(|entry| {
                let id = [&entry["id"], &entry["question"]]
                    .into_iter()
                    .find_map(|value| value.as_str().filter(|s| !s.is_empty()))
                    .unwrap_or_default();
                let options = entry["options"]
                    .as_array()
                    .filter(|options| !options.is_empty())
                    .map(|options| {
                        options
                            .iter()
                            .filter(|option| text(&option["label"]))
                            .filter_map(|option| {
                                [&option["optionId"], &option["label"]]
                                    .into_iter()
                                    .find_map(|v| v.as_str().filter(|s| !s.is_empty()))
                            })
                            .collect()
                    });
                Question {
                    id,
                    secret: entry["isSecret"] == true,
                    multi_select: entry["multiSelect"] == true,
                    custom: entry["allowCustom"] == true || entry["custom"] == true,
                    options,
                }
            })
            .collect();
        if !questions.is_empty() {
            return Some((questions, wrapped));
        }
    }
    None
}

enum Reply<'a> {
    Options(Vec<&'a str>),
    Questions(&'a Map<String, Value>),
    Form(&'a Map<String, Value>),
    Dismiss,
}

fn answer_text(value: &Value) -> bool {
    value.is_string()
        || value
            .as_array()
            .is_some_and(|list| list.iter().all(Value::is_string))
}

fn parse_reply(reply: &Value) -> Result<Reply<'_>, String> {
    let invalid = || "The reply is not a supported request reply.".to_owned();
    let entries = reply.as_object().ok_or_else(invalid)?;
    let only = |key: &str| entries.keys().all(|name| name == "kind" || name == key);
    match reply["kind"].as_str().ok_or_else(invalid)? {
        "options" if only("optionIds") => {
            let ids: Option<Vec<&str>> = reply["optionIds"].as_array().and_then(|ids| {
                ids.iter()
                    .map(|id| id.as_str().filter(|id| !id.is_empty()))
                    .collect()
            });
            ids.filter(|ids| !ids.is_empty())
                .map(Reply::Options)
                .ok_or_else(invalid)
        }
        "questions" if only("answers") => reply["answers"]
            .as_object()
            .filter(|answers| answers.values().all(answer_text))
            .map(Reply::Questions)
            .ok_or_else(invalid),
        "form" if only("values") => reply["values"]
            .as_object()
            .filter(|values| {
                values
                    .values()
                    .all(|v| answer_text(v) || v.is_number() || v.is_boolean())
            })
            .map(Reply::Form)
            .ok_or_else(invalid),
        "dismiss" if only("kind") => Ok(Reply::Dismiss),
        _ => Err(invalid()),
    }
}

fn answer_structured(form: &Structured<'_>, reply: &Reply<'_>) -> Result<Value, String> {
    let values = match reply {
        Reply::Dismiss => return Ok(json!({ "action": "decline" })),
        Reply::Form(values) => values,
        _ => return Err("This request requires a structured form reply.".to_owned()),
    };
    if form.fields.values().any(is_secret_field) {
        return Err(SECRET_REFUSAL.to_owned());
    }
    if let Some((id, _)) = form
        .fields
        .iter()
        .find(|(_, field)| !supported_field(field))
    {
        return Err(format!(
            "The form field {id} is not supported here. Answer this request in Poracode."
        ));
    }
    if values.keys().any(|id| !form.fields.contains_key(id)) {
        return Err("The reply includes a field this form did not request.".to_owned());
    }
    let mut content = Map::new();
    for (id, field) in form.fields {
        if !visible(field, values) {
            continue;
        }
        let required = form.required.contains(id.as_str());
        let value = values.get(id);
        if !valid_value(field, value, required) {
            return Err(format!("The form field {id} requires a valid value."));
        }
        if let Some(value) = value
            && (required || !empty(Some(value)))
        {
            content.insert(id.clone(), value.clone());
        }
    }
    let mut response = json!({ "action": "accept", "content": content });
    if let Some(meta) = form.meta {
        response["_meta"] = meta.clone();
    }
    Ok(response)
}

fn answer_questions(
    questions: &[Question<'_>],
    wrapped: bool,
    reply: &Reply<'_>,
) -> Result<Value, String> {
    if matches!(reply, Reply::Dismiss) {
        return Ok(json!({ "action": "cancel" }));
    }
    if questions.iter().any(|question| question.secret) {
        return Err(SECRET_REFUSAL.to_owned());
    }
    let Reply::Questions(answers) = reply else {
        return Err("This request requires answers by question ID.".to_owned());
    };
    let ids: BTreeSet<&str> = questions.iter().map(|question| question.id).collect();
    if answers.keys().any(|id| !ids.contains(id.as_str())) {
        return Err("The reply includes a question this form did not ask.".to_owned());
    }
    let mut out = Map::new();
    for question in questions {
        let answer = answers.get(question.id);
        let selections: Vec<&str> = match answer {
            Some(Value::String(one)) => vec![one.as_str()],
            Some(Value::Array(many)) => many.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        let offered = |value: &str| {
            question.custom
                || question
                    .options
                    .as_ref()
                    .is_none_or(|options| options.contains(&value))
        };
        let valid = !selections.is_empty()
            && answer.is_some_and(Value::is_array) == question.multi_select
            && selections
                .iter()
                .all(|value| !value.trim().is_empty() && offered(value));
        let Some(answer) = answer.filter(|_| valid) else {
            return Err(format!("Question {} requires a valid answer.", question.id));
        };
        let answer = if wrapped {
            json!({ "answers": selections })
        } else {
            answer.clone()
        };
        out.insert(question.id.to_owned(), answer);
    }
    Ok(json!({ "answers": out }))
}

fn answer_options(payload: &Value, reply: &Reply<'_>) -> Result<Value, String> {
    let Reply::Options(chosen) = reply else {
        return Err("Choose an option from the pending request.".to_owned());
    };
    let available: Vec<&str> = match payload["options"].as_array() {
        Some(options) => options
            .iter()
            .filter_map(|option| option["optionId"].as_str())
            .collect(),
        None => DEFAULT_APPROVAL_OPTION_IDS.to_vec(),
    };
    let distinct: HashSet<&str> = chosen.iter().copied().collect();
    if (payload["multiSelect"] != true && chosen.len() > 1)
        || distinct.len() != chosen.len()
        || chosen.iter().any(|id| !available.contains(id))
    {
        return Err("The reply includes an unavailable or repeated option.".to_owned());
    }
    let mut response = json!({ "optionId": chosen.first() });
    if chosen.len() > 1 {
        response["optionIds"] = json!(chosen);
    }
    Ok(response)
}

/// The provider response for another thread's `reply` to a pending request.
pub(crate) fn build_app_thread_reply(payload: &Value, reply: &Value) -> Result<Value, String> {
    let reply = parse_reply(reply)?;
    let details = &payload["details"];
    if let Some(form) = structured_form(details)? {
        return answer_structured(&form, &reply);
    }
    if let Some((questions, wrapped)) = question_form(details) {
        return answer_questions(&questions, wrapped, &reply);
    }
    answer_options(payload, &reply)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests;
