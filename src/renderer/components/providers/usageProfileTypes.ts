import type { AgentInstanceConfig, AgentInstanceConfigMap } from "@/shared/contracts";

export interface UsageAccountTarget {
  readonly instanceId: string | undefined;
  readonly runtimeVariant: string | undefined;
  readonly providerSessionId: string | undefined;
  readonly environment: { readonly kind: string; readonly distro?: string | undefined } | undefined;
}

/** Presentation for a collector whose identity differs from its public provider or profile. */
export interface UsageAccountPresentation {
  readonly groupId: string;
  readonly runtimeLabel: string;
  /** A secondary account may supply a group label until the primary account is listed. */
  readonly secondary?: boolean;
  /** Track profile placeholders and environment-specific accounts from the host inventory. */
  readonly profileScope?: {
    readonly instanceId: string;
    readonly scoped: boolean;
    readonly fallbackLabel: string;
  };
  accountLabel?(ownerLabel: string | undefined): string | undefined;
  groupLabel?(accountLabel: string): string;
}

/** Pure provider-owned eligibility for usage profiles, without UI bootstrap effects. */
export interface UsageProfileSupport {
  driver: string;
  labelPrefix: string;
  /** Expose the in-app browser sign-in action for the driver's usage accounts. */
  supportsBrowserLogin?: boolean;
  label?(instance: AgentInstanceConfig): string;
  /** Optional independent collector with the profile’s primary kind. */
  primaryLabel?(instance: AgentInstanceConfig): string;
  accepts(instance: AgentInstanceConfig): boolean;
  /** Configuration profiles can share a quota owner. Undefined means unavailable,
   * never permission to display another account's quota as a fallback. */
  providerId?(instance: AgentInstanceConfig, instances: AgentInstanceConfigMap): string | undefined;
  /** Resolve the exact collector targeted by the thread's execution and saved session. */
  resolveThreadAccount?(target: UsageAccountTarget): string | undefined;
  /** Recognize a collector ID from either host, including older aliases and scoped IDs. */
  describeAccount?(providerId: string): UsageAccountPresentation | undefined;
}
