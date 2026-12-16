import * as acp from "@agentclientprotocol/sdk/unstable";
import {
  zCompleteElicitationNotification,
  zCreateElicitationRequest,
  zCreateTerminalRequest,
  zKillTerminalRequest,
  zReadTextFileRequest,
  zReleaseTerminalRequest,
  zRequestPermissionRequest,
  zSessionNotification,
  zTerminalOutputRequest,
  zWaitForTerminalExitRequest,
  zWriteTextFileRequest,
} from "@agentclientprotocol/sdk/unstable/zod";
import { ZodError, type ZodType } from "zod";
import type { AcpClientHandlers } from "./clientConnection";

/**
 * The session update kinds delivered by the legacy ACP SDK client. Newer SDK
 * schemas accept additional variants that the old SDK silently discarded.
 */
export const DELIVERED_SESSION_UPDATE_KINDS: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "available_commands_update",
  "compaction_summary_chunk",
  "compaction_update",
  "config_option_update",
  "current_mode_update",
  "plan",
  "plan_removed",
  "plan_update",
  "session_info_update",
  "tool_call",
  "tool_call_update",
  "usage_update",
  "user_message_chunk",
]);

const KNOWN_CLIENT_REQUEST_METHODS = new Set<string>([
  acp.methods.client.session.requestPermission,
  acp.methods.client.fs.writeTextFile,
  acp.methods.client.fs.readTextFile,
  acp.methods.client.terminal.create,
  acp.methods.client.terminal.output,
  acp.methods.client.terminal.release,
  acp.methods.client.terminal.waitForExit,
  acp.methods.client.terminal.kill,
  acp.methods.client.elicitation.create,
]);

const KNOWN_CLIENT_NOTIFICATION_METHODS = new Set<string>([
  acp.methods.client.session.update,
  acp.methods.client.elicitation.complete,
]);

function parseKnown<T>(codec: ZodType<T>, params: unknown): T {
  try {
    return codec.parse(params);
  } catch (error) {
    if (error instanceof ZodError) {
      throw acp.RequestError.invalidParams(error.format());
    }
    throw error;
  }
}

function invokeWithSignal<T>(
  operation: (signal: AbortSignal) => acp.MaybePromise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return Promise.resolve(operation(new AbortController().signal));
  if (signal.aborted) return Promise.reject(acp.RequestError.requestCancelled({}));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      complete();
    };
    const onAbort = () => finish(() => reject(acp.RequestError.requestCancelled({})));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void Promise.resolve()
      .then(() => {
        // Cancellation can happen between the initial state check and this
        // microtask. Do not start handler side effects after that fence.
        if (signal.aborted) throw acp.RequestError.requestCancelled({});
        return operation(signal);
      })
      .then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
  });
}

/** Dispatch one agent-initiated request to the Poracode ACP client handlers. */
export async function dispatchAcpClientRequest(
  method: string,
  params: unknown,
  handlers: AcpClientHandlers,
  signal?: AbortSignal,
): Promise<unknown> {
  // Validate even when the optional implementation is absent. Calling it
  // with optional chaining before parsing would accept invalid parameters.
  switch (method) {
    case acp.methods.client.session.requestPermission:
      return invokeWithSignal(
        (activeSignal) =>
          handlers.requestPermission(parseKnown(zRequestPermissionRequest, params), activeSignal),
        signal,
      );
    case acp.methods.client.fs.writeTextFile: {
      const request = parseKnown(zWriteTextFileRequest, params);
      return (
        (await invokeWithSignal(
          (activeSignal) => handlers.writeTextFile?.(request, activeSignal),
          signal,
        )) ?? {}
      );
    }
    case acp.methods.client.fs.readTextFile: {
      const request = parseKnown(zReadTextFileRequest, params);
      return invokeWithSignal(
        (activeSignal) => handlers.readTextFile?.(request, activeSignal),
        signal,
      );
    }
    case acp.methods.client.terminal.create: {
      const request = parseKnown(zCreateTerminalRequest, params);
      return invokeWithSignal(
        (activeSignal) => handlers.createTerminal?.(request, activeSignal),
        signal,
      );
    }
    case acp.methods.client.terminal.output: {
      const request = parseKnown(zTerminalOutputRequest, params);
      return invokeWithSignal(
        (activeSignal) => handlers.terminalOutput?.(request, activeSignal),
        signal,
      );
    }
    case acp.methods.client.terminal.release: {
      const request = parseKnown(zReleaseTerminalRequest, params);
      return (
        (await invokeWithSignal(
          (activeSignal) => handlers.releaseTerminal?.(request, activeSignal),
          signal,
        )) ?? {}
      );
    }
    case acp.methods.client.terminal.waitForExit: {
      const request = parseKnown(zWaitForTerminalExitRequest, params);
      return invokeWithSignal(
        (activeSignal) => handlers.waitForTerminalExit?.(request, activeSignal),
        signal,
      );
    }
    case acp.methods.client.terminal.kill: {
      const request = parseKnown(zKillTerminalRequest, params);
      return (
        (await invokeWithSignal(
          (activeSignal) => handlers.killTerminal?.(request, activeSignal),
          signal,
        )) ?? {}
      );
    }
    case acp.methods.client.elicitation.create:
      if (!handlers.createElicitation) throw acp.RequestError.methodNotFound(method);
      return invokeWithSignal(
        (activeSignal) =>
          handlers.createElicitation!(parseKnown(zCreateElicitationRequest, params), activeSignal),
        signal,
      );
    default:
      if (KNOWN_CLIENT_REQUEST_METHODS.has(method) || !handlers.extMethod) {
        throw acp.RequestError.methodNotFound(method);
      }
      return invokeWithSignal(
        (activeSignal) =>
          handlers.extMethod!(method, params as Record<string, unknown>, activeSignal),
        signal,
      );
  }
}

/** Dispatch one agent-initiated notification to the Poracode ACP handlers. */
export async function dispatchAcpClientNotification(
  method: string,
  params: unknown,
  handlers: AcpClientHandlers,
): Promise<void> {
  if (method === acp.methods.client.session.update) {
    const notification = parseKnown(zSessionNotification, params);
    if (DELIVERED_SESSION_UPDATE_KINDS.has(notification.update.sessionUpdate)) {
      await handlers.sessionUpdate(notification);
    }
    return;
  }
  if (method === acp.methods.client.elicitation.complete) {
    if (handlers.completeElicitation) {
      await handlers.completeElicitation(parseKnown(zCompleteElicitationNotification, params));
    }
    return;
  }
  if (KNOWN_CLIENT_NOTIFICATION_METHODS.has(method)) return;
  await handlers.extNotification?.(method, params as Record<string, unknown>);
}
