//! Choosing who runs the host's small one-shot writing tasks.

use serde_json::{Map, Value, json};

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
