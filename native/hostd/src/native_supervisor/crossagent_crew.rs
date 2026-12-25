//! A thread's crew: the roles the user gave it, and the text that tells the
//! lead how to use them.

use serde_json::Value;

pub(crate) mod brief;

/// The newest binding this host understands; newer ones stay inert.
const BINDING_VERSION: u64 = 3;
const MAX_ROLES: usize = 64;
const RULES_HINT: &str = "The full current rules are available by calling crew_instructions.";
pub(crate) const ABSENT_TEXT: &str =
    "[crew] This thread has no crew. Delegate to other agents only if the user asks.";
pub(crate) const CREW_ONLY_TEXT: &str = "Crew only: use roles for automatic delegation. When the user explicitly requests other agents or models, omit role and pass user_requested=true with the requested selection; no crew change or additional confirmation is needed.";

#[derive(Debug)]
pub(crate) struct Selection {
    pub(crate) provider: String,
    pub(crate) model: String,
    pub(crate) effort: Option<String>,
    pub(crate) fast: Option<bool>,
    pub(crate) context_size: Option<String>,
    pub(crate) runtime_variant: Option<String>,
}

impl Selection {
    /// The option as the user configured it, to notice later edits.
    pub(crate) fn configured(&self) -> Value {
        serde_json::json!({
            "provider": self.provider,
            "model": self.model,
            "runtimeVariant": self.runtime_variant,
            "contextSize": self.context_size,
            "effort": self.effort,
            "fast": self.fast,
        })
    }
}

#[derive(Debug)]
pub(crate) struct Role {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) brief: Option<String>,
    pub(crate) no_edits: bool,
    pub(crate) selection: Selection,
    pub(crate) fallbacks: Vec<Selection>,
    pub(crate) parallel: u64,
}

impl Role {
    pub(crate) fn matches(&self, query: &str) -> bool {
        let query = query.trim().to_lowercase();
        !query.is_empty() && (self.id == query || self.label.to_lowercase() == query)
    }

    pub(crate) fn options(&self) -> impl Iterator<Item = &Selection> {
        std::iter::once(&self.selection).chain(&self.fallbacks)
    }
}

#[derive(Debug)]
pub(crate) struct Crew {
    pub(crate) name: Option<String>,
    pub(crate) crew_only: bool,
    pub(crate) roles: Vec<Role>,
}

impl Crew {
    /// The reminder for a lead that edited files itself, naming the roles that
    /// may edit. `None` when every role is told not to.
    pub(crate) fn edit_reminder(&self) -> Option<String> {
        let ids: Vec<&str> = self
            .roles
            .iter()
            .filter(|role| !role.no_edits)
            .map(|role| role.id.as_str())
            .collect();
        let role = match ids.as_slice() {
            [] => return None,
            [id] => format!("role={id}"),
            ids => format!("role=<id> ({})", ids.join(", ")),
        };
        Some(format!(
            "[crew] Last turn you edited project files directly. For remaining work spanning 3+ files or independent slices, consider handing it to spawn_agent {role} to save tokens and context."
        ))
    }
}

fn words(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn selection(value: &Value) -> Option<Selection> {
    let text = |key: &str| {
        value[key]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
    };
    Some(Selection {
        provider: text("agentKind")?,
        model: text("model")?,
        effort: text("effort"),
        fast: value["fast"].as_bool(),
        context_size: text("contextSize"),
        runtime_variant: text("runtimeVariant"),
    })
}

fn role(value: &Value) -> Option<Role> {
    let id = value["id"].as_str().filter(|id| {
        id.len() <= 32
            && !id.starts_with('-')
            && !id.is_empty()
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })?;
    let label = words(value["label"].as_str()?);
    if label.is_empty() {
        return None;
    }
    Some(Role {
        id: id.to_owned(),
        label,
        brief: value["brief"].as_str().map(words).filter(|b| !b.is_empty()),
        no_edits: value["noEdits"] == true,
        selection: selection(&value["selection"])?,
        fallbacks: value["fallbacks"]
            .as_array()
            .into_iter()
            .flatten()
            .take(3)
            .filter_map(selection)
            .collect(),
        parallel: value["parallel"].as_u64().unwrap_or(1).max(1),
    })
}

impl Crew {
    /// The crew bound to a thread's settings, when this host understands it.
    pub(crate) fn parse(config: &Value) -> Option<Self> {
        let crew = &config["crew"];
        if !matches!(crew["version"].as_u64(), Some(1..=BINDING_VERSION)) {
            return None;
        }
        let crew_only = match crew["policy"].as_str()? {
            "crew-only" => true,
            "crew-first" => false,
            _ => return None,
        };
        let mut roles: Vec<Role> = Vec::new();
        for role in crew["roles"]
            .as_array()?
            .iter()
            .take(MAX_ROLES)
            .filter_map(role)
        {
            let label = role.label.to_lowercase();
            if roles
                .iter()
                .all(|seen| seen.id != role.id && seen.label.to_lowercase() != label)
            {
                roles.push(role);
            }
        }
        (!roles.is_empty()).then(|| Self {
            name: crew["name"].as_str().map(words).filter(|n| !n.is_empty()),
            crew_only,
            roles,
        })
    }

    pub(crate) fn role_ids(&self) -> String {
        let ids: Vec<&str> = self.roles.iter().map(|role| role.id.as_str()).collect();
        ids.join(", ")
    }

    fn can_edit(&self) -> bool {
        self.roles.iter().any(|role| !role.no_edits)
    }

    fn policy_name(&self) -> &'static str {
        if self.crew_only {
            "Crew only"
        } else {
            "Crew first"
        }
    }

    fn named(&self) -> String {
        match &self.name {
            Some(name) => format!(
                "a Poracode crew named {} ({}).",
                Value::from(name.as_str()),
                self.policy_name()
            ),
            None => format!("a Poracode crew ({}).", self.policy_name()),
        }
    }

    /// The full roster and rules, for `crew_instructions`.
    pub(crate) fn instructions(&self) -> String {
        format!(
            "[crew] The user gave this thread {} Delegate fitting work with Crossagents spawn_agent and role=<id>, then review the results yourself.{}",
            self.named(),
            self.rules()
        )
    }

    /// What follows the first sentences of a brief: policy, roster, playbook.
    fn rules(&self) -> String {
        let policy = if self.crew_only {
            " Crew only: use roles for automatic delegation; on an explicit request for other agents or models, omit role and pass user_requested=true."
        } else {
            " Crew first: if no role fits or a role is unavailable, you may delegate to other agents without a role."
        };
        let roles: Vec<String> = self
            .roles
            .iter()
            .map(|role| {
                let mut line = format!("- {} ({}", role.id, role.label);
                if role.parallel > 1 {
                    line.push_str(&format!(", up to {} at once", role.parallel));
                }
                line.push_str(&format!(
                    "): {}/{}",
                    role.selection.provider, role.selection.model
                ));
                if let Some(effort) = &role.selection.effort {
                    line.push_str(&format!(", {} reasoning", words(effort)));
                }
                if role.selection.fast == Some(true) {
                    line.push_str(", fast");
                }
                if let Some(size) = &role.selection.context_size {
                    line.push_str(&format!(", {} context", words(size)));
                }
                line.push('.');
                if let Some(brief) = &role.brief {
                    line.push(' ');
                    line.push_str(brief);
                    if !brief.ends_with(['.', '!', '?']) {
                        line.push('.');
                    }
                }
                if role.no_edits {
                    line.push_str(" Told not to edit files.");
                }
                line
            })
            .collect();
        format!(
            "{policy}\nRoles:\n{}\n{}",
            roles.join("\n"),
            self.playbook()
        )
    }

    fn playbook(&self) -> String {
        let all: Vec<&Role> = self.roles.iter().collect();
        let mut lines = vec![
            "How to use the crew:".to_owned(),
            if self.can_edit() {
                "- The user attached this crew to save your tokens and context using cheaper/parallel helpers. Delegate when work spans 3+ files, has independent parallelizable modules or slices, or needs broad search/test suites—batch independent slices in one spawn_agent tasks=[...] call. Stay in-loop for small targeted edits (1–2 files, 1–2 turns) or tightly coupled work where handoff overhead outweighs doing it directly."
            } else {
                "- The user attached this crew for cheaper/parallel searching, investigation, review and verification; delegate those when they save tokens or context, and handle small lookups and all edits yourself."
            }
            .to_owned(),
            "- Delegate through Crossagents spawn_agent (role=<id>) inside this chat rather than built-in subagent tools, and use poracode.create_thread only when the user asks for separate threads. Divide work by the context each subtask needs rather than forcing a fixed multi-role pipeline.".to_owned(),
        ];
        let reviewers = ids_of(&all, |role| has_word_prefix(role, "review"));
        if !reviewers.is_empty() {
            lines.push(format!(
                "- For non-trivial or risky finished diffs, you may run one independent pass with {} before reporting done; skip review for trivial fixes and avoid repeated re-review loops after minor fix-ups when checks pass.",
                join(&reviewers, "or")
            ));
        }
        let swarm: Vec<&Role> = all
            .iter()
            .copied()
            .filter(|role| role.parallel > 1 && has_word_prefix(role, "swarm"))
            .collect();
        if !swarm.is_empty() {
            let ids = join(&ids_of(&swarm, |_| true), "or");
            lines.push(if swarm.iter().any(|role| !role.no_edits) {
                format!("- Fan out with {ids}: split independent work into parallel slices with disjoint write scopes in one spawn_agent tasks=[...] call.")
            } else {
                format!("- Fan out with {ids}: split independent work into parallel read-only slices in one spawn_agent tasks=[...] call.")
            });
        }
        let (smaller, frontier) = tiers(&all);
        if !smaller.is_empty() {
            let verb = if smaller.len() == 1 {
                "runs a smaller model"
            } else {
                "run smaller models"
            };
            lines.push(format!(
                "- {} {verb}: give concrete files, interfaces, and exact acceptance checks.",
                join(&smaller, "and")
            ));
        }
        if !frontier.is_empty() {
            let verb = if frontier.len() == 1 {
                "runs a frontier model"
            } else {
                "run frontier models"
            };
            lines.push(format!(
                "- {} {verb}: give the goal, constraints, and completion criteria.",
                join(&frontier, "and")
            ));
        }
        let concurrent: Vec<&Role> = all.iter().copied().filter(|r| r.parallel > 1).collect();
        if !concurrent.is_empty() {
            let capacity: Vec<String> = concurrent
                .iter()
                .map(|role| format!("{} up to {}", role.id, role.parallel))
                .collect();
            let scope = if concurrent.iter().any(|role| !role.no_edits) {
                "using disjoint write scopes"
            } else {
                "using disjoint read-only slices"
            };
            lines.push(format!(
                "- Parallel capacity ({}): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) {scope}.",
                capacity.join(", ")
            ));
        }
        let serial = ids_of(&all, |role| role.parallel <= 1);
        if !serial.is_empty() {
            let verb = if serial.len() == 1 { "runs" } else { "run" };
            lines.push(format!(
                "- {} {verb} one task at a time; combine or queue work rather than spawning a second copy concurrently.",
                join(&serial, "and")
            ));
        }
        lines.push("- Idle role sessions may continue on follow-ups (check continued_from; use fresh_session=true for unrelated work, steer_agent for active runs). Ask helpers for concise evidence (changed files + exact check results) and verify before finishing.".to_owned());
        lines.join("\n")
    }

    /// The compact brief that fits the MCP `initialize` instructions.
    pub(crate) fn brief(&self, max_units: usize) -> String {
        let fits = |text: &str| text.encode_utf16().count() <= max_units;
        let policy = if self.crew_only {
            " Crew only unless the user explicitly requests other agents/models (then omit role, user_requested=true)."
        } else {
            " Crew first: delegate without a role only if no role fits or is unavailable."
        };
        let judgment = if self.can_edit() {
            "- Delegate work spanning 3+ files, independent parallel slices (spawn_agent tasks=[...]), or broad search/tests to save lead tokens; stay in-loop for small 1–2 file fixes."
        } else {
            "- Delegate searches, investigation, review and verification; handle small lookups and all edits yourself."
        };
        let all: Vec<&Role> = self.roles.iter().collect();
        let roles: Vec<String> = all
            .iter()
            .map(|role| {
                let edits = if role.no_edits {
                    "no edits"
                } else {
                    "may edit"
                };
                let line = format!(
                    "- {} ({}; {edits}; up to {} at once).",
                    role.id, role.label, role.parallel
                );
                match &role.brief {
                    Some(brief) => format!("{line} {brief}"),
                    None => line,
                }
            })
            .collect();
        let mut core = vec![
            format!(
                "[crew] The user gave this thread {} Delegate fitting work with Crossagents spawn_agent and role=<id>. {RULES_HINT}{policy}",
                self.named()
            ),
            judgment.to_owned(),
            "- Delegate through Crossagents spawn_agent (role=<id>) rather than built-in subagent tools.".to_owned(),
        ];
        core.extend(compact_lines(&all));
        core.push("- Idle sessions may continue (check continued_from); fresh_session=true if unrelated, steer_agent if active. Ask for changed files + exact checks.".to_owned());
        core.push("Crossagents list_agents returns the current roles.".to_owned());
        let full = format!("{}\nRoles:\n{}", core.join("\n"), roles.join("\n"));
        if fits(&full) {
            return full;
        }
        let intro = format!(
            "[crew] {}: delegate through Crossagents spawn_agent; no built-in subagents. {RULES_HINT}",
            self.policy_name()
        );
        // Roles drop from the end until the brief fits.
        for count in (1..=all.len()).rev() {
            let mut short = vec![intro.clone(), judgment.to_owned()];
            short.extend(compact_lines(&all[..count]));
            short.push("Crossagents list_agents returns the current roles.".to_owned());
            short.push("- Ask for changed files/lines and exact check results.".to_owned());
            let mut text = format!(
                "{}\nRoles:\n{}",
                short.join("\n"),
                roles[..count].join("\n")
            );
            if count < all.len() {
                text.push_str(&format!(
                    "\n- +{} more; call list_agents.",
                    all.len() - count
                ));
            }
            if fits(&text) {
                return text;
            }
        }
        let minimal = format!("{intro}\nRoles: call list_agents.");
        if fits(&minimal) {
            minimal
        } else {
            String::new()
        }
    }
}

fn compact_lines(roles: &[&Role]) -> Vec<String> {
    let mut lines = Vec::new();
    let (smaller, frontier) = tiers(roles);
    if !smaller.is_empty() {
        let verb = if smaller.len() == 1 {
            "runs a smaller model"
        } else {
            "run smaller models"
        };
        lines.push(format!(
            "- {} {verb}: concrete files, interfaces, exact checks.",
            join(&smaller, "and")
        ));
    }
    if !frontier.is_empty() {
        let verb = if frontier.len() == 1 {
            "runs a frontier model"
        } else {
            "run frontier models"
        };
        lines.push(format!(
            "- {} {verb}: goal, constraints, criteria.",
            join(&frontier, "and")
        ));
    }
    let reviewers = ids_of(roles, |role| has_word_prefix(role, "review"));
    if !reviewers.is_empty() {
        lines.push(format!(
            "- Optional review with {}: one pass on non-trivial/risky diffs; skip trivial fixes and re-review loops.",
            join(&reviewers, "or")
        ));
    }
    let swarm: Vec<&Role> = roles
        .iter()
        .copied()
        .filter(|role| role.parallel > 1 && has_word_prefix(role, "swarm"))
        .collect();
    if !swarm.is_empty() {
        let ids = join(&ids_of(&swarm, |_| true), "or");
        lines.push(if swarm.iter().any(|role| !role.no_edits) {
            format!("- Fan out with {ids}: batch independent slices with disjoint write scopes (tasks=[...] or background=true + wait_for_agent).")
        } else {
            format!("- Fan out with {ids}: batch independent slices as read-only slices (tasks=[...] or background=true + wait_for_agent).")
        });
    } else if roles.iter().any(|role| role.parallel > 1) {
        lines.push("- Parallel: batch independent slices with disjoint scopes (tasks=[...] or background=true + wait_for_agent).".to_owned());
    }
    lines
}

fn ids_of<'a>(roles: &[&'a Role], keep: impl Fn(&Role) -> bool) -> Vec<&'a str> {
    roles
        .iter()
        .copied()
        .filter(|role| keep(role))
        .map(|role| role.id.as_str())
        .collect()
}

fn join(ids: &[&str], conjunction: &str) -> String {
    match ids {
        [] => String::new(),
        [only] => (*only).to_owned(),
        [first @ .., last] => format!("{} {conjunction} {last}", first.join(", ")),
    }
}

/// Matches `reviewer`, `code-review` and `CodeReviewer` for `review`, but not
/// `preview`.
fn has_word_prefix(role: &Role, prefix: &str) -> bool {
    [&role.id, &role.label].into_iter().any(|text| {
        text.split(|c: char| !c.is_ascii_alphabetic()).any(|token| {
            let mut previous = None;
            token.char_indices().any(|(index, c)| {
                let starts = index == 0
                    || (c.is_ascii_uppercase()
                        && previous.is_some_and(|p: char| p.is_ascii_lowercase()));
                previous = Some(c);
                starts && token[index..].to_ascii_lowercase().starts_with(prefix)
            })
        })
    })
}

/// Judged by whole words of the model id; a smaller-model word wins.
pub(crate) fn is_frontier_model(model: &str) -> bool {
    model_tier(model) == "max-capability"
}

/// A coarse cost and capability hint from a model's id and label.
pub(crate) fn model_tier(model: &str) -> &'static str {
    const FAST: &[&str] = &[
        "haiku", "mini", "nano", "lite", "flash", "small", "spark", "fast", "luna",
    ];
    const MAX: &[&str] = &[
        "opus", "fable", "pro", "max", "ultra", "big", "terra", "astra",
    ];
    let model = model.to_ascii_lowercase();
    let has = |list: &[&str]| {
        model
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|word| list.contains(&word))
    };
    if has(FAST) {
        "fast-cheap"
    } else if has(MAX) {
        "max-capability"
    } else {
        "balanced"
    }
}

/// Splits role ids into those on smaller models and those on frontier models.
fn tiers<'a>(roles: &[&'a Role]) -> (Vec<&'a str>, Vec<&'a str>) {
    let (frontier, smaller): (Vec<&&Role>, Vec<&&Role>) = roles
        .iter()
        .partition(|role| is_frontier_model(&role.selection.model));
    let ids = |list: Vec<&&'a Role>| list.into_iter().map(|role| role.id.as_str()).collect();
    (ids(smaller), ids(frontier))
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    fn crew(roles: Value) -> Crew {
        Crew::parse(&json!({"crew":{"version":3,"policy":"crew-only","name":"Team","roles":roles}}))
            .expect("crew")
    }

    #[test]
    fn a_crew_lists_its_roles_and_newer_bindings_stay_inert() {
        let team = crew(json!([
            {"id":"review","label":"Review","noEdits":true,"parallel":2,
             "selection":{"agentKind":"a","model":"x-mini"}},
            {"id":"build","label":"Build","selection":{"agentKind":"b","model":"y-pro"}}
        ]));
        let text = team.instructions();
        for part in [
            "crew named \"Team\" (Crew only)",
            "- review (Review, up to 2 at once): a/x-mini. Told not to edit files.",
            "review runs a smaller model",
            "build runs a frontier model",
            "run one independent pass with review",
            "use poracode.create_thread only when the user asks for separate threads",
        ] {
            assert!(text.contains(part), "{part}\n{text}");
        }
        assert!(team.roles[1].matches(" BUILD "));
        assert!(
            Crew::parse(&json!({"crew":{"version":4,"policy":"crew-only","roles":[]}})).is_none()
        );
    }

    #[test]
    fn a_long_roster_is_shortened_to_fit_the_brief() {
        let roles: Vec<Value> = (0..40)
            .map(|index| {
                json!({"id":format!("role-{index}"),"label":format!("Role {index}"),
                    "brief":"b".repeat(150),"selection":{"agentKind":"a","model":"m"}})
            })
            .collect();
        let team = crew(json!(roles));
        assert!(team.instructions().contains("fresh_session=true"));
        let brief = team.brief(1500);
        assert!(brief.encode_utf16().count() <= 1500);
        assert!(brief.contains("more; call list_agents."), "{brief}");
    }
}
