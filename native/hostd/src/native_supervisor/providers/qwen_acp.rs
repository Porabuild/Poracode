//! Qwen Code's ACP launch.

use super::acp_profiles::VersionedArgs;

/// From 0.22 Qwen asks an unanswered question again after a resume. 1.0 dropped
/// the flag and refuses to start with it.
pub(super) const RESTORE_QUESTION: VersionedArgs = VersionedArgs {
    since: (0, 22, 0),
    before: (1, 0, 0),
    args: &["--restore-ask-user-question"],
};
