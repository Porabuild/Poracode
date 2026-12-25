//! What `initialize` tells the lead: how to delegate, its crew, and the
//! user's routing guide, within a fixed size.

use super::crossagent_crew::Crew;

/// Some clients repeat these instructions in every tool description.
const MAX_UNITS: usize = 4096;
const TRUNCATED: &str = "[Routing guide truncated.]";
const AUTHORIZATION: &str =
    "Delegate only after the user's explicit request in this thread; authorization persists.";
const IN_CHAT_ONLY: &str = "By default, keep subagents in this chat via spawn_agent/run_workflow; use poracode.create_thread only if asked for separate threads. If an agent or model is unavailable, ask before substituting or opening threads.";
const CORE_SKILL: &str = "Before first delegation, load the subagent-delegation skill by name once using its known path or ID.";
const TOOL_SETUP: &str = "Resolve crossagents-qualified tool names and only needed schemas together. Reuse loaded instructions and batch independent setup. Known selections can spawn directly; use get_agent for missing model details and list_agents only when the provider is unknown.";
const CREW_POINTER: &str = "If this thread has a crew, crew_instructions returns the current roster and delegation rules; call it before delegating.";

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Never split a line, or failing that a word.
fn cut(guide: &str, budget: usize) -> &str {
    let mut used = 0;
    let end = guide
        .char_indices()
        .find(|(_, c)| {
            used += c.len_utf16();
            used > budget
        })
        .map_or(guide.len(), |(index, _)| index);
    let head = &guide[..end];
    let boundary = head
        .rfind(['\n', '\r'])
        .or_else(|| head.rfind([' ', '\t']))
        .unwrap_or(0);
    head[..boundary].trim_end()
}

pub(crate) fn instructions(
    crew: Option<&Crew>,
    crew_tool: bool,
    routing_guide: Option<&str>,
) -> String {
    let mut base = vec![AUTHORIZATION, IN_CHAT_ONLY];
    if crew.is_none() {
        base.push(CORE_SKILL);
    }
    base.push(TOOL_SETUP);
    if crew.is_none() && crew_tool {
        base.push(CREW_POINTER);
    }
    let base = base.join(" ");
    let with_crew = |budget: usize| match crew.map(|crew| crew.brief(budget)) {
        Some(brief) if !brief.is_empty() => format!("{base}\n\n{brief}"),
        _ => base.clone(),
    };
    let mut text = with_crew(MAX_UNITS.saturating_sub(units(&base) + 2));
    let Some(guide) = routing_guide.map(str::trim).filter(|g| !g.is_empty()) else {
        return text;
    };
    let mut available = MAX_UNITS.saturating_sub(units(&text) + 2);
    if units(guide) <= available {
        return format!("{text}\n\n{guide}");
    }
    if available < units(TRUNCATED) && crew.is_some() {
        // The crew filled the budget: keep room for the notice at least.
        text = with_crew(MAX_UNITS.saturating_sub(units(&base) + units(TRUNCATED) + 4));
        available = MAX_UNITS.saturating_sub(units(&text) + 2);
    }
    let prefix = cut(guide, available.saturating_sub(units(TRUNCATED) + 1));
    if prefix.is_empty() {
        format!("{text}\n\n{TRUNCATED}")
    } else {
        format!("{text}\n\n{prefix}\n{TRUNCATED}")
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_guide_follows_the_rules_and_is_cut_at_a_line() {
        let short = instructions(None, true, Some("  Prefer cheap models.  "));
        assert!(short.starts_with(AUTHORIZATION));
        assert!(short.contains(IN_CHAT_ONLY));
        assert!(short.contains("subagent-delegation skill"));
        assert!(short.contains(CREW_POINTER));
        assert!(short.ends_with("\n\nPrefer cheap models."));
        assert!(!instructions(None, false, None).contains("crew_instructions"));

        let guide = "one line of guidance\n".repeat(400);
        let long = instructions(None, true, Some(&guide));
        assert!(units(&long) <= MAX_UNITS);
        assert!(long.ends_with(&format!("one line of guidance\n{TRUNCATED}")));
    }

    #[test]
    fn a_crew_thread_gets_its_brief_and_no_skill_pointer() {
        let crew = Crew::parse(&json!({"crew":{"version":1,"policy":"crew-first","roles":[
            {"id":"scout","label":"Scout","selection":{"agentKind":"a","model":"m"}}]}}))
        .expect("crew");
        let text = instructions(Some(&crew), true, Some(&"word ".repeat(2000)));
        assert!(text.contains(IN_CHAT_ONLY));
        assert!(text.contains("- scout (Scout; may edit; up to 1 at once)."));
        assert!(!text.contains("subagent-delegation skill"));
        assert!(!text.contains(CREW_POINTER));
        assert!(text.ends_with(TRUNCATED));
        assert!(units(&text) <= MAX_UNITS);
    }
}
