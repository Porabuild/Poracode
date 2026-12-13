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

  it("asks the host for its chunked capability once across several large files", async () => {
    let environmentCalls = 0;
    const client = new RemoteDesktopClient(
      "https://desktop.example.test",
      "token",
      async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith("/environment")) {
          environmentCalls += 1;
          return json({
            ...environment,
            capabilities: {
              chunkedAttachmentUpload: { versions: [1], maxBytes: 20, chunkBytes: 8 },
            },
          });
        }
        if (parsed.pathname === "/api/files/attachment-uploads") {
          return json({ uploadId: "upload-1", chunkBytes: 8 });
        }
        const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
        return json({ received: body.byteLength, path: "/attachments/clip.mp4" });
      },
    );

    for (let index = 0; index < 3; index += 1) {
      await expect(
        client.uploadAttachmentBlob({
          threadId: "thread-1",
          fileName: "clip.mp4",
          blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5)]),
        }),
      ).resolves.toBe("/attachments/clip.mp4");
    }
    expect(environmentCalls).toBe(1);
  });

  it("asks the host again after the cached capability's create call fails", async () => {
    let environmentCalls = 0;
    let failCreate = false;
    const client = new RemoteDesktopClient(
      "https://desktop.example.test",
      "token",
      async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith("/environment")) {
          environmentCalls += 1;
          return json({
            ...environment,
            capabilities: {
              chunkedAttachmentUpload: { versions: [1], maxBytes: 20, chunkBytes: 8 },
            },
          });
        }
        if (parsed.pathname === "/api/files/attachment-uploads") {
          if (failCreate) {
            return new Response(JSON.stringify({ error: { code: "gone", message: "no route" } }), {
              status: 404,
              headers: { "content-type": "application/json" },
            });
          }
          return json({ uploadId: "upload-1", chunkBytes: 8 });
        }
        const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
        return json({ received: body.byteLength, path: "/attachments/clip.mp4" });
      },
    );
    const upload = () =>
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "clip.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5)]),
      });

    await upload();
    failCreate = true;
    await expect(upload()).rejects.toThrow(/no route/);
    failCreate = false;
    await upload();
    expect(environmentCalls).toBe(2);
  });

  it("does not cache a host that lacks the capability", async () => {
    let environmentCalls = 0;
    const client = new RemoteDesktopClient("https://desktop.example.test", "token", async () => {
      environmentCalls += 1;
      return json(environment);
    });
    const upload = () =>
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "movie.mp4",
        blob: new Blob([Uint8Array.of(1, 2, 3, 4, 5)]),
      });
    await expect(upload()).rejects.toMatchObject({ reason: "host-outdated" });
    await expect(upload()).rejects.toMatchObject({ reason: "host-outdated" });
    expect(environmentCalls).toBe(2);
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

  describe("parallel chunks (version 2)", () => {
    interface FakeHost {
      readonly fetch: (url: unknown, init?: { body?: unknown }) => Promise<Response>;
      readonly chunkOffsets: number[];
      readonly cancels: number;
      maxInFlight: number;
      readonly stored: Map<number, Uint8Array>;
    }

    function parallelHost(options: {
      readonly capability: Record<string, unknown>;
      readonly size: number;
      readonly chunkBytes: number;
      readonly respond?: (offset: number, attempt: number) => Response | undefined;
      readonly delayMs?: (offset: number) => number;
    }): FakeHost {
      const host: FakeHost & { cancels: number } = {
        chunkOffsets: [],
        cancels: 0,
        maxInFlight: 0,
        stored: new Map(),
        fetch: async (url, init) => {
          const parsed = new URL(String(url));
          if (parsed.pathname.endsWith("/environment")) {
            return json({
              ...environment,
              capabilities: { chunkedAttachmentUpload: options.capability },
            });
          }
          if (parsed.pathname === "/api/files/attachment-uploads") {
            return json({ uploadId: "upload-1", chunkBytes: options.chunkBytes });
          }
          if (parsed.pathname.endsWith("/cancel")) {
            host.cancels += 1;
            return json({ ok: true });
          }
          const offset = Number(parsed.searchParams.get("offset"));
          const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
          host.chunkOffsets.push(offset);
          const attempt = host.chunkOffsets.filter((value) => value === offset).length;
          inFlight += 1;
          host.maxInFlight = Math.max(host.maxInFlight, inFlight);
          try {
            const delay = options.delayMs?.(offset) ?? 0;
            if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
            const custom = options.respond?.(offset, attempt);
            if (custom) return custom;
            host.stored.set(offset, body);
            let received = 0;
            for (const chunk of host.stored.values()) received += chunk.byteLength;
            return json(
              received === options.size ? { received, path: "/attachments/big.bin" } : { received },
            );
          } finally {
            inFlight -= 1;
          }
        },
      };
      let inFlight = 0;
      return host;
    }

    const upload = (client: RemoteDesktopClient, size: number) =>
      client.uploadAttachmentBlob({
        threadId: "thread-1",
        fileName: "big.bin",
        blob: new Blob([new Uint8Array(size).map((_, index) => index % 251)]),
      });

    it("keeps up to maxParallelChunks chunks in flight and issues indices in order", async () => {
      const host = parallelHost({
        capability: { versions: [1, 2], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 3 },
        size: 30,
        chunkBytes: 4,
        delayMs: (offset) => (offset === 0 ? 30 : 5),
      });
      const client = new RemoteDesktopClient(
        "https://desktop.example.test",
        "token",
        host.fetch as never,
      );
      await expect(upload(client, 30)).resolves.toBe("/attachments/big.bin");
      expect(host.chunkOffsets.slice(0, 3)).toEqual([0, 4, 8]);
      expect([...host.chunkOffsets].sort((a, b) => a - b)).toEqual([0, 4, 8, 12, 16, 20, 24, 28]);
      expect(host.maxInFlight).toBe(3);
      // Bytes arrive in order inside each chunk.
      const rebuilt = new Uint8Array(30);
      for (const [offset, bytes] of host.stored) rebuilt.set(bytes, offset);
      expect(rebuilt).toEqual(new Uint8Array(30).map((_, index) => index % 251));
    });

    it("caps parallelism at the client ceiling and treats an absent maxParallelChunks as 1", async () => {
      const wide = parallelHost({
        capability: { versions: [1, 2], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 64 },
        size: 60,
        chunkBytes: 4,
        delayMs: () => 5,
      });
      await upload(
        new RemoteDesktopClient("https://desktop.example.test", "token", wide.fetch as never),
        60,
      );
      expect(wide.maxInFlight).toBe(4);
      const bare = parallelHost({
        capability: { versions: [1, 2], maxBytes: 100, chunkBytes: 4 },
        size: 20,
        chunkBytes: 4,
        delayMs: () => 5,
      });
      await upload(
        new RemoteDesktopClient("https://desktop.example.test", "token", bare.fetch as never),
        20,
      );
      expect(bare.maxInFlight).toBe(1);
    });

    it("falls back to sequential uploads against a version-1-only host", async () => {
      const host = parallelHost({
        capability: { versions: [1], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 4 },
        size: 20,
        chunkBytes: 4,
        delayMs: () => 5,
      });
      const client = new RemoteDesktopClient(
        "https://desktop.example.test",
        "token",
        host.fetch as never,
      );
      await expect(upload(client, 20)).resolves.toBe("/attachments/big.bin");
      expect(host.maxInFlight).toBe(1);
      expect(host.chunkOffsets).toEqual([0, 4, 8, 12, 16]);
    });

    it("retries a busy chunk with backoff and finishes", async () => {
      const host = parallelHost({
        capability: { versions: [1, 2], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 2 },
        size: 12,
        chunkBytes: 4,
        respond: (offset, attempt) =>
          offset === 4 && attempt === 1
            ? new Response(
                JSON.stringify({ error: { code: "attachment_upload_busy", message: "busy" } }),
                { status: 429, headers: { "content-type": "application/json" } },
              )
            : undefined,
      });
      const client = new RemoteDesktopClient(
        "https://desktop.example.test",
        "token",
        host.fetch as never,
      );
      await expect(upload(client, 12)).resolves.toBe("/attachments/big.bin");
      expect(host.chunkOffsets.filter((offset) => offset === 4)).toHaveLength(2);
    });

    it("stops issuing chunks after a failure, cancels and rethrows", async () => {
      const host = parallelHost({
        capability: { versions: [1, 2], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 2 },
        size: 40,
        chunkBytes: 4,
        delayMs: () => 5,
        respond: (offset) =>
          offset === 4
            ? new Response(JSON.stringify({ error: { code: "boom", message: "chunk failed" } }), {
                status: 500,
                headers: { "content-type": "application/json" },
              })
            : undefined,
      });
      const client = new RemoteDesktopClient(
        "https://desktop.example.test",
        "token",
        host.fetch as never,
      );
      await expect(upload(client, 40)).rejects.toThrow(/chunk failed/);
      await vi.waitFor(() => expect(host.cancels).toBe(1));
      expect(host.chunkOffsets.length).toBeLessThan(10);
    });

    it("throws when every chunk is acknowledged but none carries the path", async () => {
      const host = parallelHost({
        capability: { versions: [1, 2], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 2 },
        size: 8,
        chunkBytes: 4,
        respond: (offset) => json({ received: offset === 0 ? 4 : 8 }),
      });
      const client = new RemoteDesktopClient(
        "https://desktop.example.test",
        "token",
        host.fetch as never,
      );
      await expect(upload(client, 8)).rejects.toThrow(/did not finish/);
      expect(host.cancels).toBe(1);
    });

    it("rejects an oversized received count and an early path", async () => {
      const oversized = parallelHost({
        capability: { versions: [1, 2], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 2 },
        size: 8,
        chunkBytes: 4,
        respond: () => json({ received: 9 }),
      });
      await expect(
        upload(
          new RemoteDesktopClient(
            "https://desktop.example.test",
            "token",
            oversized.fetch as never,
          ),
          8,
        ),
      ).rejects.toThrow(/unexpected size/);
      const early = parallelHost({
        capability: { versions: [1, 2], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 2 },
        size: 8,
        chunkBytes: 4,
        respond: () => json({ received: 4, path: "/attachments/early.bin" }),
      });
      await expect(
        upload(
          new RemoteDesktopClient("https://desktop.example.test", "token", early.fetch as never),
          8,
        ),
      ).rejects.toThrow(/before every byte/);
    });

    it("invalidates the cached capability on chunk failure so a downgraded host falls back to v1", async () => {
      let downgraded = false;
      let envCalls = 0;
      const chunkOffsetsByAttempt: number[][] = [];
      let currentOffsets: number[] = [];
      const fetchMock = vi.fn<(url: string) => Promise<Response>>(async (url: string) => {
        const parsed = new URL(url);
        if (parsed.pathname.endsWith("/environment")) {
          envCalls += 1;
          return json({
            ...environment,
            capabilities: {
              chunkedAttachmentUpload: downgraded
                ? { versions: [1], maxBytes: 100, chunkBytes: 4 }
                : { versions: [1, 2], maxBytes: 100, chunkBytes: 4, maxParallelChunks: 2 },
            },
          });
        }
        if (parsed.pathname === "/api/files/attachment-uploads") {
          currentOffsets = [];
          chunkOffsetsByAttempt.push(currentOffsets);
          return json({ uploadId: `upload-${chunkOffsetsByAttempt.length}`, chunkBytes: 4 });
        }
        if (parsed.pathname.endsWith("/cancel")) {
          return json({ ok: true });
        }
        const offset = Number(parsed.searchParams.get("offset"));
        currentOffsets.push(offset);
        if (downgraded && chunkOffsetsByAttempt.length === 2 && offset > 0) {
          return new Response(
            JSON.stringify({
              code: "attachment_upload_offset_mismatch",
              message: "Expected offset 0.",
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        const received = offset + 4 >= 8 ? 8 : offset + 4;
        return json(received === 8 ? { received, path: "/attachments/big.bin" } : { received });
      });
      const client = new RemoteDesktopClient(
        "https://desktop.example.test",
        "token",
        fetchMock as never,
      );
      // First upload warms the v2 capability cache.
      await expect(upload(client, 8)).resolves.toBe("/attachments/big.bin");
      expect(envCalls).toBe(1);

      // Host downgrades to v1 within the cache TTL; second upload fails on concurrent chunk
      // and must clear the cache so the retry re-fetches /api/environment and runs v1.
      downgraded = true;
      await expect(upload(client, 8)).rejects.toMatchObject({ status: 409 });
      await expect(upload(client, 8)).resolves.toBe("/attachments/big.bin");
      expect(envCalls).toBe(2);
      expect(chunkOffsetsByAttempt[2]).toEqual([0, 4]);
    });

    it("aborts sibling in-flight chunk requests when one chunk fails", async () => {
      let chunk0Signal: AbortSignal | undefined;
      let releaseChunk0!: () => void;
      const chunk0Started = new Promise<void>((resolve) => {
        releaseChunk0 = resolve;
      });
      const fetchMock = vi.fn<(url: string, init?: { signal?: AbortSignal }) => Promise<Response>>(
        async (url: string, init?: { signal?: AbortSignal }) => {
          const parsed = new URL(url);
          if (parsed.pathname.endsWith("/environment")) {
            return json({
              ...environment,
              capabilities: {
                chunkedAttachmentUpload: {
                  versions: [1, 2],
                  maxBytes: 100,
                  chunkBytes: 4,
                  maxParallelChunks: 2,
                },
              },
            });
          }
          if (parsed.pathname === "/api/files/attachment-uploads") {
            return json({ uploadId: "upload-abort", chunkBytes: 4 });
          }
          if (parsed.pathname.endsWith("/cancel")) {
            return json({ ok: true });
          }
          const offset = Number(parsed.searchParams.get("offset"));
          if (offset === 0) {
            chunk0Signal = init?.signal;
            releaseChunk0();
            return new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("Aborted", "AbortError")),
              );
            });
          }
          await chunk0Started;
          return new Response(JSON.stringify({ code: "internal_error", error: "boom" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        },
      );
      const client = new RemoteDesktopClient(
        "https://desktop.example.test",
        "token",
        fetchMock as never,
      );
      await expect(upload(client, 8)).rejects.toMatchObject({ status: 500 });
      expect(chunk0Signal?.aborted).toBe(true);
    });
  });
});
