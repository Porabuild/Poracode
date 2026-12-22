//! `list_installed_agents`: the detected providers, from the same status
//! commands as Settings.

#[cfg(test)]
mod tests;

use serde_json::{Map, Value, json};

use super::arg_values::{only, opt_bool, opt_choice, opt_str};
use super::{AppControlsMcpServer, ToolSpec, tool};

const PRESENTATIONS: [&str; 2] = ["terminal", "gui"];
const COMPOSER_KEYS: [&str; 24] = [
    "models",
    "modelFamilies",
    "defaultHiddenModels",
    "efforts",
    "defaultEffort",
    "modelEfforts",
    "modelDefaultEfforts",
    "contextSizes",
    "modelContextSizes",
    "defaultContextSize",
    "fastModels",
    "fastDisabledReason",
    "thinkingModels",
    "workflowModels",
    "workflowLabel",
    "modes",
    "approvalPolicies",
    "defaultApprovalPolicy",
    "defaultApprovalsReviewer",
    "sandboxModes",
    "defaultSandboxMode",
    "mcpScope",
    "mcpConfigSource",
    "supportsOneShot",
];
/// Model-catalog fields a presentation override replaces rather than inherits.
const PRESENTATION_OWNED_KEYS: [&str; 13] = [
    "defaultEffort",
    "modelDefaultEfforts",
    "defaultHiddenModels",
    "contextSizes",
    "modelContextSizes",
    "defaultContextSize",
    "fastModels",
    "thinkingModels",
    "workflowModels",
    "workflowLabel",
    "subProviders",
    "modelSubProvider",
    "modelFamilies",
];

struct Query<'a> {
    kind: Option<&'a str>,
    presentation: Option<&'a str>,
    variant: Option<&'a str>,
    composer_options: bool,
    saved_modes: Value,
}

pub(super) fn specs() -> Vec<ToolSpec> {
    let text = json!({ "type": "string", "minLength": 1 });
    let flag = json!({ "type": "boolean" });
    vec![tool(
        "list_installed_agents",
        "providers",
        "List the host’s detected providers, installed versions, executable paths, and auth states. Set projectId to inspect only its execution environment, or agentKind to filter to one provider or profile. Use includeComposerOptions:true to include model IDs, effort and context options, supported modes and permission choices for the provider’s remembered presentation. Pass presentationMode to inspect a particular Chat or Terminal presentation. Named runtimeVariants include their own models and auth state. refresh:true forces a new detection sweep.",
        false,
        false,
        json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "refresh": flag,
                "projectId": text,
                "agentKind": text,
                "includeComposerOptions": flag,
                "presentationMode": { "type": "string", "enum": PRESENTATIONS },
                "runtimeVariant": text,
            },
        }),
    )]
}

impl AppControlsMcpServer {
    pub(super) fn agent_tool(&self, name: &str, args: &Value) -> Option<Result<Value, String>> {
        (name == "list_installed_agents").then(|| self.list_installed_agents(args))
    }

    fn list_installed_agents(&self, args: &Value) -> Result<Value, String> {
        only(
            args,
            &[
                "refresh",
                "projectId",
                "agentKind",
                "includeComposerOptions",
                "presentationMode",
                "runtimeVariant",
            ],
        )?;
        let refresh = opt_bool(args, "refresh")?.unwrap_or(false);
        let presentation = opt_choice(args, "presentationMode", &PRESENTATIONS)?;
        let variant = opt_str(args, "runtimeVariant")?;
        let composer_options = opt_bool(args, "includeComposerOptions")?.unwrap_or(false)
            || presentation.is_some()
            || variant.is_some();
        let query = Query {
            kind: opt_str(args, "agentKind")?,
            presentation,
            variant,
            composer_options,
            saved_modes: if composer_options {
                self.settings.read_field("lastPresentationModeByAgent")?
            } else {
                Value::Null
            },
        };
        let project = opt_str(args, "projectId")?
            .map(|id| self.require_project(id))
            .transpose()?;
        let wsl_distros = match &project {
            Some(project) => wsl_distro(project).into_iter().collect(),
            None => self.enabled_wsl_distros()?,
        };
        let method = if refresh {
            "refreshAgentStatuses"
        } else {
            "getAgentStatuses"
        };
        let statuses = self.call_supervisor(method, json!({ "wslDistros": wsl_distros }))?;
        Ok(reply(&statuses, project.as_ref(), &query))
    }

    fn enabled_wsl_distros(&self) -> Result<Vec<String>, String> {
        let projects = self
            .db
            .execute_op("read_projects", &json!({}))
            .map_err(|error| error.message)?;
        let mut distros: Vec<String> = projects
            .as_array()
            .into_iter()
            .flatten()
            .filter(|project| project["disabled"] != true)
            .filter_map(wsl_distro)
            .collect();
        distros.sort();
        distros.dedup();
        Ok(distros)
    }
}

fn wsl_distro(project: &Value) -> Option<String> {
    let location = &project["location"];
    (location["kind"] == "wsl")
        .then(|| location["distro"].as_str().map(str::to_owned))
        .flatten()
}

fn reply(statuses: &Value, project: Option<&Value>, query: &Query<'_>) -> Value {
    let rows =
        |key: &str| -> Vec<&Value> { statuses[key].as_array().into_iter().flatten().collect() };
    let (native, wsl) = match project {
        None => (rows("windows"), rows("wsl")),
        Some(project) => match wsl_distro(project) {
            None => (rows("windows"), Vec::new()),
            Some(distro) => {
                let mut scoped = rows("wsl");
                let exact = scoped
                    .iter()
                    .any(|status| status["envDistro"] == distro.as_str());
                scoped.retain(|status| match status["envDistro"].as_str() {
                    Some(found) => exact && found == distro,
                    None => !exact,
                });
                (Vec::new(), scoped)
            }
        },
    };
    let mut reply = json!({ "fromCache": statuses["fromCache"] == true });
    if let Some(project) = project {
        reply["projectId"] = project["id"].clone();
    }
    for (key, rows) in [("native", native), ("wsl", wsl)] {
        let views: Vec<Value> = rows
            .into_iter()
            .filter(|status| query.kind.is_none_or(|kind| status["kind"] == kind))
            .filter_map(|status| agent_view(status, query))
            .collect();
        if !views.is_empty() {
            reply[key] = json!(views);
        }
    }
    reply
}

/// One provider as the caller asked to see it, or `None` when it has no such
/// presentation or runtime.
fn agent_view(status: &Value, query: &Query<'_>) -> Option<Value> {
    let variants: Vec<(&String, &Value)> = status["runtimeVariants"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(id, variant)| {
            query.variant.is_none_or(|wanted| wanted == id.as_str())
                && query
                    .presentation
                    .is_none_or(|mode| variant["presentationMode"] == mode)
        })
        .collect();
    if query.variant.is_some() && variants.is_empty() {
        return None;
    }
    let mut view = Map::new();
    for (key, field) in [
        ("kind", "kind"),
        ("label", "label"),
        ("installed", "installed"),
        ("authState", "authState"),
        ("version", "version"),
        ("path", "executablePath"),
        ("env", "envKind"),
        ("distro", "envDistro"),
    ] {
        if !status[field].is_null() {
            view.insert(key.to_owned(), status[field].clone());
        }
    }
    if !variants.is_empty() {
        let details: Map<String, Value> = variants
            .iter()
            .map(|(id, variant)| {
                let mut detail = json!({
                    "presentationMode": variant["presentationMode"],
                    "installed": variant["installed"],
                    "authState": variant["authState"],
                });
                if query.composer_options {
                    add_composer_options(&mut detail, &variant["capabilities"]);
                }
                ((*id).clone(), detail)
            })
            .collect();
        view.insert("runtimeVariants".to_owned(), Value::Object(details));
    }
    let mut view = Value::Object(view);
    if !query.composer_options {
        return Some(view);
    }

    let capabilities = &status["capabilities"];
    let modes: Vec<&str> = match capabilities["presentationModes"].as_array() {
        Some(modes) => modes.iter().filter_map(Value::as_str).collect(),
        None => capabilities["presentationMode"]
            .as_str()
            .into_iter()
            .collect(),
    };
    if query
        .presentation
        .is_some_and(|mode| !modes.contains(&mode))
    {
        return None;
    }
    let variant_mode = query
        .variant
        .and(variants.first())
        .and_then(|(_, variant)| variant["presentationMode"].as_str());
    let mode = variant_mode.or(query.presentation).unwrap_or_else(|| {
        let saved = status["kind"]
            .as_str()
            .and_then(|kind| query.saved_modes[kind].as_str())
            .filter(|saved| modes.contains(saved));
        saved.unwrap_or_else(|| {
            if modes.contains(&"gui") {
                "gui"
            } else {
                modes.first().copied().unwrap_or("gui")
            }
        })
    });
    let selected = match runtime_variant(status, mode, query.variant) {
        Some(variant) => {
            view["installed"] = variant["installed"].clone();
            view["authState"] = variant["authState"].clone();
            variant["capabilities"].clone()
        }
        None => {
            if let Some(auth) = status["presentationAuthStates"][mode].as_str() {
                view["authState"] = json!(auth);
            }
            presentation_capabilities(capabilities, mode)
        }
    };
    view["presentationMode"] = json!(mode);
    view["presentationModes"] = json!(modes);
    add_composer_options(&mut view, &selected);
    Some(view)
}

/// `runtimeVariantForSession` without a saved session.
fn runtime_variant<'a>(status: &'a Value, mode: &str, wanted: Option<&str>) -> Option<&'a Value> {
    let variants = status["runtimeVariants"].as_object()?;
    let of_mode = || {
        variants
            .values()
            .filter(|variant| variant["presentationMode"] == mode)
    };
    let preferred = wanted.or_else(|| status["sessionRuntimeRouting"]["fallbackRuntime"].as_str());
    if let Some(variant) = preferred
        .and_then(|id| variants.get(id))
        .filter(|variant| variant["presentationMode"] == mode)
    {
        if wanted.is_some() || variant["installed"] == true {
            return Some(variant);
        }
        let mut installed = of_mode().filter(|candidate| candidate["installed"] == true);
        return match (installed.next(), installed.next()) {
            (Some(only), None) => Some(only),
            _ => Some(variant),
        };
    }
    if wanted.is_some() {
        return None;
    }
    let mut candidates = of_mode();
    match (candidates.next(), candidates.next()) {
        (Some(only), None) => Some(only),
        _ => None,
    }
}

fn presentation_capabilities(capabilities: &Value, mode: &str) -> Value {
    let Some(overrides) = capabilities["presentationCapabilities"][mode].as_object() else {
        return capabilities.clone();
    };
    let mut merged = capabilities.as_object().cloned().unwrap_or_default();
    for key in PRESENTATION_OWNED_KEYS {
        merged.remove(key);
    }
    merged.extend(overrides.clone());
    for (key, empty) in [
        ("models", json!([])),
        ("efforts", json!([])),
        ("modelEfforts", json!({})),
    ] {
        merged.insert(key.to_owned(), overrides.get(key).cloned().unwrap_or(empty));
    }
    Value::Object(merged)
}

fn add_composer_options(target: &mut Value, capabilities: &Value) {
    let options: Map<String, Value> = COMPOSER_KEYS
        .iter()
        .filter_map(|key| Some(((*key).to_owned(), capabilities.get(key)?.clone())))
        .collect();
    target["composerOptions"] = Value::Object(options);
    target["defaultModel"] = json!(capabilities["models"][0]["id"].as_str().unwrap_or(""));
}
