import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as S from "./test-support";
import { OpenCode } from "@opencode/client";
import { createData } from "@opencode/client/solid";
import { fileURLToPath } from "node:url";
import { createRoot } from "solid-js";
import type { CreateDataInput } from "@opencode/client/solid";

test("generated client request table: supported ops answer the declared contract", async () => {
  // The generated client, not protocol/openapi.json, is the real contract —
  // a missing route hangs or 404s silently, a wrong status or missing body
  // makes the client throw (the /undo interrupt bug).
  const source = await Bun.file(
    fileURLToPath(
      new URL("../../../opencode/packages/client/src/promise/generated/client.ts", import.meta.url),
    ),
  ).text();
  const operations = [
    ...source.matchAll(
      /method:\s*"([A-Z]+)",\s*path:\s*`([^`]+)`,[\s\S]*?successStatus:\s*(\d+),[\s\S]*?empty:\s*(true|false)/gu,
    ),
  ].map((match) => ({
    method: match[1]!,
    path: match[2]!,
    status: Number(match[3]),
    empty: match[4] === "true",
  }));
  expect(operations.length).toBeGreaterThan(100);
  expect(operations).toHaveLength([...source.matchAll(/method:\s*"[A-Z]+",\s*path:/gu)].length);
  // Host-only and unsupported operations must return 404. Group by path so
  // a new generated operation always needs an explicit compatibility decision.
  const unimplemented = new Set([
    "GET /api/agent/${encodeURIComponent(input.agentID)}",
    "GET /api/config/shell",
    "GET /api/credential",
    "POST /api/credential",
    "PATCH /api/credential/${encodeURIComponent(input.credentialID)}",
    "DELETE /api/credential/${encodeURIComponent(input.credentialID)}",
    "POST /api/credential/${encodeURIComponent(input.credentialID)}/activate",
    "POST /api/debug/heap-dump",
    "GET /api/debug/location",
    "DELETE /api/debug/location",
    "GET /api/experimental/artifacts",
    "POST /api/experimental/artifacts",
    "GET /api/experimental/artifacts/${encodeURIComponent(input.artifactID)}",
    "PATCH /api/experimental/artifacts/${encodeURIComponent(input.artifactID)}",
    "DELETE /api/experimental/artifacts/${encodeURIComponent(input.artifactID)}",
    "GET /api/experimental/artifacts/${encodeURIComponent(input.artifactID)}/view/${encodePath(input.path)}",
    "GET /api/experimental/artifacts/providers",
    "POST /api/experimental/automation",
    "GET /api/experimental/automation",
    "GET /api/experimental/automation/${encodeURIComponent(input.automationID)}",
    "PATCH /api/experimental/automation/${encodeURIComponent(input.automationID)}",
    "DELETE /api/experimental/automation/${encodeURIComponent(input.automationID)}",
    "POST /api/experimental/automation/${encodeURIComponent(input.automationID)}/pause",
    "POST /api/experimental/automation/${encodeURIComponent(input.automationID)}/resume",
    "POST /api/experimental/automation/${encodeURIComponent(input.automationID)}/run",
    "GET /api/experimental/blob",
    "POST /api/experimental/blob",
    "GET /api/experimental/blob/${encodeURIComponent(input.blobID)}",
    "PATCH /api/experimental/blob/${encodeURIComponent(input.blobID)}",
    "DELETE /api/experimental/blob/${encodeURIComponent(input.blobID)}",
    "GET /api/experimental/blob/${encodeURIComponent(input.blobID)}/content",
    "GET /api/experimental/browser/tunnel",
    "POST /api/experimental/client-mcp/token",
    "PATCH /api/experimental/config",
    "POST /api/experimental/fs/watch",
    "DELETE /api/experimental/fs/watch",
    "POST /api/experimental/fs/write",
    "POST /api/experimental/generate/decisions",
    "POST /api/experimental/generate/image",
    "POST /api/experimental/generate/speech",
    "POST /api/experimental/generate/text",
    "POST /api/experimental/generate/transcription",
    "POST /api/experimental/generate/video",
    "GET /api/experimental/generate/video/${encodeURIComponent(input.id)}",
    "POST /api/experimental/integration/wellknown",
    "POST /api/experimental/job/${encodeURIComponent(input.id)}/cancel",
    "GET /api/experimental/machine",
    "POST /api/experimental/machine",
    "DELETE /api/experimental/machine/${encodeURIComponent(input.name)}",
    "POST /api/experimental/machine/${encodeURIComponent(input.name)}/update",
    "GET /api/experimental/machine/file/list",
    "GET /api/experimental/machine/file/read",
    "POST /api/experimental/machine/file/ticket",
    "PUT /api/experimental/mcp/${encodeURIComponent(input.server)}",
    "DELETE /api/experimental/mcp/${encodeURIComponent(input.server)}",
    "POST /api/experimental/mcp/${encodeURIComponent(input.server)}/app/call",
    "POST /api/experimental/mcp/${encodeURIComponent(input.server)}/app/resource",
    "GET /api/experimental/media/${encodeURIComponent(input.hash)}",
    "GET /api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}",
    "PUT /api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}",
    "DELETE /api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}",
    "POST /api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}/connect-token",
    "GET /api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}/snapshot",
    "POST /api/experimental/persistent-pty/handoff",
    "POST /api/experimental/persistent-pty/shutdown",
    "GET /api/experimental/push",
    "PUT /api/experimental/push/device/${encodeURIComponent(input.deviceID)}",
    "DELETE /api/experimental/push/device/${encodeURIComponent(input.deviceID)}",
    "PATCH /api/experimental/push/device/${encodeURIComponent(input.deviceID)}",
    "PUT /api/experimental/push/device/${encodeURIComponent(input.deviceID)}/session/${encodeURIComponent(input.sessionID)}",
    "DELETE /api/experimental/push/device/${encodeURIComponent(input.deviceID)}/session/${encodeURIComponent(input.sessionID)}",
    "PUT /api/experimental/push/session/${encodeURIComponent(input.sessionID)}",
    "DELETE /api/experimental/push/session/${encodeURIComponent(input.sessionID)}",
    "PUT /api/experimental/push/settings",
    "GET /api/experimental/session/${encodeURIComponent(input.sessionID)}/asset",
    "GET /api/experimental/session/${encodeURIComponent(input.sessionID)}/context/raw",
    "GET /api/experimental/session/${encodeURIComponent(input.sessionID)}/context/usage",
    "GET /api/experimental/session/${encodeURIComponent(input.sessionID)}/instructions/entries",
    "PUT /api/experimental/session/${encodeURIComponent(input.sessionID)}/instructions/entries/${encodeURIComponent(input.key)}",
    "DELETE /api/experimental/session/${encodeURIComponent(input.sessionID)}/instructions/entries/${encodeURIComponent(input.key)}",
    "GET /api/experimental/session/${encodeURIComponent(input.sessionID)}/log",
    "POST /api/experimental/session/${encodeURIComponent(input.sessionID)}/side",
    "GET /api/experimental/session/${encodeURIComponent(input.sessionID)}/side",
    "GET /api/experimental/session/${encodeURIComponent(input.sessionID)}/side/metadata",
    "POST /api/experimental/session/${encodeURIComponent(input.sessionID)}/skill",
    "POST /api/experimental/session/${encodeURIComponent(input.sessionID)}/terminal",
    "GET /api/experimental/session/${encodeURIComponent(input.sessionID)}/terminal/read",
    "POST /api/experimental/session/import",
    "GET /api/experimental/session/stats",
    "GET /api/experimental/skill/${encodeURIComponent(input.skillID)}/file/${encodePath(input.path)}",
    "POST /api/experimental/space/reset",
    "POST /api/experimental/space/subscribe",
    "POST /api/experimental/space/sync",
    "POST /api/experimental/space/unsubscribe",
    "POST /api/experimental/space/write",
    "GET /api/experimental/usage/limits",
    "GET /api/experimental/voice/models",
    "POST /api/experimental/voice/session",
    "GET /api/integration/${encodeURIComponent(input.integrationID)}",
    "POST /api/integration/${encodeURIComponent(input.integrationID)}/connect/command",
    "GET /api/integration/${encodeURIComponent(input.integrationID)}/connect/command/${encodeURIComponent(input.attemptID)}",
    "DELETE /api/integration/${encodeURIComponent(input.integrationID)}/connect/command/${encodeURIComponent(input.attemptID)}",
    "POST /api/integration/${encodeURIComponent(input.integrationID)}/connect/external",
    "POST /api/integration/${encodeURIComponent(input.integrationID)}/connect/key",
    "POST /api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth",
    "GET /api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}",
    "DELETE /api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}",
    "POST /api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}/complete",
    "POST /api/pair",
    "GET /api/permission/request",
    "GET /api/permission/saved",
    "PATCH /api/permission/saved/${encodeURIComponent(input.id)}",
    "DELETE /api/permission/saved/${encodeURIComponent(input.id)}",
    "GET /api/plugin",
    "POST /api/plugin/check",
    "GET /api/plugin/gui",
    "POST /api/plugin/update",
    "PATCH /api/project/${encodeURIComponent(input.projectID)}",
    "GET /api/provider/${encodeURIComponent(input.providerID)}",
    "GET /api/pty",
    "POST /api/pty",
    "GET /api/pty/${encodeURIComponent(input.ptyID)}",
    "PUT /api/pty/${encodeURIComponent(input.ptyID)}",
    "DELETE /api/pty/${encodeURIComponent(input.ptyID)}",
    "POST /api/pty/${encodeURIComponent(input.ptyID)}/connect-token",
    "POST /api/rpc/${encodeURIComponent(input.rpcID)}/${encodeURIComponent(input.method)}",
    "GET /api/session/${encodeURIComponent(input.sessionID)}/context",
    "GET /api/session/${encodeURIComponent(input.sessionID)}/diff",
    "POST /api/session/${encodeURIComponent(input.sessionID)}/form",
    "POST /api/session/${encodeURIComponent(input.sessionID)}/generate",
    "POST /api/session/${encodeURIComponent(input.sessionID)}/permission",
    "POST /api/session/${encodeURIComponent(input.sessionID)}/synthetic",
    "POST /api/websearch",
    "GET /auth/connect/${encodeURIComponent(input.code)}",
  ]);
  // Exceptions that cannot exercise the generated success path in this fixture.
  const fixtureBound = new Map<string, string>([
    [
      "POST /api/session/${encodeURIComponent(input.sessionID)}/shell",
      "needs a host shell command",
    ],
    ["DELETE /api/worktree", "unsupported, matches the generic worktree fallback"],
    ["POST /api/session/${encodeURIComponent(input.sessionID)}/fork", "needs the host fork path"],
    ["POST /api/session/${encodeURIComponent(input.sessionID)}/move", "needs a listed worktree"],
    ["POST /api/worktree", "needs a gitAddWorktree result"],
    ["POST /api/vcs/init", "intentionally unsupported"],
    ["GET /api/vcs", "needs a git snapshot fixture"],
    ["GET /api/vcs/base", "needs a git snapshot fixture"],
    ["GET /api/vcs/status", "needs a git snapshot fixture"],
    ["GET /api/vcs/branch", "needs a git snapshot fixture"],
    ["GET /api/vcs/diff", "needs a git snapshot fixture"],
    [
      "POST /api/session/${encodeURIComponent(input.sessionID)}/revert/stage",
      "needs a real user message + checkpoint",
    ],
    [
      "PATCH /api/session/${encodeURIComponent(input.sessionID)}/inbox/${encodeURIComponent(input.inboxID)}",
      "needs a live steer/queue entry",
    ],
    [
      "GET /api/session/${encodeURIComponent(input.sessionID)}/message/${encodeURIComponent(input.messageID)}",
      "needs a mapped persisted message",
    ],
    [
      "GET /api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}",
      "needs a live pending form",
    ],
    [
      "POST /api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}/reply",
      "needs a live pending form",
    ],
    [
      "DELETE /api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}",
      "needs a live pending form",
    ],
    [
      "GET /api/session/${encodeURIComponent(input.sessionID)}/permission/${encodeURIComponent(input.requestID)}",
      "needs a live pending permission",
    ],
    [
      "POST /api/session/${encodeURIComponent(input.sessionID)}/permission/${encodeURIComponent(input.requestID)}/reply",
      "needs a live pending permission",
    ],
    ["GET /api/shell/${encodeURIComponent(input.id)}", "needs a seeded background task"],
    ["GET /api/shell/${encodeURIComponent(input.id)}/output", "needs a seeded background task"],
    ["DELETE /api/shell/${encodeURIComponent(input.id)}", "needs a seeded background task"],
    ["POST /api/shell", "intentionally 501 until user shells land"],
    ["GET /api/fs/read/${encodePath(input.path)}", "needs a readable path"],
    ["GET /api/fs/list", "needs a real directory on disk"],
    ["GET /api/fs/find", "needs a real directory on disk"],
  ]);
  const bodies = new Map<string, string>([
    [
      "POST /api/session/${encodeURIComponent(input.sessionID)}/model",
      JSON.stringify({ model: { providerID: "codex", id: "m1" } }),
    ],
    [
      "POST /api/session/${encodeURIComponent(input.sessionID)}/agent",
      JSON.stringify({ agent: "build" }),
    ],
    [
      "POST /api/session/${encodeURIComponent(input.sessionID)}/command",
      JSON.stringify({ name: "compact", text: "" }),
    ],
    [
      "POST /api/session/${encodeURIComponent(input.sessionID)}/prompt",
      JSON.stringify({ text: "hi" }),
    ],
  ]);
  const client = S.promptClient({
    sendThreadInput: async () => ({}),
    sendThreadCommand: async () => ({}),
    callRemoteProcedure: async (name: string) =>
      name === "gitListWorktrees" ? { worktrees: [] } : null,
    agentSlashCommands: async () => ({ commands: [{ id: "compact" }] }),
  });
  const home = await mkdtemp(join(tmpdir(), "poracode-tui-contract-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const { value } = S.router(client, home);
  // The cancel route requires a real pending ID. A stale ID is a conflict.
  value.handleRemoteEvent({
    type: "thread-follow-up-queue",
    threadId: "thread-1",
    queue: { items: [{ id: "x", prompt: "later", stagedAt: 1 }] },
  });

  // Top-level body shape per startup GET the vendored UI reads — "map" = a
  // server-keyed record, "array" = a JSON array, a list = required object keys.
  const shapes = new Map<string, "array" | "map" | string[]>([
    ["GET /api/mcp", ["location", "data"]],
    ["GET /api/session", ["data", "cursor"]],
    ["GET /api/provider", ["data"]],
    ["GET /api/integration", ["data"]],
    ["GET /api/agent", ["data"]],
    ["GET /api/model", ["location", "data"]],
    ["GET /api/experimental/flag", ["location", "data"]],
    ["GET /api/experimental/job", ["data"]],
    ["GET /api/config", "array"],
    ["GET /api/command", ["data"]],
    ["GET /api/skill", ["data"]],
    ["GET /api/project", "array"],
    ["GET /api/vcs", ["location", "data"]],
    ["GET /api/location", "map"],
  ]);
  const failures: string[] = [];
  for (const serialized of new Set(operations.map((entry) => JSON.stringify(entry)))) {
    const op = JSON.parse(serialized) as {
      method: string;
      path: string;
      status: number;
      empty: boolean;
    };
    const key = `${op.method} ${op.path}`;
    if (fixtureBound.has(key)) continue;
    const path = op.path.replaceAll(
      /\$\{encodeURIComponent\(input\.(\w+)\)\}|\$\{encodePath\(input\.(\w+)\)\}/gu,
      (_whole, encoded: string | undefined, plain: string | undefined) =>
        (encoded ?? plain) === "sessionID" ? "ses_thread-1" : "x",
    );
    const body =
      bodies.get(key) ?? (op.method === "GET" || op.method === "DELETE" ? undefined : "{}");
    const response = await value.handle(
      new Request(`http://poracode.invalid${path}`, {
        method: op.method,
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    if (unimplemented.has(key)) {
      expect(response.status, key).toBe(404);
      continue;
    }
    if (response.status !== op.status) {
      failures.push(`${key} -> ${response.status} (expected ${op.status})`);
      continue;
    }
    if (path === "/api/event") continue; // SSE stream — a 200 is the route answering.
    const text = await response.text();
    if (op.empty && text !== "") failures.push(`${key} -> expected an empty body`);
    if (!op.empty && text === "") failures.push(`${key} -> expected a JSON body`);
    // Startup GETs the vendored UI reads must keep their top-level JSON shape —
    // a list-vs-map mismatch crashes the client at boot (the /api/mcp bug).
    const shape = shapes.get(key);
    if (!op.empty && text !== "" && shape) {
      const parsed = JSON.parse(text) as unknown;
      if (shape === "array" && !Array.isArray(parsed))
        failures.push(`${key} -> expected an array body`);
      if (
        shape === "map" &&
        (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      )
        failures.push(`${key} -> expected a server-keyed map body`);
      if (Array.isArray(shape)) {
        const keys = Object.keys((parsed ?? {}) as Record<string, unknown>);
        for (const required of shape)
          if (!keys.includes(required))
            failures.push(`${key} -> missing top-level key ${required}`);
      }
    }
  }
  expect(failures).toEqual([]);
});

test("the generated client syncs every location catalog, including a second location", async () => {
  const client = S.promptClient({
    callRemoteProcedure: async () => null,
    agentSlashCommands: async () => ({ commands: [] }),
  });
  const { value } = S.router(client);
  // The real generated promise client, driven against the in-process S.router
  // exactly like tui/src/main.ts wires adapter.fetch into the vendored UI.
  const api = OpenCode.make({
    baseUrl: "http://poracode.invalid/",
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      value.handle(new Request(input, init))) as typeof fetch,
  });
  const root = createRoot((close) => {
    const event: CreateDataInput["event"] = {
      on: () => () => undefined,
      listen: () => () => undefined,
    };
    return { data: createData({ api: () => api, directory: "C:/repo", event }), close };
  });
  try {
    // The startup sync reads every location-scoped catalog; a response without
    // a matching location rejects here and the session route loses its composer.
    await root.data.location.sync();
    expect(root.data.location.flags.list()).toEqual({});
    const servers = root.data.location.mcp.server.list();
    expect(servers?.map((server) => server.name).sort()).toEqual([
      "browser",
      "chrome",
      "crossagents",
    ]);
    expect(servers?.find((server) => server.name === "crossagents")?.status.status).toBe(
      "connected",
    );
    // A worktree session syncs its own location; the adapter must echo the
    // requested directory or the data layer keys the catalog somewhere else.
    const worktree = { directory: "D:/worktree" };
    await root.data.location.sync(worktree);
    expect(root.data.location.flags.list(worktree)).toEqual({});
    expect(root.data.location.agent.list(worktree)).toBeDefined();
    expect(
      root.data.location.mcp.server
        .list(worktree)
        ?.map((s) => s.name)
        .sort(),
    ).toEqual(["browser", "chrome", "crossagents"]);
  } finally {
    root.close();
  }
});
