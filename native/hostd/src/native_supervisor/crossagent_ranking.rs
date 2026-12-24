//! Which providers and models delegation offers, best first: the user's pinned
//! task-tag routes, then what was chosen for similar tasks, then ordinary use.

use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Map, Value, json};

use crate::settings_authority::normalize_crossagent_tags;

/// Bucket of a ranking entry. Lower sorts first.
const MANUAL_OVERRIDE: i8 = -2;
const TAG_AFFINITY: i8 = -1;
const CROSSAGENT_USAGE: i8 = 0;
const COMPOSER_USAGE: i8 = 2;
const BUILT_IN: i8 = 3;
const MAX_LEARNED_TAGS: usize = 8;

/// The models of one runtime, after the user's hidden-model filters.
struct Surface<'a> {
    caps: &'a Value,
    models: Vec<&'a Value>,
}

impl<'a> Surface<'a> {
    /// A chat runtime follows the user's `<kind>-acp` list when one is saved.
    fn new(caps: &'a Value, settings: &Value, kind: &str, execution: &str) -> Self {
        let saved = &settings["hiddenModels"];
        let chat = format!("{kind}-acp");
        let shared = if execution == "structured" && !saved[&chat].is_null() {
            saved[&chat].as_array()
        } else {
            saved[kind].as_array()
        }
        // A list the user never saved leaves the provider's own defaults hidden.
        .or_else(|| caps["defaultHiddenModels"].as_array());
        let own = settings["crossagentHiddenModels"][kind].as_array();
        let models = caps["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|m| {
                m["id"].as_str().is_some_and(|id| {
                    !shared
                        .into_iter()
                        .chain(own)
                        .flatten()
                        .any(|hidden| hidden == id)
                })
            })
            .collect();
        Self { caps, models }
    }

    fn model(&self, id: &str) -> Option<&'a Value> {
        self.models
            .iter()
            .copied()
            .find(|m| m["id"].as_str() == Some(id))
    }

    fn efforts(&self, id: &str) -> Vec<&'a str> {
        self.caps["modelEfforts"]
            .get(id)
            .and_then(Value::as_array)
            .or_else(|| self.caps["efforts"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    }

    fn default_effort(&self, id: &str) -> Option<&'a str> {
        self.caps["modelDefaultEfforts"]
            .get(id)
            .and_then(Value::as_str)
            .or_else(|| self.caps["defaultEffort"].as_str())
            .filter(|effort| self.efforts(id).contains(effort))
    }

    fn has_fast_mode(&self, id: &str) -> bool {
        self.caps["fastModels"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|v| v.as_str() == Some(id)))
    }

    /// Whether Fast can be used now.
    fn fast(&self, id: &str) -> bool {
        self.has_fast_mode(id) && self.caps["fastDisabledReason"].is_null()
    }

    /// The vendor behind a model, when the provider serves several.
    fn sub_provider(&self, id: &str) -> Option<&'a str> {
        let mapped = self.caps["modelSubProvider"][id].as_str();
        self.caps["subProviders"]
            .as_array()?
            .iter()
            .find(|candidate| {
                candidate["id"].as_str().is_some_and(|vendor| {
                    mapped == Some(vendor)
                        || id
                            .strip_prefix(vendor)
                            .is_some_and(|rest| rest.starts_with(['/', ':']))
                })
            })?["label"]
            .as_str()
    }

    /// The models as `get_agent` and a spawn's validation see them.
    fn choices(&self) -> Vec<Value> {
        self.models
            .iter()
            .filter_map(|model| {
                let id = model["id"].as_str()?;
                let mut choice = json!({
                    "value": id,
                    "label": model["label"].as_str().unwrap_or(id),
                    "efforts": self.efforts(id),
                    "fast": self.fast(id),
                });
                if let Some(effort) = self.default_effort(id) {
                    choice["defaultEffort"] = json!(effort);
                }
                if self.has_fast_mode(id) && !self.fast(id) {
                    choice["fastDisabledReason"] = self.caps["fastDisabledReason"].clone();
                }
                if let Some(sizes) = self.caps["modelContextSizes"].get(id) {
                    choice["contextSizes"] = sizes.clone();
                }
                if let Some(vendor) = self.sub_provider(id) {
                    choice["subProvider"] = json!(vendor);
                }
                Some(choice)
            })
            .collect()
    }
}

/// A provider delegation can use, with the runtimes it can run a child on.
struct Candidate<'a> {
    kind: &'a str,
    label: &'a str,
    execution: &'static str,
    surface: Surface<'a>,
    default_runtime: Option<&'a str>,
    runtimes: BTreeMap<&'a str, Surface<'a>>,
}

#[derive(Clone)]
struct Selection {
    model: String,
    effort: Option<String>,
    fast: bool,
}

fn explicit(entry: &Value, field: &str) -> bool {
    entry["explicitFields"]
        .get(field)
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn count(entry: &Value) -> u64 {
    entry["count"].as_u64().unwrap_or(0)
}

fn last_used(entry: &Value) -> u64 {
    entry["lastUsedAt"].as_u64().unwrap_or(0)
}

fn by_usage(a: &&Value, b: &&Value) -> std::cmp::Ordering {
    (count(b), last_used(b)).cmp(&(count(a), last_used(a)))
}

/// Which of the task's tags this usage entry was recorded with.
fn overlap(entry: &Value, context: &[String]) -> Vec<String> {
    if context.is_empty() {
        return Vec::new();
    }
    normalize_crossagent_tags(entry.get("tags"))
        .into_iter()
        .filter(|tag| context.contains(tag))
        .collect()
}

/// Entries recorded for any of the task's tags, the closest first.
fn contextual<'a>(entries: &[&'a Value], context: &[String]) -> Vec<&'a Value> {
    let mut matched: Vec<_> = entries
        .iter()
        .copied()
        .filter(|entry| !overlap(entry, context).is_empty())
        .collect();
    matched.sort_by_key(|entry| {
        let tags = overlap(entry, context).len() as u64;
        Reverse((tags, count(entry) * tags, count(entry), last_used(entry)))
    });
    matched
}

#[derive(Default)]
struct Score {
    bucket: i8,
    source: &'static str,
    count: u64,
    recent: u64,
    matched: Vec<String>,
    tag_score: u64,
}

fn score(votes: &[&Value], source: &'static str, bucket: i8) -> Score {
    Score {
        bucket,
        source,
        count: votes.iter().map(|v| count(v)).sum(),
        recent: votes.iter().map(|v| last_used(v)).max().unwrap_or(0),
        ..Score::default()
    }
}

fn affinity(votes: &[&Value], context: &[String]) -> Score {
    let mut result = score(votes, "tag-affinity", TAG_AFFINITY);
    let mut matched: Vec<String> = votes.iter().flat_map(|v| overlap(v, context)).collect();
    matched.sort();
    matched.dedup();
    result.matched = matched;
    result.tag_score = votes
        .iter()
        .map(|v| count(v) * overlap(v, context).len() as u64)
        .sum();
    result
}

/// What a pinned route selects on this provider, when it still can.
fn pinned_selection(
    candidate: &Candidate<'_>,
    base: &Selection,
    pinned: &Value,
) -> Option<Selection> {
    let variant = pinned["runtimeVariant"].as_str();
    let surface = match variant {
        Some(variant) => candidate.runtimes.get(variant)?,
        None => &candidate.surface,
    };
    let effort = pinned["effort"].as_str();
    let fast = pinned["fast"].as_bool();
    let wanted: Vec<&str> = match pinned["modelId"].as_str() {
        Some(model) => vec![model],
        None => std::iter::once(base.model.as_str())
            .chain(surface.models.iter().filter_map(|m| m["id"].as_str()))
            .collect(),
    };
    let model = wanted.into_iter().find(|id| {
        surface.model(id).is_some()
            && effort.is_none_or(|effort| surface.efforts(id).contains(&effort))
            && (fast != Some(true) || surface.fast(id))
    })?;
    let uses_base = variant.is_none() && model == base.model;
    Some(Selection {
        model: model.to_owned(),
        effort: effort
            .map(str::to_owned)
            .or_else(|| base.effort.clone().filter(|_| uses_base))
            .or_else(|| surface.default_effort(model).map(str::to_owned)),
        fast: fast.unwrap_or(uses_base && base.fast),
    })
}

/// The most specific pinned route whose tags the task has all of.
fn pinned_route<'a>(
    candidate: &Candidate<'_>,
    overrides: &'a [Value],
    context: &[String],
    base: &Selection,
) -> Option<(&'a Value, Vec<String>, Selection)> {
    if context.is_empty() {
        return None;
    }
    let mut routes: Vec<_> = overrides
        .iter()
        .filter(|route| route["agentKind"] == candidate.kind)
        .filter_map(|route| {
            let tags = normalize_crossagent_tags(route.get("tags"));
            (!tags.is_empty() && tags.iter().all(|tag| context.contains(tag)))
                .then_some((route, tags))
        })
        .collect();
    routes.sort_by_key(|(route, tags)| {
        Reverse((tags.len(), route["updatedAt"].as_u64().unwrap_or(0)))
    });
    routes.into_iter().find_map(|(route, tags)| {
        pinned_selection(candidate, base, route).map(|selection| (route, tags, selection))
    })
}

fn candidates<'a>(statuses: &'a [Value], settings: &'a Value) -> Vec<Candidate<'a>> {
    let disabled = settings["disabledAgents"].as_array();
    let profiles = super::detection::providers::parse_configured_agent_instances(settings);
    let mut result = Vec::new();
    for status in statuses {
        let Some(kind) = status["kind"].as_str() else {
            continue;
        };
        let driver = profiles
            .iter()
            .find(|instance| instance.kind == kind)
            .map_or(kind, |instance| instance.driver.as_str());
        let spec = super::detection_usage::find_detection_spec(driver);
        if (spec.is_none() && !(driver == "acp-generic" && kind != driver))
            || status["installed"] != true
            || disabled.is_some_and(|list| list.iter().any(|v| v.as_str() == Some(kind)))
        {
            continue;
        }
        let variants = status["runtimeVariants"].as_object();
        let usable: Vec<(&str, &Value)> = variants
            .into_iter()
            .flatten()
            .filter(|(_, v)| {
                v["presentationMode"] == "gui"
                    && v["installed"] == true
                    && v["authState"] == "authenticated"
            })
            .map(|(id, v)| (id.as_str(), v))
            .collect();
        let preferred = status["sessionRuntimeRouting"]["fallbackRuntime"].as_str();
        let chosen = usable
            .iter()
            .find(|(id, _)| Some(*id) == preferred)
            .or_else(|| usable.first());
        let (caps, execution) = if let Some((_, variant)) = chosen {
            (&variant["capabilities"], "structured")
        } else {
            // A version that only runs in a terminal has no session to open.
            let caps = &status["capabilities"];
            let chats = caps["presentationCapabilities"]["gui"].is_object()
                || caps["presentationModes"]
                    .as_array()
                    .is_none_or(|modes| modes.iter().any(|mode| mode == "gui"));
            if status["authState"] != "authenticated"
                || ((variants.is_some() || !chats)
                    && !spec.is_some_and(|spec| spec.delegates_one_shot))
            {
                continue;
            }
            if variants.is_some() {
                (&status["capabilities"], "one-shot")
            } else {
                (
                    status["capabilities"]
                        .get("presentationCapabilities")
                        .and_then(|v| v.get("gui"))
                        .unwrap_or(&status["capabilities"]),
                    "structured",
                )
            }
        };
        result.push(Candidate {
            kind,
            label: status["label"].as_str().unwrap_or(kind),
            execution,
            surface: Surface::new(caps, settings, kind, execution),
            default_runtime: chosen.map(|(id, _)| *id),
            runtimes: usable
                .into_iter()
                .map(|(id, v)| {
                    let surface = Surface::new(&v["capabilities"], settings, kind, "structured");
                    (id, surface)
                })
                .filter(|(_, surface)| !surface.models.is_empty())
                .collect(),
        });
    }
    result
}

/// The ranked selections for a task with `context` tags, every eligible
/// provider, and each ranked provider's runtimes and models.
pub(crate) fn snapshot(statuses: &[Value], settings: &Value, context: &[String]) -> Value {
    let list = |key: &str| {
        settings
            .get(key)
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
    };
    let paused = list("crossagentPausedProviders");
    let favorites = list("favoriteModels");
    let agent_usage = list("agentSelectionUsage");
    let cross_usage = list("crossagentSelectionUsage");
    let overrides = list("crossagentRoutingOverrides");
    let mut providers = Vec::new();
    let mut catalog = Map::new();
    let mut scored = Vec::new();
    for (provider_index, candidate) in candidates(statuses, settings).iter().enumerate() {
        let (kind, label, execution) = (candidate.kind, candidate.label, candidate.execution);
        providers.push(json!({"kind":kind,"label":label,"execution":execution}));
        let surface = &candidate.surface;
        if paused.iter().any(|v| v.as_str() == Some(kind)) || surface.models.is_empty() {
            continue;
        }
        let mut entry = json!({"label":label,"execution":execution,"models":surface.choices(),
            "runtimes": candidate.runtimes.iter().map(|(id, s)| ((*id).to_owned(), json!({"models": s.choices()}))).collect::<Map<_, _>>()});
        if let Some(runtime) = candidate.default_runtime {
            entry["defaultRuntime"] = json!(runtime);
        }
        catalog.insert(kind.to_owned(), entry);

        let valid_usage = |entry: &&Value| {
            let Some(id) = entry["modelId"].as_str() else {
                return false;
            };
            surface.model(id).is_some()
                && entry["effort"]
                    .as_str()
                    .is_none_or(|effort| surface.efforts(id).contains(&effort))
                && (entry["fast"] != true || surface.fast(id))
        };
        let mut agent: Vec<&Value> = agent_usage
            .iter()
            .filter(|v| v["agentKind"] == kind)
            .filter(valid_usage)
            .collect();
        let mut cross: Vec<&Value> = cross_usage
            .iter()
            .filter(|v| v["agentKind"] == kind)
            .collect();
        agent.sort_by(by_usage);
        cross.sort_by(by_usage);
        let similar = contextual(&cross, context);
        // Choices recorded for similar tasks come before ordinary history.
        let history = if similar.is_empty() { &cross } else { &similar };
        let favorite = |id: &str| {
            favorites
                .iter()
                .any(|v| v["agentKind"] == kind && v["modelId"] == id)
        };
        let favorite_ids: Vec<&str> = favorites
            .iter()
            .filter(|v| v["agentKind"] == kind)
            .filter_map(|v| v["modelId"].as_str())
            .filter(|id| surface.model(id).is_some())
            .collect();
        let favorite_usage: Vec<&Value> = agent
            .iter()
            .copied()
            .filter(|v| v["modelId"].as_str().is_some_and(favorite))
            .collect();
        let fallback = if !favorite_ids.is_empty() {
            favorite_usage
                .first()
                .and_then(|v| v["modelId"].as_str())
                .unwrap_or(favorite_ids[0])
        } else {
            agent
                .first()
                .and_then(|v| v["modelId"].as_str())
                .unwrap_or_else(|| surface.models[0]["id"].as_str().unwrap_or(""))
        };
        let preferred = history
            .iter()
            .find(|v| {
                explicit(v, "model")
                    && v["modelId"]
                        .as_str()
                        .is_some_and(|id| surface.model(id).is_some())
            })
            .and_then(|v| v["modelId"].as_str())
            .unwrap_or(fallback);
        let selection = |id: &str| {
            let votes: Vec<&Value> = history
                .iter()
                .copied()
                .filter(|v| v["modelId"] == id)
                .collect();
            let agent_vote = agent.iter().copied().find(|v| v["modelId"] == id);
            let efforts = surface.efforts(id);
            let effort = votes
                .iter()
                .find_map(|v| {
                    (explicit(v, "effort"))
                        .then(|| v["effort"].as_str())
                        .flatten()
                        .filter(|e| efforts.contains(e))
                })
                .or_else(|| agent_vote.and_then(|v| v["effort"].as_str()))
                .or_else(|| surface.default_effort(id));
            let fast_available = surface.fast(id);
            let fast = votes
                .iter()
                .find_map(|v| {
                    (explicit(v, "fast"))
                        .then(|| v["fast"].as_bool())
                        .flatten()
                        .filter(|fast| !*fast || fast_available)
                })
                .or_else(|| agent_vote.and_then(|v| v["fast"].as_bool()))
                .unwrap_or(false);
            Selection {
                model: id.to_owned(),
                effort: effort.map(str::to_owned),
                fast,
            }
        };

        let provider_votes: Vec<&Value> = cross
            .iter()
            .copied()
            .filter(|v| explicit(v, "provider"))
            .collect();
        let similar_votes = contextual(&provider_votes, context);
        let base = selection(preferred);
        let pinned = pinned_route(candidate, overrides, context, &base);
        let primary_score = if let Some((route, tags, _)) = &pinned {
            Score {
                bucket: MANUAL_OVERRIDE,
                source: "manual-override",
                recent: route["updatedAt"].as_u64().unwrap_or(0),
                matched: tags.clone(),
                ..Score::default()
            }
        } else if !similar_votes.is_empty() {
            affinity(&similar_votes, context)
        } else if !provider_votes.is_empty() {
            score(&provider_votes, "crossagent-usage", CROSSAGENT_USAGE)
        } else if !favorite_ids.is_empty() {
            score(&favorite_usage, "favorite", COMPOSER_USAGE)
        } else if !agent.is_empty() {
            score(&agent, "agent-usage", COMPOSER_USAGE)
        } else {
            score(&[], "built-in", BUILT_IN)
        };
        let primary_id = pinned
            .as_ref()
            .map_or(preferred, |(_, _, selection)| selection.model.as_str());
        let mut entries: Vec<(Score, Selection, bool, usize)> = Vec::new();
        for model in surface.models.iter().filter_map(|m| m["id"].as_str()) {
            if model == primary_id {
                continue;
            }
            let votes: Vec<&Value> = cross
                .iter()
                .copied()
                .filter(|v| v["modelId"] == model && explicit(v, "model"))
                .collect();
            let usage: Vec<&Value> = agent
                .iter()
                .copied()
                .filter(|v| v["modelId"] == model)
                .collect();
            let similar = contextual(&votes, context);
            let own = if !similar.is_empty() {
                affinity(&similar, context)
            } else if !votes.is_empty() {
                score(&votes, "crossagent-usage", CROSSAGENT_USAGE)
            } else if favorite(model) {
                score(&usage, "favorite", COMPOSER_USAGE)
            } else if !usage.is_empty() {
                score(&usage, "agent-usage", COMPOSER_USAGE)
            } else {
                score(&[], "built-in", BUILT_IN)
            };
            let position = entries.len() + 1;
            entries.push((own, selection(model), false, position));
        }
        let primary = pinned
            .as_ref()
            .map_or(base, |(_, _, selection)| selection.clone());
        entries.push((primary_score, primary, true, 0));

        for (own, selection, primary, position) in entries {
            let runtime = pinned
                .as_ref()
                .filter(|_| primary)
                .and_then(|(route, _, _)| route["runtimeVariant"].as_str());
            let model = runtime
                .and_then(|id| candidate.runtimes.get(id))
                .unwrap_or(surface)
                .model(&selection.model);
            let id = selection.model.as_str();
            let learned = cross
                .iter()
                .filter(|v| v["modelId"] == id)
                .flat_map(|v| {
                    normalize_crossagent_tags(v.get("tags"))
                        .into_iter()
                        .map(move |tag| (tag, count(v)))
                })
                .fold(BTreeMap::<String, u64>::new(), |mut tags, (tag, count)| {
                    *tags.entry(tag).or_default() += count;
                    tags
                });
            let mut tags: Vec<_> = learned.into_iter().collect();
            tags.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            let mut entry = json!({"provider":kind,"label":label,"execution":execution,
                "source":own.source,"usageCount":own.count,
                "model":{"id":id,"label":model.and_then(|m| m["label"].as_str()).unwrap_or(id)},
                "fast":selection.fast,
                "learnedTags":tags.into_iter().take(MAX_LEARNED_TAGS).map(|(tag,count)| json!({"tag":tag,"count":count})).collect::<Vec<_>>()});
            if let Some(effort) = &selection.effort {
                entry["reasoning"] = json!(effort);
            }
            if !context.is_empty() {
                entry["matchedTags"] = json!(own.matched);
            }
            if primary && let Some((route, _, _)) = &pinned {
                entry["override"] = (*route).clone();
            }
            scored.push((
                (
                    own.bucket,
                    Reverse(own.matched.len()),
                    Reverse(own.tag_score),
                    Reverse(own.count),
                    Reverse(own.recent),
                    position,
                    provider_index,
                ),
                primary,
                kind.to_owned(),
                entry,
            ));
        }
    }
    scored.sort_by_key(|s| s.0);
    // A provider's preferred selection always precedes its other models.
    let mut emitted = HashSet::new();
    let mut deferred: HashMap<String, Vec<Value>> = HashMap::new();
    let mut ranked = Vec::new();
    for (_, primary, kind, entry) in scored {
        if primary {
            emitted.insert(kind.clone());
            ranked.push(entry);
            if let Some(waiting) = deferred.remove(&kind) {
                ranked.extend(waiting);
            }
        } else if emitted.contains(&kind) {
            ranked.push(entry);
        } else {
            deferred.entry(kind).or_default().push(entry);
        }
    }
    for (index, entry) in ranked.iter_mut().enumerate() {
        entry["rank"] = json!(index + 1);
    }
    json!({"ranked":ranked,"providers":providers,"catalog":catalog})
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn statuses() -> Vec<Value> {
        let status = |kind: &str| {
            json!({"kind":kind,"installed":true,"authState":"authenticated",
                "capabilities":{"models":[{"id":"small","label":"Small"},{"id":"large","label":"Large"}],
                    "efforts":["low","high"],"defaultEffort":"low","fastModels":["large"]}})
        };
        vec![status("codex"), status("claude")]
    }

    fn tags(list: &[&str]) -> Vec<String> {
        list.iter().map(|tag| (*tag).to_owned()).collect()
    }

    fn top(settings: &Value, context: &[&str]) -> Value {
        snapshot(&statuses(), settings, &tags(context))["ranked"][0].clone()
    }

    #[test]
    fn a_pinned_route_wins_only_for_tasks_that_have_all_its_tags() {
        let settings = json!({"crossagentRoutingOverrides":[
            {"agentKind":"claude","modelId":"large","effort":"high","tags":["review","frontend"],"updatedAt":1},
            {"agentKind":"claude","modelId":"small","tags":["review"],"updatedAt":2}]});
        let pinned = top(&settings, &["frontend", "review", "docs"]);
        assert_eq!(pinned["provider"], "claude");
        assert_eq!(pinned["source"], "manual-override");
        assert_eq!(pinned["model"]["id"], "large");
        assert_eq!(pinned["reasoning"], "high");
        assert_eq!(pinned["matchedTags"], json!(["frontend", "review"]));
        assert_eq!(top(&settings, &["review"])["model"]["id"], "small");
        assert_eq!(top(&settings, &["docs"])["provider"], "codex");
        assert_eq!(top(&settings, &[])["provider"], "codex");
    }

    #[test]
    fn a_route_the_provider_cannot_serve_is_ignored() {
        let settings = json!({"crossagentRoutingOverrides":[
            {"agentKind":"claude","modelId":"small","fast":true,"tags":["review"],"updatedAt":1}]});
        assert_eq!(top(&settings, &["review"])["source"], "built-in");
    }

    /// Its chat runtime is missing, and a delegated run is a chat session.
    #[test]
    fn an_agent_without_a_ready_chat_runtime_is_not_offered_as_a_helper() {
        let offered = |kind: &str| {
            let mut status = statuses().remove(0);
            status["kind"] = json!(kind);
            status["runtimeVariants"] = json!({"chat":{"presentationMode":"gui",
                "installed":false,"authState":"unknown","capabilities":{}}});
            candidates(&[status], &Value::Null)
                .iter()
                .map(|candidate| candidate.execution)
                .collect::<Vec<_>>()
        };
        assert!(offered("antigravity").is_empty());
        assert!(offered("grok").is_empty());
    }

    #[test]
    fn a_terminal_only_install_is_not_offered_as_a_helper() {
        let offered = |modes: Value| {
            let mut status = statuses().remove(0);
            status["kind"] = json!("commandcode");
            status["capabilities"]["presentationModes"] = modes;
            candidates(&[status], &Value::Null).len()
        };
        assert_eq!(offered(json!(["terminal"])), 0);
        assert_eq!(offered(json!(["terminal", "gui"])), 1);
        let mut status = statuses().remove(0);
        status["capabilities"]["presentationModes"] = json!(["terminal"]);
        status["capabilities"]["presentationCapabilities"] = json!({"gui":{}});
        assert_eq!(candidates(&[status], &Value::Null).len(), 1);
    }

    /// The models `kind` offers on its default runtime.
    fn offered(statuses: &[Value], settings: &Value, kind: &str) -> Vec<String> {
        snapshot(statuses, settings, &[])["catalog"][kind]["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|model| model["value"].as_str().map(str::to_owned))
            .collect()
    }

    #[test]
    fn the_catalog_carries_context_lengths_and_vendors() {
        let mut statuses = statuses();
        statuses[0]["capabilities"]["modelContextSizes"] = json!({"small":["1m"]});
        statuses[0]["capabilities"]["subProviders"] = json!([{"id":"la","label":"Large Co"}]);
        statuses[0]["capabilities"]["modelSubProvider"] = json!({"small":"la"});
        let models = snapshot(&statuses, &json!({}), &[])["catalog"]["codex"]["models"].clone();
        assert_eq!(models[0]["contextSizes"], json!(["1m"]));
        assert_eq!(models[0]["subProvider"], "Large Co");
        assert!(models[1]["subProvider"].is_null());
    }

    #[test]
    fn a_chat_runtime_honors_the_hidden_list_of_its_chat_surface() {
        let settings = json!({"hiddenModels":{"codex-acp":["large"],"codex":["small"]}});
        assert_eq!(offered(&statuses(), &settings, "codex"), ["small"]);
        assert_eq!(
            offered(&statuses(), &settings, "claude"),
            ["small", "large"]
        );
        // Without a chat list the provider's own list applies.
        let settings = json!({"hiddenModels":{"codex":["small"]},
            "crossagentHiddenModels":{"claude":["large"]}});
        assert_eq!(offered(&statuses(), &settings, "codex"), ["large"]);
        assert_eq!(offered(&statuses(), &settings, "claude"), ["small"]);
    }

    #[test]
    fn a_provider_hides_its_own_defaults_until_the_user_saves_a_list() {
        let mut statuses = statuses();
        statuses[0]["capabilities"]["defaultHiddenModels"] = json!(["small"]);
        assert_eq!(offered(&statuses, &json!({}), "codex"), ["large"]);
        let settings = json!({"hiddenModels":{"codex":[]}});
        assert_eq!(offered(&statuses, &settings, "codex"), ["small", "large"]);
    }

    #[test]
    fn a_disabled_fast_mode_is_offered_with_its_reason_only() {
        let mut statuses = statuses();
        statuses[0]["capabilities"]["fastDisabledReason"] = json!("Fast is off for this account");
        let settings = json!({"crossagentSelectionUsage":[
            {"agentKind":"codex","modelId":"large","fast":true,"count":1,"lastUsedAt":1}]});
        let ranked = snapshot(&statuses, &settings, &[]);
        assert_eq!(ranked["ranked"][0]["fast"], false);
        let large = &ranked["catalog"]["codex"]["models"][1];
        assert_eq!(large["fast"], false);
        assert_eq!(large["fastDisabledReason"], "Fast is off for this account");
    }

    #[test]
    fn choices_made_for_similar_tasks_outrank_more_frequent_ones() {
        let settings = json!({"crossagentSelectionUsage":[
            {"agentKind":"codex","modelId":"small","fast":false,"count":9,"lastUsedAt":9},
            {"agentKind":"claude","modelId":"large","fast":true,"tags":["testing"],"count":1,"lastUsedAt":1}]});
        let similar = top(&settings, &["testing"]);
        assert_eq!(similar["provider"], "claude");
        assert_eq!(similar["source"], "tag-affinity");
        assert_eq!(similar["model"]["id"], "large");
        assert_eq!(similar["fast"], true);
        assert_eq!(top(&settings, &[])["provider"], "codex");
    }
}
