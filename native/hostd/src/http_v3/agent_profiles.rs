//! Remote profile management: redacted reads and the shared write path.

use serde_json::{Map, Value, json};

use super::{V3DispatchContext, V3Request, V3Response};
use crate::agent_profiles::commands::{self, ProfileCommand, Secrets};

fn saved_settings(ctx: &V3DispatchContext<'_>) -> Result<Map<String, Value>, V3Response> {
    let db = ctx.require_db()?;
    crate::settings_authority::read_compat_shared_object(ctx.settings, Some(db))
        .map_err(|_| V3Response::error(500, "database_error", "The host database read failed."))
        .map(|(settings, _)| settings.as_object().cloned().unwrap_or_default())
}

pub(super) fn read(ctx: &V3DispatchContext<'_>) -> V3Response {
    match saved_settings(ctx) {
        Ok(settings) => V3Response::json(
            200,
            json!({ "profiles": commands::redacted_profiles(&settings) }),
        ),
        Err(response) => response,
    }
}

pub(super) fn command(req: &V3Request<'_>, ctx: &V3DispatchContext<'_>) -> V3Response {
    let body = match req.json_body() {
        Ok(body) => body,
        Err(response) => return response,
    };
    // The error would quote the body, which can carry a secret.
    let Ok(command) = serde_json::from_value::<ProfileCommand>(body) else {
        return V3Response::error(400, "invalid_request", "Invalid agent profile command.");
    };
    let (Some(authority), Some(base_dir)) = (ctx.settings, ctx.base_dir) else {
        return V3Response::error(500, "settings_io_error", "The host cannot save settings.");
    };
    let keyring = crate::secret_keyring::SecretKeyring::for_root(base_dir);
    let secrets = Secrets {
        accepts_sealed: false,
        seal: &|value| keyring.seal(value),
    };
    let instance = match commands::run(authority, ctx.events, &command, &secrets) {
        Ok(instance) => instance,
        Err(error) => return V3Response::error(error.status, error.code, &error.message),
    };
    let mut reply = match saved_settings(ctx) {
        Ok(settings) => json!({ "profiles": commands::redacted_profiles(&settings) }),
        Err(response) => return response,
    };
    if let Some(instance) = instance {
        reply["instance"] = commands::redacted(&instance);
    }
    V3Response::json(200, reply)
}
