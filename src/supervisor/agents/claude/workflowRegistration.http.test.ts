import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  presentRuntimeWorkflow,
  presentRuntimeWorkflowView,
  runtimePresentationDigest,
} from "@/shared/remote/runtimeItemPresentationProjection";
import type SqliteDatabase from "@/shared/sqliteCompat";
import { createMigratedTestDb, startTestHostd } from "../../../../tests/fixtures/hostdTestFixture";
import { legacyWorkflowPayload } from "./workflowRegistration.testFixtures";

let directory: string | undefined;
let db: SqliteDatabase | undefined;
let disposeHostd: (() => Promise<void>) | undefined;

afterEach(async () => {
  await disposeHostd?.();
  disposeHostd = undefined;
  if (db?.open) db.close();
  db = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

async function startPresentationHostd() {
  directory = mkdtempSync(join(tmpdir(), "poracode-presentations-"));
  const dataRoot = join(directory, "data");
  mkdirSync(dataRoot, { recursive: true });
  const dbPath = join(dataRoot, "state.sqlite");
  db = createMigratedTestDb(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.prepare(
    "INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES (?, ?, 'posix', ?, ?)",
  ).run("project-1", "Project", "/tmp/project", "2026-01-01T00:00:00.000Z");
  db.prepare(
    "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES (?, ?, ?, 'claude', '{}', 'idle', 'none', ?, ?)",
  ).run("thread-1", "project-1", "Thread", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");

  const hostd = await startTestHostd({ dataRoot, dbPath, mintPairingToken: true });
  disposeHostd = () => hostd.dispose();

  const exchange = await fetch(new URL("/oauth/token", hostd.httpBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential: hostd.pairingToken,
      scopes: ["session:read"],
      client: { label: "presentation-http", deviceType: "mobile" },
    }),
  });
  expect(exchange.status).toBe(200);
  const { accessToken } = (await exchange.json()) as { accessToken: string };
  return { base: hostd.httpBaseUrl, token: accessToken, db };
}

function seedRuntimePresentationItem(
  database: SqliteDatabase,
  itemId: string,
  type: string,
  payload: unknown,
  threadId = "thread-1",
) {
  database
    .prepare(
      "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload) VALUES (?, ?, ?, ?, 'completed', ?)",
    )
    .run(threadId, itemId, 1, type, JSON.stringify(payload));
}

function postPresentationSources(
  base: string,
  token: string | undefined,
  itemIds: string[],
  threadId = "thread-1",
) {
  return fetch(new URL(`/api/threads/${threadId}/item-presentations`, base), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ itemIds, commands: false }),
  });
}

describe("legacy workflow registration over authenticated HTTP", () => {
  it("recovers an old persisted launch without replacing canonical data or changing V1/V2 reads", async () => {
    const { base, token, db: database } = await startPresentationHostd();
    const payload = legacyWorkflowPayload({
      runId: "old-run",
      transcriptDir: "/session/subagents/workflows/old-run",
      summary: "Review the workspace",
    });
    seedRuntimePresentationItem(database, "old", "tool_call", payload);
    const before = database.prepare("SELECT * FROM thread_runtime_items").all();
    const expectedDigest = runtimePresentationDigest("tool_call", "completed", payload, 3);

    const response = await postPresentationSources(base, token, ["old"]);
    expect(response.status).toBe(200);
    const [source] = (await response.json()) as Array<{
      status: string;
      type: string;
      state: string;
      payload?: unknown;
    }>;
    expect(source).toMatchObject({ status: "ready", type: "tool_call", state: "completed" });

    expect(
      presentRuntimeWorkflow("old", source!.type, source!.state, source!.payload, expectedDigest),
    ).toMatchObject({
      status: "ready",
      header: { workflow: { runId: "old-run", summary: "Review the workspace" } },
    });
    expect(database.prepare("SELECT * FROM thread_runtime_items").all()).toEqual(before);
  });

  it("fences missing, stale and foreign rows and refuses external MCP lookalikes", async () => {
    const { base, token, db: database } = await startPresentationHostd();
    const payload = legacyWorkflowPayload({
      runId: "old-run",
      transcriptDir: "/session/subagents/workflows/old-run",
    });
    seedRuntimePresentationItem(database, "stale", "tool_call", payload);
    const mcp = { ...payload, serverId: "external" };
    seedRuntimePresentationItem(database, "mcp", "tool_call", mcp);
    database
      .prepare(
        "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at) VALUES (?, ?, ?, 'claude', '{}', 'idle', 'none', ?, ?)",
      )
      .run("other", "project-1", "Other", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    seedRuntimePresentationItem(database, "foreign", "tool_call", payload, "other");

    const response = await postPresentationSources(base, token, ["stale", "mcp", "foreign"]);
    expect(response.status).toBe(200);
    const sources = (await response.json()) as Array<{
      status: string;
      reason?: string;
      type?: string;
      state?: string;
      payload?: unknown;
    }>;
    expect(sources[2]).toEqual({ status: "unavailable", reason: "missing" });
    expect(
      presentRuntimeWorkflow(
        "stale",
        sources[0]!.type!,
        sources[0]!.state!,
        sources[0]!.payload,
        "0".repeat(64),
      ),
    ).toMatchObject({ reason: "changed" });
    expect(
      presentRuntimeWorkflow(
        "mcp",
        sources[1]!.type!,
        sources[1]!.state!,
        sources[1]!.payload,
        runtimePresentationDigest("tool_call", "completed", mcp, 3),
      ),
    ).toMatchObject({ reason: "unsupported" });

    expect((await postPresentationSources(base, undefined, ["stale"])).status).toBe(401);
  });

  it("reads the full viewer only on V4, preserves old reads and fences changed scripts", async () => {
    const { base, token, db: database } = await startPresentationHostd();
    const payload = {
      ...legacyWorkflowPayload({
        runId: "old-run",
        transcriptDir: "/session/subagents/workflows/old-run",
      }),
      args: {
        script:
          "const meta = { description: 'Review', phases: [{title: 'Inspect'}, {title: 'Verify'}] };",
      },
    };
    seedRuntimePresentationItem(database, "viewer", "tool_call", payload);
    const before = database.prepare("SELECT * FROM thread_runtime_items").all();
    const digest = runtimePresentationDigest("tool_call", "completed", payload, 4);

    const response = await postPresentationSources(base, token, ["viewer"]);
    expect(response.status).toBe(200);
    const [source] = (await response.json()) as Array<{
      type: string;
      state: string;
      payload?: unknown;
    }>;
    expect(
      presentRuntimeWorkflowView("viewer", source!.type, source!.state, source!.payload, digest),
    ).toMatchObject({
      status: "ready",
      header: {
        workflowView: {
          description: "Review",
          phases: [{ title: "Inspect" }, { title: "Verify" }],
          runId: "old-run",
        },
      },
    });
    expect(database.prepare("SELECT * FROM thread_runtime_items").all()).toEqual(before);

    database
      .prepare("UPDATE thread_runtime_items SET payload = ? WHERE item_id = ?")
      .run(JSON.stringify({ ...payload, args: { script: "changed" } }), "viewer");
    const updatedResp = await postPresentationSources(base, token, ["viewer"]);
    expect(updatedResp.status).toBe(200);
    const [updated] = (await updatedResp.json()) as Array<{
      type: string;
      state: string;
      payload?: unknown;
    }>;
    expect(
      presentRuntimeWorkflowView("viewer", updated!.type, updated!.state, updated!.payload, digest),
    ).toMatchObject({ status: "unavailable", reason: "changed" });
    expect((await postPresentationSources(base, undefined, ["viewer"])).status).toBe(401);
  });
});
