// v82 normalizes spaced GPT model labels to match raw-ID labels.
// v89 declares the auto-review preset as the Auto posture (`autoApproval`).
// v90 moves the default permission posture from Auto-review to Trusted
// (`never` + `danger-full-access`, without eager `defaultApprovalsReviewer`).
// Profiles derive the same labels and must refresh with their base provider.
export const codexStatusCachePolicy = { kind: "codex", minimumVersion: 90 };
