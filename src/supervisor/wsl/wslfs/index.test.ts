import { describe, expect, it } from "vitest";
import type { WslBridgeServer } from "../bridge";
import type { WslLocation } from "../bridge/client";
import { WslfsClient } from "./client";
import { WslfsRoutingClient } from "./index";
import type { WslfsResponse } from "./protocol";

/**
 * Bridge double: beginRequest is a no-op hook, ensureBridge yields nothing —
 * any method that falls through to the real bridge surfaces EUNAVAIL, which
 * the tests use as the fallback signal.
 */
function mockServer(): WslBridgeServer {
  return {
    beginRequest: () => () => {},
    ensureBridge: async () => undefined,
  } as unknown as WslBridgeServer;
}

const location: WslLocation = {
  kind: "wsl",
  distro: "Ubuntu",
  linuxPath: "/home/u/proj",
  uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj",
};

function clientWithResponses(
  responder: (kind: string, fields: Record<string, unknown>) => WslfsResponse | undefined,
): { client: WslfsRoutingClient; calls: { kind: string; fields: Record<string, unknown> }[] } {
  const calls: { kind: string; fields: Record<string, unknown> }[] = [];
  const fakeWslfs = {
    isSupported: () => true,
    request: async (distro: string, kind: string, fields: Record<string, unknown>) => {
      calls.push({ kind, fields });
      return responder(kind, fields);
    },
  } as unknown as WslfsClient;
  return { client: new WslfsRoutingClient(mockServer(), fakeWslfs), calls };
}

describe("WslfsRoutingClient", () => {
  it("translates absolute paths to root-relative for native readdir", async () => {
    const { client, calls } = clientWithResponses(() => ({
      id: 1,
      result: { entries: [{ name: "a.txt", type: "file" }] },
    }));
    const result = await client.readdir(location, "/home/u/proj/sub");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.kind).toBe("readdir");
    expect(calls[0]!.fields.path).toBe("sub");
    expect(calls[0]!.fields.projectRoot).toBe("/home/u/proj");
    expect(result.entries[0]?.name).toBe("a.txt");
  });

  it("maps the root itself to the empty relative path", async () => {
    const { client, calls } = clientWithResponses(() => ({
      id: 1,
      result: { entries: [] },
    }));
    await client.readdir(location, "/home/u/proj");
    expect(calls[0]!.fields.path).toBe("");
  });

  it("falls back to the bridge for paths outside the root", async () => {
    const { client, calls } = clientWithResponses(() => undefined);
    await expect(client.readdir(location, "/etc/passwd")).rejects.toMatchObject({
      code: "EUNAVAIL",
    });
    expect(calls).toHaveLength(0);
  });

  it("falls back when the daemon cannot serve (undefined response)", async () => {
    const { client, calls } = clientWithResponses(() => undefined);
    await expect(client.readFile(location, "/home/u/proj/a.txt")).rejects.toMatchObject({
      code: "EUNAVAIL",
    });
    expect(calls).toHaveLength(1); // tried native first, then fell back
  });

  it("rethrows operation errors with the bridge vocabulary", async () => {
    const { client } = clientWithResponses(() => ({
      id: 1,
      error: "containment refused: link target escapes the containment root",
      code: "ESCAPE",
      status: 403,
    }));
    await expect(client.readFile(location, "/home/u/proj/evil.txt")).rejects.toMatchObject({
      code: "ESCAPE",
    });
  });

  it("passes the mtime fence through write and returns bridge-shaped results", async () => {
    const { client, calls } = clientWithResponses(() => ({
      id: 1,
      result: { mtimeMs: 1234.5, size: 7 },
    }));
    const result = await client.writeFile(location, "/home/u/proj/a.txt", Buffer.from("content"), {
      expectedMtimeMs: 1000,
    });
    expect(result).toEqual({ mtimeMs: 1234.5, size: 7 });
    expect(calls[0]!.fields.expectedMtimeMs).toBe(1000);
    expect(calls[0]!.fields.contentBase64).toBe(Buffer.from("content").toString("base64"));
  });

  it("fans out batched stat concurrently and translates per-path results", async () => {
    const { client, calls } = clientWithResponses((kind, fields) => {
      if (fields.path === "missing.txt") {
        return { id: 1, result: { exists: false } };
      }
      return {
        id: 1,
        result: { exists: true, kind: "file", isSymlink: false, size: 10, mtimeMs: 500 },
      };
    });
    const { stats } = await client.stat(location, [
      "/home/u/proj/ok.txt",
      "/home/u/proj/missing.txt",
    ]);
    expect(calls).toHaveLength(2);
    expect(stats[0]).toMatchObject({ exists: true, isFile: true, size: 10 });
    expect(stats[1]).toMatchObject({ exists: false });
  });

  it("never routes find to the native daemon in protocol v1", async () => {
    const { client, calls } = clientWithResponses(() => ({
      id: 1,
      result: {},
    }));
    await expect(client.find(location, { maxEntries: 10 })).rejects.toMatchObject({
      code: "EUNAVAIL",
    });
    expect(calls).toHaveLength(0);
  });

  it("drops the whole stat batch to the bridge when any path is outside the root", async () => {
    const { client, calls } = clientWithResponses(() => ({
      id: 1,
      result: { exists: true, kind: "file" },
    }));
    await expect(
      client.stat(location, ["/home/u/proj/ok.txt", "/etc/passwd"]),
    ).rejects.toMatchObject({ code: "EUNAVAIL" });
    expect(calls).toHaveLength(0);
  });

  it("routes rename with both endpoints relative", async () => {
    const { client, calls } = clientWithResponses(() => ({ id: 1, result: {} }));
    await client.rename(location, "/home/u/proj/a.txt", "/home/u/proj/b.txt");
    expect(calls[0]!.fields.from).toBe("a.txt");
    expect(calls[0]!.fields.to).toBe("b.txt");
  });

  it("serves home natively without a project root", async () => {
    const { client, calls } = clientWithResponses(() => ({
      id: 1,
      result: { home: "/home/u" },
    }));
    const { home } = await client.home(location);
    expect(home).toBe("/home/u");
    expect(calls[0]!.kind).toBe("home");
    expect(calls[0]!.fields.projectRoot).toBeUndefined();
  });
});
