import { afterEach, describe, expect, it, vi } from "vitest";
import { LONG_REMOTE_REQUEST_TIMEOUT_MS } from "./clientTypes";
import { RemoteAttachmentTooLargeError } from "@/shared/attachmentUpload";
import { PORACODE_REMOTE_PROTOCOL_VERSION } from "@/shared/remote";
import { RemoteDesktopClient } from "./client";

vi.mock("@/shared/attachmentUpload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/attachmentUpload")>();
  return { ...actual, SINGLE_REQUEST_ATTACHMENT_BYTES: 4 };
});

const environment = {
  protocolVersion: PORACODE_REMOTE_PROTOCOL_VERSION,
  desktopId: "desktop-1",
  label: "Desktop",
  appVersion: "1.0.0",
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    scopes: ["session:operate"],
  },
  endpoints: {
    httpBaseUrl: "https://desktop.example.test/",
    wsBaseUrl: "wss://desktop.example.test/",
  },
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("uploadAttachmentBlob", () => {
  it("sends a file at the single-request limit on the existing route", async () => {
    const requests: string[] = [];
    const client = new RemoteDesktopClient("https://desktop.example.test", "token", async (url) => {
      requests.push(String(url));
      return json({ path: "/attachments/small.bin" });
    });
    const requestJson = vi.spyOn(
      client as unknown as {
        requestJson: (path: string, init?: { timeoutMs?: number }) => Promise<unknown>;
      },
      "requestJson",
    );

    await expect(
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "small.bin",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4)]),
      }),
    ).resolves.toBe("/attachments/small.bin");

    expect(new URL(requests[0]!).pathname).toBe("/api/files/attachment");
    expect(requestJson.mock.calls[0]?.[1]?.timeoutMs).toBe(LONG_REMOTE_REQUEST_TIMEOUT_MS);
    expect(requests.some((url) => url.includes("attachment-uploads"))).toBe(false);
  });

  it("chunks a larger file when the host advertises chunked uploads", async () => {
    const chunks: Array<{ offset: string; bytes: number }> = [];
    const client = new RemoteDesktopClient(
      "https://desktop.example.test",
      "token",
      async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith("/environment")) {
          return json({
            ...environment,
            capabilities: {
              chunkedAttachmentUpload: { versions: [1], maxBytes: 20, chunkBytes: 4 },
            },
          });
        }
        if (parsed.pathname === "/api/files/attachment-uploads") {
          return json({ uploadId: "upload-1", chunkBytes: 4 });
        }
        if (parsed.pathname.endsWith("/chunk")) {
          const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
          chunks.push({ offset: parsed.searchParams.get("offset") ?? "", bytes: body.byteLength });
          const received = Number(parsed.searchParams.get("offset")) + body.byteLength;
          return json(received === 6 ? { received, path: "/attachments/movie.mp4" } : { received });
        }
        return json({ ok: true });
      },
    );

    await expect(
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5, 6)]),
      }),
    ).resolves.toBe("/attachments/movie.mp4");
    expect(chunks).toEqual([
      { offset: "0", bytes: 4 },
      { offset: "4", bytes: 2 },
    ]);
  });

  it("refuses a larger file when the host has no chunked upload capability", async () => {
    const client = new RemoteDesktopClient("https://desktop.example.test", "token", async () =>
      json(environment),
    );

    await expect(
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5)]),
      }),
    ).rejects.toMatchObject({
      name: "RemoteAttachmentTooLargeError",
      fileName: "movie.mp4",
      reason: "host-outdated",
    });
    await expect(
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5)]),
      }),
    ).rejects.toBeInstanceOf(RemoteAttachmentTooLargeError);
  });

  it("cancels the attachment upload when a chunk fails", async () => {
    const paths: string[] = [];
    const client = new RemoteDesktopClient("https://desktop.example.test", "token", async (url) => {
      const parsed = new URL(String(url));
      paths.push(parsed.pathname);
      if (parsed.pathname.endsWith("/environment")) {
        return json({
          ...environment,
          capabilities: {
            chunkedAttachmentUpload: { versions: [1], maxBytes: 20, chunkBytes: 4 },
          },
        });
      }
      if (parsed.pathname === "/api/files/attachment-uploads") {
        return json({ uploadId: "upload-1", chunkBytes: 4 });
      }
      if (parsed.pathname.endsWith("/cancel")) return json({ ok: true });
      if (parsed.pathname.endsWith("/chunk")) {
        return new Response(JSON.stringify({ error: { code: "boom", message: "chunk failed" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return json({ ok: true });
    });

    await expect(
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5, 6)]),
      }),
    ).rejects.toThrow(/chunk failed/);
    expect(paths.some((path) => path.endsWith("/cancel"))).toBe(true);
  });

  it("throws RemoteAttachmentTooLargeError when the attachment exceeds the capability", async () => {
    const paths: string[] = [];
    const client = new RemoteDesktopClient("https://desktop.example.test", "token", async (url) => {
      const parsed = new URL(String(url));
      paths.push(parsed.pathname);
      return json({
        ...environment,
        capabilities: {
          chunkedAttachmentUpload: { versions: [1], maxBytes: 5, chunkBytes: 4 },
        },
      });
    });

    await expect(
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5, 6)]),
      }),
    ).rejects.toMatchObject({
      name: "RemoteAttachmentTooLargeError",
      reason: "limit",
      fileName: "movie.mp4",
      limitBytes: 5,
    });
    expect(paths.some((path) => path.includes("attachment-uploads"))).toBe(false);
  });

  it("throws when an attachment chunk reports a mismatched received count", async () => {
    const paths: string[] = [];
    const client = new RemoteDesktopClient("https://desktop.example.test", "token", async (url) => {
      const parsed = new URL(String(url));
      paths.push(parsed.pathname);
      if (parsed.pathname.endsWith("/environment")) {
        return json({
          ...environment,
          capabilities: {
            chunkedAttachmentUpload: { versions: [1], maxBytes: 20, chunkBytes: 4 },
          },
        });
      }
      if (parsed.pathname === "/api/files/attachment-uploads") {
        return json({ uploadId: "upload-1", chunkBytes: 4 });
      }
      if (parsed.pathname.endsWith("/cancel")) return json({ ok: true });
      if (parsed.pathname.endsWith("/chunk")) return json({ received: 1 });
      return json({ ok: true });
    });

    await expect(
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5, 6)]),
      }),
    ).rejects.toThrow(/unexpected size/);
    expect(paths.some((path) => path.endsWith("/cancel"))).toBe(true);
  });

  it("rejects an attachment path before every byte is received and requires one at the end", async () => {
    const earlyPaths: string[] = [];
    const early = new RemoteDesktopClient("https://desktop.example.test", "token", async (url) => {
      const parsed = new URL(String(url));
      earlyPaths.push(parsed.pathname);
      if (parsed.pathname.endsWith("/environment")) {
        return json({
          ...environment,
          capabilities: {
            chunkedAttachmentUpload: { versions: [1], maxBytes: 20, chunkBytes: 4 },
          },
        });
      }
      if (parsed.pathname === "/api/files/attachment-uploads") {
        return json({ uploadId: "upload-1", chunkBytes: 4 });
      }
      if (parsed.pathname.endsWith("/cancel")) return json({ ok: true });
      if (parsed.pathname.endsWith("/chunk"))
        return json({ received: 4, path: "/attachments/early.mp4" });
      return json({ ok: true });
    });
    await expect(
      early.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5, 6)]),
      }),
    ).rejects.toThrow(/before every byte/);
    expect(earlyPaths.some((path) => path.endsWith("/cancel"))).toBe(true);

    const missingPaths: string[] = [];
    const missing = new RemoteDesktopClient(
      "https://desktop.example.test",
      "token",
      async (url) => {
        const parsed = new URL(String(url));
        missingPaths.push(parsed.pathname);
        if (parsed.pathname.endsWith("/environment")) {
          return json({
            ...environment,
            capabilities: {
              chunkedAttachmentUpload: { versions: [1], maxBytes: 20, chunkBytes: 4 },
            },
          });
        }
        if (parsed.pathname === "/api/files/attachment-uploads") {
          return json({ uploadId: "upload-1", chunkBytes: 4 });
        }
        if (parsed.pathname.endsWith("/cancel")) return json({ ok: true });
        if (parsed.pathname.endsWith("/chunk")) {
          const offset = Number(parsed.searchParams.get("offset"));
          const received = offset + 4 > 6 ? 6 : offset + 4;
          return json({ received });
        }
        return json({ ok: true });
      },
    );
    await expect(
      missing.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5, 6)]),
      }),
    ).rejects.toThrow(/did not finish/);
    expect(missingPaths.some((path) => path.endsWith("/cancel"))).toBe(true);
  });
});
