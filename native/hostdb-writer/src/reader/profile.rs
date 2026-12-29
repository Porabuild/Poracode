//! One bounded pair of rollups per profile connection. Maintain insertion
//! order for equal counts and deterministic floating-point accumulation.
use super::{
    CORE_USAGE_EVENT_KINDS_SQL, CoreBucket, CoreEventRow, HistoricalBucket, apply_core_event_row,
    base_agent_kind, cost_details_with_dated_estimate, fold_bucket_sample, local_day_index,
    model_key, parse_usage_cost_record, required_int,
};
use crate::writer::{OpResult, failed, sql_failed};
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Rollups {
    core: Option<(Stamp, Core)>,
    tokens: Option<(Stamp, Tokens)>,
}

#[derive(Clone, Copy)]
struct Stamp {
    first: i64,
    last: i64,
    external: i64,
    offset: i64,
    today: Option<i64>,
}

impl Stamp {
    fn continues(self, prior: Self) -> bool {
        self.first == prior.first
            && self.last >= prior.last
            && self.external == prior.external
            && self.offset == prior.offset
            && self.today == prior.today
    }
}

fn refresh<T: Default>(
    slot: &mut Option<(Stamp, T)>,
    stamp: Stamp,
    read: impl FnOnce(&mut T, i64) -> OpResult<Value>,
) -> OpResult<Value> {
    // Take ownership before folding. An error drops all partial work.
    let (after, mut data) = slot
        .take()
        .filter(|(old, _)| stamp.continues(*old))
        .map_or_else(|| (0, T::default()), |(old, data)| (old.last, data));
    let result = read(&mut data, after)?;
    *slot = Some((stamp, data));
    Ok(result)
}

impl Rollups {
    /// Usage is append-only during an owner epoch. Rebuild on retention,
    /// external database changes, calendar boundaries and offset changes.
    pub fn read(&mut self, conn: &Connection, op: &str, params: &Value) -> OpResult<Value> {
        let offset = required_int(params, "offset")?;
        let today = match op {
            "read_profile_core_rollup" => None,
            "read_profile_token_rollup" => Some(required_int(params, "todayIndex")?),
            "read_profile_core_stats" => None,
            "read_profile_token_stats" => Some(required_int(params, "todayIndex")?),
            _ => return Err(failed("Unknown profile read")),
        };
        let tx = conn.unchecked_transaction().map_err(sql_failed)?;
        let (first,last)=tx.query_row("SELECT COALESCE((SELECT MIN(id) FROM usage_events),0),COALESCE((SELECT MAX(id) FROM usage_events),0)",[],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql_failed)?;
        let external = tx
            .pragma_query_value(None, "data_version", |r| r.get(0))
            .map_err(sql_failed)?;
        let stamp = Stamp {
            first,
            last,
            external,
            offset,
            today,
        };
        let result = if let Some(day) = today {
            refresh(&mut self.tokens, stamp, |data, after| {
                if after < last {
                    data.fold(&tx, stamp, after, day)?;
                }
                if op == "read_profile_token_rollup" {
                    return Ok(data.snapshot(stamp, day));
                }
                project_token_stats(data, params)
            })?
        } else {
            refresh(&mut self.core, stamp, |data, after| {
                if after < last {
                    data.fold(&tx, stamp, after)?;
                }
                if op == "read_profile_core_rollup" {
                    return Ok(data.snapshot(stamp));
                }
                project_core_stats(data, params)
            })?
        };
        tx.commit().map_err(sql_failed)?;
        Ok(result)
    }
}

type Counts = IndexMap<String, i64>;
type Actions = IndexMap<String, ActionCounts>;

#[derive(Default)]
struct ActionCounts {
    count: i64,
    providers: Counts,
    models: Counts,
}

#[derive(Default)]
struct CoreTotals {
    threads: i64,
    prompts: i64,
    messages: i64,
    goals: i64,
    longest: i64,
    turn_ms: i64,
    fast: i64,
    effort_turns: i64,
    skills_used: i64,
    workflows: i64,
    subagents: i64,
    mcp_calls: i64,
    weekday_prompts: i64,
    weekend_prompts: i64,
    providers: Counts,
    accounts: Counts,
    models: Counts,
    modes: Counts,
    efforts: Counts,
    hours: IndexMap<i64, i64>,
    skills: Counts,
    mcps: Counts,
    actions: Actions,
    days: std::collections::BTreeSet<i64>,
}

fn add_counts(target: &mut Counts, entries: &[(String, i64)]) {
    for (key, count) in entries {
        *target.entry(key.clone()).or_default() += count;
    }
}

fn add_bucket(acc: &mut CoreTotals, bucket: &CoreBucket, day_index: i64) {
    let turns = bucket.total_turns;
    acc.threads += bucket.total_threads;
    acc.messages += bucket.messages_sent;
    acc.goals += bucket.goals_set;
    add_counts(&mut acc.modes, &bucket.mode_counts);
    if turns > 0 {
        acc.prompts += turns;
        acc.longest = acc.longest.max(bucket.longest_task_ms);
        acc.turn_ms += bucket.total_turn_ms;
        acc.days.insert(day_index);
        if (day_index + 4).rem_euclid(7) == 0 || (day_index + 4).rem_euclid(7) == 6 {
            acc.weekend_prompts += turns;
        } else {
            acc.weekday_prompts += turns;
        }
        if let Some(provider) = bucket.provider.as_deref() {
            let base = super::base_agent_kind(provider);
            *acc.providers.entry(base).or_default() += turns;
            *acc.accounts.entry(provider.to_owned()).or_default() += turns;
        }
        add_counts(&mut acc.models, &bucket.model_counts);
        acc.fast += bucket.fast_turns;
        acc.effort_turns += bucket.effort_turns;
        add_counts(&mut acc.efforts, &bucket.effort_counts);
        for &(hour, count) in &bucket.hour_counts {
            *acc.hours.entry(hour).or_default() += count;
        }
    }
    add_counts(&mut acc.skills, &bucket.skill_counts);
    acc.skills_used += bucket.total_skills_used;
    acc.workflows += bucket.workflow_runs;
    acc.subagents += bucket.subagent_runs;
    acc.mcp_calls += bucket.mcp_tool_calls;
    add_counts(&mut acc.mcps, &bucket.mcp_counts);
    for entry in &bucket.ai_actions {
        let action = acc.actions.entry(entry.action_type.clone()).or_default();
        action.count += entry.count;
        add_counts(&mut action.providers, &entry.providers);
        add_counts(&mut action.models, &entry.models);
    }
}

/// `todayIndex` comes from the request of a remote client. Days wrap instead of
/// trapping, and one reply never lists more days than this. Nobody has usage
/// from more than a century ago.
const MAX_SHOWN_DAYS: i64 = 40_000;

fn days_before(day: i64, count: i64) -> i64 {
    day.wrapping_sub(count)
}

/// The six ranges of `recent`, in reply order.
fn recent_ranges(today: i64) -> [(i64, i64); 6] {
    let day = |count| days_before(today, count);
    [
        (today, today),
        (day(1), day(1)),
        (day(6), today),
        (day(13), day(7)),
        (day(29), today),
        (day(59), day(30)),
    ]
}

/// `BTreeMap::range` panics when the start is behind the end, which is where a
/// wrapped window begins.
fn counts_between(
    daily: &BTreeMap<i64, i64>,
    start: i64,
    end: i64,
) -> impl Iterator<Item = i64> + '_ {
    daily
        .iter()
        .filter(move |(day, _)| (start..=end).contains(*day))
        .map(|(_, count)| *count)
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn title_case(value: &str) -> String {
    value
        .split(|ch: char| ch.is_whitespace() || matches!(ch, '_' | ':' | '-'))
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            chars
                .next()
                .map(|first| first.to_uppercase().collect::<String>() + chars.as_str())
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn provider_label(value: &str) -> String {
    match value {
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
        "commandcode" => "Command Code".into(),
        "copilot" => "Copilot".into(),
        "gemini" => "Gemini".into(),
        "grok" => "Grok Build".into(),
        "cursor" => "Grok Build SDK".into(),
        "opencode" => "OpenCode".into(),
        "antigravity" => "Antigravity".into(),
        "acp-generic" => "ACP Agent".into(),
        _ => title_case(value),
    }
}

fn account_label(value: &str) -> String {
    let (base, instance) = value.split_once(':').unwrap_or((value, ""));
    if instance.is_empty() {
        return provider_label(base);
    }
    format!(
        "{} - {}",
        provider_label(base),
        if instance == "z-ai" { "z.ai" } else { instance }
    )
}

fn model_label(value: &str) -> String {
    let Some((provider, model)) = value.split_once('\u{1f}') else {
        return value.to_owned();
    };
    if provider.is_empty() {
        model.to_owned()
    } else {
        format!("{} ({})", model, account_label(provider))
    }
}

fn rank(counts: &Counts, kind: &str, denominator: i64) -> Vec<Value> {
    let mut entries: Vec<_> = counts.iter().collect();
    entries.sort_by(|a, b| b.1.cmp(a.1));
    entries.into_iter().map(|(key, count)| {
        let label = match kind {
            "provider" => provider_label(key),
            "account" => account_label(key),
            "model" => model_label(key),
            "mode" => if key == "chat" { "Chat".into() } else { "CLI".into() },
            "effort" => title_case(key),
            "mcp" => if key == "codex_apps" { "Codex Apps".into() } else { title_case(key) },
            _ => key.clone(),
        };
        json!({"key":key,"label":label,"count":count,"percent":if denominator > 0 { round1(*count as f64 / denominator as f64 * 100.0) } else {0.0}})
    }).collect()
}

fn sparse_hours(hours: &IndexMap<i64, i64>) -> Vec<Value> {
    let mut values: Vec<_> = hours.iter().filter(|(_, count)| **count > 0).collect();
    values.sort_by_key(|(hour, _)| **hour);
    values
        .into_iter()
        .map(|(hour, count)| json!({"hour":hour,"count":count}))
        .collect()
}

fn top_skills(counts: &Counts, kind: &str) -> Vec<Value> {
    let mut values: Vec<_> = counts.iter().collect();
    values.sort_by(|a, b| b.1.cmp(a.1));
    values.into_iter().take(8).map(|(name, count)| json!({
        "name":name,
        "displayName":if kind == "mcp" { if name == "codex_apps" {"Codex Apps".into()} else {title_case(name)} } else {name.clone()},
        "kind":kind,
        "runCount":count
    })).collect()
}

fn top_key(counts: &Counts) -> Option<&str> {
    let mut best: Option<(&str, &i64)> = None;
    for (key, count) in counts {
        if best.is_none_or(|(_, prior)| count > prior) {
            best = Some((key.as_str(), count));
        }
    }
    best.map(|(key, _)| key)
}

fn action_values(actions: &Actions) -> Vec<Value> {
    let mut result = Vec::new();
    for (kind, label) in [
        ("commit", "AI commits"),
        ("pr", "AI pull requests"),
        ("conflict", "Conflicts resolved"),
    ] {
        let Some(action) = actions.get(kind) else {
            continue;
        };
        let mut entry = json!({"type":kind,"label":label,"count":action.count});
        if let Some(provider) = top_key(&action.providers) {
            entry["topProvider"] = json!(provider_label(&super::base_agent_kind(provider)));
        }
        if let Some(model) = top_key(&action.models) {
            entry["topModel"] = json!(model);
        }
        result.push(entry);
    }
    result
}

fn period_value(acc: &CoreTotals, start: i64, end: i64) -> Value {
    json!({
        "days":days_before(end, start).wrapping_add(1),"activeDays":acc.days.len(),"threads":acc.threads,"prompts":acc.prompts,
        "messages":acc.messages,"goals":acc.goals,"longestTaskMs":acc.longest,"totalTurnMs":acc.turn_ms,
        "fastTurns":acc.fast,"effortTurns":acc.effort_turns,"skillsUsed":acc.skills_used,
        "workflowRuns":acc.workflows,"subagentRuns":acc.subagents,"mcpToolCalls":acc.mcp_calls,
        "weekdayPrompts":acc.weekday_prompts,"weekendPrompts":acc.weekend_prompts,
        "providers":rank(&acc.providers,"provider",acc.prompts),"models":rank(&acc.models,"model",acc.prompts),
        "modes":rank(&acc.modes,"mode",acc.threads),"efforts":rank(&acc.efforts,"effort",acc.effort_turns),
        "hours":sparse_hours(&acc.hours),"skills":top_skills(&acc.skills,"skill"),
        "mcps":top_skills(&acc.mcps,"mcp"),"aiActions":action_values(&acc.actions)
    })
}

fn project_core_stats(rollup: &Core, params: &Value) -> OpResult<Value> {
    let today = required_int(params, "todayIndex")?;
    let window_days = params
        .get("windowDays")
        .and_then(Value::as_i64)
        .filter(|days| *days > 0)
        .map(|days| days.min(MAX_SHOWN_DAYS));
    let start = window_days.map(|days| days_before(today, days - 1));
    let provider = params
        .get("provider")
        .and_then(Value::as_str)
        .filter(|provider| !provider.is_empty());
    // Stable ties follow first observation in event ID order, including incremental reads.
    let mut daily = BTreeMap::<i64, i64>::new();
    let mut all = CoreTotals::default();
    let mut periods: Vec<((i64, i64), CoreTotals)> = recent_ranges(today)
        .into_iter()
        .map(|range| (range, CoreTotals::default()))
        .collect();
    for bucket in rollup.buckets.values() {
        if provider.is_some_and(|expected| bucket.provider.as_deref() != Some(expected)) {
            continue;
        }
        let day = bucket.day_index;
        if start.is_none_or(|start| day >= start && day <= today) {
            *daily.entry(day).or_default() += bucket.total_turns;
            add_bucket(&mut all, bucket, day);
        }
        if day >= days_before(today, 59) && day <= today {
            for ((from, to), acc) in &mut periods {
                if day >= *from && day <= *to {
                    add_bucket(acc, bucket, day);
                }
            }
        }
    }
    let mut available: Vec<_> = rollup
        .accounts
        .iter()
        .map(|(key, &(count, first))| (key, count, first))
        .collect();
    available.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)));
    let accounts: Vec<_> = available
        .iter()
        .map(|(provider, _, _)| json!({"key":provider,"label":account_label(provider)}))
        .collect();
    let mut heatmap = Vec::new();
    let heatmap_days = window_days.unwrap_or(364);
    let heat_start = days_before(today, heatmap_days - 1);
    let heat_max = counts_between(&daily, heat_start, today).max().unwrap_or(0);
    let active_days = counts_between(&daily, heat_start, today)
        .filter(|count| *count > 0)
        .count();
    for day in heat_start..=today {
        let count = daily.get(&day).copied().unwrap_or(0);
        let intensity = if count <= 0 || heat_max <= 0 {
            0
        } else if count as f64 / heat_max as f64 <= 0.25 {
            1
        } else if count as f64 / heat_max as f64 <= 0.5 {
            2
        } else if count as f64 / heat_max as f64 <= 0.75 {
            3
        } else {
            4
        };
        let date = crate::writer::format_iso8601(day.saturating_mul(86_400_000));
        heatmap
            .push(json!({"day":date.get(..10).unwrap_or(""),"count":count,"intensity":intensity}));
    }
    let mut best_hour: Option<(i64, i64)> = None;
    for (hour, count) in &all.hours {
        if *count > best_hour.map_or(0, |(_, best)| best) {
            best_hour = Some((*hour, *count));
        }
    }
    let top_provider = rank(&all.providers, "provider", all.prompts)
        .into_iter()
        .next();
    let top_model = rank(&all.models, "model", all.prompts).into_iter().next();
    let top_reasoning = rank(&all.efforts, "effort", all.effort_turns)
        .into_iter()
        .next();
    let mut insights = json!({
        "fastModePercent":if all.prompts > 0 {round1(all.fast as f64 / all.prompts as f64 * 100.0)} else {0.0},
        "skillsExplored":all.skills.len(),"totalSkillsUsed":all.skills_used,"workflowRuns":all.workflows,
        "subagentRuns":all.subagents,"mcpToolCalls":all.mcp_calls
    });
    for (key, value) in [
        ("topProvider", top_provider),
        ("topModel", top_model),
        ("topReasoning", top_reasoning),
    ] {
        if let Some(value) = value {
            insights[key] = value;
        }
    }
    if let Some((hour, count)) = best_hour {
        let label = if hour % 12 == 0 { 12 } else { hour % 12 };
        insights["mostActiveHour"] = json!({"hour":hour,"label":format!("{} {}",label,if hour<12 {"AM"} else {"PM"}),"count":count});
    }
    let current_streak = {
        let mut day = if all.days.contains(&today) {
            Some(today)
        } else if all.days.contains(&days_before(today, 1)) {
            Some(days_before(today, 1))
        } else {
            None
        };
        let mut count = 0;
        while let Some(value) = day {
            if all.days.contains(&value) {
                count += 1;
                day = Some(days_before(value, 1))
            } else {
                day = None
            }
        }
        count
    };
    let mut longest = 0;
    let mut run = 0;
    let mut prior = None;
    for day in &all.days {
        if prior.is_some_and(|p| *day == p + 1) {
            run += 1
        } else {
            run = 1
        }
        longest = longest.max(run);
        prior = Some(*day);
    }
    let mut recent: Vec<Value> = periods
        .iter()
        .map(|((from, to), acc)| period_value(acc, *from, *to))
        .collect();
    let recent = json!({"today":recent.remove(0),"yesterday":recent.remove(0),"last7d":recent.remove(0),"prev7d":recent.remove(0),"last30d":recent.remove(0),"prev30d":recent.remove(0),"windowHours":sparse_hours(&all.hours)});
    Ok(json!({
        "todayIndex":today,
        "totals":{"totalThreads":all.threads,"totalPrompts":all.prompts,"messagesSent":all.messages,"goalsSet":all.goals,"longestTaskMs":all.longest,"currentStreakDays":current_streak,"longestStreakDays":longest,"activeDays":active_days},
        "promptHeatmap":{"metric":"prompts","windowDays":heatmap_days,"cells":heatmap,"max":heat_max},
        "insights":insights,"providers":rank(&all.providers,"provider",all.prompts),"accounts":rank(&all.accounts,"account",all.prompts),
        "models":rank(&all.models,"model",all.prompts),"modes":rank(&all.modes,"mode",all.threads),
        "skills":top_skills(&all.skills,"skill"),"mcps":top_skills(&all.mcps,"mcp"),
        "aiActions":action_values(&all.actions),"availableAccounts":accounts,"recent":recent
    }))
}

fn project_token_stats(rollup: &Tokens, params: &Value) -> OpResult<Value> {
    let today = required_int(params, "todayIndex")?;
    let now = params
        .get("nowMs")
        .and_then(Value::as_i64)
        .unwrap_or(i64::MAX);
    let window_days = params
        .get("windowDays")
        .and_then(Value::as_i64)
        .filter(|n| *n == 7 || *n == 30);
    let start = window_days.map(|days| days_before(today, days - 1));
    let provider_filter = params.get("provider").and_then(Value::as_str);
    let recent_start = days_before(today, 59);

    let mut lifetime = 0_i64;
    let mut daily = BTreeMap::<i64, i64>::new();
    let mut providers = IndexMap::<String, i64>::new();
    let mut accounts = IndexMap::<String, i64>::new();
    let mut models = IndexMap::<String, i64>::new();
    let mut period: Vec<_> = recent_ranges(today)
        .into_iter()
        .map(|(start, end)| TokenPeriod::new(start, end))
        .collect();
    let mut costs = CostProjection::new(today, window_days.unwrap_or(30));
    let mut valid_until = i64::MAX;

    for bucket in rollup.buckets.values() {
        let bucket_provider = bucket.provider.as_deref();
        if provider_filter.is_some_and(|expected| bucket_provider != Some(expected)) {
            continue;
        }
        let day = bucket.day_index;
        if day < recent_start && start.is_some_and(|start| day < start) {
            continue;
        }
        let token_model = bucket.token_model_key.as_str();
        let cost_model = bucket.cost_model_key.as_str();
        let totals = &bucket.totals.to_value();
        if day >= recent_start && day <= today {
            for p in &mut period {
                p.add_bucket(day, bucket_provider, token_model, totals);
            }
        }
        if start.is_some_and(|start| day < start || day > today) {
            continue;
        }
        costs.add_bucket(day, bucket_provider, cost_model, totals, &bucket.pricing);
        let count = totals["tokens"].as_i64().unwrap_or(0);
        if count > 0 {
            lifetime += count;
            *daily.entry(day).or_default() += count;
            if let Some(account) = bucket_provider {
                *providers.entry(base_agent_kind(account)).or_default() += count;
                *accounts.entry(account.to_string()).or_default() += count;
            }
            if !token_model.is_empty() {
                *models.entry(token_model.to_string()).or_default() += count;
            }
        }
    }
    for sample in &rollup.recent {
        let sample_provider = sample.provider.as_deref();
        if provider_filter.is_some_and(|expected| sample_provider != Some(expected)) {
            continue;
        }
        let sample_ts = sample.ts;
        if sample_ts > now {
            valid_until = valid_until.min(sample_ts);
            continue;
        }
        let day = sample.day_index;
        let token_model = sample.token_model_key.as_str();
        let mut row = super::CostTotals::empty();
        super::add_cost_sample(&mut row, sample.value, sample.cost_details.as_ref());
        let totals = row.to_value();
        if day >= recent_start && day <= today {
            for p in &mut period {
                p.add_bucket(day, sample_provider, token_model, &totals);
            }
        }
        if start.is_some_and(|start| day < start || day > today) {
            continue;
        }
        let prices = sample
            .cost_details
            .as_ref()
            .and_then(|d| d.get("estimate"))
            .and_then(|e| e.get("pricing"))
            .map_or(&[][..], std::slice::from_ref);
        costs.add_bucket(
            day,
            sample_provider,
            &sample.cost_model_key,
            &totals,
            prices,
        );
        let count = sample.value;
        if count > 0 {
            lifetime += count;
            *daily.entry(day).or_default() += count;
            if let Some(account) = sample_provider {
                *providers.entry(base_agent_kind(account)).or_default() += count;
                *accounts.entry(account.to_string()).or_default() += count;
            }
            if !token_model.is_empty() {
                *models.entry(token_model.to_string()).or_default() += count;
            }
        }
    }

    let window = window_days.unwrap_or(364);
    let heat_start = days_before(today, window - 1);
    let max = counts_between(&daily, heat_start, today).max().unwrap_or(0);
    let mut cells = Vec::with_capacity(window as usize);
    for day in heat_start..=today {
        let count = daily.get(&day).copied().unwrap_or(0);
        let intensity = if count <= 0 || max <= 0 {
            0
        } else if count as f64 / max as f64 <= 0.25 {
            1
        } else if count as f64 / max as f64 <= 0.5 {
            2
        } else if count as f64 / max as f64 <= 0.75 {
            3
        } else {
            4
        };
        let iso = crate::writer::format_iso8601(day.saturating_mul(86_400_000));
        cells.push(json!({"day":iso.get(..10).unwrap_or(""),"count":count,"intensity":intensity}));
    }
    let peak = daily
        .iter()
        .fold((None, 0_i64), |(best_day, best), (day, count)| {
            if *count > best {
                (Some(*day), *count)
            } else {
                (best_day, best)
            }
        });
    let cost_map_estimated_usd = |map: &IndexMap<String, Value>, key: &str| {
        let totals = map.get(key)?;
        (totals["estimatedSamples"].as_i64().unwrap_or(0) > 0)
            .then(|| totals["estimatedUsd"].as_f64())
            .flatten()
    };
    let providers_json = token_ranks(&providers, lifetime, "provider", |key| {
        cost_map_estimated_usd(&costs.providers, key)
    });
    let accounts_json = token_ranks(&accounts, lifetime, "account", |key| {
        cost_map_estimated_usd(&costs.accounts, key)
    });
    let models_json = token_model_ranks(&models, lifetime);
    let mut unavailable: Vec<_> = rollup
        .activity
        .iter()
        .filter(|(account, first)| {
            rollup.first.is_some_and(|exact| **first >= exact) && !rollup.exact.contains(*account)
        })
        .map(|(account, _)| account)
        .collect();
    unavailable.sort();
    let recent = json!({"today":period[0].finish(),"yesterday":period[1].finish(),"last7d":period[2].finish(),
        "prev7d":period[3].finish(),"last30d":period[4].finish(),"prev30d":period[5].finish()});
    let mut output = json!({"todayIndex":today,"costs":costs.finish(),"recent":recent,"available":lifetime>0,
        "windowDays":window,"lifetimeTokens":lifetime,"peakDayTokens":peak.1,
        "providers":providers_json,"accounts":accounts_json,"models":models_json,
        "tokenHeatmap":{"metric":"tokens","windowDays":window,"cells":cells,"max":max},
        "unavailableProviders":unavailable});
    if valid_until != i64::MAX {
        output["validUntil"] = Value::from(valid_until);
    }
    if let Some(day) = peak.0 {
        output["peakDay"] = Value::String(day_date(day));
    }
    Ok(output)
}

#[derive(Default)]
struct TokenPeriod {
    start: i64,
    end: i64,
    tokens: i64,
    estimated: f64,
    observed: IndexMap<String, f64>,
    categories: [i64; 4],
    providers: IndexMap<String, i64>,
    provider_estimated_usd: IndexMap<String, f64>,
    models: IndexMap<String, i64>,
}
impl TokenPeriod {
    fn new(start: i64, end: i64) -> Self {
        Self {
            start,
            end,
            ..Self::default()
        }
    }
    fn add_bucket(&mut self, day: i64, provider: Option<&str>, model: &str, cost: &Value) {
        if day < self.start || day > self.end {
            return;
        }
        let value = cost["tokens"].as_i64().unwrap_or(0);
        if value > 0 {
            self.tokens += value;
            if let Some(provider) = provider {
                let base = base_agent_kind(provider);
                *self.providers.entry(base.clone()).or_default() += value;
                if cost["estimatedSamples"].as_i64().unwrap_or(0) > 0 {
                    *self.provider_estimated_usd.entry(base).or_default() +=
                        cost["estimatedUsd"].as_f64().unwrap_or(0.0);
                }
            }
            if !model.is_empty() {
                *self.models.entry(model.to_string()).or_default() += value;
            }
        }
        self.estimated += cost["estimatedUsd"].as_f64().unwrap_or(0.0);
        for (index, key) in ["input", "output", "cacheRead", "cacheWrite"]
            .into_iter()
            .enumerate()
        {
            self.categories[index] += cost["categories"][key].as_i64().unwrap_or(0);
        }
        for money in cost["observed"].as_array().into_iter().flatten() {
            if let (Some(currency), Some(amount)) =
                (money["currency"].as_str(), money["amount"].as_f64())
            {
                *self.observed.entry(currency.to_string()).or_default() += amount;
            }
        }
    }
    fn finish(&self) -> Value {
        let mut observed: Vec<_> = self.observed.iter().collect();
        observed.sort_by(|a, b| a.0.cmp(b.0));
        json!({"tokens":self.tokens,"estimatedUsd":self.estimated,
            "observed":observed.into_iter().map(|(currency,amount)|json!({"currency":currency,"amount":amount})).collect::<Vec<_>>(),
            "inputTokens":self.categories[0],"outputTokens":self.categories[1],"cacheReadTokens":self.categories[2],"cacheWriteTokens":self.categories[3],
            "providers":token_ranks(&self.providers,self.tokens,"provider",|key|self.provider_estimated_usd.get(key).copied()),"models":token_model_ranks(&self.models,self.tokens)})
    }
}

fn token_ranks(
    counts: &IndexMap<String, i64>,
    total: i64,
    kind: &str,
    estimated_usd: impl Fn(&str) -> Option<f64>,
) -> Vec<Value> {
    let mut rows: Vec<_> = counts.iter().collect();
    rows.sort_by(|a, b| b.1.cmp(a.1));
    rows.into_iter()
        .map(|(key, count)| {
            let (display, name) = if kind == "provider" {
                (base_agent_kind(key), provider_label(&base_agent_kind(key)))
            } else {
                (key.clone(), account_label(key))
            };
            let mut row = json!({
                "provider": display,
                "label": name,
                "tokens": count,
                "percent": if total > 0 { round1(*count as f64 / total as f64 * 100.0) } else { 0.0 }
            });
            if let Some(usd) = estimated_usd(&display) {
                row["estimatedCostUsd"] = Value::from(usd);
            }
            row
        })
        .collect()
}
fn token_model_ranks(counts: &IndexMap<String, i64>, total: i64) -> Vec<Value> {
    let mut rows: Vec<_> = counts.iter().collect();
    rows.sort_by(|a, b| b.1.cmp(a.1));
    rows.into_iter().map(|(key,count)|json!({"key":key,"label":model_label(key),"count":count,"percent":if total>0 {round1(*count as f64/total as f64*100.0)} else {0.0}})).collect()
}

struct CostProjection {
    totals: Value,
    days: IndexMap<String, Value>,
    providers: IndexMap<String, Value>,
    accounts: IndexMap<String, Value>,
    models: IndexMap<String, Value>,
    day_providers: IndexMap<String, (String, String, Value)>,
    day_models: IndexMap<String, (String, String, Value)>,
    pricing: IndexMap<String, Value>,
    first_day: i64,
    today: i64,
}
impl CostProjection {
    fn new(today: i64, window_days: i64) -> Self {
        Self {
            totals: super::CostTotals::empty().to_value(),
            days: IndexMap::new(),
            providers: IndexMap::new(),
            accounts: IndexMap::new(),
            models: IndexMap::new(),
            day_providers: IndexMap::new(),
            day_models: IndexMap::new(),
            pricing: IndexMap::new(),
            first_day: days_before(today, window_days - 1),
            today,
        }
    }
    fn add_bucket(
        &mut self,
        day: i64,
        provider: Option<&str>,
        model: &str,
        cost: &Value,
        pricing: &[Value],
    ) {
        self.first_day = self.first_day.min(day);
        let day_key = day_date(day);
        let base = provider.map(base_agent_kind).unwrap_or_default();
        let account = provider.unwrap_or("").to_string();
        merge_cost(&mut self.totals, cost);
        merge_cost(
            self.days
                .entry(day_key.clone())
                .or_insert_with(|| super::CostTotals::empty().to_value()),
            cost,
        );
        merge_cost(
            self.providers
                .entry(base.clone())
                .or_insert_with(|| super::CostTotals::empty().to_value()),
            cost,
        );
        merge_cost(
            self.accounts
                .entry(account)
                .or_insert_with(|| super::CostTotals::empty().to_value()),
            cost,
        );
        merge_cost(
            self.models
                .entry(model.to_string())
                .or_insert_with(|| super::CostTotals::empty().to_value()),
            cost,
        );
        if !base.is_empty() {
            let key = format!("{day_key}\0{base}");
            let item = self.day_providers.entry(key).or_insert_with(|| {
                (
                    day_key.clone(),
                    base.clone(),
                    super::CostTotals::empty().to_value(),
                )
            });
            merge_cost(&mut item.2, cost);
        }
        if !model.is_empty() {
            let key = format!("{day_key}\0{model}");
            let item = self.day_models.entry(key).or_insert_with(|| {
                (
                    day_key.clone(),
                    model.to_string(),
                    super::CostTotals::empty().to_value(),
                )
            });
            merge_cost(&mut item.2, cost);
        }
        for price in pricing {
            if let Some(id) = price["id"].as_str() {
                self.pricing.insert(id.to_string(), price.clone());
            }
        }
    }
    fn finish(self) -> Value {
        let mut days = Vec::new();
        let first = self
            .first_day
            .max(self.today.saturating_sub(MAX_SHOWN_DAYS - 1));
        for day in first..=self.today {
            let key = day_date(day);
            days.push(json!({"day":key,"totals":self.days.get(&key).cloned().unwrap_or_else(||super::CostTotals::empty().to_value())}));
        }
        let breakdown = |map: IndexMap<String, Value>, kind: &str| {
            let mut rows: Vec<_> = map.into_iter().collect();
            rows.sort_by(|a, b| {
                b.1["tokens"]
                    .as_i64()
                    .unwrap_or(0)
                    .cmp(&a.1["tokens"].as_i64().unwrap_or(0))
                    .then(a.0.cmp(&b.0))
            });
            rows.into_iter().map(|(key,totals)|json!({"key":key,"label":if key.is_empty(){String::new()}else if kind=="provider"{provider_label(&key)}else if kind=="account"{account_label(&key)}else{model_label(&key)},"totals":totals})).collect::<Vec<_>>()
        };
        let mut prices: Vec<_> = self.pricing.into_values().collect();
        prices.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        let mut dp: Vec<_> = self.day_providers.into_values().collect();
        dp.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        let mut dm: Vec<_> = self.day_models.into_values().collect();
        dm.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        json!({"totals":self.totals,"days":days,"providers":breakdown(self.providers,"provider"),"models":breakdown(self.models,"model"),"accounts":breakdown(self.accounts,"account"),"pricing":prices,
            "dayProviders":dp.into_iter().map(|(day,provider,totals)|json!({"day":day,"provider":provider,"totals":totals})).collect::<Vec<_>>(),
            "dayModels":dm.into_iter().map(|(day,model,totals)|json!({"day":day,"model":model,"totals":totals})).collect::<Vec<_>>()})
    }
}
fn merge_cost(target: &mut Value, source: &Value) {
    for key in [
        "tokens",
        "unpricedTokens",
        "categorizedTokens",
        "observedTokens",
        "estimatedTokens",
        "observedSamples",
        "estimatedSamples",
    ] {
        target[key] =
            Value::from(target[key].as_i64().unwrap_or(0) + source[key].as_i64().unwrap_or(0));
    }
    target["estimatedUsd"] = Value::from(
        target["estimatedUsd"].as_f64().unwrap_or(0.0)
            + source["estimatedUsd"].as_f64().unwrap_or(0.0),
    );
    for key in ["input", "output", "cacheRead", "cacheWrite"] {
        target["categories"][key] = Value::from(
            target["categories"][key].as_i64().unwrap_or(0)
                + source["categories"][key].as_i64().unwrap_or(0),
        );
    }
    if source.get("cacheSavingsUsd").is_some() {
        target["cacheSavingsUsd"] = Value::from(
            target["cacheSavingsUsd"].as_f64().unwrap_or(0.0)
                + source["cacheSavingsUsd"].as_f64().unwrap_or(0.0),
        );
    }
    if source.get("categoryCostUsd").is_some() {
        for key in ["input", "output", "cacheRead", "cacheWrite"] {
            target["categoryCostUsd"][key] = Value::from(
                target["categoryCostUsd"][key].as_f64().unwrap_or(0.0)
                    + source["categoryCostUsd"][key].as_f64().unwrap_or(0.0),
            );
        }
    }
    for money in source["observed"].as_array().into_iter().flatten() {
        let Some(currency) = money["currency"].as_str() else {
            continue;
        };
        let amount = money["amount"].as_f64().unwrap_or(0.0);
        let Some(list) = target.get_mut("observed").and_then(Value::as_array_mut) else {
            continue;
        };
        if let Some(prior) = list
            .iter_mut()
            .find(|v| v["currency"].as_str() == Some(currency))
        {
            prior["amount"] = Value::from(prior["amount"].as_f64().unwrap_or(0.0) + amount)
        } else {
            list.push(money.clone())
        }
    }
}
fn day_date(day: i64) -> String {
    let iso = crate::writer::format_iso8601(day.saturating_mul(86_400_000));
    iso.get(..10).unwrap_or("").to_string()
}

#[derive(Default)]
struct Core {
    accounts: BTreeMap<String, (i64, i64)>,
    buckets: IndexMap<(i64, Option<String>), CoreBucket>,
}
impl Core {
    fn fold(&mut self, conn: &Connection, stamp: Stamp, after: i64) -> OpResult<()> {
        let Stamp {
            offset,
            last: max_id,
            ..
        } = stamp;
        {
            let mut stmt = conn
            .prepare(
                "SELECT provider, COUNT(*) AS count, MIN(id) AS firstId FROM usage_events \
                 WHERE id > ? AND id <= ? AND provider IS NOT NULL AND provider != '' GROUP BY provider",
            )
            .map_err(sql_failed)?;
            let rows = stmt
                .query_map([after, max_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })
                .map_err(sql_failed)?;
            for row in rows {
                let (provider, count, first_id) = row.map_err(sql_failed)?;
                let entry = self.accounts.entry(provider).or_insert((0, first_id));
                entry.0 += count;
            }
        }

        {
            let sql = format!(
                "SELECT ts, kind, provider, model, mode, fast, effort, name, value \
             FROM usage_events WHERE kind IN ({CORE_USAGE_EVENT_KINDS_SQL}) AND id > ? AND id <= ? ORDER BY id"
            );
            let mut stmt = conn.prepare(&sql).map_err(sql_failed)?;
            let rows = stmt
                .query_map([after, max_id], |row| {
                    Ok(CoreEventRow {
                        ts: row.get(0)?,
                        kind: row.get(1)?,
                        provider: row.get(2)?,
                        model: row.get(3)?,
                        mode: row.get(4)?,
                        fast: row.get::<_, i64>(5)? == 1,
                        effort: row.get(6)?,
                        name: row.get(7)?,
                        value: row.get(8)?,
                    })
                })
                .map_err(sql_failed)?;
            for row in rows {
                let row = row.map_err(sql_failed)?;
                let day_index = local_day_index(row.ts, offset);
                let bucket = self
                    .buckets
                    .entry((day_index, row.provider.clone()))
                    .or_insert_with_key(|(day, agent)| CoreBucket::new(*day, agent.clone()));
                apply_core_event_row(bucket, &row, offset);
            }
        }
        Ok(())
    }
    fn snapshot(&self, stamp: Stamp) -> Value {
        let Stamp {
            offset,
            first: min_id,
            last: max_id,
            ..
        } = stamp;
        serde_json::json!({
            "offset": offset,
            "firstRowId": min_id,
            "lastRowId": max_id,
            "accountStats":self.accounts.iter().map(|(provider,(count,first))|json!([provider,{"count":count,"firstId":first}])).collect::<Vec<_>>(),
            "buckets": self.buckets.values().map(CoreBucket::to_value).collect::<Vec<_>>(),
        })
    }
}

pub(super) type TokenBuckets = IndexMap<(i64, Option<String>, String, String), HistoricalBucket>;
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RecentSample {
    ts: i64,
    day_index: i64,
    provider: Option<String>,
    token_model_key: String,
    cost_model_key: String,
    value: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cost_details: Option<Value>,
}

#[derive(Default)]
struct Tokens {
    first: Option<i64>,
    activity: IndexMap<String, i64>,
    exact: IndexSet<String>,
    buckets: TokenBuckets,
    recent: Vec<RecentSample>,
}
impl Tokens {
    fn fold(
        &mut self,
        conn: &Connection,
        stamp: Stamp,
        after: i64,
        today_index: i64,
    ) -> OpResult<()> {
        let Stamp {
            offset,
            last: max_id,
            ..
        } = stamp;
        let mut stmt = conn
        .prepare(
            "SELECT ts, kind, provider, model, value, cost_details FROM usage_events WHERE id > ? AND id <= ? ORDER BY id",
        )
        .map_err(sql_failed)?;
        let rows = stmt
            .query_map([after, max_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            })
            .map_err(sql_failed)?;
        for row in rows {
            let (ts, kind, provider, model, value, cost_details) = row.map_err(sql_failed)?;
            if let Some(provider) = provider.as_deref().filter(|text| !text.is_empty()) {
                let base = base_agent_kind(provider);
                if kind == "tokens_v2" {
                    self.exact.insert(base);
                    self.first = Some(self.first.map_or(ts, |first| ts.min(first)));
                } else if kind == "thread_started" || kind == "turn" {
                    self.activity
                        .entry(base)
                        .and_modify(|first| *first = ts.min(*first))
                        .or_insert(ts);
                }
            }
            if (kind != "tokens" && kind != "tokens_v2") || value < 0 {
                continue;
            }
            let stored_cost = parse_usage_cost_record(cost_details.as_deref());
            let cost_details = cost_details_with_dated_estimate(stored_cost, ts, model.as_deref());
            let has_observed = cost_details
                .as_ref()
                .and_then(|record| record.get("observed"))
                .is_some();
            if value == 0 && !has_observed {
                continue;
            }
            let day_index = local_day_index(ts, offset);
            let token_model_key = match model.as_deref().filter(|text| !text.is_empty()) {
                Some(model) => model_key(provider.as_deref(), model),
                None => String::new(),
            };
            let attributed_model = cost_details
                .as_ref()
                .and_then(|record| record.get("model"))
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .or(model.as_deref().filter(|text| !text.is_empty()));
            let cost_model_key = match attributed_model {
                Some(model) => model_key(provider.as_deref(), model),
                None => String::new(),
            };
            if day_index < today_index {
                fold_bucket_sample(
                    &mut self.buckets,
                    day_index,
                    provider.as_deref(),
                    &token_model_key,
                    &cost_model_key,
                    value,
                    cost_details.as_ref(),
                );
            } else {
                self.recent.push(RecentSample {
                    ts,
                    day_index,
                    provider,
                    token_model_key,
                    cost_model_key,
                    value,
                    cost_details,
                });
            }
        }
        Ok(())
    }
    fn snapshot(&self, stamp: Stamp, today_index: i64) -> Value {
        let Stamp {
            offset,
            first: min_id,
            last: max_id,
            ..
        } = stamp;
        let historical_buckets: Vec<Value> = self
            .buckets
            .values()
            .map(|bucket| {
                serde_json::json!({
                    "dayIndex": bucket.day_index,
                    "provider": bucket.provider.clone().map_or(Value::Null, Value::String),
                    "tokenModelKey": bucket.token_model_key,
                    "costModelKey": bucket.cost_model_key,
                    "totals": bucket.totals.to_value(),
                    "pricing": bucket.pricing,
                })
            })
            .collect();
        let mut result = json!({"offset":offset,"scanTodayIndex":today_index,"firstRowId":min_id,"lastRowId":max_id,
    "activityFirstTs":self.activity.iter().collect::<Vec<_>>(),"exactTokenProviders":self.exact.iter().collect::<Vec<_>>()});
        if let Some(first) = self.first {
            result["firstExactTs"] = Value::from(first);
        }
        result["historicalBuckets"] = Value::Array(historical_buckets);
        result["recentSamples"] = json!(self.recent);
        result
    }
}

#[test]
fn incremental_matches_fresh_across_appends_pruning_and_calendar_changes() -> Result<(), String> {
    let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
    conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
        .map_err(|e| e.to_string())?;
    crate::migrations::run_database_migrations(&conn, 0)?;
    let mut live = Rollups::default();
    for (n, day, offset) in [(1, 0, 0), (2, 0, 0), (3, 1, 0), (4, 1, 60), (5, 1, 60)] {
        conn.execute("INSERT INTO usage_events(ts,kind,provider,value) VALUES (0,'turn','test',?1),(0,'tokens','test',?1)",[n]).map_err(|e|e.to_string())?;
        if n == 5 {
            conn.execute("DELETE FROM usage_events WHERE id<=2", [])
                .map_err(|e| e.to_string())?;
        }
        for op in ["read_profile_token_rollup", "read_profile_core_rollup"] {
            let params = json!({"offset":offset,"todayIndex":day});
            let expected = Rollups::default()
                .read(&conn, op, &params)
                .map_err(|e| e.message)?;
            for _ in 0..2 {
                assert_eq!(
                    live.read(&conn, op, &params).map_err(|e| e.message)?,
                    expected
                );
            }
        }
    }
    Ok(())
}

#[test]
fn absurd_calendar_values_get_a_bounded_reply() -> Result<(), String> {
    let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
    conn.execute_batch(crate::base_schema::BASE_SCHEMA_DDL)
        .map_err(|e| e.to_string())?;
    crate::migrations::run_database_migrations(&conn, 0)?;
    conn.execute_batch(
        "INSERT INTO usage_events(ts,kind,provider,value) VALUES (1798200000000,'turn','test',5),(1798200000000,'tokens','test',5)",
    )
    .map_err(|e| e.to_string())?;
    for op in ["read_profile_core_stats", "read_profile_token_stats"] {
        for params in [
            json!({"offset":0,"todayIndex":i64::MIN}),
            json!({"offset":0,"todayIndex":i64::MIN + 40}),
            json!({"offset":0,"todayIndex":i64::MAX}),
            json!({"offset":0,"todayIndex":100_000_000}),
            json!({"offset":i64::MIN,"todayIndex":0}),
            json!({"offset":i64::MAX,"todayIndex":0}),
            json!({"offset":0,"todayIndex":0,"windowDays":i64::MAX}),
        ] {
            let stats = Rollups::default()
                .read(&conn, op, &params)
                .map_err(|e| e.message)?;
            for days in [&stats["costs"]["days"], &stats["promptHeatmap"]["cells"]] {
                assert!(
                    days.as_array().is_none_or(|days| days.len() <= 40_000),
                    "{op} {params}"
                );
            }
        }
    }
    Ok(())
}

#[test]
fn recent_token_periods_match_snapshot_and_preserve_costs() -> Result<(), String> {
    let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
    conn.execute_batch(r#"CREATE TABLE usage_events(id INTEGER PRIMARY KEY, ts INTEGER, kind TEXT, provider TEXT, model TEXT, value INTEGER, cost_details TEXT);
        INSERT INTO usage_events VALUES
        (1,1,'tokens_v2','test',NULL,7,'{"version":1,"observed":{"currency":"USD","amount":0.5},"tokens":{"input":3,"output":2,"cacheRead":1,"cacheWrite":1}}'),
        (2,2,'tokens',NULL,NULL,3,NULL);"#).map_err(|e| e.to_string())?;
    let params = json!({"todayIndex":0,"offset":0,"nowMs":1});
    let mut live = Rollups::default();
    let stats = live
        .read(&conn, "read_profile_token_stats", &params)
        .map_err(|e| e.message)?;
    for key in ["today", "last7d", "last30d"] {
        let period = &stats["recent"][key];
        assert_eq!(period["tokens"], 7);
        assert_eq!(period["inputTokens"], 3);
        assert_eq!(period["outputTokens"], 2);
        assert_eq!(period["cacheReadTokens"], 1);
        assert_eq!(period["cacheWriteTokens"], 1);
        assert_eq!(period["observed"], json!([{"currency":"USD","amount":0.5}]));
    }
    assert_eq!(stats["recent"]["yesterday"]["tokens"], 0);
    let snapshot = live
        .read(&conn, "read_profile_token_rollup", &params)
        .map_err(|e| e.message)?;
    assert_eq!(
        snapshot["recentSamples"][0]["costDetails"]["observed"]["amount"],
        0.5
    );
    assert_eq!(
        snapshot["recentSamples"][1],
        json!({"ts":2,"dayIndex":0,"provider":null,"tokenModelKey":"","costModelKey":"","value":3})
    );
    Ok(())
}

#[test]
fn token_ranks_include_estimated_cost_usd_for_providers_accounts_and_recent_periods()
-> Result<(), String> {
    let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
    conn.execute_batch(
        r#"CREATE TABLE usage_events(id INTEGER PRIMARY KEY, ts INTEGER, kind TEXT, provider TEXT, model TEXT, value INTEGER, cost_details TEXT);
        INSERT INTO usage_events VALUES
        (1, 1798200000000, 'tokens_v2', 'claude:work', 'claude-opus-5-6', 1600000,
         '{"version":1,"model":"claude-opus-5-6","tokens":{"input":1000000,"output":100000,"cacheRead":500000,"cacheWrite":0}}');"#,
    )
    .map_err(|e| e.to_string())?;
    let today = super::local_day_index(1_798_200_000_000, 0);
    let params = json!({"todayIndex": today, "offset": 0, "nowMs": 1_798_200_000_000_i64});
    let mut live = Rollups::default();
    let stats = live
        .read(&conn, "read_profile_token_stats", &params)
        .map_err(|e| e.message)?;
    let expected = (1_000_000.0 * 4.0 + 100_000.0 * 20.0 + 500_000.0 * 0.2) / 1_000_000.0;
    let prov_usd = stats["providers"][0]["estimatedCostUsd"]
        .as_f64()
        .ok_or("missing provider estimatedCostUsd")?;
    let acct_usd = stats["accounts"][0]["estimatedCostUsd"]
        .as_f64()
        .ok_or("missing account estimatedCostUsd")?;
    let recent_usd = stats["recent"]["today"]["providers"][0]["estimatedCostUsd"]
        .as_f64()
        .ok_or("missing recent provider estimatedCostUsd")?;
    assert!((prov_usd - expected).abs() < 1e-9);
    assert!((acct_usd - expected).abs() < 1e-9);
    assert!((recent_usd - expected).abs() < 1e-9);
    Ok(())
}

#[test]
fn filtered_projections_do_not_rescan_previous_usage_rows() -> Result<(), String> {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let db = Connection::open_in_memory().map_err(|e| e.to_string())?;
    let visits = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&visits);
    db.create_scalar_function(
        "count_visit",
        1,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8,
        move |ctx| {
            counter.fetch_add(1, Ordering::Relaxed);
            ctx.get::<i64>(0)
        },
    )
    .map_err(|e| e.to_string())?;
    db.execute_batch("CREATE TABLE source(id INTEGER PRIMARY KEY,ts INTEGER,value INTEGER);
       INSERT INTO source VALUES (1,1,7),(2,50,11);
       CREATE VIEW usage_events AS SELECT id,count_visit(ts) ts,'tokens_v2' kind,'test' provider,NULL model,value,NULL cost_details FROM source;").map_err(|e|e.to_string())?;
    let mut live = Rollups::default();
    for (now, window, expected) in [(10, 7, 7), (50, 7, 18), (50, 30, 18)] {
        let projection=live.read(&db,"read_profile_token_stats",&json!({"todayIndex":0,"offset":0,"windowDays":window,"provider":"test","nowMs":now})).map_err(|e|e.message)?;
        assert_eq!(projection["lifetimeTokens"], expected);
        assert_eq!(visits.load(Ordering::Relaxed), 2);
    }
    db.execute("INSERT INTO source VALUES (3,60,1)", [])
        .map_err(|e| e.to_string())?;
    let projection = live
        .read(
            &db,
            "read_profile_token_stats",
            &json!({"todayIndex":0,"offset":0,"nowMs":60}),
        )
        .map_err(|e| e.message)?;
    assert_eq!(projection["lifetimeTokens"], 19);
    assert_eq!(visits.load(Ordering::Relaxed), 3);
    Ok(())
}
