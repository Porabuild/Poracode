/** A named profile can only use its own configured SDK credential. */
export type GrokSdkCredentials = { kind: "base" } | { kind: "profile"; apiKey?: string };
