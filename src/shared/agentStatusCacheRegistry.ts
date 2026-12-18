// Explicit registration only. These provider-owned declarations are pure data:
// the host codec and renderer migration must apply exactly the same policy.
import {
  acpGenericStatusCachePolicy,
  antigravityStatusCachePolicy,
  claudeStatusCachePolicy,
  codexStatusCachePolicy,
  commandCodeStatusCachePolicy,
  copilotStatusCachePolicy,
  deepSeekStatusCachePolicy,
  devinStatusCachePolicy,
  factoryStatusCachePolicy,
  fxStatusCachePolicy,
  geminiStatusCachePolicy,
  grokStatusCachePolicy,
  kimiStatusCachePolicy,
  museStatusCachePolicy,
  openCodeStatusCachePolicy,
  piStatusCachePolicy,
  qoderStatusCachePolicy,
  qwenStatusCachePolicy,
} from "@/shared/agents/statusCachePolicies";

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
  copilotStatusCachePolicy,
  deepSeekStatusCachePolicy,
  devinStatusCachePolicy,
  factoryStatusCachePolicy,
  fxStatusCachePolicy,
  geminiStatusCachePolicy,
  grokStatusCachePolicy,
  kimiStatusCachePolicy,
  museStatusCachePolicy,
  openCodeStatusCachePolicy,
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
