import { LEGACY_ANTIGRAVITY_ACP_KIND } from "./antigravity";

export const acpGenericStatusCachePolicy = { kind: "acp-generic", minimumVersion: 91 };

export const antigravityStatusCachePolicy = {
  kind: "antigravity",
  minimumVersion: 90,
  retiredKinds: [LEGACY_ANTIGRAVITY_ACP_KIND],
} as const;

export const claudeStatusCachePolicy = { kind: "claude", minimumVersion: 91 };

export const codexStatusCachePolicy = { kind: "codex", minimumVersion: 91 };

export const commandCodeStatusCachePolicy = { kind: "commandcode", minimumVersion: 76 };

export const deepSeekStatusCachePolicy = { kind: "deepseek", minimumVersion: 91 };

export const devinStatusCachePolicy = { kind: "devin", minimumVersion: 91 };

export const factoryStatusCachePolicy = { kind: "factory", minimumVersion: 89 };

export const fxStatusCachePolicy = { kind: "fx", minimumVersion: 91 };

export const geminiStatusCachePolicy = { kind: "gemini", minimumVersion: 81 };

export const grokStatusCachePolicy = {
  kind: "grok",
  minimumVersion: 89,
  retiredKinds: ["cursor", "acp-generic:cursor"],
} as const;

export const kimiStatusCachePolicy = { kind: "kimi", minimumVersion: 89 };

export const piStatusCachePolicy = { kind: "pi", minimumVersion: 73 };

export const qoderStatusCachePolicy = { kind: "qoder", minimumVersion: 90 };

export const qwenStatusCachePolicy = { kind: "qwen", minimumVersion: 91 };
