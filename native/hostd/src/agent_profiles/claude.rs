use super::{ProfileDriver, config::*};
use serde_json::{Map, Value};

pub(super) const DRIVER: ProfileDriver = ProfileDriver {
    validate_config: Some(validate),
    ..ProfileDriver::named("claude")
};

/// `claudeProfileInstanceConfigSchema`.
fn validate(config: &Map<String, Value>) -> Result<(), String> {
    required_string(config, "configDir", usize::MAX)?;
    if let Some(models) = config.get("models") {
        let models = array(models, "models", 50)?;
        for model in models {
            let model = object(model, "models")?;
            required_string(model, "id", 200)?;
            optional_string(model, "label", 120)?;
        }
    }
    if let Some(efforts) = config.get("efforts") {
        strings(efforts, "efforts", 20, 40)?;
    }
    optional_string(config, "defaultEffort", 40)?;
    if let Some(efforts) = config.get("modelEfforts") {
        for (model, values) in object(efforts, "modelEfforts")? {
            if model.is_empty() || model.len() > 200 {
                return Err(invalid("modelEfforts"));
            }
            strings(values, "modelEfforts", 20, 40)?;
        }
    }
    local_route(config)
}
