//! Commit messages and pull request text written by a provider.

use serde_json::{Map, Value, json};

use super::git::{checkout_properties, copy, positional};
use super::host::{arg, object, text};
use super::*;

impl AppControlsMcpServer {
    pub(super) fn git_text_tool(
        &self,
        name: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Option<Result<Value, String>> {
        let method = match name {
            "generate_commit_message" => "generateCommitMessage",
            "generate_pr_summary" => "generatePrSummary",
            _ => return None,
        };
        Some(
            self.check_args(name, args)
                .and_then(|()| positional(args, &["branch", "baseBranch"]))
                .and_then(|()| self.generate_git_text(method, args, identity)),
        )
    }

    fn generate_git_text(
        &self,
        method: &str,
        args: &Value,
        identity: &McpThreadIdentity,
    ) -> Result<Value, String> {
        let checkout = self.checkout(args, identity)?;
        let settings = self.settings.read_redacted().map_err(|e| e.to_string())?;
        let wsl = checkout.location["kind"] == "wsl";
        let setting = |name: &str| {
            let key = if wsl {
                format!("wslCommitGen{name}")
            } else {
                format!("commitGen{name}")
            };
            &settings[key.as_str()]
        };
        let chosen = args["agentKind"].as_str();
        let choice = chosen
            .or_else(|| setting("Provider").as_str())
            .unwrap_or_default();

        let mut request = json!({});
        copy(
            args,
            &mut request,
            &["selection", "language", "branch", "baseBranch"],
        );
        if request["selection"].is_null() && chosen.is_none() {
            let saved = setting("Selection");
            request["selection"] = if saved.is_null() {
                let mut legacy = Map::new();
                for (key, name) in [("model", "Model"), ("effort", "Effort"), ("fast", "Fast")] {
                    if !setting(name).is_null() {
                        legacy.insert(key.to_owned(), setting(name).clone());
                    }
                }
                if choice == "auto" {
                    legacy.insert("model".to_owned(), json!(""));
                }
                Value::Object(legacy)
            } else {
                saved.clone()
            };
        }
        if request["selection"].is_null()
            && let Some(request) = request.as_object_mut()
        {
            request.remove("selection");
        }
        if request.get("language").is_none()
            && let Some(language) = language_name(&settings)
        {
            request["language"] = json!(language);
        }

        let generate = |agent: &str| {
            let mut request = request.clone();
            request["agentKind"] = json!(agent);
            let mut result = self.call_supervisor(method, checkout.request(request))?;
            if !result.is_object() {
                result = json!({});
            }
            result["provider"] = json!(agent);
            Ok::<Value, String>(result)
        };
        if choice != "auto" {
            if choice.is_empty() || choice == "disabled" {
                return Err("Choose a provider to generate Git text.".to_owned());
            }
            return generate(choice);
        }
        let candidates = self.generators(&checkout.location, &request["selection"])?;
        if candidates.is_empty() {
            return Err("No available provider supports this Git text selection.".to_owned());
        }
        let mut failures = Vec::new();
        for (kind, label) in candidates {
            match generate(&kind) {
                Ok(result) => return Ok(result),
                Err(error) => failures.push(format!("{label}: {error}")),
            }
        }
        Err(format!(
            "Automatic Git text generation failed. {}",
            failures.join(" | ")
        ))
    }

    /// The providers that can run this selection, best for utility work first.
    fn generators(
        &self,
        location: &Value,
        selection: &Value,
    ) -> Result<Vec<(String, String)>, String> {
        let distros: Vec<&Value> = location.get("distro").into_iter().collect();
        let statuses =
            self.call_supervisor("getAgentStatuses", json!({ "wslDistros": distros }))?;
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
        Ok(found
            .into_iter()
            .map(|status| {
                let kind = arg(status, "kind").to_owned();
                let label = status["label"].as_str().unwrap_or(&kind).to_owned();
                (kind, label)
            })
            .collect())
    }
}

/// The English name of the language generated Git text is written in; `None`
/// keeps the English default. The host cannot see a client's system language.
fn language_name(settings: &Value) -> Option<&'static str> {
    let chosen = match settings["gitTextLanguage"].as_str() {
        Some("match-app") | None => settings["locale"].as_str()?,
        Some(language) => language,
    };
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
    .find_map(|(locale, name)| (locale == chosen).then_some(name))
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let spec = |name, description, required: &[&str], mut properties: Value| {
        properties = checkout_properties(properties);
        properties["agentKind"] = text();
        properties["selection"] = json!({ "type": "object" });
        properties["language"] = text();
        tool(
            name,
            "git",
            description,
            false,
            false,
            object(required, properties),
        )
    };
    vec![
        spec(
            "generate_commit_message",
            "Draft a commit message from staged changes, or from the working tree when nothing is staged. The selected provider receives the change context. Pass projectId and an optional registered worktreePath. Omit agentKind to use the host’s Git-text preset, or select a provider explicitly. selection carries the exact model and reasoning controls. language overrides the host’s Git-text language.",
            &[],
            json!({}),
        ),
        spec(
            "generate_pr_summary",
            "Draft a pull request title and description from the commit log and diff between baseBranch and branch. The selected provider receives that change context. Pass projectId and an optional registered worktreePath. Omit agentKind to use the host’s Git-text preset, or select a provider explicitly. selection and language override the generation controls.",
            &["branch", "baseBranch"],
            json!({ "branch": text(), "baseBranch": text() }),
        ),
    ]
}
