import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
} from "@/shared/remote";
import { canonicalToolPresentationCatalog } from "@/shared/canonicalToolPresentation";
import {
  presentRuntimeCommand,
  presentRuntimeMcpTool,
  presentRuntimeWorkflow,
  presentRuntimeWorkflowView,
  presentRuntimeToolBody,
  runtimePresentationDigest,
} from "@/shared/remote/runtimeItemPresentationProjection";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { REMOTE_HTTP_ROUTES, type RemoteHttpRouteId } from "@/shared/remote/contract/routes";
import { pickRemoteSettings } from "@/shared/remote/protocol/wire";
import { defaultSharedSettings } from "@/shared/settings";
import {
  createMigratedTestDb,
  startTestHostd,
  type StartedTestHostd,
} from "../fixtures/hostdTestFixture";
import { exchangeToken } from "./helpers/testClient";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

const script = `const meta = { description: 'From script', phases: [{ title: 'Review', detail: 'Check' }] }
const tasks = [{ key: 'http' }, { key: 'events' }]
pipeline(tasks, t => agent(prompt(t), { label: 'review:' + t.key, phase: 'Review', model: 'test' }))`;
const legacy = {
  name: "Workflow",
  result: "Summary: Old\nRun ID: a\nTranscript dir: /project/subagents/workflows/a",
  args: { script },
};
const structured = {
  name: "Workflow",
  workflow: {
    name: "audit",
    summary: "Review",
    runId: "b",
    transcriptDir: "C:\\work\\subagents\\workflows\\b\\",
    liveDescriptions: ["Review: first", "Review: first", "other: ignored"],
  },
  args: { script: "const meta = { phases: [{ title: 'Review' }] }" },
};
const projections = [
  {
    version: 1,
    project: presentRuntimeCommand,
    type: "command_execution",
    payloads: [
      ...[
        "/bin/zsh -lc \"sed -n '2,9p' src/東京.ts\"",
        "pwsh -Command 'Get-Content -LiteralPath C:\\work\\App.tsx'",
        "Get-Content -Path a.ts | Select-Object -Skip 3 -First 5",
        "$lines = Get-Content a.ts; $lines[430..490]",
        "nl -ba src/a.ts | sed -n '1,260p'",
        "cat f | head -n 40",
        "rg -n -e 'view state' -e 'active' /work/project/src",
        "rg -n '^' src/file | Select-Object -First 2",
        "find src -type f -name '*.ts'",
        "ls -la",
        "npm run lint",
        "git status --short",
        "pnpm exec oxfmt src/a.ts",
        "npm exec\u2003oxfmt src/file.ts",
        "yarn add typescript",
        "npm config get registry",
        "echo ready",
      ].map((command) => ({ command, cwd: "/project root" })),
      { args: { command: "git diff" }, exitCode: 1, durationMs: 3.25 },
      {
        actions: [
          { kind: "read", path: "a.ts" },
          { kind: "search", query: "x" },
        ],
        status: "error",
      },
      {
        actions: [
          { kind: "read", path: "a.ts" },
          { kind: "read", name: "B" },
        ],
      },
      { actions: [{ kind: "future" }], command: "git status" },
    ],
  },
  {
    version: 2,
    project: presentRuntimeMcpTool,
    type: "mcp_tool_call",
    payloads: [
      {
        name: "mcp__claude_ai_plugin_store_file_system__read",
        status: "error",
        args: { private: "never returned" },
      },
      { name: "my_tool-mcp-server-get" },
      { name: "open", serverId: "local_server" },
      { name: "ordinary" },
      { name: "open", serverId: "s".repeat(4096) },
    ],
  },
  {
    version: 3,
    project: presentRuntimeWorkflow,
    type: "tool_call",
    payloads: [
      legacy,
      structured,
      { ...legacy, serverId: "other" },
      { ...legacy, workflow: { runId: ".." } },
    ],
  },
  {
    version: 4,
    project: presentRuntimeWorkflowView,
    type: "dynamic_tool_call",
    payloads: [legacy, structured, { name: "Workflow", args: { script } }, { name: "ordinary" }],
  },
  {
    version: 5,
    project: presentRuntimeToolBody,
    type: "tool_call",
    payloads: [
      ...[
        null,
        "  **Notes**  ",
        "<tool_use_error>cancelled</tool_use_error>",
        { contents: [{ text: "a" }, { text: "b" }] },
        { text: '{"answer":42}' },
        {
          result: {
            findings: [
              { title: "File", summary: "first", active: false, count: 0, ref: null },
              { title: "Second", note: "two" },
            ],
          },
        },
        [
          { category: "A", other: 7 },
          { category: "B", other: [1, 2] },
        ],
        { "\ue000": false, "🚀": 1.25 },
      ].map((result) => ({ name: "Workflow", status: "success", result })),
      { name: "Workflow", status: "running" },
      { name: "Workflow", serverId: "other" },
    ],
  },
] as const;

describe.each(["desktop", "helper"])("remote protocol against %s hostd", (mode) => {
  const scheduleId = randomUUID();
  const runId = randomUUID();
  let root: string;
  let host: StartedTestHostd;
  let api: RemoteDesktopClient;
  let accessToken: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "poracode-protocol-"));
    const db = createMigratedTestDb(join(root, "state.sqlite"));
    try {
      const now = "2026-01-01T00:00:00.000Z";
      db.prepare(
        "INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES ('p','test','local',?,?)",
      ).run(root, now);
      db.prepare(`INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                  VALUES ('t','p','test','codex','{"model":"sample"}','idle','none',?,?)`).run(
        now,
        now,
      );
      db.prepare(`INSERT INTO threads(id,project_id,title,agent_kind,config,status,attention,created_at,updated_at)
                  VALUES ('display','p','history','codex','{"model":"sample"}','idle','none',?,?)`).run(
        now,
        now,
      );
      const display =
        db.prepare(`INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
                  VALUES ('display',?,?,?,'completed',?,'{}')`);
      let position = 0;
      for (const { version, type, payloads } of projections) {
        payloads.forEach((payload, index) =>
          display.run(`v${version}-${index}`, ++position, type, JSON.stringify(payload)),
        );
      }
      display.run(
        "large",
        ++position,
        "command_execution",
        JSON.stringify({ actions: Array(16384).fill(null) }),
      );
      display.run("broken", ++position, "command_execution", "{");
      const item =
        db.prepare(`INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams)
                               VALUES ('t',?,?,?,'completed',?,'{}')`);
      const data = `data:image/png;base64,${png.toString("base64")}`;
      const hash = createHash("sha256").update(data).digest("hex");
      item.run(
        "image",
        1,
        "user_message",
        JSON.stringify({
          content: [
            { kind: "image", data },
            {
              kind: "image",
              data: { $poracodeInlineImageBlob: 1, hash, mime: "image/png", bytes: data.length },
            },
          ],
        }),
      );
      db.prepare(`INSERT INTO runtime_inline_image_blobs(blob_hash,encoding,header,mime,raw_bytes,inline_utf8_bytes)
                  VALUES (?,'data_url','data:image/png;base64,','image/png',?,?)`).run(
        hash,
        png,
        data.length,
      );
      db.prepare(`INSERT INTO thread_runtime_item_image_refs(thread_id,item_id,path_json,blob_hash)
                  VALUES ('t','image','["content",1,"data"]',?)`).run(hash);
      item.run("tool", 2, "tool_call", "{}");
      db.prepare(`INSERT INTO scheduled_tasks(id,name,prompt,agent_kind,config,recurrence,enabled,last_status,created_at,updated_at)
                  VALUES (?,'test','test','codex','{"model":"sample"}','{"kind":"hourly","minute":0}',0,'succeeded',?,?)`).run(
        scheduleId,
        now,
        now,
      );
      db.prepare(`INSERT INTO scheduled_task_runs(id,schedule_id,thread_id,started_at,completed_at,status,result,unread)
                  VALUES (?,?,'t',?,?,'succeeded',?,1)`).run(
        runId,
        scheduleId,
        now,
        now,
        JSON.stringify({
          outcome: "findings",
          summary: "done",
          severity: "warning",
          changedFiles: [],
          stopReason: null,
        }),
      );
    } finally {
      db.close();
    }
    host = await startTestHostd({
      dataRoot: root,
      extraArgs: ["--host-mode", mode],
      env: { PORACODE_HELPER_BACKEND: "", PORACODE_PINNED_SERVICE_V2: "" },
    });
    if (!host.pairingToken) throw new Error("Missing host pairing token");
    const token = await exchangeToken(host.httpBaseUrl, host.pairingToken);
    if (token.status !== 200) throw new Error(`Token exchange failed with HTTP ${token.status}`);
    accessToken = token.accessToken;
    api = new RemoteDesktopClient(host.httpBaseUrl, accessToken);
  });

  afterAll(async () => {
    try {
      await host?.dispose();
    } finally {
      if (root) rmSync(root, { recursive: true, force: true });
    }
  });

  it("advertises the full canonical presentation catalog", async () => {
    expect((await api.environment()).toolPresentation).toEqual(canonicalToolPresentationCatalog());
  });

  it.each(projections)(
    "matches the Node presentation for version $version",
    async ({ version, type, project, payloads }) => {
      const read = (items: { itemId: string; inputDigest: string }[]) =>
        fetch(host.httpBaseUrl + "/api/threads/display/item-presentations?notices=v1", {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
            [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
          },
          body: JSON.stringify({ version, items }),
        });
      const items = payloads.map((payload, index) => ({
        itemId: `v${version}-${index}`,
        inputDigest: runtimePresentationDigest(type, "completed", payload, version),
      }));
      const expected = items.map(({ itemId, inputDigest }, index) =>
        project(itemId, type, "completed", payloads[index], inputDigest),
      );
      expect(expected[0]?.status).toBe("ready");
      const result = await read(items);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ version, items: expected });
      const stale = await read([
        items[1]!,
        { itemId: `v${version}-0`, inputDigest: "0".repeat(64) },
        { itemId: "missing", inputDigest: "0".repeat(64) },
        { itemId: "large", inputDigest: "0".repeat(64) },
        { itemId: "broken", inputDigest: "0".repeat(64) },
      ]);
      expect(await stale.json()).toEqual({
        version,
        items: [
          expected[1],
          { itemId: `v${version}-0`, status: "unavailable", reason: "changed" },
          { itemId: "missing", status: "unavailable", reason: "missing" },
          {
            itemId: "large",
            status: "unavailable",
            reason: version === 1 ? "too_large" : "unsupported",
          },
          { itemId: "broken", status: "unavailable", reason: "unsupported" },
        ],
      });
    },
  );

  const reads = {
    "conversation-search": "?version=1&query=test",
    environment: "",
    "environment-legacy": "",
    "environment-list": "",
    healthz: "",
    metrics: "",
    "shell-snapshot": "?reads=bounded-v1",
    "host-describe": "",
    "project-list": "?reads=bounded-v1",
    "profile-devices": "",
    "mcp-settings-read": "",
    "agent-profiles-read": "",
    "schedules-read": "",
    "automations-snapshot": "?filter=all",
    "pr-watch-read": "?projectId=p&prNumber=1",
    "browser-state": "",
    "push-config": "",
    "thread-list": "?reads=bounded-v1",
    "experiment-state": "",
  } satisfies Partial<Record<RemoteHttpRouteId, string>>;

  it.each(Object.entries(reads))("matches the %s response schema", async (id, query) => {
    const route = REMOTE_HTTP_ROUTES.find((entry) => entry.id === id);
    if (route?.method !== "GET" || !route.response.jsonSchema)
      throw new Error(`Missing GET contract for ${id}`);
    const response = await fetch(host.httpBaseUrl + route.path + query, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },
    });
    expect(response.status).toBe(200);
    route.response.jsonSchema.parse(await response.json());
  });

  it("returns complete settings for a fresh profile and sparse edits", async () => {
    const defaults = await api.settings();
    // The host projects its live selection alongside the persisted settings.
    const { experimentalRuntime, ...preferences } = defaults;
    expect(pickRemoteSettings(defaultSharedSettings)).toMatchObject(preferences);
    expect(preferences).toMatchObject({ bloodHelpersBackend: "rust", bloodFrontend: false });
    expect(experimentalRuntime).toEqual({
      requestedBackend: "rust",
      activeBackend: "rust",
      available: expect.any(Boolean),
      experimentalBuild: expect.any(Boolean),
      environmentOverride: false,
      frontendAvailable: false,
      helpers: expect.any(Array),
    });
    const updated = await api.updateSettings({ prMergeMethod: "rebase" });
    expect(updated).toEqual({ ...defaults, prMergeMethod: "rebase" });
    expect(await api.settings()).toEqual(updated);
    const saved = JSON.parse(readFileSync(join(host.dataRoot, "settings.json"), "utf8"));
    expect(saved).toHaveProperty("prMergeMethod", "rebase");
    expect(saved).not.toHaveProperty("experimentalRuntime");
  });

  it("keeps memory sync disabled on a fresh profile", async () => {
    const response = await fetch(host.httpBaseUrl + "/api/memory/sync", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      },
      body: JSON.stringify({ entries: [], tombstones: [] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      synced: false,
      state: { entries: [], tombstones: [] },
    });
  });

  it("refuses missing environments and expired device sessions in the native services", async () => {
    await expect(api.getEnvironment(randomUUID())).rejects.toMatchObject({ status: 404 });
    const sessionId = randomUUID();
    const expired = { status: 410, code: "device_session_expired" };
    await expect(api.deviceFrame("t", sessionId)).rejects.toMatchObject(expired);
    await expect(api.inspectDevice("t", sessionId)).rejects.toMatchObject(expired);
    await expect(
      api.deviceAction("t", sessionId, { kind: "tap", frameId: randomUUID(), x: 0, y: 0 }),
    ).rejects.toMatchObject(expired);
  });

  it("refuses a video stream without an active device preview", async () => {
    const url = new URL(
      `/api/threads/t/devices/${randomUUID()}/preview/v1/vendor/serve-sim/helper/fixture/stream.avcc`,
      host.httpBaseUrl,
    );
    url.searchParams.set("previewId", randomUUID());
    const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` } });
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ error: { code: "device_preview_expired" } });
  });

  it("limits run history to the requested schedule", async () => {
    expect(await api.scheduleRuns(scheduleId)).toMatchObject([{ id: runId, scheduleId }]);
    expect(await api.scheduleRuns(randomUUID())).toEqual([]);
  });

  it("returns inbox runs in the client envelope", async () => {
    expect(await api.scheduleRunInbox({ filter: "unread" })).toMatchObject([{ id: runId }]);
    expect(await api.scheduleRunInbox({ filter: "archived" })).toEqual([]);
  });

  it("round-trips an octet-stream attachment through the preview route", async () => {
    const path = await api.uploadAttachment({
      threadId: "t",
      fileName: "clipboard.png",
      data: png,
    });
    const preview = await api.fetchTicketedImageBytes(
      `/api/files/image?path=${encodeURIComponent(path)}`,
      new AbortController().signal,
    );
    expect(Buffer.from(preview.bytes)).toEqual(png);
  });

  it("advertises chunked uploads and accepts a chunk and cancellation", async () => {
    const capability = (await api.environment()).capabilities?.chunkedAttachmentUpload;
    expect(capability?.versions).toContain(1);
    const input = { threadId: "t", name: "clipboard.png", size: png.length };
    const upload = await api.createAttachmentUpload(input);
    expect(upload.chunkBytes).toBe(capability?.chunkBytes);
    const result = await api.uploadAttachmentChunk({
      uploadId: upload.uploadId,
      offset: 0,
      data: png,
    });
    expect(result).toMatchObject({ received: png.length, path: expect.any(String) });
    const pending = await api.createAttachmentUpload(input);
    await api.cancelAttachmentUpload(pending.uploadId);
  });

  it.each([0, 1])("resolves inline and blob images by payload index %i", async (index) => {
    const path = encodeURIComponent(JSON.stringify(["content", index, "data"]));
    const image = await api.fetchTicketedImageBytes(
      `/api/threads/t/items/image/image?path=${path}`,
      new AbortController().signal,
    );
    expect(image.contentType).toBe("image/png");
    expect(Buffer.from(image.bytes)).toEqual(png);
  });

  it.each([
    ["[]", 400],
    ['["content",false]', 400],
    ['["content",2,"data"]', 404],
    ['["content",1,"data","hash"]', 404],
  ] as const)("rejects an invalid or missing image reference %s", async (path, status) => {
    await expect(
      api.fetchTicketedImageBytes(
        `/api/threads/t/items/image/image?path=${encodeURIComponent(path)}`,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ status });
  });

  it("negotiates bounded conversation pages and excludes tool calls", async () => {
    const page = await api.boundedThreadConversationItems({ threadId: "t" });
    expect(page.items.map((item) => item.id)).toEqual(["image"]);
    expect(page.nextCursor).toBeNull();
  });

  it("keeps the explicit null cursor on the last runtime page", async () => {
    const page = await api.threadRuntimeItemsPage({ threadId: "t", limit: 1 });
    expect(page.items.map((item) => item.id)).toEqual(["tool"]);
    expect(page.nextCursor).toBe(2);
    const last = await api.threadRuntimeItemsPage({ threadId: "t", limit: 1, beforePosition: 2 });
    expect(last.items.map((item) => item.id)).toEqual(["image"]);
    expect(last.nextCursor).toBeNull();
  });
});
