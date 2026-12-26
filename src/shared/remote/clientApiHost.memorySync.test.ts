import { describe, expect, it } from "vitest";
import type { MemoryEntry, MemorySyncState } from "../memory";
import { RemoteDesktopClient } from "./client";

const limit = 1024 * 1024;
const now = "2026-01-01T00:00:00.000Z";
const empty: MemorySyncState = { entries: [], tombstones: [] };

function entry(id: string, body: string): MemoryEntry {
  return {
    id,
    scope: "global",
    projectId: null,
    category: "reference",
    summary: id,
    body,
    confidence: 1,
    polarity: "fact",
    quote: null,
    lockedByUser: false,
    pinned: false,
    archived: false,
    usageCount: 0,
    lastUsedAt: null,
    createdAt: now,
    updatedAt: now,
    source: "user",
  };
}

function reply(state: MemorySyncState, synced = true) {
  return Response.json({ synced, state });
}

describe("memorySync", () => {
  it("sends 3,000 memories in order within an old host's byte limit and uses only its final snapshot", async () => {
    const body = '界🙂"\n'.repeat(100);
    const entries = Array.from({ length: 3000 }, (_, i) => entry(String(i), body));
    const tombstones = [
      { id: "removed", scope: "global" as const, projectId: null, deletedAt: now },
    ];
    const received: MemorySyncState = { entries: [], tombstones: [] };
    const deletions: MemorySyncState["tombstones"][] = [];
    const preferences: (string | null)[] = [];
    const client = new RemoteDesktopClient("https://peer.test", "token", async (url, init) => {
      expect(new URL(String(url)).pathname).toBe("/api/memory/sync");
      expect(init?.method).toBe("POST");
      const json = String(init?.body);
      expect(Buffer.byteLength(json)).toBeLessThanOrEqual(limit);
      const batch = JSON.parse(json) as MemorySyncState;
      deletions.push(batch.tombstones);
      preferences.push(new Headers(init?.headers).get("prefer"));
      received.tombstones.push(...batch.tombstones);
      received.entries.push(...batch.entries);
      // A legacy peer always returns the complete state, even for an intermediate batch.
      return reply(received);
    });
    const result = await client.memorySync({ entries, tombstones });
    expect(deletions[0]).toEqual(tombstones);
    expect(preferences).toHaveLength(5);
    expect(preferences.slice(0, -1).every((p) => p === "return=minimal")).toBe(true);
    expect(preferences.at(-1)).toBeNull();
    expect(received).toEqual({ entries, tombstones });
    expect(result).toEqual({ synced: true, state: received });
  });

  it("sends an empty pull, an exact fit, and a single oversized note intact", async () => {
    const sizes: number[] = [];
    const client = new RemoteDesktopClient("https://peer.test", "token", async (_, init) => {
      const json = String(init?.body);
      sizes.push(Buffer.byteLength(json));
      return reply(JSON.parse(json) as MemorySyncState);
    });
    await client.memorySync(empty);
    const state = { entries: [entry("one", "")], tombstones: [] };
    const padding = limit - Buffer.byteLength(JSON.stringify(state));
    state.entries[0]!.body = "a".repeat(padding);
    await client.memorySync(state);
    state.entries[0]!.body += "b";
    await client.memorySync(state);
    expect(sizes).toEqual([JSON.stringify(empty).length, limit, limit + 1]);
  });

  it("stops on failure or disabled sync and can replay a partially applied deletion batch", async () => {
    const tombstones = ["a", "b", "c"].map((id) => ({
      id: id.repeat(600_000),
      scope: "global" as const,
      projectId: null,
      deletedAt: now,
    }));
    const sent: string[] = [];
    const client = new RemoteDesktopClient("https://peer.test", "token", async (_, init) => {
      const batch = JSON.parse(String(init?.body)) as MemorySyncState;
      sent.push(batch.tombstones[0]!.id[0]!);
      if (sent.length === 2)
        return Response.json({ error: { code: "failed", message: "Failed" } }, { status: 500 });
      if (sent.length === 3) return reply(empty, false);
      return reply(empty);
    });
    const state = { entries: [], tombstones };
    await expect(client.memorySync(state)).rejects.toMatchObject({ status: 500 });
    await expect(client.memorySync(state)).resolves.toEqual({ synced: false, state: empty });
    await expect(client.memorySync(state)).resolves.toEqual({ synced: true, state: empty });
    expect(sent).toEqual(["a", "b", "a", "a", "b", "c"]);
  });
});
