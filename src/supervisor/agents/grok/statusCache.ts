// Pre-unification rows advertise partial or retired runtimes.
// v89 declares the SDK runtime's Auto-review as its Auto posture.
export const grokStatusCachePolicy = {
  kind: "grok",
  minimumVersion: 89,
  retiredKinds: ["cursor", "acp-generic:cursor"],
} as const;
