//! What a delegated child may do without asking, in each agent's own words.
//!
//! A child never gets more than its parent has. The parent's thread settings
//! are read as an [`Access`] level, and the child is given settings its agent
//! holds to that level or below. An agent that cannot be held there is refused.

use serde_json::{Map, Value, json};

/// Ordered from the least a child may do to the most.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(crate) enum Access {
    /// Nothing is written without the user.
    ReadOnly,
    /// Edits and commands ask first.
    Ask,
    /// Edits in the project go through on their own.
    Edit,
    /// Nothing asks.
    Full,
}

/// The settings that hold one agent to one level.
#[derive(Clone, Copy)]
struct Posture {
    approval: &'static str,
    sandbox: Option<&'static str>,
    plan: bool,
}

const fn policy(approval: &'static str) -> Option<Posture> {
    Some(Posture {
        approval,
        sandbox: None,
        plan: false,
    })
}

const fn planning(approval: &'static str) -> Option<Posture> {
    Some(Posture {
        approval,
        sandbox: None,
        plan: true,
    })
}

const fn sandboxed(approval: &'static str, sandbox: &'static str) -> Option<Posture> {
    Some(Posture {
        approval,
        sandbox: Some(sandbox),
        plan: false,
    })
}

struct Agent {
    /// Approval policies under which nothing asks.
    full: &'static [&'static str],
    /// Approval policies under which edits go through on their own.
    edit: &'static [&'static str],
    /// Approval policies under which nothing is written.
    read_only: &'static [&'static str],
    /// The sandbox setting also limits what the approval policy allows.
    sandboxed: bool,
    /// Approvals can be routed to a reviewer other than the user.
    reviewer: bool,
    /// Settings for a child at `ReadOnly`, `Ask`, `Edit` and `Full`.
    child: [Option<Posture>; 4],
}

const BASE: Agent = Agent {
    full: &["never", "yolo", "bypassPermissions", "bypass"],
    edit: &[],
    read_only: &[],
    sandboxed: false,
    reviewer: false,
    child: [None, policy("default"), None, policy("never")],
};

/// Agents whose approval choices are not described here: only their full
/// access is known, so only that and asking are offered.
const OTHER: Agent = Agent {
    edit: &[
        "auto",
        "auto_edit",
        "auto-edit",
        "acceptEdits",
        "accept-edits",
    ],
    ..BASE
};

fn agent(provider: &str) -> Agent {
    match provider {
        "codex" => Agent {
            full: &["never"],
            edit: &["on-request"],
            sandboxed: true,
            reviewer: true,
            child: [
                sandboxed("never", "read-only"),
                sandboxed("on-request", "read-only"),
                sandboxed("on-request", "workspace-write"),
                sandboxed("never", "danger-full-access"),
            ],
            ..BASE
        },
        "claude" => Agent {
            full: &["bypassPermissions"],
            edit: &["acceptEdits", "auto"],
            read_only: &["plan", "dontAsk"],
            child: [
                planning("default"),
                policy("default"),
                policy("acceptEdits"),
                policy("bypassPermissions"),
            ],
            ..BASE
        },
        "cursor" => Agent {
            full: &["never"],
            edit: &["default"],
            sandboxed: true,
            child: [
                None,
                None,
                sandboxed("default", "workspace-write"),
                sandboxed("never", "danger-full-access"),
            ],
            ..BASE
        },
        "opencode" => Agent {
            full: &["never", "yolo"],
            child: [planning("default"), policy("default"), None, policy("yolo")],
            ..BASE
        },
        "muse" => Agent {
            full: &["never", "yolo", "bypassPermissions", "allowAll"],
            read_only: &["read-only"],
            child: [
                policy("read-only"),
                policy("on-request"),
                None,
                policy("never"),
            ],
            ..BASE
        },
        // Never asks and has no sandbox, so it can only do a full parent's work.
        "pi" => Agent {
            full: &["never"],
            child: [None, None, None, policy("never")],
            ..BASE
        },
        "devin" => Agent {
            edit: &["smart"],
            ..BASE
        },
        "antigravity" => Agent {
            edit: &["accept-edits", "auto"],
            ..BASE
        },
        "kimi" => Agent {
            full: &["auto", "never", "bypassPermissions"],
            ..BASE
        },
        "fx" => Agent {
            full: &["bypassPermissions"],
            edit: &["auto"],
            child: [
                None,
                policy("ask"),
                policy("auto"),
                policy("bypassPermissions"),
            ],
            ..BASE
        },
        // Its default writes inside the workspace without asking.
        "deepseek" => Agent {
            edit: &["default", "auto-review"],
            child: [None, None, policy("default"), policy("bypassPermissions")],
            ..BASE
        },
        "factory" => Agent {
            full: &["auto-high", "never"],
            edit: &["auto-low", "auto-medium"],
            read_only: &["spec"],
            child: [None, policy("normal"), None, policy("auto-high")],
            ..BASE
        },
        "commandcode" => Agent {
            edit: &["auto-accept", "auto_edit"],
            ..BASE
        },
        "qwen" => Agent {
            edit: &["auto", "auto-edit", "auto_edit"],
            ..BASE
        },
        _ => OTHER,
    }
}

/// What the thread settings let `provider` do without asking. Anything not
/// recognised reads as asking.
pub(crate) fn access(provider: &str, config: &Value) -> Access {
    let agent = agent(provider);
    let sandbox = config["sandboxMode"].as_str();
    if config["mode"] == "plan" || sandbox == Some("read-only") {
        return Access::ReadOnly;
    }
    let approval = config["approvalPolicy"].as_str().unwrap_or_default();
    let allowed = if agent.read_only.contains(&approval) {
        Access::ReadOnly
    } else if agent.full.contains(&approval) {
        Access::Full
    } else if agent.edit.contains(&approval) {
        Access::Edit
    } else {
        Access::Ask
    };
    if !agent.sandboxed {
        return allowed;
    }
    allowed.min(match sandbox {
        Some("danger-full-access") => Access::Full,
        Some("workspace-write") => Access::Edit,
        _ => Access::Ask,
    })
}

/// The parent side of a delegation.
pub(crate) struct Parent<'a> {
    pub(crate) provider: &'a str,
    pub(crate) config: &'a Value,
    /// The most the host can vouch for, whatever the settings say.
    pub(crate) ceiling: Access,
}

/// Permission settings for a child of `parent`, and the level they amount to.
/// `same_agent` says the child runs the parent's own agent, which can then take
/// the parent's settings unchanged.
pub(crate) fn child_settings(
    parent: &Parent<'_>,
    child: &str,
    same_agent: bool,
) -> Result<(Access, Map<String, Value>), String> {
    let held = access(parent.provider, parent.config);
    let level = held.min(parent.ceiling);
    let mut settings = Map::new();
    if same_agent && level == held && parent.config["approvalPolicy"].is_string() {
        for key in ["approvalPolicy", "sandboxMode", "mode", "approvalsReviewer"] {
            if let Some(value) = parent.config[key].as_str() {
                settings.insert(key.into(), json!(value));
            }
        }
        return Ok((level, settings));
    }
    let agent = agent(child);
    let levels = [Access::ReadOnly, Access::Ask, Access::Edit, Access::Full];
    let Some((granted, posture)) = levels
        .into_iter()
        .zip(agent.child)
        .filter(|(candidate, _)| *candidate <= level)
        .filter_map(|(candidate, posture)| Some((candidate, posture?)))
        .next_back()
    else {
        return Err(format!(
            "{child} cannot be limited to this thread's permissions."
        ));
    };
    settings.insert("approvalPolicy".into(), json!(posture.approval));
    if let Some(sandbox) = posture.sandbox {
        settings.insert("sandboxMode".into(), json!(sandbox));
    }
    if posture.plan {
        settings.insert("mode".into(), json!("plan"));
    }
    if agent.reviewer {
        settings.insert("approvalsReviewer".into(), json!("user"));
    }
    Ok((granted, settings))
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    const PROVIDERS: &[&str] = &[
        "codex",
        "claude",
        "cursor",
        "opencode",
        "muse",
        "pi",
        "devin",
        "antigravity",
        "grok",
        "kimi",
        "fx",
        "deepseek",
        "factory",
        "commandcode",
        "qwen",
        "qoder",
        "gemini",
        "copilot",
        "acp-generic",
        "unheard-of",
    ];

    fn parents() -> Vec<(&'static str, Value)> {
        let mut parents = Vec::new();
        for provider in PROVIDERS {
            for approval in [
                "",
                "default",
                "never",
                "yolo",
                "bypassPermissions",
                "acceptEdits",
                "auto",
                "on-request",
                "untrusted",
                "read-only",
                "something-new",
            ] {
                for sandbox in ["", "read-only", "workspace-write", "danger-full-access"] {
                    for mode in ["", "agent", "plan"] {
                        let mut config = json!({});
                        for (key, value) in [
                            ("approvalPolicy", approval),
                            ("sandboxMode", sandbox),
                            ("mode", mode),
                        ] {
                            if !value.is_empty() {
                                config[key] = json!(value);
                            }
                        }
                        parents.push((*provider, config));
                    }
                }
            }
        }
        parents
    }

    #[test]
    fn no_child_of_any_agent_gets_more_than_its_parent() {
        for (provider, config) in parents() {
            let parent = Parent {
                provider,
                config: &config,
                ceiling: Access::Full,
            };
            let held = access(provider, &config);
            for child in PROVIDERS {
                let Ok((granted, settings)) = child_settings(&parent, child, *child == provider)
                else {
                    continue;
                };
                let effective = access(child, &Value::Object(settings.clone()));
                assert!(
                    granted <= held && effective <= held,
                    "{provider} {config} -> {child} {settings:?}"
                );
                // Absent settings mean full access to some agents.
                assert!(settings.contains_key("approvalPolicy"), "{child}");
            }
        }
    }

    #[test]
    fn a_read_only_parent_only_reaches_agents_that_can_be_held_to_it() {
        let config = json!({"mode":"plan","approvalPolicy":"bypassPermissions"});
        let parent = Parent {
            provider: "claude",
            config: &config,
            ceiling: Access::Full,
        };
        let (level, codex) = child_settings(&parent, "codex", false).expect("codex");
        assert_eq!(level, Access::ReadOnly);
        assert_eq!(codex["sandboxMode"], "read-only");
        for refused in ["pi", "qwen", "cursor", "unheard-of"] {
            assert!(
                child_settings(&parent, refused, false).is_err(),
                "{refused}"
            );
        }
    }

    #[test]
    fn the_parents_own_agent_keeps_its_settings_and_the_ceiling_overrides_them() {
        let config = json!({"approvalPolicy":"never","sandboxMode":"danger-full-access"});
        let mut parent = Parent {
            provider: "codex",
            config: &config,
            ceiling: Access::Full,
        };
        let (level, settings) = child_settings(&parent, "codex", true).expect("copy");
        assert_eq!(level, Access::Full);
        assert_eq!(Value::Object(settings), config);
        parent.ceiling = Access::ReadOnly;
        let (level, settings) = child_settings(&parent, "codex", true).expect("held");
        assert_eq!(level, Access::ReadOnly);
        assert_eq!(settings["sandboxMode"], "read-only");
    }
}
