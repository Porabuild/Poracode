// v89 declares the provider's Auto permission posture (`autoApproval`); an
// older row would hide Auto and move an Auto default to Trusted.
// v90 moves `defaultApprovalPolicy` from `auto` to `bypassPermissions` (Trusted).
export const fxStatusCachePolicy = { kind: "fx", minimumVersion: 90 };
