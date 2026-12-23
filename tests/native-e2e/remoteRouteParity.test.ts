import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { REMOTE_COMMAND_ID_HEADER, REMOTE_PROTOCOL_VERSION_HEADER } from "@/shared/remote/protocol";
import {
  remoteHttpErrorSchema,
  remoteWebSocketClientMessageSchema,
  remoteWebSocketServerMessageSchema,
} from "@/shared/remote/protocol/wire";
import { REMOTE_HTTP_ROUTES, type RemoteHttpRouteId } from "@/shared/remote/contract/routes";
import { REMOTE_PROCEDURE_RESULT_FIXTURES } from "@/shared/remote/contract/goldens/procedureFixtures";
import type { RemoteHttpRouteContract } from "@/shared/remote/contract/types";
import { generatedRoute } from "./harness/generatedContract";
import { schemaExample } from "./harness/schemaExamples";
import { FIXTURE_PROJECT_ID, FIXTURE_THREAD_ID } from "./harness/labFixtures";
import { startProtocolHost } from "./helpers/protocolHost";
import { issueTicket, openBufferedSocket } from "./helpers/testClient";
import { CLIENT_WS_FIXTURES } from "./harness/wsFixtures";

const uuid = "123e4567-e89b-42d3-a456-426614174000";
const params: Record<string, string> = {
  threadId: FIXTURE_THREAD_ID,
  projectId: FIXTURE_PROJECT_ID,
  itemId: "item-fixture-assistant",
  kind: "fixture",
  experimentId: "fixture",
  deviceId: "fixture",
};
type Host = Awaited<ReturnType<typeof startProtocolHost>>;

// Stateful cases below, native-only cases in remoteProtocolParity and the
// procedure matrix replace a single generated request for these routes.
const covered = new Set<string>([
  "device-preview-ios-video",
  "file-media-ticket",
  "local-image-ticket",
  "thread-send",
  "thread-runtime-procedure",
  "cross-host-read-relay-register",
  "pr-watch-upsert",
  "pr-watch-scoped-upsert",
  "file-media",
  "file-media-release",
  "file-media-renew",
  "local-image",
  "conversation-search",
  "environment",
  "environment-legacy",
  "environment-list",
  "healthz",
  "metrics",
  "shell-snapshot",
  "host-describe",
  "project-list",
  "profile-devices",
  "mcp-settings-read",
  "agent-profiles-read",
  "schedules-read",
  "automations-snapshot",
  "pr-watch-read",
  "browser-state",
  "push-config",
  "thread-list",
  "experiment-state",
  "attachment-upload",
  "attachment-upload-create",
  "attachment-upload-chunk",
  "attachment-upload-cancel",
  "runtime-image",
  "thread-history-items",
  "thread-history-conversation",
  "settings-read",
  "settings-write",
  "schedule-runs-read",
  "schedule-run-inbox",
  "procedure-call",
] satisfies RemoteHttpRouteId[]);

const methods: Record<string, string> = {
  "agent-slash-commands": "getAgentStatuses",
  "agent-statuses": "getAgentStatuses",
  "browser-command": "browserCommand",
  "mcp-settings-operation": "probeMcpServer",
  "provider-usage": "getProviderUsage",
  "thread-agent-vision": "readAgentVision",
  "thread-start-existing": "startThread",
  "thread-runtime-start": "startThread",
  "thread-runtime-command": "startThread",
  "thread-interrupt": "interruptThread",
  "thread-goal": "controlThreadGoal",
  "thread-close": "closeThread",
  "thread-steer-set": "setPendingSteer",
  "thread-steer-clear": "clearPendingSteer",
  "terminal-start": "startShell",
  "terminal-write": "writeTerminal",
  "terminal-resize": "resizeTerminal",
  "terminal-close": "closeThread",
  "request-resolve": "resolveThreadServerRequest",
};
for (const { id } of REMOTE_HTTP_ROUTES) {
  if (
    /^(device|environment)-/.test(id) &&
    !covered.has(id) &&
    !id.startsWith("environment-media-") &&
    id !== "environment-websocket-ticket"
  ) {
    methods[id] = id.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  }
}
const replies = new Map<string, unknown>();
for (const [id, method] of Object.entries(methods)) {
  const example = schemaExample(generatedRoute(id).response.jsonSchema) as Record<string, unknown>;
  replies.set(method, example);
}
const slashCommands = [{ id: "review", label: "/review" }];
replies.set("getAgentStatuses", {
  windows: [
    {
      kind: params.kind,
      label: "Fixture",
      installed: true,
      authState: "authenticated",
      capabilities: { presentationModes: ["gui"], models: [], slashCommands },
    },
  ],
  wsl: [],
});
replies.set("browserCommand", { tabs: [], activeTabId: null });
replies.set("probeMcpServer", {
  latencyMs: 1,
  environment: { runtime: "host", projectScoped: false },
  status: "available",
  toolCount: 0,
});
replies.set("startThread", { threadId: FIXTURE_THREAD_ID });
replies.set("sendThreadInput", null);
replies.set("readTerminalSnapshot", REMOTE_PROCEDURE_RESULT_FIXTURES.readTerminalSnapshot);
// These routes map the supervisor reply into a different HTTP result.
methods["thread-command"] = "threadCommand";
methods["thread-transfer-command"] = "threadTransferInspectGit";

function routeUrl(fixture: Host, route: RemoteHttpRouteContract) {
  const path = route.path.replace(/\{(\w+)\}/g, (_, key: string) =>
    encodeURIComponent(params[key] ?? uuid),
  );
  const url = new URL(path, fixture.host.httpBaseUrl);
  const query = schemaExample(generatedRoute(route.id).request.querySchema) as Record<
    string,
    unknown
  >;
  if (route.id === "thread-item-presentations")
    Object.assign(query, { maxBytes: 1048576, maxDecodeBytes: 2097152 });
  if (route.id === "thread-transfer-upload")
    Object.assign(query, { total: 5, sha256: "0".repeat(64) });
  if (["thread-history", "thread-turns", "thread-history-prompts"].includes(route.id))
    Object.assign(query, { reads: "bounded-v1", notices: "v1" });
  for (const codec of route.queryCodecs ?? []) {
    if (codec.name in query)
      url.searchParams.set(
        codec.name,
        codec.kind === "JSON-string"
          ? JSON.stringify(query[codec.name])
          : String(query[codec.name]),
      );
  }
  return url;
}
function requestBody(fixture: Host, id: string) {
  const body = schemaExample(generatedRoute(id).request.jsonSchema) as Record<string, unknown>;
  const config = { model: "sample", runtimeVariant: "sdk" };
  const launch = {
    ...(schemaExample(generatedRoute("thread-start-existing").request.jsonSchema) as object),
    config,
    agentKind: "grok",
    projectLocation: fixture.location,
  };
  switch (id) {
    case "experiment-command": {
      const input = body as {
        threads: Record<string, string>[];
        record: { candidates: Record<string, string>[] };
      };
      for (const [index, thread] of input.threads.entries()) {
        const branch = "candidate-" + index;
        Object.assign(thread, { threadId: branch, worktreeBranch: branch });
        Object.assign(input.record.candidates[index]!, {
          threadId: branch,
          worktreeBranch: branch,
          worktreeOwnerToken: branch,
        });
      }
      return input;
    }
    case "thread-runtime-procedure":
      return { procedure: "startThread", payload: launch };
    case "thread-runtime-command":
      return {
        kind: "start",
        projectId: FIXTURE_PROJECT_ID,
        agentKind: "grok",
        config,
        prompt: "",
        presentationMode: "gui",
      };
    case "thread-runtime-start":
      return launch;
    case "thread-start-existing":
    case "terminal-start":
      return { ...body, projectLocation: fixture.location };
    case "thread-command":
      return { kind: "rename", title: "updated" };
    case "project-command":
      return { kind: "add-existing", path: fixture.location.path };
    case "agent-profiles-command":
      return {
        kind: "create",
        payload: {
          driver: "codex",
          id: "profile-fixture",
          displayName: "Fixture",
          config: { homeDir: join(fixture.location.path, "codex-home") },
        },
      };
    case "pr-watch-check":
      return { projectId: FIXTURE_PROJECT_ID, prNumber: 77 };
    case "file-media-ticket":
      return { access: "project", projectLocation: fixture.location, path: "preview.png" };
    case "local-image-ticket":
      return { path: join(fixture.location.path, "preview.png") };
    case "schedule-run-command":
      return { kind: "update-state", payload: { id: uuid, unread: false } };
    case "push-register":
      return { deviceId: "device-fixture-001", platform: "android", deviceToken: "token-fixture" };
    case "push-unregister":
      return { deviceId: "device-fixture-001", platform: "android" };
    case "browser-command":
      return { kind: "create-tab", url: "https://example.test/fixture" };
    default:
      return body;
  }
}

async function checkError(response: Response, status: number, code: string) {
  const body = await response.json();
  expect(response.status).toBe(status);
  expect(remoteHttpErrorSchema.parse(body).error.code).toBe(code);
}

const errors: Partial<Record<RemoteHttpRouteId, [number, string]>> = {
  "environment-media-ticket": [503, "environment_disconnected"],
  "environment-media-renew": [503, "environment_disconnected"],
  "port-forward": [403, "port_not_forwardable"],
  "port-enter": [404, "forward_not_found"],
  "host-update-check": [503, "host_update_unavailable"],
  "host-update-install": [503, "host_update_unavailable"],
  "forward-enter": [503, "forward_browser_unavailable"],
};

describe.each(["desktop", "helper"])("real %s HTTP contract", (mode) => {
  let fixture: Host;
  beforeAll(async () => {
    fixture = await startProtocolHost(mode, ({ type }) => replies.get(type));
  });
  afterAll(async () => fixture?.dispose());
  it.each(REMOTE_HTTP_ROUTES.filter((r) => r.auth === "bearer"))(
    "checks admission before dispatching $id",
    async (route) => {
      const { method } = route;
      const url = routeUrl(fixture, route);
      const start = fixture.calls.length;
      await checkError(
        await fetch(url, { method, headers: { authorization: "Bearer invalid" } }),
        401,
        "invalid_access_token",
      );
      if (route.requiresCurrentProtocol) {
        await checkError(
          await fetch(url, {
            method,
            headers: { ...fixture.headers, [REMOTE_PROTOCOL_VERSION_HEADER]: "0" },
          }),
          409,
          "protocol_version_mismatch",
        );
      }
      expect(fixture.calls).toHaveLength(start);
    },
  );
  it("keeps explicit runtime selections on versioned launch routes", async () => {
    const headers = { ...fixture.headers, "content-type": "application/json" };
    const start = fixture.calls.length;
    const launch = requestBody(fixture, "thread-runtime-start");
    const legacy = requestBody(fixture, "thread-start-existing");
    const command = requestBody(fixture, "thread-runtime-command");
    const check = async (
      path: string,
      input: unknown,
      status = 400,
      code = "thread_runtime_selection_unsupported",
    ) => {
      const response = await fetch(fixture.host.httpBaseUrl + path, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      });
      await checkError(response, status, code);
    };
    await check("/api/threads/start", launch);
    await check("/api/v1/thread-runtime/start", legacy);
    await check("/api/threads/" + FIXTURE_THREAD_ID + "/command", command);
    await check("/api/v1/thread-runtime/" + FIXTURE_THREAD_ID + "/command", {
      kind: "rename",
      title: "blocked",
    });
    await check("/api/git/call", { procedure: "startThread", payload: launch });
    await check(
      "/api/git/call",
      { procedure: "ensureThreadRunning", payload: { ...legacy, threadId: undefined } },
      400,
      "thread_id_required",
    );
    await check("/api/v1/thread-runtime/procedure", { procedure: "startThread", payload: legacy });
    await check(
      "/api/v1/thread-runtime/procedure",
      { procedure: "ensureThreadRunning", payload: launch },
      409,
      "unsupported_runtime_selection",
    );
    await check(
      "/api/v1/thread-runtime/start",
      { ...launch, ensureRunning: true },
      409,
      "unsupported_runtime_selection",
    );
    expect(fixture.calls).toHaveLength(start);
  });
  it("rejects duplicate presentation ids and missing notice support", async () => {
    expect.assertions(6);
    const item = { itemId: params.itemId, inputDigest: "a".repeat(64) };
    const read = (query: string, items: unknown[]) =>
      fetch(
        fixture.host.httpBaseUrl +
          "/api/threads/" +
          FIXTURE_THREAD_ID +
          "/item-presentations" +
          query,
        {
          method: "POST",
          headers: { ...fixture.headers, "content-type": "application/json" },
          body: JSON.stringify({ version: 1, items }),
        },
      );
    await checkError(await read("", [item]), 400, "invalid_notices_capability");
    await checkError(await read("?notices=v1", [item, item]), 400, "invalid_presentation_request");
    await checkError(await read("?notices=v1&maxBytes=1", [item]), 413, "presentation_too_large");
  });
  it("negotiates WebSocket watches and answers a ping after reconnect", async () => {
    const { host, session } = fixture;
    const watch = CLIENT_WS_FIXTURES["terminal-watch-v2"];
    const messages = [
      ...Object.values(CLIENT_WS_FIXTURES).filter((message) => message.type !== "ping"),
      {
        type: "terminal-watch-baseline-ack",
        id: watch.id,
        cursorSync: { version: 2, watchId: watch.cursorSync.watchId, throughCursor: 0 },
      },
      {
        type: "cross-host-read-result",
        requestId: randomUUID(),
        targetThreadId: FIXTURE_THREAD_ID,
        reference: "xhost-thread-read:v2.fixture",
        grantId: randomUUID(),
        outcome: { status: "error", code: "unavailable" },
      },
    ];
    const frames: string[] = [];
    for (const reconnect of [false, true]) {
      const ticket = await issueTicket(host.httpBaseUrl, session.accessToken);
      expect(ticket.status).toBe(200);
      const { ws, next } = openBufferedSocket(host.wsBaseUrl, ticket.ticket, { eventEpoch: true });
      try {
        expect(remoteWebSocketServerMessageSchema.parse(await next())).toMatchObject({
          type: "ready",
          epoch: expect.any(String),
        });
        if (!reconnect)
          for (const message of messages)
            ws.send(JSON.stringify(remoteWebSocketClientMessageSchema.parse(message)));
        ws.send(JSON.stringify(CLIENT_WS_FIXTURES.ping));
        let frame;
        for (;;) {
          frame = remoteWebSocketServerMessageSchema.parse(await next());
          if (frame.type === "pong") break;
          frames.push(frame.type);
        }
        expect(frame.id).toBe(CLIENT_WS_FIXTURES.ping.id);
      } finally {
        ws.close();
      }
    }
    expect(frames).toContain("terminal-watch-result");
  });
  async function send(
    id: RemoteHttpRouteId,
    input: unknown = requestBody(fixture, id),
    commandId: string = randomUUID(),
  ) {
    const route = REMOTE_HTTP_ROUTES.find((r) => r.id === id)!;
    const headers: Record<string, string> = { ...fixture.headers };
    if (route.idempotency) headers[REMOTE_COMMAND_ID_HEADER] = commandId;
    let body: BodyInit | null = null;
    if (route.request.bodyKind === "json") {
      route.request.jsonSchema?.parse(input);
      headers["content-type"] = "application/json";
      body = JSON.stringify(input);
    } else if (route.request.bodyKind === "raw-upload") {
      headers["content-type"] = "application/octet-stream";
      body = Buffer.from([0, 1, 2, 3, 255]);
    }
    return fetch(routeUrl(fixture, route), {
      method: route.method,
      headers,
      body,
      redirect: "manual",
    });
  }

  async function json(id: RemoteHttpRouteId, input?: unknown, commandId?: string) {
    const route = REMOTE_HTTP_ROUTES.find((r) => r.id === id)!;
    const response = await send(id, input, commandId);
    expect(response.status).toBe(route.response.status);
    const value = (await response.json()) as Record<string, unknown>;
    if (!route.response.jsonSchema) throw new Error("Missing response schema for " + id);
    route.response.jsonSchema.parse(value);
    return value;
  }

  it("registers a cross-host read relay only for a matching paired socket", async () => {
    const id = "cross-host-read-relay-register";
    const socketNonce = randomUUID();
    const input = { ...requestBody(fixture, id), socketNonce, targetThreadId: FIXTURE_THREAD_ID };
    const start = fixture.calls.length;
    await checkError(await send(id, input), 409, "relay_registration_refused");
    const ticket = await issueTicket(fixture.host.httpBaseUrl, fixture.session.accessToken);
    expect(ticket.status).toBe(200);
    const { ws, next } = openBufferedSocket(fixture.host.wsBaseUrl, ticket.ticket, {
      crossHostReadRelay: socketNonce,
    });
    try {
      expect(remoteWebSocketServerMessageSchema.parse(await next()).type).toBe("ready");
      await checkError(
        await send(id, { ...input, socketNonce: randomUUID() }),
        409,
        "relay_registration_refused",
      );
      expect(await json(id, input)).toEqual({
        ok: true,
        reference: expect.stringMatching(/^xhost-thread-read:v2\./),
      });
      expect(fixture.calls).toHaveLength(start);
    } finally {
      ws.close();
    }
  });

  it("replays the thread send receipt without resending input", async () => {
    const commandId = randomUUID();
    const start = fixture.calls.length;
    const body = requestBody(fixture, "thread-send");
    expect(await json("thread-send", body, commandId)).toEqual({ ok: true });
    expect(await json("thread-send", body, commandId)).toEqual({ ok: true });
    expect(fixture.calls.slice(start).map((c) => c.type)).toEqual(["sendThreadInput"]);
  });

  it("rejects a missing PR key without checking unrelated watches", async () => {
    const start = fixture.calls.length;
    const response = await fetch(fixture.host.httpBaseUrl + "/api/pr-watches/check", {
      method: "POST",
      headers: { ...fixture.headers, "content-type": "application/json" },
      body: "{}",
    });
    await checkError(response, 400, "invalid_request");
    expect(fixture.calls).toHaveLength(start);
  });

  it("dispatches a versioned start procedure with the selected runtime", async () => {
    const start = fixture.calls.length;
    const response = await send("thread-runtime-procedure");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { threadId: FIXTURE_THREAD_ID } });
    expect(fixture.calls.slice(start)).toMatchObject([
      { type: "startThread", payload: { config: { runtimeVariant: "sdk" } } },
    ]);
  });

  // The source host answers for the repository and account the user reviewed.
  function reviewedPr(input: Record<string, unknown>) {
    return {
      number: input.prNumber,
      state: "open",
      headSha: "0".repeat(40),
      baseBranch: "main",
      source: { ...(input.reviewScope as object), capabilities: { mergeMethods: ["squash"] } },
    };
  }

  it.each(["pr-watch-upsert", "pr-watch-scoped-upsert"] as const)(
    "reads back the %s response",
    async (id) => {
      const input = requestBody(fixture, id) as Record<string, unknown>;
      replies.set("forgeGetPrForBranch", reviewedPr(input));
      try {
        const result = await json(id, input);
        expect(result.watch).toMatchObject(input);
        expect(await json("pr-watch-read")).toEqual(result);
      } finally {
        replies.delete("forgeGetPrForBranch");
      }
    },
  );

  it("refuses a scoped watch when the source host answers for another account", async () => {
    const input = requestBody(fixture, "pr-watch-scoped-upsert") as Record<string, unknown>;
    const pr = reviewedPr(input);
    const account = { forge: "github", host: "https://example.test/fixture", login: "other" };
    const saved = await json("pr-watch-read");
    replies.set("forgeGetPrForBranch", { ...pr, source: { ...pr.source, account } });
    try {
      await checkError(
        await send("pr-watch-scoped-upsert", { ...input, headBranch: "other-branch" }),
        400,
        "invalid_pr_watch",
      );
      expect(await json("pr-watch-read")).toEqual(saved);
    } finally {
      replies.delete("forgeGetPrForBranch");
    }
  });

  it.each(["file-media-ticket", "local-image-ticket"] as const)(
    "serves the real bytes for %s",
    async (id) => {
      const { ticket } = await json(id);
      const media = id === "file-media-ticket";
      const download = new URL(
        media ? "/api/files/media" : "/api/files/image",
        fixture.host.httpBaseUrl,
      );
      const path = join(fixture.location.path, "preview.png");
      if (!media) download.searchParams.set("path", path);
      download.searchParams.set("ticket", String(ticket));
      const bytes = await fetch(download);
      expect(bytes.status).toBe(200);
      expect(Buffer.from(await bytes.arrayBuffer())).toEqual(readFileSync(path));
      if (media) {
        await json("file-media-renew", { ticket });
        await json("file-media-release", { ticket });
        await checkError(await fetch(download), 401, "invalid_media_ticket");
      }
    },
  );

  const expected: Partial<Record<RemoteHttpRouteId, object>> = {
    "agent-slash-commands": { kind: params.kind, commands: slashCommands },
    "memory-sync": { synced: true, state: { entries: [], tombstones: [] } },
    "memory-catalog": {
      result: { enabled: true, learning: false, syncEnabled: true, captureTiming: "settle-2m" },
    },
    "thread-item-presentations": {
      version: 1,
      items: [{ itemId: params.itemId, status: "unavailable", reason: "unsupported" }],
    },
    "thread-transfer-upload": { received: 5 },
  };
  const refusals: typeof errors = {
    ...errors,
    ...(mode === "helper"
      ? { "host-update": [503, "host_update_unavailable"] as [number, string] }
      : {}),
  };
  it.each(REMOTE_HTTP_ROUTES.filter((r) => !covered.has(r.id)))(
    "$method $path ($id)",
    async (route) => {
      const id = route.id as RemoteHttpRouteId;
      const start = fixture.calls.length;
      const refusal = refusals[id];
      if (refusal) return checkError(await send(id), ...refusal);
      if (id === "token-exchange") {
        route.response.jsonSchema!.parse(fixture.session.body);
        return;
      }
      const value = await json(id);
      const dispatched = fixture.calls.slice(start).map((c) => c.type);
      const method = methods[id];
      const fields = expected[id];
      expect({ value, dispatched }).toMatchObject({
        ...(fields ? { value: fields } : {}),
        dispatched: method ? [method] : [],
      });
    },
  );
  it("acknowledges a watch check at once and records its failure on the watch", async () => {
    const input = {
      ...(requestBody(fixture, "pr-watch-scoped-upsert") as Record<string, unknown>),
      watchEnabled: true,
      agentKind: "grok",
      config: { model: "sample" },
    };
    replies.set("forgeGetPrForBranch", reviewedPr(input));
    try {
      await json("pr-watch-scoped-upsert", input);
      replies.set("forgeGetPrForBranch", new Error("source host unavailable"));
      const key = { projectId: FIXTURE_PROJECT_ID, prNumber: 1 };
      expect(await json("pr-watch-check", key)).toEqual({ ok: true });
      await vi.waitFor(
        async () =>
          expect((await json("pr-watch-read")).watch).toMatchObject({
            lastError: expect.stringContaining("source host unavailable"),
          }),
        { timeout: 5_000 },
      );
    } finally {
      replies.delete("forgeGetPrForBranch");
    }
  });

  it("binds incoming project memories only to a matching local HTTP origin", async () => {
    const cwd = fixture.location.path;
    execFileSync("git", ["init", "--quiet"], { cwd });
    execFileSync("git", ["remote", "add", "origin", "https://example.test/Acme/Repo.git"], { cwd });
    const entry = {
      id: randomUUID(),
      scope: "project",
      projectId: "untrusted",
      repoKey: "https://example.test/acme/repo",
      category: "project",
      summary: "Build locally",
      body: "Build locally",
      confidence: 1,
      polarity: "fact",
      quote: null,
      lockedByUser: true,
      pinned: false,
      archived: false,
      usageCount: 0,
      lastUsedAt: null,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
      source: "user",
    };
    const state = await json("memory-sync", { entries: [entry], tombstones: [] });
    expect(state).toMatchObject({
      synced: true,
      state: { entries: [{ ...entry, projectId: FIXTURE_PROJECT_ID }], tombstones: [] },
    });
  });
});
