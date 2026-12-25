//! Choosing who runs the host's small one-shot writing tasks.

use serde_json::{Map, Value, json};

use crate::native_supervisor::providers::one_shot;

/// The selection saved under `prefix` (`titleGen`, `wslCommitGen`, ...), or
/// the one its older separate fields describe.
pub(crate) fn saved_selection(settings: &Value, prefix: &str, provider: &str) -> Value {
    let setting = |name: &str| &settings[format!("{prefix}{name}").as_str()];
    if !setting("Selection").is_null() {
        return setting("Selection").clone();
    }
    let mut selection = Map::new();
    for (key, name) in [("model", "Model"), ("effort", "Effort"), ("fast", "Fast")] {
        if !setting(name).is_null() {
            selection.insert(key.to_owned(), setting(name).clone());
        }
    }
    // A saved model belongs to one provider, so automatic choice uses none.
    if provider == "auto" {
        selection.insert("model".to_owned(), json!(""));
    }
    Value::Object(selection)
}

/// The `(kind, label)` of every provider at `location` that can run
/// `selection`, best for utility work first.
pub(crate) fn candidates(
    statuses: &Value,
    location: &Value,
    selection: &Value,
) -> Vec<(String, String)> {
    let rows = if location["kind"] == "wsl" {
        &statuses["wsl"]
    } else {
        &statuses["windows"]
    };
    let owner = selection["selectionBinding"]["owner"]["agentKind"].as_str();
    let model = selection["model"]
        .as_str()
        .filter(|model| !model.is_empty());
    let mut found: Vec<&Value> = rows
        .as_array()
        .into_iter()
        .flatten()
        .filter(|status| {
            let capabilities = &status["capabilities"];
            let models = capabilities["models"].as_array();
            status["envDistro"]
                .as_str()
                .is_none_or(|distro| location["distro"] == distro)
                && status["installed"] == true
                && status["authState"] != "missing"
                && capabilities["supportsOneShot"] == true
                && models.is_some_and(|models| {
                    !models.is_empty()
                        && model.is_none_or(|id| models.iter().any(|m| m["id"] == id))
                })
                && owner.is_none_or(|owner| status["kind"] == owner)
        })
        .collect();
    found.sort_by_key(|status| {
        status["capabilities"]["utilityRank"]
            .as_i64()
            .unwrap_or(i64::MAX)
    });
    found
        .into_iter()
        .map(|status| {
            let kind = status["kind"].as_str().unwrap_or_default().to_owned();
            let label = status["label"].as_str().unwrap_or(&kind).to_owned();
            (kind, label)
        })
        .collect()
}

/// Whether the title model of `status`'s agent is one it offers. Automatic
/// choice passes over an agent whose declared one is missing.
pub(crate) fn offers_title_model(status: &Value) -> bool {
    let kind = status["kind"].as_str().unwrap_or_default();
    one_shot::title_model(kind).is_none_or(|title| {
        catalog(status)
            .iter()
            .any(|model| model["id"] == title.model)
    })
}

/// The selection a thread title by `status`'s agent runs with, resolved as a
/// composer does: `saved` where the agent offers it, else its declared title
/// model, else its "mini" model, else its first. An `explicit` selection is the
/// user's complete choice and only gains a model when it names none.
pub(crate) fn title_selection(saved: &Value, explicit: bool, status: &Value) -> Value {
    let chosen = saved["model"].as_str().unwrap_or_default();
    if explicit && !chosen.is_empty() {
        return saved.clone();
    }
    let kind = status["kind"].as_str().unwrap_or_default();
    let capabilities = &status["capabilities"];
    let title = one_shot::title_model(kind);
    let models = catalog(status);
    let offered = |id: &&str| models.iter().any(|model| model["id"] == *id);
    let model = Some(chosen)
        .filter(offered)
        .or_else(|| title.map(|title| title.model).filter(offered))
        .or_else(|| models.iter().find(|model| is_mini(model))?["id"].as_str())
        .or_else(|| models.first()?["id"].as_str())
        .unwrap_or_default();
    let mut selection = saved.clone();
    selection["model"] = json!(model);
    if explicit {
        return selection;
    }
    let efforts = capabilities["modelEfforts"][model]
        .as_array()
        .or_else(|| capabilities["efforts"].as_array())
        .map_or(&[][..], Vec::as_slice);
    let effort = [
        saved["effort"].as_str(),
        title.map(|title| title.effort),
        Some("low"),
        efforts.first().and_then(Value::as_str),
    ]
    .into_iter()
    .flatten()
    .find(|effort| !effort.is_empty() && efforts.iter().any(|known| known == effort))
    .filter(|_| one_shot::takes_effort(kind))
    .unwrap_or_default();
    selection["effort"] = json!(effort);
    let fast = saved["fast"] == true
        && capabilities["fastDisabledReason"].is_null()
        && capabilities["fastModels"]
            .as_array()
            .is_some_and(|fast| fast.iter().any(|id| id == model));
    selection["fast"] = json!(fast);
    selection
}

fn catalog(status: &Value) -> &[Value] {
    status["capabilities"]["models"]
        .as_array()
        .map_or(&[], Vec::as_slice)
}

fn is_mini(model: &Value) -> bool {
    ["id", "label"].into_iter().any(|key| {
        model[key].as_str().is_some_and(|text| {
            text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|word| word.eq_ignore_ascii_case("mini"))
        })
    })
}

/// The English name of the language of `locale`; `None` for English and for
/// locales the app is not translated into.
pub(crate) fn language_name(locale: &str) -> Option<&'static str> {
    [
        ("es", "Spanish"),
        ("ru", "Russian"),
        ("uk", "Ukrainian"),
        ("zh-CN", "Simplified Chinese"),
        ("ja", "Japanese"),
        ("pt-BR", "Brazilian Portuguese"),
        ("de", "German"),
        ("fr", "French"),
        ("ko", "Korean"),
        ("pl", "Polish"),
        ("vi", "Vietnamese"),
        ("tr", "Turkish"),
    ]
    .into_iter()
    .find_map(|(known, name)| (known == locale).then_some(name))
}
