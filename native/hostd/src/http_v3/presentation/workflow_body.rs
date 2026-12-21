use super::{Projection, adapter, check_text};
use serde_json::{Value, json};

const LABELS: [&str; 8] = [
    "dimension",
    "area",
    "label",
    "title",
    "name",
    "key",
    "id",
    "category",
];
const DETAILS: [&str; 8] = [
    "summary",
    "detail",
    "description",
    "message",
    "reasoning",
    "content",
    "text",
    "note",
];

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn display(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| value.to_string())
}

fn result_text(result: &Value) -> String {
    if result.is_null() {
        return String::new();
    }
    if !result.is_object() {
        return display(result);
    }
    for key in ["detailedContent", "text", "content"] {
        if let Some(s) = result[key].as_str().filter(|s| !s.is_empty()) {
            return s.to_owned();
        }
    }
    for key in ["content", "contents"] {
        if let Some(items) = result[key].as_array() {
            let parts: Vec<_> = items
                .iter()
                .filter_map(|v| v["text"].as_str())
                .filter(|s| !s.is_empty())
                .map(|s| match serde_json::from_str::<Value>(s) {
                    Ok(v) if v.is_object() || v.is_array() => {
                        serde_json::to_string_pretty(&v).unwrap_or_else(|_| s.to_owned())
                    }
                    _ => s.to_owned(),
                })
                .collect();
            if !parts.is_empty() {
                return parts.join("\n\n");
            }
        }
    }
    result.to_string()
}

fn find_list(value: &Value, depth: usize) -> Option<&Vec<Value>> {
    if depth > 3 {
        return None;
    }
    if let Some(list) = value.as_array() {
        return list.iter().any(Value::is_object).then_some(list);
    }
    let obj = value.as_object()?;
    obj.values()
        .filter_map(Value::as_array)
        .find(|list| list.iter().any(Value::is_object))
        .or_else(|| {
            obj.values()
                .filter(|v| v.is_object())
                .find_map(|v| find_list(v, depth + 1))
        })
}

fn disclosure(list: &[Value]) -> Projection {
    let items: Vec<_> = list.iter().filter(|v| v.is_object()).collect();
    if items.len() > 4096 {
        return Err("too_large");
    }
    let label = LABELS
        .into_iter()
        .find(|&k| items.iter().all(|v| text(&v[k]).is_some()))
        .or_else(|| {
            LABELS
                .into_iter()
                .find(|&k| items.iter().any(|v| text(&v[k]).is_some()))
        });
    let details: Vec<_> = DETAILS
        .into_iter()
        .filter(|&k| items.iter().any(|v| text(&v[k]).is_some()))
        .collect();
    let mut noun = label.unwrap_or("result").to_owned();
    if items.len() != 1 {
        if noun == "category" {
            noun = "categories".to_owned();
        } else {
            noun.push('s');
        }
    }
    let mut rows = Vec::new();
    for item in items {
        let obj = item.as_object().ok_or("unsupported")?;
        let mut row = json!({});
        if let Some(title) = label.into_iter().chain(LABELS).find_map(|k| text(&item[k])) {
            check_text(title, 1_048_576)?;
            row["title"] = json!(title);
        }
        let summary = if let Some(detail) = details.iter().find_map(|&k| text(&item[k])) {
            row["detail"] = json!(detail);
            detail.to_owned()
        } else {
            obj.iter()
                .take(3)
                .map(|(k, v)| format!("{k}: {}", display(v)))
                .collect::<Vec<_>>()
                .join(" · ")
        };
        check_text(&summary, 1_048_576)?;
        row["summary"] = json!(summary);
        let mut fields = Vec::new();
        for (k, v) in obj {
            if Some(k.as_str()) == label || details.contains(&k.as_str()) {
                continue;
            }
            if fields.len() >= 4096 {
                return Err("too_large");
            }
            let rendered = display(v);
            check_text(k, 1_048_576)?;
            check_text(&rendered, 1_048_576)?;
            fields.push(
                json!({"label":k,"text":rendered,"kind":if v.is_string() {"text"} else {"code"}}),
            );
        }
        row["fields"] = Value::Array(fields);
        rows.push(row);
    }
    Ok(
        json!({"kind":"disclosure-list","label":"results","countLabel":format!("{} {noun}",rows.len()),"rows":rows}),
    )
}

pub(super) fn body(result: &Value) -> Projection {
    let rendered = result_text(result);
    let s = rendered.trim();
    if s.is_empty() || adapter::is_rejection(s) {
        return Ok(json!({"body":{"blocks":[]}}));
    }
    let block = match serde_json::from_str::<Value>(s) {
        Ok(v) if !v.is_string() => {
            if let Some(items) = find_list(&v, 0) {
                disclosure(items)?
            } else {
                let pretty = serde_json::to_string_pretty(&v).map_err(|_| "unsupported")?;
                check_text(&pretty, 1_048_576)?;
                json!({"kind":"code","language":"json","text":pretty})
            }
        }
        _ => {
            check_text(s, 1_048_576)?;
            json!({"kind":"markdown","text":s})
        }
    };
    Ok(json!({"body":{"blocks":[block]}}))
}
