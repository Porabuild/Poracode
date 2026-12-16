import { afterEach, describe, expect, it } from "vitest";
import { getSqlite } from "@/host/db/connection";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { sqliteAvailable, testThread } from "@/host/db/runtimeItems.testFixtures";
import { runtimeItemPresentationResponseSchema } from "@/shared/contracts/runtimeItemPresentation";
import { runtimePresentationDigest } from "./runtimeItemPresentationProjection";
import {
  cleanupRuntimePresentationFixture,
  startRuntimePresentationFixture as start,
  seedRuntimePresentationItem as seed,
  postRuntimePresentationRead as post,
} from "./runtimeItemPresentation.testFixtures";

afterEach(cleanupRuntimePresentationFixture);

describe.skipIf(!sqliteAvailable)("runtime headings over authenticated HTTP and SQLite", () => {
  async function prepareLegacyMcpRead() {
    const { base, token } = await start();
    const payload = {
      name: "search",
      serverId: "workspace_docs",
      status: "success",
      args: false,
      result: { text: "retained" },
    };
    seed("legacy-mcp", "mcp_tool_call", payload);
    const inputDigest = runtimePresentationDigest("mcp_tool_call", "completed", payload, 2);
    const rows = [{ itemId: "legacy-mcp", inputDigest }];
    return { base, token, rows };
  }

  it("serves legacy persisted MCP rows as unsupported without the V2 opt-in", async () => {
    const { base, token, rows } = await prepareLegacyMcpRead();
    const before = getSqlite().prepare("SELECT * FROM thread_runtime_items").all();
    const legacy = await post(base, token, rows);
    expect(await legacy.json()).toMatchObject({ version: 1, items: [{ reason: "unsupported" }] });
    expect(getSqlite().prepare("SELECT * FROM thread_runtime_items").all()).toEqual(before);
  });
  it("serves legacy persisted MCP rows to the V2 opt-in without rewriting them", async () => {
    const { base, token, rows } = await prepareLegacyMcpRead();
    const before = getSqlite().prepare("SELECT * FROM thread_runtime_items").all();
    const response = await post(base, token, rows, "notices=v1", "thread-1", 2);
    expect(response.status).toBe(200);
    expect(runtimeItemPresentationResponseSchema.parse(await response.json())).toMatchObject({
      version: 2,
      items: [{ header: { tool: { kind: "mcp", title: "workspace docs: search" } } }],
    });
    expect(getSqlite().prepare("SELECT * FROM thread_runtime_items").all()).toEqual(before);
  });
  it("rejects the item-presentation read without a token", async () => {
    const { base, rows } = await prepareLegacyMcpRead();
    expect((await post(base, undefined, rows, "notices=v1", "thread-1", 2)).status).toBe(401);
  });
  it("rejects an unsupported item-presentation protocol version", async () => {
    const { base, token, rows } = await prepareLegacyMcpRead();
    expect((await post(base, token, rows, "notices=v1", "thread-1", 6)).status).toBe(400);
  });
  it("rejects the item-presentation read without a token under operate scope", async () => {
    const { base } = await start(["session:operate"]);
    const rows = [{ itemId: "x", inputDigest: "0".repeat(64) }];
    expect((await post(base, undefined, rows)).status).toBe(401);
  });
  it("rejects the item-presentation read for an operate-only token", async () => {
    const { base, token } = await start(["session:operate"]);
    const rows = [{ itemId: "x", inputDigest: "0".repeat(64) }];
    expect((await post(base, token, rows)).status).toBe(403);
  });

  it("projects the persisted item without changing canonical data", async () => {
    const { base, token } = await start();
    const payload = {
      command: "sed -n '5,12p' src/App.tsx",
      cwd: "/project",
      result: "original body",
      exitCode: 0,
      durationMs: 12,
    };
    seed("read", "command_execution", payload);
    const before = getSqlite().prepare("SELECT * FROM thread_runtime_items").all();
    const inputDigest = runtimePresentationDigest("command_execution", "completed", payload);
    const response = await post(base, token, [{ itemId: "read", inputDigest }]);
    expect(response.status).toBe(200);
    const body = runtimeItemPresentationResponseSchema.parse(await response.json());
    expect(body.items[0]).toMatchObject({
      status: "ready",
      inputDigest,
      header: {
        command: { kind: "view", title: { kind: "view", lines: "5-12" } },
        failed: false,
        durationMs: 12,
      },
    });
    expect(getSqlite().prepare("SELECT * FROM thread_runtime_items").all()).toEqual(before);
  });

  it("refuses stale, missing, foreign and unsupported items individually", async () => {
    const { base, token } = await start();
    seed("changed", "command_execution", { command: "node after.js" });
    seed("assistant", "assistant_message", { text: "response" });
    dbUpsertThread({ ...testThread(), id: "other" }, 1);
    seed("foreign", "command_execution", { command: "private" }, "other");
    const rows = ["changed", "assistant", "foreign", "missing"].map((itemId) => ({
      itemId,
      inputDigest: "0".repeat(64),
    }));
    const response = await post(base, token, rows);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { items: unknown[] }).items).toEqual([
      { status: "unavailable", itemId: "changed", reason: "changed" },
      { status: "unavailable", itemId: "assistant", reason: "unsupported" },
      { status: "unavailable", itemId: "foreign", reason: "missing" },
      { status: "unavailable", itemId: "missing", reason: "missing" },
    ]);
  });

  const row = { itemId: "x", inputDigest: "0".repeat(64) };

  it("rejects an empty item-presentation batch", async () => {
    const { base, token } = await start();
    expect((await post(base, token, [])).status).toBe(400);
  });
  it("rejects duplicate item-presentation rows", async () => {
    const { base, token } = await start();
    expect((await post(base, token, [row, row])).status).toBe(400);
  });
  it("rejects an item-presentation read without notices=v1", async () => {
    const { base, token } = await start();
    expect((await post(base, token, [row], "")).status).toBe(400);
  });
  it("rejects an unknown item-presentation notices capability", async () => {
    const { base, token } = await start();
    expect((await post(base, token, [row], "notices=future")).status).toBe(400);
  });
  it("rejects an item-presentation batch over the batch limit", async () => {
    const { base, token } = await start();
    expect(
      (
        await post(
          base,
          token,
          Array.from({ length: 33 }, (_, i) => ({ ...row, itemId: String(i) })),
        )
      ).status,
    ).toBe(400);
  });
  it("rejects an item-presentation response over maxBytes", async () => {
    const { base, token } = await start();
    expect((await post(base, token, [row], "notices=v1&maxBytes=1")).status).toBe(413);
  });
  it("rejects the item-presentation read for an absent thread", async () => {
    const { base, token } = await start();
    expect((await post(base, token, [row], "notices=v1", "absent")).status).toBe(404);
  });
  it("marks an oversized persisted item as too_large", async () => {
    const { base, token } = await start();
    seed("large", "command_execution", { command: "node x", body: "x".repeat(4 * 1024 * 1024) });
    const response = await post(base, token, [{ ...row, itemId: "large" }]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [{ reason: "too_large" }] });
  });
});
