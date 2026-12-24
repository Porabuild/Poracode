//! The context window sizes a user keeps for a provider, saved as a JSON list
//! in `agentSettings.<kind>.contextWindows`, like `contextWindowOptions.ts`.

use std::collections::BTreeMap;

use serde_json::Value;

/// The agent setting that holds the list.
pub(crate) const SETTING_KEY: &str = "contextWindows";

/// A token count with an optional k or m suffix, from 1k to 10m.
pub(crate) fn parse_tokens(raw: &str) -> Option<u32> {
    let input = raw.trim().replace(',', "");
    let (number, scale) = match input.as_bytes().last() {
        Some(b'k' | b'K') => (input[..input.len() - 1].trim_end(), 1_000.0),
        Some(b'm' | b'M') => (input[..input.len() - 1].trim_end(), 1_000_000.0),
        _ => (input.as_str(), 1.0),
    };
    if number.starts_with('.')
        || number.ends_with('.')
        || !number.bytes().all(|c| c.is_ascii_digit() || c == b'.')
    {
        return None;
    }
    let tokens = (number.parse::<f64>().ok()? * scale).round();
    (1_000.0..=10_000_000.0)
        .contains(&tokens)
        .then_some(tokens as u32)
}

/// The id the picker and a thread's `contextSize` carry for this many tokens.
pub(crate) fn id_for(tokens: u32) -> String {
    if tokens >= 1_000_000 && tokens.is_multiple_of(10_000) {
        // At most two decimals, without trailing zeros.
        format!("{}m", f64::from(tokens / 10_000) / 100.0)
    } else if tokens.is_multiple_of(1_000) {
        format!("{}k", tokens / 1_000)
    } else {
        tokens.to_string()
    }
}

pub(crate) fn label_for(id: &str) -> String {
    id.strip_suffix('m')
        .map_or_else(|| id.to_owned(), |millions| format!("{millions}M"))
}

/// The saved windows as tokens and id, narrowest first. `None` when nothing
/// usable is saved, which leaves the provider's own list.
pub(crate) fn saved(
    agent_settings: &Value,
    accepts: impl Fn(u32) -> bool,
) -> Option<Vec<(u32, String)>> {
    let stored = agent_settings[SETTING_KEY].as_str()?;
    let entries: Vec<Value> = serde_json::from_str(stored).ok()?;
    let windows: BTreeMap<u32, String> = entries
        .iter()
        .filter_map(|entry| match entry {
            Value::String(raw) => parse_tokens(raw),
            Value::Number(number) => parse_tokens(&number.to_string()),
            _ => None,
        })
        .filter(|tokens| accepts(*tokens))
        .map(|tokens| (tokens, id_for(tokens)))
        .collect();
    (!windows.is_empty()).then(|| windows.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn saved_windows_are_parsed_ordered_and_named() {
        let settings =
            json!({ SETTING_KEY: r#"["1.5M", "300k", 250000, "300,000", "nope", true]"# });
        assert_eq!(
            saved(&settings, |_| true),
            Some(vec![
                (250_000, "250k".to_owned()),
                (300_000, "300k".to_owned()),
                (1_500_000, "1.5m".to_owned()),
            ])
        );
        assert_eq!(label_for("1.5m"), "1.5M");
        assert_eq!(id_for(1_000_000), "1m");
        assert_eq!(id_for(1_234_567), "1234567");
    }

    #[test]
    fn a_missing_or_unusable_list_keeps_the_providers_own() {
        for stored in [
            json!(null),
            json!(""),
            json!("{}"),
            json!("[]"),
            json!(r#"["5"]"#),
        ] {
            assert_eq!(saved(&json!({ SETTING_KEY: stored }), |_| true), None);
        }
        assert_eq!(
            saved(&json!({ SETTING_KEY: r#"["2m"]"# }), |t| t <= 1_000_000),
            None
        );
    }
}
