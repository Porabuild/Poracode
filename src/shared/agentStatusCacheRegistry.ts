// Explicit registration only. These provider-owned declarations are pure data:
// the host codec and renderer migration must apply exactly the same policy.
import { acpGenericStatusCachePolicy } from "@/supervisor/agents/acp-generic/statusCache";
import { antigravityStatusCachePolicy } from "@/supervisor/agents/antigravity/statusCache";
import { claudeStatusCachePolicy } from "@/supervisor/agents/claude/statusCache";
import { codexStatusCachePolicy } from "@/supervisor/agents/codex/statusCache";
import { commandCodeStatusCachePolicy } from "@/supervisor/agents/commandcode/statusCache";
import { deepSeekStatusCachePolicy } from "@/supervisor/agents/deepseek/statusCache";
import { devinStatusCachePolicy } from "@/supervisor/agents/devin/statusCache";
import { factoryStatusCachePolicy } from "@/supervisor/agents/factory/statusCache";
import { fxStatusCachePolicy } from "@/supervisor/agents/fx/statusCache";
import { geminiStatusCachePolicy } from "@/supervisor/agents/gemini/statusCache";
import { grokStatusCachePolicy } from "@/supervisor/agents/grok/statusCache";
import { kimiStatusCachePolicy } from "@/supervisor/agents/kimi/statusCache";
import { piStatusCachePolicy } from "@/supervisor/agents/pi/statusCache";
import { qoderStatusCachePolicy } from "@/supervisor/agents/qoder/statusCache";
import { qwenStatusCachePolicy } from "@/supervisor/agents/qwen/statusCache";

export interface AgentStatusCachePolicy {
  readonly kind: string;
  readonly minimumVersion: number;
  /** Retired provider kinds and their profile kinds are always dropped from cached status pools. */
  readonly retiredKinds?: readonly string[];
}

const policies: readonly AgentStatusCachePolicy[] = [
  acpGenericStatusCachePolicy,
  antigravityStatusCachePolicy,
  claudeStatusCachePolicy,
  codexStatusCachePolicy,
  commandCodeStatusCachePolicy,
  deepSeekStatusCachePolicy,
  devinStatusCachePolicy,
  factoryStatusCachePolicy,
  fxStatusCachePolicy,
  geminiStatusCachePolicy,
  grokStatusCachePolicy,
  kimiStatusCachePolicy,
  piStatusCachePolicy,
  qoderStatusCachePolicy,
  qwenStatusCachePolicy,
];

export function isAgentStatusCacheEntryCompatible(kind: string, version: number): boolean {
  return policies.every(
    (policy) =>
      !policy.retiredKinds?.some((retired) => kind === retired || kind.startsWith(`${retired}:`)) &&
      ((kind !== policy.kind && !kind.startsWith(`${policy.kind}:`)) ||
        version >= policy.minimumVersion),
  );
}
