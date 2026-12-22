use super::{TerminalArgv, TerminalLaunchRequest, TerminalProvider};

pub(super) const TERMINAL: TerminalProvider = TerminalProvider { argv };

/// Display names saved by older builds, with the slug `--model` expects.
const KNOWN_MODELS: [(&str, &str); 6] = [
    ("Gemini 3.6 Flash", "gemini-3.6-flash"),
    ("Gemini 3.5 Flash", "gemini-3.5-flash"),
    ("Gemini 3.1 Pro", "gemini-3.1-pro"),
    ("Claude Sonnet 4.6", "claude-sonnet-4-6"),
    ("Claude Opus 4.6", "claude-opus-4-6-thinking"),
    ("GPT-OSS 120B", "gpt-oss-120b"),
];

fn argv(request: &TerminalLaunchRequest<'_>) -> TerminalArgv {
    let mut launch = TerminalArgv::default();
    // Keeps the file tools inside the selected project.
    if !request.home_scope {
        launch.push(&["--new-project"]);
    }
    model_args(&mut launch, request);
    let mode = if request.plan_mode() {
        Some("plan")
    } else {
        request
            .approval_policy()
            .filter(|policy| matches!(*policy, "accept-edits" | "auto"))
    };
    launch.flag("--mode", mode);
    if matches!(request.approval_policy(), Some("never" | "yolo")) {
        launch.push(&["--dangerously-skip-permissions"]);
    }
    if request.config["sandboxMode"] == "sandbox" {
        launch.push(&["--sandbox"]);
    }
    launch
}

fn model_args(launch: &mut TerminalArgv, request: &TerminalLaunchRequest<'_>) {
    let saved = request.model().filter(|model| *model != "auto");
    // Older rows carry the effort inside the model as `Name (Effort)`.
    let (model, saved_effort) = match saved.and_then(split_effort) {
        Some((model, effort)) => (Some(model), Some(effort)),
        None => (saved, None),
    };
    let effort = request.effort().or(saved_effort);
    let slug = model.map(|model| {
        KNOWN_MODELS
            .iter()
            .find(|(name, _)| *name == model)
            .map_or_else(|| slugify(model), |(_, slug)| (*slug).to_owned())
    });
    launch.flag("--model", slug.as_deref());
    // "Thinking" is a name suffix of the Claude models, not an `--effort` value.
    let effort = effort
        .filter(|effort| !effort.eq_ignore_ascii_case("thinking"))
        .map(slugify);
    launch.flag("--effort", effort.as_deref());
}

fn split_effort(model: &str) -> Option<(&str, &str)> {
    let (name, effort) = model.trim().strip_suffix(')')?.rsplit_once(" (")?;
    Some((name.trim(), effort.trim()))
}

fn slugify(value: &str) -> String {
    value
        .to_ascii_lowercase()
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '_'))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}
