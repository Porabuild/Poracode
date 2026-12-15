// v68 adds read-only one-shot workspaces; v70 changes the default context window;
// v71 moves ultracode from an effort tier to the `workflowModels` toggle.
// v83 gives an external `[1m]` picker model a selectable working window.
// v89 declares the `auto` permission mode as the Auto posture (`autoApproval`).
// v90 corrects `bypassPermissions.approvalPolicy` to `bypassPermissions` while keeping `defaultApprovalPolicy` on `auto`.
// Includes configured profiles, whose capabilities derive from the same adapter.
export const claudeStatusCachePolicy = { kind: "claude", minimumVersion: 90 };
