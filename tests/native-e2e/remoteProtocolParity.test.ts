import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
} from "@/shared/remote";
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
    host = await startTestHostd({ dataRoot: root, extraArgs: ["--host-mode", mode] });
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
    expect(pickRemoteSettings(defaultSharedSettings)).toMatchObject(defaults);
    const updated = await api.updateSettings({ prMergeMethod: "rebase" });
    expect(updated).toEqual({ ...defaults, prMergeMethod: "rebase" });
    expect(await api.settings()).toEqual(updated);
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
