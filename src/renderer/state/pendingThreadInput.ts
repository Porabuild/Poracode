import type { RuntimeEvent, Thread } from "@/shared/contracts";
import type { RemoteThreadSnapshot } from "@/shared/remote";
import { reuseRemoteRows } from "./remoteServers/rowReuse";
import { carryPendingRootLaunchRuntime } from "./hostLaunchRuntime";
import type { RuntimeChatItem } from "./slices/runtimeChatItem";

// Admission is renderer-local and never persisted or sent over the wire. Old
// host rows remain valid; they simply cannot settle a prompt still being sent.
interface PendingInput {
  userMessageItemId?: string;
  canonicalMessageSeen?: boolean;
  item?: RuntimeChatItem;
}
const pendingInputs = new Map<string, { threadBeforeSubmit: Thread; inputs: Set<PendingInput> }>();

interface PendingProviderSwitch {
  readonly fromAgentKind: string;
}
const pendingProviderSwitches = new Map<string, Set<PendingProviderSwitch>>();

// How often the host has stated each thread's cut-off marker. A send that
// fails restores the marker only when the host stayed silent meanwhile: a
// Stop, or a turn that did start, already decided it.
const interruptedTurnStatements = new Map<string, number>();

export function noteThreadInterruptedTurnStated(threadId: string): void {
  interruptedTurnStatements.set(threadId, (interruptedTurnStatements.get(threadId) ?? 0) + 1);
}

export function threadInterruptedTurnStatements(threadId: string): number {
  return interruptedTurnStatements.get(threadId) ?? 0;
}

/** Read during the optimistic store updates that accompany input admission. */
export function hasPendingThreadInput(threadId: string): boolean {
  return pendingInputs.has(threadId);
}

/** Only the last unconfirmed input can restore the state before this group of sends. */
export function retainPendingThreadInput(thread: Thread): () => Thread | undefined {
  const token: PendingInput = {};
  const group = pendingInputs.get(thread.id) ?? {
    threadBeforeSubmit: thread,
    inputs: new Set<PendingInput>(),
  };
  group.inputs.add(token);
  pendingInputs.set(thread.id, group);
  return () => {
    if (pendingInputs.get(thread.id) !== group) return;
    group.inputs.delete(token);
    if (group.inputs.size > 0) return;
    pendingInputs.delete(thread.id);
    return group.threadBeforeSubmit;
  };
}

export function retainPendingProviderSwitch(threadId: string, fromAgentKind: string): () => void {
  const token: PendingProviderSwitch = { fromAgentKind };
  const switches = pendingProviderSwitches.get(threadId) ?? new Set<PendingProviderSwitch>();
  switches.add(token);
  pendingProviderSwitches.set(threadId, switches);
  return () => {
    if (pendingProviderSwitches.get(threadId) !== switches) return;
    switches.delete(token);
    if (switches.size === 0) pendingProviderSwitches.delete(threadId);
  };
}

export function retirePendingProviderSwitch(threadId: string): void {
  pendingProviderSwitches.delete(threadId);
}

/** True when a host row still carries the abandoned provider during an in-flight switch. */
export function isPendingProviderSwitchStaleRow(
  resident: Thread | undefined,
  incoming: Thread,
  queuedSwitchFromAgentKind?: string,
): boolean {
  if (
    !resident ||
    resident.id !== incoming.id ||
    resident.presentationMode !== "gui" ||
    incoming.presentationMode !== "gui" ||
    resident.remoteServerId !== incoming.remoteServerId ||
    resident.agentKind === incoming.agentKind ||
    incoming.archived
  ) {
    return false;
  }
  if (queuedSwitchFromAgentKind === incoming.agentKind) return true;
  const switches = pendingProviderSwitches.get(resident.id);
  if (!switches) return false;
  for (const entry of switches) {
    if (entry.fromAgentKind === incoming.agentKind) return true;
  }
  return false;
}

export function notePendingThreadInputMessage(threadId: string, userMessageItemId: string): void {
  for (const input of pendingInputs.get(threadId)?.inputs ?? []) {
    input.userMessageItemId ??= userMessageItemId;
  }
}

/** Snapshot optimistic user_message items before a recovery reset clears the store. */
export function retainPendingThreadInputItems(
  threadId: string,
  itemsById: Readonly<Record<string, RuntimeChatItem>> | undefined,
): void {
  if (!itemsById) return;
  for (const input of pendingInputs.get(threadId)?.inputs ?? []) {
    if (!input.userMessageItemId) continue;
    const item = itemsById[input.userMessageItemId];
    if (item) input.item = item;
  }
}

/** Unconfirmed optimistic user_message items still awaiting host admission. */
export function pendingThreadInputItems(
  threadId: string,
  itemsById: Readonly<Record<string, RuntimeChatItem>> | undefined,
): RuntimeChatItem[] {
  const inputs = pendingInputs.get(threadId)?.inputs;
  if (!inputs) return [];
  const items: RuntimeChatItem[] = [];
  for (const input of inputs) {
    if (!input.userMessageItemId) continue;
    const item = itemsById?.[input.userMessageItemId] ?? input.item;
    if (!item) continue;
    input.item = item;
    items.push(item);
  }
  return items;
}

/** Host frames, including replay, can prove receipt of this exact input. */
export function notePendingThreadInputCanonicalEvents(
  threadId: string,
  events: readonly RuntimeEvent[],
): void {
  const inputs = pendingInputs.get(threadId)?.inputs;
  if (!inputs) return;
  for (const event of events) {
    if (event.type !== "item.started" || event.itemType !== "user_message") continue;
    for (const input of inputs) {
      if (input.userMessageItemId === event.itemId) input.canonicalMessageSeen = true;
    }
  }
}

/** Live admission/completion takes over from the optimistic working state. */
export function confirmPendingThreadInput(threadId: string): void {
  pendingInputs.delete(threadId);
}

/** Keep a submit working across pre-admission catalog/history refreshes. */
export function carryPendingThreadInput(
  resident: Thread | undefined,
  incoming: Thread,
  history?: Pick<RemoteThreadSnapshot, "runtimeItems" | "completedTurns" | "runtimeStateCurrent">,
): Thread {
  if (
    !resident ||
    resident.id !== incoming.id ||
    resident.agentKind !== incoming.agentKind ||
    resident.presentationMode !== incoming.presentationMode ||
    resident.remoteServerId !== incoming.remoteServerId
  ) {
    return incoming;
  }
  if (resident.presentationMode !== "gui") return incoming;
  const inputs = pendingInputs.get(resident.id)?.inputs;
  const hostConfirmedOrTerminal =
    incoming.status === "working" ||
    incoming.status === "needs_approval" ||
    incoming.status === "needs_reply" ||
    incoming.status === "error" ||
    incoming.archived;
  if (inputs && hostConfirmedOrTerminal) {
    confirmPendingThreadInput(resident.id);
    return incoming;
  }
  if (!inputs || resident.status !== "working") {
    const prepared = history?.runtimeStateCurrent
      ? incoming
      : carryPendingRootLaunchRuntime(resident, incoming);
    return prepared === incoming ? incoming : reuseRemoteRows([resident], [prepared])[0]!;
  }
  if (history && (history.runtimeStateCurrent || history.completedTurns.length > 0)) {
    const positions = new Map(history.runtimeItems.map((item, index) => [item.id, index]));
    for (const input of inputs) {
      const position = input.userMessageItemId ? positions.get(input.userMessageItemId) : undefined;
      const confirmedRuntime =
        history.runtimeStateCurrent && (position !== undefined || input.canonicalMessageSeen);
      if (position === undefined && !confirmedRuntime) continue;
      // This exact prompt plus a live runtime level proves host admission.
      // Legacy snapshots instead need a completed anchor after the prompt.
      // Neither proof compares host and renderer clocks.
      if (
        confirmedRuntime ||
        history.completedTurns.some(
          (turn) =>
            position !== undefined &&
            turn.anchorItemId !== null &&
            (positions.get(turn.anchorItemId) ?? -1) >= position,
        )
      )
        inputs.delete(input);
    }
    if (inputs.size === 0) {
      pendingInputs.delete(resident.id);
      return incoming;
    }
  }
  if (
    incoming.status !== "idle" &&
    incoming.status !== "finished" &&
    incoming.status !== "inactive" &&
    incoming.status !== "launching"
  ) {
    return incoming;
  }
  const carried: Thread = {
    ...incoming,
    status: resident.status,
    attention: resident.attention,
    updatedAt: resident.updatedAt > incoming.updatedAt ? resident.updatedAt : incoming.updatedAt,
    activeTurnStartedAt: resident.activeTurnStartedAt,
    lastTurnStartedAt: resident.lastTurnStartedAt,
    lastTurnEndedAt: resident.lastTurnEndedAt,
  };
  return reuseRemoteRows([resident], [carried])[0]!;
}
