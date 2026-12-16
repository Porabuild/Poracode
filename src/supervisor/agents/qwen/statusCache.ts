// v89 declares the provider's Auto permission posture (`autoApproval`); an
// older row would hide Auto and move an Auto default to Trusted.
// v91 moves `defaultApprovalPolicy` from `auto` to `never` (Trusted).
export const qwenStatusCachePolicy = { kind: "qwen", minimumVersion: 91 };
