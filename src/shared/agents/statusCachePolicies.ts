import { LEGACY_ANTIGRAVITY_ACP_KIND } from "./antigravity";

export const acpGenericStatusCachePolicy = { kind: "acp-generic", minimumVersion: 93 };

export const antigravityStatusCachePolicy = {
  kind: "antigravity",
  minimumVersion: 100,
  retiredKinds: [LEGACY_ANTIGRAVITY_ACP_KIND],
} as const;

export const claudeStatusCachePolicy = { kind: "claude", minimumVersion: 98 };

export const codexStatusCachePolicy = { kind: "codex", minimumVersion: 94 };

export const commandCodeStatusCachePolicy = { kind: "commandcode", minimumVersion: 94 };

export const copilotStatusCachePolicy = { kind: "copilot", minimumVersion: 95 };

export const deepSeekStatusCachePolicy = { kind: "deepseek", minimumVersion: 93 };

export const devinStatusCachePolicy = { kind: "devin", minimumVersion: 96 };

export const factoryStatusCachePolicy = { kind: "factory", minimumVersion: 93 };

export const fxStatusCachePolicy = { kind: "fx", minimumVersion: 93 };

export const geminiStatusCachePolicy = { kind: "gemini", minimumVersion: 93 };

export const grokStatusCachePolicy = {
  kind: "grok",
  minimumVersion: 97,
  retiredKinds: ["cursor", "acp-generic:cursor"],
} as const;

export const kimiStatusCachePolicy = { kind: "kimi", minimumVersion: 94 };

export const museStatusCachePolicy = { kind: "muse", minimumVersion: 93 };

export const openCodeStatusCachePolicy = { kind: "opencode", minimumVersion: 93 };

export const piStatusCachePolicy = { kind: "pi", minimumVersion: 93 };

export const qoderStatusCachePolicy = { kind: "qoder", minimumVersion: 94 };

export const qwenStatusCachePolicy = { kind: "qwen", minimumVersion: 97 };
