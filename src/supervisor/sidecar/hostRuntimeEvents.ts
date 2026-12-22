/**
 * What one sidecar session reports to the host from its provider's canonical
 * events. The host owns the session lifecycle, the user's messages and the
 * turns it starts; everything else passes through, including turns the provider
 * starts itself.
 */
import type { RuntimeEvent } from "@/shared/contracts";

export interface HostEventState {
  /** Provider id of the turn announced by `turn.started` and not completed. */
  providerTurnId?: string;
  /** Provider and host ids of the latest turn that answered a host prompt. */
  alias?: { readonly providerTurnId: string; readonly hostTurnId: string };
  /** Items painting user messages, which the host has already painted. */
  readonly userItemIds: Set<string>;
}

export interface HostEvent {
  /** The event to send, under the host's turn id. */
  readonly event: RuntimeEvent | null;
  /** Whether it completes the host turn passed in. */
  readonly completesHostTurn: boolean;
}

const WITHHELD: HostEvent = { event: null, completesHostTurn: false };

export function createHostEventState(): HostEventState {
  return { userItemIds: new Set() };
}

export function toHostEvent(
  state: HostEventState,
  event: RuntimeEvent,
  hostTurnId: string | undefined,
): HostEvent {
  switch (event.type) {
    case "session.started":
    case "session.exited":
      return WITHHELD;
    case "item.started":
      if (event.itemType !== "user_message") break;
      state.userItemIds.add(event.itemId);
      return WITHHELD;
    case "item.updated":
      if (state.userItemIds.has(event.itemId)) return WITHHELD;
      break;
    case "item.completed":
      if (state.userItemIds.delete(event.itemId)) return WITHHELD;
      break;
    case "turn.started":
      state.providerTurnId = event.turnId;
      if (hostTurnId === undefined || state.alias?.hostTurnId === hostTurnId) break;
      state.alias = { providerTurnId: event.turnId, hostTurnId };
      // The host announced this turn when it sent the prompt.
      return WITHHELD;
    case "turn.completed": {
      if (state.providerTurnId === event.turnId) delete state.providerTurnId;
      // A provider that never announced the prompt's turn completes it anyway.
      const completesHostTurn =
        hostTurnId !== undefined &&
        (state.alias?.hostTurnId !== hostTurnId || state.alias.providerTurnId === event.turnId);
      const turnId = completesHostTurn ? hostTurnId : hostTurnIdFor(state, event.turnId);
      return { event: { ...event, turnId }, completesHostTurn };
    }
    case "usage.spent":
      return event.usage.turnId === undefined
        ? { event, completesHostTurn: false }
        : {
            event: {
              ...event,
              usage: { ...event.usage, turnId: hostTurnIdFor(state, event.usage.turnId) },
            },
            completesHostTurn: false,
          };
  }
  return { event, completesHostTurn: false };
}

function hostTurnIdFor(state: HostEventState, providerTurnId: string): string {
  return state.alias?.providerTurnId === providerTurnId ? state.alias.hostTurnId : providerTurnId;
}

/** Profile environments can hold credentials that provider diagnostics echo. */
export function redactProfileDiagnostics(event: RuntimeEvent): RuntimeEvent {
  if (event.type === "warning") {
    return { ...event, message: "Sidecar provider reported a warning." };
  }
  if (event.type !== "error") return event;
  const { reason: _reason, ...rest } = event;
  return { ...rest, message: "Sidecar provider turn failed." };
}
