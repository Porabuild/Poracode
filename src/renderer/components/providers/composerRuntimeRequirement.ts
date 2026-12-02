import type { MessageDescriptor } from "@lingui/core";
import type { AgentStatus, ThreadPresentationMode } from "@/shared/contracts";
import { lookupProviderRegistration } from "./providerRegistry";

/** Inline CLI binary update action for a runtime prerequisite fulfilled by
 * upgrading the provider's own binary (for example a bundled ACP server). */
export interface ComposerRuntimeBinaryUpdateAction {
  label: MessageDescriptor;
  pendingLabel?: MessageDescriptor;
  /** Minimum version the updated binary must reach before claiming success. */
  minVersion?: string;
}

/** A missing runtime prerequisite that blocks this presentation. When the
 * prerequisite is independently installable, `registryAgentId` + `installLabel`
 * drive the registry install action; when upgrading the provider's own binary
 * satisfies it, `updateAgentBinary` drives an inline binary update; without
 * either, the dock renders informational guidance only. */
export interface ComposerRuntimeRequirement {
  description: MessageDescriptor;
  title?: MessageDescriptor;
  installLabel?: MessageDescriptor;
  registryAgentId?: string;
  updateAgentBinary?: ComposerRuntimeBinaryUpdateAction;
}

type Resolver = (
  status: AgentStatus,
  presentation: ThreadPresentationMode,
) => ComposerRuntimeRequirement | undefined;
const requirements = new Map<string, Resolver>();

export function registerComposerRuntimeRequirement(kind: string, resolver: Resolver): void {
  requirements.set(kind, resolver);
}

export function composerRuntimeRequirement(
  status: AgentStatus | undefined,
  presentation: ThreadPresentationMode,
): ComposerRuntimeRequirement | undefined {
  return status
    ? lookupProviderRegistration(requirements, status.kind)?.(status, presentation)
    : undefined;
}
