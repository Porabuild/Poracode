// v90 defaults advertised approval policies to Trusted when available, so
// previously cached generic ACP rows without `defaultApprovalPolicy` re-probe.
export const acpGenericStatusCachePolicy = { kind: "acp-generic", minimumVersion: 90 };
