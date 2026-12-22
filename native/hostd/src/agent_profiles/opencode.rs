use super::{ProfileDriver, config::*};
use serde_json::{Map, Value};

pub(super) const DRIVER: ProfileDriver = ProfileDriver {
    validate_config: Some(validate),
    ..ProfileDriver::named("opencode")
};

/// `opencodeProfileInstanceConfigSchema`.
fn validate(config: &Map<String, Value>) -> Result<(), String> {
    let connection = match config.get("connection") {
        None => "agent",
        Some(value) => one_of(value, "connection", &["agent", "local"])?,
    };
    route_fields(config)?;
    if connection == "local" {
        for field in ["endpoint", "model"] {
            if !config.contains_key(field) {
                return Err(invalid(field));
            }
        }
        context_pair(config)?;
    }
    Ok(())
}
