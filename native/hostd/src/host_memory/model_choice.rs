//! Which agents answer a Memory prompt, from the host's detected agents and the
//! user's capture or Dream choice.

use serde_json::Value;

/// The two Memory jobs that run a model.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MemoryRole {
    Capture,
    Dream,
}

impl MemoryRole {
    /// Also the prefix of the role's settings keys.
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Capture => "capture",
            Self::Dream => "dream",
        }
    }
}

/// The saved `<role>Provider`, `<role>Model`, `<role>Effort` and `<role>Fast`.
pub(crate) struct ModelChoice {
    /// `None` is "auto".
    provider: Option<String>,
    model: String,
    effort: String,
    fast: bool,
}

/// One run to try.
pub(crate) struct Attempt {
    pub(crate) agent_kind: String,
    pub(crate) model: String,
}

struct Candidate<'a> {
    agent: &'a str,
    model: &'a str,
    label: &'a str,
    /// Lower is preferred.
    rank: i64,
}

impl ModelChoice {
    pub(crate) fn from_settings(memory: &Value, role: MemoryRole) -> Self {
        let text = |suffix: &str| {
            memory[format!("{}{suffix}", role.name())]
                .as_str()
                .unwrap_or("")
        };
        Self {
            provider: Some(text("Provider"))
                .filter(|provider| !matches!(*provider, "" | "auto"))
                .map(str::to_owned),
            model: text("Model").to_owned(),
            effort: text("Effort").to_owned(),
            fast: memory[format!("{}Fast", role.name())] == true,
        }
    }

    /// The model selection of a one-shot run.
    pub(crate) fn selection(&self, model: &str) -> Value {
        let mut selection = serde_json::json!({ "model": model });
        if !self.effort.is_empty() {
            selection["effort"] = self.effort.clone().into();
        }
        if self.fast {
            selection["fast"] = true.into();
        }
        selection
    }

    /// The agents of one environment to try, in order: the chosen provider, or
    /// one model from each eligible provider, best rated first.
    pub(crate) fn attempts(
        &self,
        statuses: &[&Value],
        settings: &Value,
        role: MemoryRole,
    ) -> Vec<Attempt> {
        let mut candidates: Vec<Candidate<'_>> = statuses
            .iter()
            .filter(|status| eligible(status, settings))
            .flat_map(|status| self.candidates(status, settings))
            .collect();
        if let Some(provider) = &self.provider {
            candidates.retain(|candidate| candidate.agent == provider);
            let chosen = candidates
                .iter()
                .find(|candidate| candidate.model == self.model)
                .or_else(|| pick(&candidates, role));
            return chosen.map(attempt).into_iter().collect();
        }
        let mut attempts = Vec::new();
        while let Some(next) = pick(&candidates, role).map(attempt) {
            candidates.retain(|candidate| candidate.agent != next.agent_kind);
            attempts.push(next);
        }
        attempts
    }

    /// An agent's models the user has not hidden, or all of them when that
    /// leaves none.
    fn candidates<'a>(&self, status: &'a Value, settings: &'a Value) -> Vec<Candidate<'a>> {
        let agent = status["kind"].as_str().unwrap_or("");
        let capabilities = &status["capabilities"];
        let hidden = settings["hiddenModels"][agent]
            .as_array()
            .or_else(|| capabilities["defaultHiddenModels"].as_array());
        let explicit = self.provider.as_deref() == Some(agent);
        let all: Vec<(&str, &str)> = capabilities["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|model| {
                let id = model["id"].as_str()?;
                Some((id, model["label"].as_str().unwrap_or(id)))
            })
            .collect();
        let shown: Vec<(&str, &str)> = all
            .iter()
            .copied()
            .filter(|(id, _)| {
                !hidden.is_some_and(|hidden| hidden.iter().any(|entry| entry == id))
                    || explicit && self.model == *id
            })
            .collect();
        let rank = capabilities["utilityRank"].as_i64().unwrap_or(i64::MAX);
        if shown.is_empty() { all } else { shown }
            .into_iter()
            .map(|(model, label)| Candidate {
                agent,
                model,
                label,
                rank,
            })
            .collect()
    }
}

fn attempt(candidate: &Candidate<'_>) -> Attempt {
    Attempt {
        agent_kind: candidate.agent.to_owned(),
        model: candidate.model.to_owned(),
    }
}

fn eligible(status: &Value, settings: &Value) -> bool {
    status["installed"] != false
        && status["authState"] != "missing"
        && status["capabilities"]["supportsOneShot"] == true
        && !settings["disabledAgents"]
            .as_array()
            .is_some_and(|disabled| disabled.contains(&status["kind"]))
}

/// Capture takes the cheapest model of the best rated provider that has one;
/// Dream takes the strongest. Catalog order decides within a tier.
fn pick<'c, 'a>(candidates: &'c [Candidate<'a>], role: MemoryRole) -> Option<&'c Candidate<'a>> {
    let mut ordered: Vec<&Candidate<'a>> = candidates.iter().collect();
    ordered.sort_by_key(|candidate| candidate.rank);
    let tiers = match role {
        MemoryRole::Capture => [Tier::Fast, Tier::Balanced, Tier::Max],
        MemoryRole::Dream => [Tier::Max, Tier::Balanced, Tier::Fast],
    };
    tiers
        .iter()
        .find_map(|tier| {
            ordered
                .iter()
                .copied()
                .find(|candidate| Tier::of(candidate.model, candidate.label) == *tier)
        })
        .or_else(|| ordered.first().copied())
}

/// The coarse cost and capability hint of `shared/modelTier.ts`, read from
/// whole words of the model's id and label.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tier {
    Fast,
    Balanced,
    Max,
}

impl Tier {
    fn of(id: &str, label: &str) -> Self {
        let has = |keywords: &[&str]| {
            [id, label]
                .iter()
                .flat_map(|text| text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_'))
                .any(|word| {
                    keywords
                        .iter()
                        .any(|keyword| word.eq_ignore_ascii_case(keyword))
                })
        };
        if has(&[
            "haiku", "mini", "nano", "lite", "flash", "small", "spark", "fast", "luna",
        ]) {
            Self::Fast
        } else if has(&[
            "opus", "fable", "pro", "max", "ultra", "big", "terra", "astra",
        ]) {
            Self::Max
        } else {
            Self::Balanced
        }
    }
}
