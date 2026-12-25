//! A second structured runtime a provider runs on another provider's sidecar
//! SDK, chosen per session.

use poracode_supervisor::dispatcher::{ProviderClass, RuntimeLane, RuntimeLaunchPlan};

struct SdkRuntime {
    provider: &'static str,
    /// Thread config `runtimeVariant` that selects it for a new session.
    variant: &'static str,
    /// How its saved session ids start.
    session_prefix: &'static str,
    /// Provider id the sidecar loads the SDK under.
    sidecar_provider: &'static str,
}

const SDK_RUNTIMES: [SdkRuntime; 1] = [SdkRuntime {
    provider: "grok",
    variant: "sdk",
    session_prefix: "sdk:",
    sidecar_provider: "cursor",
}];

/// The id the sidecar knows the SDK of `provider_id` (a base id) by.
pub(crate) fn sidecar_provider_id(provider_id: &str) -> &str {
    SDK_RUNTIMES
        .iter()
        .find(|runtime| runtime.provider == provider_id)
        .map_or(provider_id, |runtime| runtime.sidecar_provider)
}

/// The launch plan of one structured session. A saved session stays on the
/// runtime that made it; only a new one follows `runtime_variant`.
pub(crate) fn structured_session_plan(
    mut plan: RuntimeLaunchPlan,
    runtime_variant: Option<&str>,
    session_id: Option<&str>,
) -> RuntimeLaunchPlan {
    let sdk = SDK_RUNTIMES.iter().any(|runtime| {
        runtime.provider == plan.provider_id
            && session_id.map_or(runtime_variant == Some(runtime.variant), |id| {
                id.starts_with(runtime.session_prefix)
            })
    });
    if sdk {
        plan.class = ProviderClass::Class3NodeSidecar;
        plan.lane = RuntimeLane::NodeSidecar;
    }
    plan
}
