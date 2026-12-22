use super::{ProfileDriver, config::*};
use serde_json::{Map, Value};

pub(super) const DRIVER: ProfileDriver = ProfileDriver {
    validate_config: Some(validate),
    ..ProfileDriver::named("gemini")
};

/// `geminiProfileInstanceConfigSchema`.
fn validate(config: &Map<String, Value>) -> Result<(), String> {
    required_string(config, "homeDir", usize::MAX)
}
