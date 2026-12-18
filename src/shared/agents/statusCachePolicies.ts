import { LEGACY_ANTIGRAVITY_ACP_KIND } from "./antigravity";

export const acpGenericStatusCachePolicy = { kind: "acp-generic", minimumVersion: 92 };

export const antigravityStatusCachePolicy = {
  kind: "antigravity",
  minimumVersion: 92,
  retiredKinds: [LEGACY_ANTIGRAVITY_ACP_KIND],
} as const;

export const claudeStatusCachePolicy = { kind: "claude", minimumVersion: 92 };

export const codexStatusCachePolicy = { kind: "codex", minimumVersion: 92 };

export const commandCodeStatusCachePolicy = { kind: "commandcode", minimumVersion: 92 };

export const copilotStatusCachePolicy = { kind: "copilot", minimumVersion: 92 };

export const deepSeekStatusCachePolicy = { kind: "deepseek", minimumVersion: 92 };

export const devinStatusCachePolicy = { kind: "devin", minimumVersion: 92 };

export const factoryStatusCachePolicy = { kind: "factory", minimumVersion: 92 };

export const fxStatusCachePolicy = { kind: "fx", minimumVersion: 92 };

export const geminiStatusCachePolicy = { kind: "gemini", minimumVersion: 92 };

export const grokStatusCachePolicy = {
  kind: "grok",
  minimumVersion: 92,
  retiredKinds: ["cursor", "acp-generic:cursor"],
} as const;

export const kimiStatusCachePolicy = { kind: "kimi", minimumVersion: 92 };

export const museStatusCachePolicy = { kind: "muse", minimumVersion: 92 };

export const openCodeStatusCachePolicy = { kind: "opencode", minimumVersion: 92 };

export const piStatusCachePolicy = { kind: "pi", minimumVersion: 92 };

export const qoderStatusCachePolicy = { kind: "qoder", minimumVersion: 92 };

export const qwenStatusCachePolicy = { kind: "qwen", minimumVersion: 92 };
