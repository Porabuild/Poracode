import { describe, expect, it } from "vitest";
import type { WslLocation } from "../bridge/client";
import { WslfsClient } from "./client";
import { WslFilesystem } from "./index";
import type { WslfsResponse } from "./protocol";

const location: WslLocation = {
  kind: "wsl",
  distro: "Ubuntu",
  linuxPath: "/home/u/proj",
  uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj",
};

function clientWithResponses(
  responder: (kind: string, fields: Record<string, unknown>) => WslfsResponse | undefined,
): { client: WslFilesystem; calls: { kind: string; fields: Record<string, unknown> }[] } {
  const calls: { kind: string; fields: Record<string, unknown> }[] = [];
  const fakeWslfs = {
    isSupported: () => true,
    request: async (distro: string, kind: string, fields: Record<string, unknown>) => {
      calls.push({ kind, fields });
      return responder(kind, fields);
    },
  } as unknown as WslfsClient;
  return { client: new WslFilesystem(fakeWslfs), calls };
}

describe("WslFilesystem", () => {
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

  it("rejects paths outside the root before dispatch", async () => {
    const { client, calls } = clientWithResponses(() => undefined);
    await expect(client.readdir(location, "/etc/passwd")).rejects.toMatchObject({
      code: "ESCAPE",
    });
    expect(calls).toHaveLength(0);
  });

  it("reports unavailability before dispatch", async () => {
    const { client, calls } = clientWithResponses(() => undefined);
    await expect(client.readFile(location, "/home/u/proj/a.txt")).rejects.toMatchObject({
      code: "EUNAVAIL",
    });
    expect(calls).toHaveLength(1);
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

  it("sends searches with relative roots, ignores and newest-file options", async () => {
    const { client, calls } = clientWithResponses(() => ({
      id: 1,
      result: { entries: [], truncated: false },
    }));
    await client.find(location, { maxEntries: 1 });
    await client.find(location, {
      root: location.linuxPath + "/data",
      maxEntries: 5,
      ignore: [".git"],
      newestFirst: true,
      fileName: "log",
    });
    expect(calls[0]).toMatchObject({ kind: "find", fields: { path: "", maxEntries: 1 } });
    expect(calls[1]).toMatchObject({
      kind: "find",
      fields: { path: "data", ignore: [".git"], maxEntries: 5, newestFirst: true, fileName: "log" },
    });
  });
  it("does not send an implicit zero-byte read limit", async () => {
    const { client, calls } = clientWithResponses(() => ({
      id: 1,
      result: { contentBase64: "YQ==", size: 1, mtimeMs: 1 },
    }));
    expect(await client.readFile(location, location.linuxPath + "/a")).toMatchObject({ size: 1 });
    expect(calls[0]?.fields).not.toHaveProperty("maxBytes");
  });
  it.each(["ETIMEOUT", "EDAEMON", "EPROTOCOL", "EUNIMPLEMENTED", "EDISPOSED"])(
    "never replays a move after %s",
    async (code) => {
      const { client, calls } = clientWithResponses(() => ({
        id: 1,
        error: "unknown outcome",
        code,
      }));
      await expect(
        client.moveNoReplace(location, location.linuxPath + "/a", location.linuxPath + "/b"),
      ).rejects.toMatchObject({ code });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ kind: "moveNoReplace", fields: { from: "a", to: "b" } });
    },
  );
  it("validates the entire stat batch before dispatch", async () => {
    const { client, calls } = clientWithResponses(() => undefined);
    await expect(
      client.stat(location, ["/home/u/proj/ok.txt", "/etc/passwd"]),
    ).rejects.toMatchObject({ code: "ESCAPE" });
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
