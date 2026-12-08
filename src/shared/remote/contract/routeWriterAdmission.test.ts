import { describe, expect, it } from "vitest";
import { REMOTE_HTTP_ROUTES } from "./routes";

/**
 * Host-only writer-generation admission declarations (protocol 13). This pin
 * is REGISTRY-CLASSIFICATION coverage, not a complete old-writer proof: it
 * shows exactly the direct host-mutating routes declare the flag, and every
 * non-GET route that does not declare it is on the documented exemption list
 * (auth-free pairing/handshake, ticket/read-class POSTs, and the generic
 * conditional `procedure-call` dispatch). The flag is the admission authority
 * a future dispatcher reads — host enforcement, all mutation entrypoints,
 * opaque proxy behavior, WS input gating, and previous-artifact retirement are
 * unshipped requirements pending host/client admission qualification and are
 * deliberately not claimed here.
 */
const DECLARED_WRITER_ROUTES = [
  "agent-profiles-command",
  "device-action",
  "device-adopt-session",
  "device-create-duo",
  "automations-snapshot",
  "schedule-runs-read",
  "schedule-run-inbox",
  "schedule-run-command",
  "schedules-read",
  "attachment-upload",
  "attachment-upload-cancel",
  "attachment-upload-chunk",
  "attachment-upload-create",
  "browser-command",
  "cross-host-read-relay-register",
  "environment-adopt-legacy",
  "environment-connect",
  "environment-create",
  "environment-delete",
  "environment-disconnect",
  "environment-pairing",
  "environment-trust-accept",
  "environment-trust-probe",
  "environment-update",
  "environment-upgrade",
  "experiment-command",
  "host-update-check",
  "host-update-install",
  "mcp-settings-command",
  "mcp-settings-operation",
  "memory-catalog",
  "memory-sync",
  "port-enter",
  "port-forward",
  "port-unforward",
  "pr-watch-agent-sync",
  "pr-watch-check",
  "pr-watch-delete",
  "pr-watch-upsert",
  "pr-watch-scoped-upsert",
  "profile-identity",
  "project-command",
  "project-notes-write",
  "push-register",
  "push-unregister",
  "request-resolve",
  "schedules-command",
  "settings-write",
  "terminal-close",
  "terminal-resize",
  "terminal-start",
  "terminal-write",
  "thread-checkpoint-revert",
  "thread-close",
  "thread-command",
  "thread-goal",
  "thread-interrupt",
  "thread-runtime-command",
  "thread-runtime-gap-acknowledge",
  "thread-runtime-start",
  "thread-runtime-truncate",
  "thread-send",
  "thread-start-existing",
  "thread-steer-clear",
  "thread-steer-set",
  "thread-transfer-command",
  "thread-transfer-upload",
] as const;

/** Bearer non-GET routes that must stay old-client-usable: read-class POSTs. */
const READ_CLASS_POST_ROUTES = [
  "catalog-membership",
  // Advisory headings only read fenced canonical items; they never write them.
  "thread-item-presentations",
  // Media POSTs only mint, renew or release bounded, volatile read grants.
  // They do not modify project files or start processes; environment grants
  // still require both parent environment authority and child file authority.
  "environment-media-release",
  "environment-media-renew",
  "environment-media-ticket",
  "environment-websocket-ticket",
  "file-media-release",
  "file-media-renew",
  "file-media-ticket",
  "local-image-ticket",
  "profile-core-stats",
  "profile-token-stats",
  "websocket-ticket",
] as const;

describe("route writer-generation admission declarations", () => {
  it("declares the direct writers and reads with new closed schedule variants", () => {
    const declared = REMOTE_HTTP_ROUTES.filter((route) => route.requiresCurrentProtocol);
    expect(declared).toHaveLength(67);
    expect(declared.map((route) => route.id).sort()).toEqual([...DECLARED_WRITER_ROUTES].sort());
  });

  it("declares the flag on bearer writers and incompatible schedule reads", () => {
    for (const route of REMOTE_HTTP_ROUTES) {
      if (!route.requiresCurrentProtocol) continue;
      // The compared object carries the id so a failure names the route.
      expect({ id: route.id, method: route.method, auth: route.auth }).toEqual({
        id: route.id,
        method: route.method,
        auth: "bearer",
      });
      const admitted =
        route.method === "GET"
          ? [
              "schedules-read",
              "schedule-runs-read",
              "automations-snapshot",
              "schedule-run-inbox",
            ].includes(route.id)
          : route.method === "POST" || route.method === "DELETE";
      expect({ id: route.id, admitted }).toEqual({ id: route.id, admitted: true });
    }
  });

  it.each(["procedure-call", "thread-runtime-procedure"])(
    "resolves %s admission by procedure scope",
    (id) => {
      const procedureCall = REMOTE_HTTP_ROUTES.find((route) => route.id === id);
      expect(procedureCall?.scopeResolution).toBe("procedure-defined");
      expect(procedureCall?.requiresCurrentProtocol).toBeUndefined();
    },
  );

  it("keeps exactly the 13 read-class POST exemptions bearer-authenticated", () => {
    expect(READ_CLASS_POST_ROUTES).toHaveLength(13);
    for (const id of READ_CLASS_POST_ROUTES) {
      const route = REMOTE_HTTP_ROUTES.find((candidate) => candidate.id === id);
      expect({ id, method: route?.method, auth: route?.auth }).toEqual({
        id,
        method: "POST",
        auth: "bearer",
      });
      expect(route?.requiresCurrentProtocol).toBeUndefined();
    }
  });

  it("sweeps every non-GET route into the declared or documented-exempt set", () => {
    const nonGet = REMOTE_HTTP_ROUTES.filter((route) => route.method !== "GET");
    const classified = [
      ...DECLARED_WRITER_ROUTES.filter(
        (id) =>
          ![
            "schedules-read",
            "schedule-runs-read",
            "automations-snapshot",
            "schedule-run-inbox",
          ].includes(id),
      ),
      ...READ_CLASS_POST_ROUTES,
      // Volatile preview grants cannot start devices or send input. Control
      // grants additionally enforce operate scope in their host handler.
      "device-attach",
      "device-detach",
      // Feature-v1 capture grants start only owned preview helpers. Device
      // start/input remain on the separately authorized device-action route.
      "device-preview-open",
      "device-preview-renew",
      "device-preview-close",
      "device-preview-websocket-ticket",
      // Auth-free credential mint (pairing-token), admitted before any bearer
      // session exists.
      "token-exchange",
      // Generic dispatch hosting both reads and writes; admission resolves per
      // procedure scope inside the handler, not per route.
      "procedure-call",
      "thread-runtime-procedure",
    ];
    expect(nonGet).toHaveLength(classified.length);
    for (const route of nonGet) {
      expect(classified).toContain(route.id);
    }
  });
});
