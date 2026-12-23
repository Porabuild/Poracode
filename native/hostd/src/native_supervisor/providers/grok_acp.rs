//! Grok's ACP shape.

/// Grok has no fast switch: the fast tier is a sibling model.
const FAST_SUFFIX: &str = "-build-fast";

/// The model id that runs `model` with the fast toggle in this position.
pub(super) fn fast_model(model: &str, fast: Option<bool>) -> String {
    let standard = model.strip_suffix(FAST_SUFFIX).unwrap_or(model);
    match fast {
        Some(true) => format!("{standard}{FAST_SUFFIX}"),
        Some(false) => standard.to_owned(),
        None => model.to_owned(),
    }
}
