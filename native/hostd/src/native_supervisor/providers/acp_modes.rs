//! Applying the thread's approval policy and plan mode to an ACP session.

use super::*;

/// What the user asked for this turn.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Posture<'a> {
    pub(super) policy: Option<&'a str>,
    pub(super) plan: bool,
    pub(super) autopilot: bool,
}

impl<'a> Posture<'a> {
    pub(super) fn of_turn(turn: Option<&'a Value>, launch_policy: Option<&'a str>) -> Self {
        let get = |key: &str| turn.and_then(|turn| turn[key].as_str());
        let mode = get("mode");
        Self {
            policy: get("approvalPolicy")
                .or(launch_policy)
                .filter(|policy| !policy.is_empty()),
            plan: mode == Some("plan"),
            autopilot: mode == Some("autopilot"),
        }
    }

    /// The user asked never to be prompted.
    pub(super) fn is_full_bypass(&self) -> bool {
        !self.plan && is_full_bypass_policy(self.policy)
    }
}

/// The approval policies that ask for no prompts at all.
pub(super) fn is_full_bypass_policy(policy: Option<&str>) -> bool {
    matches!(
        policy,
        Some("bypassPermissions" | "yolo" | "never" | "dontAsk")
    )
}

/// How one provider maps a posture onto its modes.
#[derive(Clone, Copy)]
pub(super) struct ModeProfile {
    pub(super) resolve: fn(&Posture<'_>, &[String]) -> Option<String>,
    /// Whether the host answers permission requests itself under this posture.
    pub(super) host_approves: fn(&Posture<'_>, &[String]) -> bool,
}

pub(super) const STANDARD: ModeProfile = ModeProfile {
    resolve: standard_mode,
    host_approves: |posture, available| posture.is_full_bypass() && !has_native(posture, available),
};

/// A mode's own name: agents may advertise URLs or paths.
pub(super) fn base_name(id: &str) -> &str {
    let base = if id.contains('#') {
        id.rsplit('#').next()
    } else {
        id.rsplit('/').next()
    };
    base.unwrap_or(id).trim()
}

/// The name a mode id is compared by.
fn key(id: &str) -> String {
    base_name(id).to_ascii_lowercase()
}

/// The advertised id of the first candidate the session offers.
pub(super) fn offered(available: &[String], candidates: &[&str]) -> Option<String> {
    candidates.iter().find_map(|candidate| {
        let wanted = key(candidate);
        available.iter().find(|id| key(id) == wanted).cloned()
    })
}

pub(super) fn standard_mode(posture: &Posture<'_>, available: &[String]) -> Option<String> {
    if posture.plan {
        return offered(available, &["plan", "architect"]);
    }
    let policy = posture.policy.unwrap_or_default();
    let aliases: &[&str] = match policy {
        "autopilot" => &["autopilot", "yolo"],
        "never" => &["yolo", "autopilot"],
        "auto_edit" | "auto-edit" => &["autoedit", "acceptEdits"],
        _ if posture.autopilot => &["autopilot", "yolo"],
        _ => &[],
    };
    offered(available, &[policy])
        .or_else(|| offered(available, aliases))
        .or_else(|| offered(available, &["agent", "default", "code"]))
}

/// Whether the agent has a mode of its own for the requested policy.
pub(super) fn has_native(posture: &Posture<'_>, available: &[String]) -> bool {
    let Some(policy) = posture.policy else {
        return false;
    };
    let aliases: &[&str] = match policy {
        "never" | "autopilot" => &["yolo", "autopilot"],
        "auto_edit" | "auto-edit" => &["autoedit", "acceptEdits"],
        _ => &[],
    };
    offered(available, &[policy]).is_some() || offered(available, aliases).is_some()
}

/// How much a mode lets the agent do unasked, where its name says.
fn freedom(mode: &str) -> Option<u8> {
    Some(match key(mode).as_str() {
        "plan" | "architect" | "read-only" | "readonly" | "ask" => 0,
        "default" | "agent" | "normal" | "manual" => 1,
        "autoedit" | "acceptedits" | "auto-edit" | "auto_edit" | "auto-accept" | "accept-edits" => {
            2
        }
        "yolo" | "bypass" | "bypasspermissions" | "full-access" | "autopilot" | "dontask"
        | "never" => 3,
        _ => return None,
    })
}

/// Whether a session left in `current` can do no more than the user picked.
/// A mode whose name does not tell is taken to allow more.
fn allows_no_more(posture: &Posture<'_>, current: Option<&str>, target: &str) -> bool {
    if posture.plan {
        return false;
    }
    if posture.is_full_bypass() {
        return true;
    }
    // "auto" is full access to some agents and less to others: it is only
    // trusted as the mode asked for, never as the one the session is left in.
    let wanted = freedom(target).or_else(|| (key(target) == "auto").then_some(2));
    let wanted = wanted.unwrap_or(0);
    wanted == 3 || current.and_then(freedom).is_some_and(|kept| kept <= wanted)
}

/// Outcome of applying the thread's permission posture to the ACP session.
#[derive(Debug, Eq, PartialEq)]
pub(super) enum Applied {
    /// The session is in a mode matching the requested posture.
    Matched,
    /// The agent does not offer the requested non-default policy, so the
    /// session ran in a stricter fallback mode instead.
    Fallback { requested: String, kept: String },
}

/// A mode switch that did not happen.
pub(super) struct Refused {
    pub(super) message: String,
    /// The agent answered no, and the mode it kept allows no more than the one
    /// asked for.
    pub(super) harmless: bool,
    /// The mode the session stayed in when known.
    pub(super) kept: Option<String>,
}

/// Whether `policy` names the agent's baseline interactive mode.
fn is_default_policy(policy: &str) -> bool {
    matches!(key(policy).as_str(), "default" | "agent" | "code")
}

/// The mode selector among the session's config options.
fn mode_option(options: Option<&Value>) -> Option<&Value> {
    options?.as_array()?.iter().find(|option| {
        option["type"] == "select" && (option["category"] == "mode" || option["id"] == "mode")
    })
}

pub(super) fn option_values(options: &Value, into: &mut Vec<String>) {
    for option in options.as_array().into_iter().flatten() {
        if let Some(value) = option["value"].as_str() {
            into.push(value.to_owned());
        }
        option_values(&option["options"], into);
    }
}

/// The session's advertised modes and the one it is in.
pub(super) struct SessionModes {
    advertised: Vec<String>,
    pub(super) current: Option<String>,
}

impl SessionModes {
    pub(super) fn new(modes: Option<&Value>, options: Option<&Value>) -> Self {
        let advertised = modes
            .and_then(|modes| modes["availableModes"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|mode| mode["id"].as_str().map(str::to_owned))
            .collect();
        let current = mode_option(options)
            .and_then(|option| option["currentValue"].as_str())
            .or_else(|| modes.and_then(|modes| modes["currentModeId"].as_str()))
            .map(str::to_owned);
        Self {
            advertised,
            current,
        }
    }

    /// A config selector, when present, supersedes the mode list.
    /// Whether the session is already known to be in this mode.
    pub(super) fn is_current(&self, mode_id: &str) -> bool {
        self.current
            .as_deref()
            .is_some_and(|current| key(current) == key(mode_id))
    }

    pub(super) fn available(&self, options: Option<&Value>) -> Vec<String> {
        let mut values = Vec::new();
        if let Some(option) = mode_option(options) {
            option_values(&option["options"], &mut values);
        }
        if values.is_empty() {
            values.clone_from(&self.advertised);
        }
        values
    }

    /// Moves the session into the mode the posture calls for, unless it is
    /// already there: agents treat a repeated selection as a change.
    pub(super) fn apply<R: Read, W: Write>(
        &mut self,
        profile: ModeProfile,
        posture: &Posture<'_>,
        options: &mut Option<Value>,
        session_id: &str,
        client: &mut AcpBackend<R, W>,
        handler: &mut dyn AcpClientHandler,
    ) -> Result<Applied, Refused> {
        let available = self.available(options.as_ref());
        let Some(target) = (profile.resolve)(posture, &available) else {
            return Ok(Applied::Matched);
        };
        let unavailable = posture
            .policy
            .filter(|policy| {
                !posture.plan
                    && !posture.is_full_bypass()
                    && !is_default_policy(policy)
                    && !has_native(posture, &available)
            })
            .map(str::to_owned);
        if !self
            .current
            .as_deref()
            .is_some_and(|current| key(current) == key(&target))
        {
            let config_id = mode_option(options.as_ref()).and_then(|o| o["id"].as_str());
            let refreshed = client
                .set_mode(session_id, config_id, &target, handler)
                .map_err(|error| Refused {
                    message: format!("The agent did not switch to {target} mode: {error}"),
                    harmless: matches!(error, AcpClientError::Rpc { .. })
                        && allows_no_more(posture, self.current.as_deref(), &target),
                    kept: self.current.clone(),
                })?;
            if let Some(refreshed) = refreshed {
                *options = Some(refreshed);
            }
            self.current = Some(target.clone());
        }
        if let Some(requested) = unavailable
            && key(&target) != key(&requested)
        {
            return Ok(Applied::Fallback {
                requested,
                kept: target,
            });
        }
        Ok(Applied::Matched)
    }
}

/// The answer to a plain permission request under a full bypass. Questions
/// the agent asks through the same call stay with the user.
pub(super) fn auto_approval(request: &Value) -> Option<String> {
    let input = &request["toolCall"]["rawInput"];
    let asks_user = input["questions"].is_array()
        || input["questionnaire"].is_string()
        || request["toolCall"]["title"].as_str().is_some_and(|title| {
            title
                .to_ascii_lowercase()
                .replace([' ', '_'], "")
                .contains("askuser")
        });
    let options = request["options"].as_array()?;
    let of_kind = |kind: &str| {
        options
            .iter()
            .find(|option| option["kind"] == kind)
            .and_then(|option| option["optionId"].as_str())
            .filter(|id| !id.is_empty())
    };
    // A request that offers no way to refuse is a choice, not a permission.
    let refusable = of_kind("reject_once").is_some() || of_kind("reject_always").is_some();
    if asks_user || !refusable {
        return None;
    }
    of_kind("allow_always")
        .or_else(|| of_kind("allow_once"))
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn modes(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| (*id).to_owned()).collect()
    }

    fn turn(value: Value) -> Posture<'static> {
        Posture::of_turn(Some(Box::leak(Box::new(value))), None)
    }

    #[test]
    fn policies_resolve_to_advertised_mode_ids() {
        let gemini = modes(&["default", "autoEdit", "yolo", "plan"]);
        for (config, expected) in [
            (json!({"approvalPolicy":"default"}), "default"),
            (json!({"approvalPolicy":"never"}), "yolo"),
            (json!({"approvalPolicy":"auto_edit"}), "autoEdit"),
            (json!({"approvalPolicy":"never","mode":"plan"}), "plan"),
            (json!({"mode":"autopilot"}), "yolo"),
            (json!({}), "default"),
        ] {
            assert_eq!(
                standard_mode(&turn(config.clone()), &gemini).as_deref(),
                Some(expected),
                "{config}"
            );
        }
        let available = modes(&["default", "acceptEdits", "yolo"]);
        for policy in ["auto_edit", "auto-edit"] {
            let posture = turn(json!({"approvalPolicy":policy}));
            assert_eq!(
                standard_mode(&posture, &available).as_deref(),
                Some("acceptEdits")
            );
            assert!(has_native(&posture, &available));
        }
        let urls = modes(&["https://agent/modes#agent", "https://agent/modes#plan"]);
        assert_eq!(
            standard_mode(&turn(json!({"mode":"plan"})), &urls),
            Some(urls[1].clone())
        );
        assert_eq!(
            standard_mode(&turn(json!({"mode":"plan"})), &modes(&["default"])),
            None
        );
    }

    #[test]
    fn the_host_approves_only_a_bypass_the_agent_has_no_mode_for() {
        let approves =
            |config, available: &[&str]| (STANDARD.host_approves)(&turn(config), &modes(available));
        assert!(approves(json!({"approvalPolicy":"never"}), &["default"]));
        assert!(approves(json!({"approvalPolicy":"bypassPermissions"}), &[]));
        assert!(!approves(json!({"approvalPolicy":"never"}), &["yolo"]));
        assert!(!approves(json!({"approvalPolicy":"default"}), &[]));
        assert!(!approves(
            json!({"approvalPolicy":"never","mode":"plan"}),
            &[]
        ));
    }

    #[test]
    fn a_refused_mode_is_harmless_only_when_the_kept_one_allows_no_more() {
        let harmless = |config, current: &str, target: &str| {
            allows_no_more(&turn(config), Some(current), target)
        };
        let ask = json!({"approvalPolicy":"default"});
        let bypass = json!({"approvalPolicy":"never"});
        assert!(harmless(bypass.clone(), "default", "yolo"));
        assert!(harmless(ask.clone(), "plan", "default"));
        assert!(harmless(
            json!({"approvalPolicy":"auto_edit"}),
            "default",
            "autoEdit"
        ));
        assert!(!harmless(ask.clone(), "yolo", "default"));
        assert!(!harmless(ask.clone(), "autoEdit", "default"));
        assert!(!harmless(ask.clone(), "auto", "default"));
        assert!(!harmless(ask, "custom", "default"));
        assert!(!harmless(json!({"mode":"plan"}), "default", "plan"));
        assert!(!harmless(
            json!({"approvalPolicy":"never","mode":"plan"}),
            "default",
            "plan"
        ));
    }

    #[test]
    fn questions_and_choices_are_never_auto_answered() {
        let options = json!([
            {"optionId":"once","kind":"allow_once"},
            {"optionId":"always","kind":"allow_always"},
            {"optionId":"no","kind":"reject_once"},
        ]);
        let plain = json!({"toolCall":{"title":"Run ls"},"options":options});
        assert_eq!(auto_approval(&plain).as_deref(), Some("always"));
        for tool_call in [
            json!({"rawInput":{"questions":[]}}),
            json!({"rawInput":{"questionnaire":"1. Which?"}}),
            json!({"title":"AskUserQuestion"}),
        ] {
            let request = json!({"toolCall":tool_call,"options":options});
            assert_eq!(auto_approval(&request), None);
        }
        let choice = json!({"options":[
            {"optionId":"a","kind":"allow_once"}, {"optionId":"b","kind":"allow_once"},
        ]});
        assert_eq!(auto_approval(&choice), None);
    }
}
