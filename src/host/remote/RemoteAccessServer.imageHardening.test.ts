import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNativeManagedHostFixture as createNativeManagedHostFixture } from "@/host/managedHost.testFixtures";
import {
  RemoteAccessServer,
  type RemoteAccessServerOptions,
} from "./RemoteAccessServer.testFixtures";
import { RemoteDesktopClient } from "@/shared/remote/client";

const dbGetThreadRuntimeItemCommitted = vi.fn<(...args: unknown[]) => unknown>();
const managedRoot = vi.hoisted(() => ({ value: "" }));
const dbGetThreadRuntimeItem = vi.fn<(...args: unknown[]) => Promise<unknown>>(async (...args) =>
  dbGetThreadRuntimeItemCommitted(...args),
);
vi.mock("@/host/db/asyncReads", async (original) => ({
  ...(await original<typeof import("@/host/db/asyncReads")>()),
  readDatabaseAsync: async (
    operation: string,
    [input]: [{ threadId: string; itemId: string; path: (string | number)[]; mode: string }],
  ) => {
    if (operation !== "imageReference" || input.mode !== "full") return null;
    const row = dbGetThreadRuntimeItemCommitted(input.threadId, input.itemId, {
      includeStreams: false,
      rehydrateInlineImages: false,
    }) as { payload: unknown } | null;
    const { readAtInlineImagePath } = await import("@/shared/inlineImagePayload");
    const value = readAtInlineImagePath(row?.payload, input.path);
    return typeof value === "string" ? { kind: "inline", value } : null;
  },
}));
vi.mock("@/host/db", () => ({
  dbGetThreadRuntimeItem: (...args: unknown[]) => dbGetThreadRuntimeItem(...args),
  dbGetThreads: vi.fn<(...args: unknown[]) => unknown>(() => []),
  dbGetThread: vi.fn<(...args: unknown[]) => unknown>(() => null),
  dbGetProject: vi.fn<(...args: unknown[]) => unknown>(() => null),
  dbGetState: vi.fn<(...args: unknown[]) => unknown>(() => null),
  dbSetState: vi.fn<(...args: unknown[]) => unknown>(),
}));
vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("@/host/managedHost.testFixtures");
  const writer = {
    executeOp: <T>(op: string, params: Record<string, unknown>) =>
      fixture.executeNativeManagedHostTestOperation<T>(managedRoot.value, op, params),
  };
  return {
    ...actual,
    getAsyncDatabaseWrites: () => (managedRoot.value ? writer : actual.getAsyncDatabaseWrites()),
  };
});

const servers: RemoteAccessServer[] = [];
const managedHost = createNativeManagedHostFixture();

function managedImagePath(name: string): string {
  const { root } = managedHost();
  managedRoot.value = root;
  return join(root, name);
}

afterEach(async () => {
  managedRoot.value = "";
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  dbGetThreadRuntimeItemCommitted.mockReset();
  dbGetThreadRuntimeItem
    .mockReset()
    .mockImplementation(async (...args) => dbGetThreadRuntimeItemCommitted(...args));
});

function createServer(): RemoteAccessServer {
  const server = new RemoteAccessServer({
    truncateThreadRuntime: () => {},
    appVersion: "1.0.0",
    identity: { desktopId: "desktop-test", label: "Test Desktop" },
    host: "127.0.0.1",
    port: 0,
    callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
  });
  servers.push(server);
  return server;
}

async function issueToken(info: { pairingUrl: string; httpBaseUrl: string }): Promise<string> {
  const credential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token");
  expect(credential).toBeTruthy();
  const response = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes: ["session:read"],
      client: { label: "Image hardening", deviceType: "browser" },
    }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x08]);
const SVG_TEXT = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="4" height="4"/></svg>`;

describe("RemoteAccessServer image response hardening (Gate 6 item 4.4)", () => {
  it("lets image transfers read bytes without granting project management access", async () => {
    const path = managedImagePath("clipboard.png");
    writeFileSync(path, PNG_BYTES);
    const info = await createServer().start();
    const client = new RemoteDesktopClient(info.httpBaseUrl, await issueToken(info));
    await expect(
      client.createMediaSource({
        access: "external",
        projectLocation: { kind: "posix", path: managedRoot.value },
        path,
      }),
    ).rejects.toMatchObject({ status: 403, code: "missing_scope" });
    const image = await client.fetchTicketedImageBytes(
      `/api/files/image?${new URLSearchParams({ path })}`,
      new AbortController().signal,
    );
    expect(Buffer.from(image.bytes)).toEqual(PNG_BYTES);
  });

  it("serves /api/files/image with CSP sandbox, nosniff, and a fixed inline filename", async () => {
    const path = managedImagePath("client-controlled name.png");
    writeFileSync(path, PNG_BYTES);
    const server = createServer();
    const info = await server.start();
    const token = await issueToken(info);

    const url = new URL("/api/files/image", info.httpBaseUrl);
    url.searchParams.set("path", path);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    // Inline for rendering, but the filename is host-chosen — never the
    // client-visible host path, never client-controlled text.
    expect(response.headers.get("content-disposition")).toBe('inline; filename="image.png"');
    expect(response.headers.get("cache-control")).toBe("private, max-age=300");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it("serves local SVG files as attachment", async () => {
    const path = managedImagePath("vector.svg");
    writeFileSync(path, SVG_TEXT);
    const server = createServer();
    const info = await server.start();
    const token = await issueToken(info);

    const url = new URL("/api/files/image", info.httpBaseUrl);
    url.searchParams.set("path", path);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="image.svg"');
  });

  it("applies the same hardened headers to runtime image references (SVG attaches)", async () => {
    const server = createServer();
    const info = await server.start();
    const token = await issueToken(info);

    dbGetThreadRuntimeItemCommitted.mockReturnValue({
      id: "item-1",
      payload: { images: [SVG_TEXT] },
    });

    const url = new URL("/api/threads/thread-1/items/item-1/image", info.httpBaseUrl);
    url.searchParams.set("path", JSON.stringify(["images", 0]));
    const svgResponse = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(svgResponse.status).toBe(200);
    expect(dbGetThreadRuntimeItemCommitted).toHaveBeenCalledWith("thread-1", "item-1", {
      includeStreams: false,
      rehydrateInlineImages: false,
    });
    expect(dbGetThreadRuntimeItem).not.toHaveBeenCalled();
    expect(svgResponse.headers.get("content-type")).toBe("image/svg+xml");
    expect(svgResponse.headers.get("content-security-policy")).toBe("sandbox");
    expect(svgResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgResponse.headers.get("content-disposition")).toBe('attachment; filename="image.svg"');

    // A raster image keeps inline disposition with the fixed filename, and the
    // long-lived runtime cache header survives the hardening.
    dbGetThreadRuntimeItemCommitted.mockReturnValue({
      id: "item-1",
      payload: { images: [`data:image/png;base64,${PNG_BYTES.toString("base64")}`] },
    });
    const pngResponse = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pngResponse.status).toBe(200);
    expect(pngResponse.headers.get("content-type")).toBe("image/png");
    expect(pngResponse.headers.get("content-disposition")).toBe('inline; filename="image.png"');
    expect(pngResponse.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(pngResponse.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("waits for a live image's canonical commit before publishing hardened bytes", async () => {
    const server = createServer();
    const info = await server.start();
    const token = await issueToken(info);
    let release!: (value: unknown) => void;
    const fenced = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    dbGetThreadRuntimeItemCommitted.mockReturnValue(null);
    dbGetThreadRuntimeItem.mockReturnValueOnce(fenced);
    const url = new URL("/api/threads/thread-1/items/live-image/image", info.httpBaseUrl);
    url.searchParams.set("path", JSON.stringify(["images", 0]));
    let responded = false;
    const response = fetch(url, { headers: { authorization: `Bearer ${token}` } }).then((value) => {
      responded = true;
      return value;
    });
    try {
      await vi.waitFor(() =>
        expect(dbGetThreadRuntimeItem).toHaveBeenCalledWith("thread-1", "live-image", {
          includeStreams: false,
        }),
      );
      expect(responded).toBe(false);
      expect(dbGetThreadRuntimeItemCommitted).toHaveBeenCalledWith("thread-1", "live-image", {
        includeStreams: false,
        rehydrateInlineImages: false,
      });
    } finally {
      release({ payload: { images: [SVG_TEXT] } });
      await response;
    }
    const result = await response;
    expect(result.status).toBe(200);
    expect(result.headers.get("content-security-policy")).toBe("sandbox");
    expect(result.headers.get("x-content-type-options")).toBe("nosniff");
    expect(result.headers.get("content-disposition")).toBe('attachment; filename="image.svg"');
    expect(await result.text()).toBe(SVG_TEXT);
  });
});
