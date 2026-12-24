//! GitHub Copilot's ACP quirks.

/// Copilot grants every tool only through a launch flag. It takes the Trusted
/// pick itself: no other policy, however permissive its name, adds the flag.
pub(super) fn launch_flags(policy: Option<&str>) -> &'static [&'static str] {
    if policy == Some("never") {
        &["--yolo"]
    } else {
        &[]
    }
}
