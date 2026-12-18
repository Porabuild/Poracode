import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { describe, expect, it } from "vitest";
import { PREVIOUS_CLIENT_HOST_HOP_VERSION } from "./clientHostHop";
import {
  BACKEND_HOST_PROTOCOL_VERSION,
  createBackendDatabaseRequest,
  createBackendRevertCheckpointRequest,
  createBackendServiceRequest,
  isBackendHostRequest,
  isBackendHostOutboundMessage,
  isDirectRendererServiceProcedure,
} from "./backendHostProtocol";

describe("backendHostProtocol", () => {
  it("admits provider login targets and rejects raw commands on that native channel", () => {
    const message = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-request",
      id: "request",
      request: {
        operation: "provider-login",
        payload: { version: 1, input: { agentKind: "fixture", env: { kind: "native" } } },
      },
    };
    expect(isBackendHostOutboundMessage(message)).toBe(true);
    expect(
      isBackendHostOutboundMessage({
        ...message,
        request: {
          ...message.request,
          payload: {
            ...message.request.payload,
            input: { ...message.request.payload.input, command: "fixture login" },
          },
        },
      }),
    ).toBe(false);
  });

  it("rejects a native port close without the process start token", () => {
    const command = { action: "close", port: 4173, address: "*", pid: 401 };
    const base = { version: BACKEND_HOST_PROTOCOL_VERSION, kind: "native-request", id: "request" };
    const request = (payload: unknown) => ({
      ...base,
      request: { operation: "local-ports", payload },
    });
    expect(isBackendHostOutboundMessage(request({ version: 1, command }))).toBe(false);
    expect(
      isBackendHostOutboundMessage(
        request({
          version: 1,
          command: { ...command, processStartedAt: "start-token" },
        }),
      ),
    ).toBe(true);
  });

  it("checks the experiment workflow request at the native boundary", () => {
    const message = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-request",
      id: "request",
      request: {
        operation: "experiment-workflow",
        payload: {
          version: 1,
          experimentId: "fixture",
          input: {
            action: "judge",
            experimentId: "fixture",
            revision: "current",
            operationKey: "judge-tool",
          },
        },
      },
    };
    expect(isBackendHostOutboundMessage(message)).toBe(true);
    expect(
      isBackendHostOutboundMessage({
        ...message,
        request: { ...message.request, payload: { ...message.request.payload, version: 0 } },
      }),
    ).toBe(false);
  });

  it("admits the additive memory sync request only with its current versioned payload", () => {
    const message = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-request",
      id: "request",
      request: { operation: "memory-sync", payload: { version: 1 } },
    };
    expect(isBackendHostOutboundMessage(message)).toBe(true);
    expect(
      isBackendHostOutboundMessage({
        ...message,
        request: { ...message.request, payload: { version: 0 } },
      }),
    ).toBe(false);
  });

  it("validates the additive cross-host read request before dispatch", () => {
    const message = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-request",
      id: "request",
      request: {
        operation: "cross-host-thread-read",
        payload: { version: 1, threadId: foreignThreadReference(), before: 12, limit: 2 },
      },
    };
    expect(isBackendHostOutboundMessage(message)).toBe(true);
    expect(
      isBackendHostOutboundMessage({
        ...message,
        request: {
          ...message.request,
          payload: { ...message.request.payload, threadId: "remote::thread:source" },
        },
      }),
    ).toBe(false);
    expect(
      isBackendHostOutboundMessage({
        ...message,
        request: { ...message.request, payload: { ...message.request.payload, version: 2 } },
      }),
    ).toBe(false);
    expect(
      isBackendHostOutboundMessage({
        ...message,
        request: { ...message.request, payload: { ...message.request.payload, token: "secret" } },
      }),
    ).toBe(false);
  });

  it("accepts current database requests and rejects unknown names or versions", () => {
    const request = createBackendDatabaseRequest("id", "dbGetProjects", {});

    expect(isBackendHostRequest(request)).toBe(true);
    // Versions far from the current hop fail the exact-equality gate.
    expect(isBackendHostRequest({ ...request, version: 6 })).toBe(false);
    expect(isBackendHostRequest({ ...request, version: 5 })).toBe(false);
    expect(isBackendHostRequest({ ...request, version: 0 })).toBe(false);
    expect(
      isBackendHostRequest({
        ...request,
        payload: { name: "delete-everything", payload: {} },
      }),
    ).toBe(false);
  });

  it("rejects requests from the previous and next hop versions", () => {
    const request = createBackendDatabaseRequest("id", "dbGetProjects", {});
    // clientHostHop.ts keeps hop 18 as the old reader for pre-upgrade
    // regressions: a stale child at that version must be refused inbound too.
    expect(PREVIOUS_CLIENT_HOST_HOP_VERSION).not.toBe(BACKEND_HOST_PROTOCOL_VERSION);
    expect(isBackendHostRequest(request)).toBe(true);
    expect(isBackendHostRequest({ ...request, version: PREVIOUS_CLIENT_HOST_HOP_VERSION })).toBe(
      false,
    );
    expect(isBackendHostRequest({ ...request, version: BACKEND_HOST_PROTOCOL_VERSION + 1 })).toBe(
      false,
    );
  });

  it("rejects replacement events from the previous host generation", () => {
    expect(
      isBackendHostOutboundMessage({
        version: 5,
        kind: "supervisor-event",
        event: {
          type: "thread-runtime-event",
          threadId: "thread-1",
          event: {
            type: "content.delta",
            itemId: "item-1",
            stream: "text",
            delta: "replacement",
            replace: true,
          },
        },
      }),
    ).toBe(false);
  });

  it("accepts known backend services and rejects unknown privileged calls", () => {
    expect(
      isBackendHostRequest(createBackendServiceRequest("id", "getRemoteAccessPairing", {})),
    ).toBe(true);
    expect(
      isBackendHostRequest({
        version: BACKEND_HOST_PROTOCOL_VERSION,
        id: "id",
        operation: "call-service",
        payload: { name: "run-arbitrary-main-code", payload: {} },
      }),
    ).toBe(false);
  });

  it("fences settings commands and notifications from the previous ownership generation", () => {
    const request = createBackendServiceRequest("settings", "setAgentSecretSetting", {
      agentKind: "fixture-agent",
      key: "fixture-key",
      value: "fixture-secret",
    });
    const notification = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-event",
      event: { type: "shared-settings-changed", settings: {} },
    };
    expect(isBackendHostRequest(request)).toBe(true);
    expect(isBackendHostOutboundMessage(notification)).toBe(true);
    expect(isBackendHostRequest({ ...request, version: 6 })).toBe(false);
    expect(isBackendHostOutboundMessage({ ...notification, version: 6 })).toBe(false);
  });

  it("rejects malformed lifecycle env and outbound envelopes", () => {
    expect(
      isBackendHostRequest({
        version: BACKEND_HOST_PROTOCOL_VERSION,
        id: "id",
        operation: "start-supervisor",
        payload: { extraEnv: { VALID: 1 } },
      }),
    ).toBe(false);
    expect(
      isBackendHostOutboundMessage({
        version: BACKEND_HOST_PROTOCOL_VERSION,
        kind: "reply",
        replyTo: "id",
        ok: false,
      }),
    ).toBe(false);
  });

  it("accepts bounded native thread-activity batches and rejects malformed changes", () => {
    const batch = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-thread-activity",
      changes: [
        { threadId: "thread-1", active: true },
        { threadId: "thread-2", active: false },
      ],
    };
    expect(isBackendHostOutboundMessage(batch)).toBe(true);
    expect(isBackendHostOutboundMessage({ ...batch, changes: [] })).toBe(true);
    expect(isBackendHostOutboundMessage({ ...batch, changes: [{ threadId: "thread-1" }] })).toBe(
      false,
    );
    expect(
      isBackendHostOutboundMessage({ ...batch, changes: [{ threadId: 1, active: true }] }),
    ).toBe(false);
    expect(
      isBackendHostOutboundMessage({ ...batch, changes: [{ threadId: "t", active: "yes" }] }),
    ).toBe(false);
    expect(isBackendHostOutboundMessage({ ...batch, changes: "thread-1" })).toBe(false);
    expect(
      isBackendHostOutboundMessage({ ...batch, version: BACKEND_HOST_PROTOCOL_VERSION - 1 }),
    ).toBe(false);
  });

  it("rejects the removed bulk relay vocabulary at every version (A2)", () => {
    // The relay, its renderer sequence, and its shed-gap recovery kind are
    // gone. A stale backend child still emitting them is rejected by the
    // version gate instead of having its bulk half-decoded and dropped.
    const relayed = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "supervisor-event",
      event: { type: "thread-state", threadId: "t1", status: "working" },
      rendererSequence: 42,
    };
    expect(isBackendHostOutboundMessage(relayed)).toBe(false);
    const gap = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "supervisor-event-gap",
      fromSequence: 12,
      toSequence: 40,
    };
    expect(isBackendHostOutboundMessage(gap)).toBe(false);
    const interests = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      id: "id",
      operation: "set-event-interests",
      payload: { terminalThreadIds: [], runtimeThreadIds: [], allRuntimeEvents: false },
    };
    expect(isBackendHostRequest(interests)).toBe(false);
    // The project mirror relay's native event is removed with the same
    // correction: full `Project[]` no longer crosses this hop, and a stale
    // child still emitting it is rejected rather than half-relayed to main.
    const projectsChanged = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "native-event",
      event: { type: "projects-changed", projects: [] },
    };
    expect(isBackendHostOutboundMessage(projectsChanged)).toBe(false);
    // The bounded tray refresh stays valid.
    expect(
      isBackendHostOutboundMessage({
        version: BACKEND_HOST_PROTOCOL_VERSION,
        kind: "native-event",
        event: { type: "database-projection-changed" },
      }),
    ).toBe(true);
    for (const version of [5, 13, 14]) {
      expect(isBackendHostOutboundMessage({ ...relayed, version })).toBe(false);
      expect(isBackendHostOutboundMessage({ ...gap, version })).toBe(false);
      expect(isBackendHostRequest({ ...interests, version })).toBe(false);
    }
  });

  it("rejects the deleted renderer-stream leg at the current protocol version", () => {
    // V5 plan 2.5: the per-window delivery table and the recovery barrier
    // kind are GONE. A stale backend child that still speaks the deleted
    // operation (or any pre-14 version) fails the gates loudly instead of
    // half-serving a deleted transport.
    const request = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      id: "id",
      operation: "set-renderer-stream-ownership",
      payload: { windows: [] },
    };
    expect(isBackendHostRequest(request)).toBe(false);
    for (const version of [3, 5, 6, 7, 8, 9, 10, 11, 12, 13]) {
      expect(isBackendHostRequest({ ...request, version })).toBe(false);
    }
    const recovery = {
      version: BACKEND_HOST_PROTOCOL_VERSION,
      kind: "renderer-stream-recovery",
      windowId: 3,
      generation: 1,
      fromSequence: 1,
      toSequence: 2,
    };
    expect(isBackendHostOutboundMessage(recovery)).toBe(false);
    for (const version of [3, 5, 6, 7, 8, 9, 10, 11, 12, 13]) {
      expect(isBackendHostOutboundMessage({ ...recovery, version })).toBe(false);
    }
  });

  it("validates the call-supervisor request shape", () => {
    const request = (payload: Record<string, unknown>): unknown => ({
      version: BACKEND_HOST_PROTOCOL_VERSION,
      id: "id",
      operation: "call-supervisor",
      payload,
    });
    expect(isBackendHostRequest(request({ id: "r1", type: "startShell", payload: {} }))).toBe(true);
    expect(isBackendHostRequest(request({ id: "r1", payload: {} }))).toBe(false);
    expect(isBackendHostRequest(request({ type: "startShell", payload: {} }))).toBe(false);
    expect(isBackendHostRequest(request({ id: "r1", type: "startShell" }))).toBe(false);
  });

  it("validates the revert-checkpoint request shape", () => {
    const request = createBackendRevertCheckpointRequest("id", {
      threadId: "thread-1",
      checkpointItemId: "item-1",
      operationKey: "revert-op",
    });
    expect(isBackendHostRequest(request)).toBe(true);
    expect(
      isBackendHostRequest({
        ...request,
        payload: { ...request.payload, name: "other-revert" },
      }),
    ).toBe(false);
    expect(
      isBackendHostRequest({
        ...request,
        payload: {
          ...request.payload,
          payload: { threadId: "thread-1", checkpointItemId: "item-1" },
        },
      }),
    ).toBe(false);
    expect(
      isBackendHostRequest({
        ...request,
        payload: {
          ...request.payload,
          payload: { threadId: 1, checkpointItemId: "item-1", operationKey: "revert-op" },
        },
      }),
    ).toBe(false);
    expect(
      isBackendHostRequest({
        ...request,
        payload: { ...request.payload, payload: "thread-1" },
      }),
    ).toBe(false);
  });
  it("isDirectRendererServiceProcedure admits setRendererWindowPresent", () => {
    expect(isDirectRendererServiceProcedure("setRendererWindowPresent")).toBe(true);
  });

  it("isDirectRendererServiceProcedure refuses setRendererWindowPresence", () => {
    expect(isDirectRendererServiceProcedure("setRendererWindowPresence")).toBe(false);
  });

  it("admits Computer Use hostd service RPCs and native activity events", () => {
    expect(
      isBackendHostRequest(
        createBackendServiceRequest("cu-status", "getLockedComputerUseStatus", {}),
      ),
    ).toBe(true);
    expect(
      isBackendHostRequest(
        createBackendServiceRequest("cu-interrupt", "interruptComputerUse", { threadIds: ["t1"] }),
      ),
    ).toBe(true);
    expect(
      isBackendHostOutboundMessage({
        version: BACKEND_HOST_PROTOCOL_VERSION,
        kind: "native-event",
        event: {
          type: "computer-use-activity",
          event: { kind: "session", threadId: "t1", active: true },
        },
      }),
    ).toBe(true);
  });
});

function foreignThreadReference(): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId: "mac",
    sourceThreadId: "source",
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}
