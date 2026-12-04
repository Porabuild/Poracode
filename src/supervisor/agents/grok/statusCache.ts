// Pre-unification rows advertise partial or retired runtimes.
export const grokStatusCachePolicy = {
  kind: "grok",
  minimumVersion: 88,
  retiredKinds: ["cursor", "acp-generic:cursor"],
} as const;
