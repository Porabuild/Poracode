import { existsSync, readFileSync } from "node:fs";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_ACTIVE_ATTACHMENT_UPLOADS } from "@/shared/attachmentUpload";
import { useNativeRemoteProfile as createNativeRemoteProfile } from "@/host/remote/nativeRemoteProfile.testFixtures";
import { bindManagedHost } from "@/host/managedHost";
import {
  getThreadAttachmentDir,
  getThreadAttachmentDirName,
  pendingAttachmentDirectoryNames,
} from "./attachmentStorage";
import { AttachmentUploadSessionError, AttachmentUploadSessions } from "./attachmentUploadSessions";

const profile = createNativeRemoteProfile();

function createSessions(
  options: Omit<
    ConstructorParameters<typeof AttachmentUploadSessions>[0],
    "attachmentsDir" | "managedRoot"
  > = {},
) {
  const managedRoot = profile();
  const attachmentsDir = join(managedRoot, "attachments");
  const sessions = new AttachmentUploadSessions({ attachmentsDir, managedRoot, ...options });
  return { attachmentsDir, managedRoot, sessions };
}

describe("AttachmentUploadSessions", () => {
  it("writes two chunks and suffixes a colliding name", async () => {
    const { attachmentsDir, sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    const threadDir = getThreadAttachmentDir({ attachmentsDir }, "thread-1");
    await mkdir(threadDir, { recursive: true });
    await writeFile(join(threadDir, "notes.txt"), "taken");
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "notes.txt", size: 5 });
      await expect(
        sessions.append(created.uploadId, 0, Uint8Array.of(1, 2, 3, 4)),
      ).resolves.toEqual({
        received: 4,
      });
      const finished = await sessions.append(created.uploadId, 4, Uint8Array.of(5));
      expect(finished.received).toBe(5);
      expect(finished.path).toBe(join(threadDir, "notes (2).txt"));
      expect(readFileSync(finished.path!)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
      expect(existsSync(join(threadDir, `.upload-${created.uploadId}.part`))).toBe(false);
      expect([...pendingAttachmentDirectoryNames()]).not.toContain(
        getThreadAttachmentDirName("thread-1"),
      );
    } finally {
      await sessions.dispose();
    }
  });

  it("rejects an offset that is not the bytes already received", async () => {
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 4 });
      await expect(sessions.append(created.uploadId, 1, Uint8Array.of(1))).rejects.toBeInstanceOf(
        AttachmentUploadSessionError,
      );
      await expect(sessions.append(created.uploadId, 1, Uint8Array.of(1))).rejects.toMatchObject({
        status: 409,
        code: "attachment_upload_offset_mismatch",
      });
    } finally {
      await sessions.dispose();
    }
  });

  it("rejects a chunk larger than the chunk limit", async () => {
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 8 });
      await expect(sessions.append(created.uploadId, 0, new Uint8Array(5))).rejects.toMatchObject({
        status: 413,
        code: "attachment_too_large",
      });
    } finally {
      await sessions.dispose();
    }
  });

  it("sweeps an idle session, deleting its part and releasing the retain", async () => {
    let now = 0;
    const { attachmentsDir, sessions } = createSessions({
      now: () => now,
      idleTtlMs: 1_000,
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const created = await sessions.create({ threadId: "thread-a", name: "a.bin", size: 2 });
      const part = join(
        getThreadAttachmentDir({ attachmentsDir }, "thread-a"),
        `.upload-${created.uploadId}.part`,
      );
      expect(existsSync(part)).toBe(true);
      expect([...pendingAttachmentDirectoryNames()]).toContain(
        getThreadAttachmentDirName("thread-a"),
      );
      now = 1_001;
      await sessions.create({ threadId: "thread-b", name: "b.bin", size: 2 });
      expect(existsSync(part)).toBe(false);
      expect([...pendingAttachmentDirectoryNames()]).not.toContain(
        getThreadAttachmentDirName("thread-a"),
      );
    } finally {
      await sessions.dispose();
    }
  });

  it("cancels an upload and then reports it missing", async () => {
    const { attachmentsDir, sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 2 });
      const part = join(
        getThreadAttachmentDir({ attachmentsDir }, "thread-1"),
        `.upload-${created.uploadId}.part`,
      );
      await sessions.cancel(created.uploadId);
      expect(existsSync(part)).toBe(false);
      expect([...pendingAttachmentDirectoryNames()]).not.toContain(
        getThreadAttachmentDirName("thread-1"),
      );
      await expect(sessions.append(created.uploadId, 0, Uint8Array.of(1))).rejects.toMatchObject({
        status: 404,
        code: "attachment_upload_not_found",
      });
    } finally {
      await sessions.dispose();
    }
  });

  it("disposes only uploads owned by that managed service scope", async () => {
    const first = createSessions({ chunkBytes: 4, maxBytes: 16 });
    const second = createSessions({ chunkBytes: 4, maxBytes: 16 });
    try {
      const firstUpload = await first.sessions.create({
        threadId: "thread-shared",
        name: "first.bin",
        size: 2,
      });
      const secondUpload = await second.sessions.create({
        threadId: "thread-shared",
        name: "second.bin",
        size: 2,
      });
      const firstPart = join(
        getThreadAttachmentDir({ attachmentsDir: first.attachmentsDir }, "thread-shared"),
        `.upload-${firstUpload.uploadId}.part`,
      );
      const secondPart = join(
        getThreadAttachmentDir({ attachmentsDir: second.attachmentsDir }, "thread-shared"),
        `.upload-${secondUpload.uploadId}.part`,
      );
      await first.sessions.dispose();
      expect(existsSync(firstPart)).toBe(false);
      expect(existsSync(secondPart)).toBe(true);
      expect([...pendingAttachmentDirectoryNames()]).toContain(
        getThreadAttachmentDirName("thread-shared"),
      );
      await expect(
        second.sessions.append(secondUpload.uploadId, 0, Uint8Array.of(8, 9)),
      ).resolves.toMatchObject({ received: 2 });
      expect(
        readFileSync(
          join(
            getThreadAttachmentDir({ attachmentsDir: second.attachmentsDir }, "thread-shared"),
            "second.bin",
          ),
        ),
      ).toEqual(Buffer.from([8, 9]));
    } finally {
      await Promise.all([first.sessions.dispose(), second.sessions.dispose()]);
    }
  });

  it("rejects a concurrent attachment append", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let appends = 0;
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
      invoke: async (op, _params) => {
        if (op === "host.upload.create") {
          return {
            uploadId: "11111111-1111-4111-8111-111111111111",
            chunkBytes: 4,
            maxParallelChunks: 4,
          } as never;
        }
        if (op === "host.upload.append") {
          appends += 1;
          if (appends === 1) {
            firstStarted();
            await gate;
            return { received: 4 } as never;
          }
          return {
            error: {
              code: "attachment_upload_offset_mismatch",
              status: 409,
              message: "An attachment chunk is already in progress.",
            },
          } as never;
        }
        if (op === "host.upload.dispose") return { disposed: true } as never;
        throw new Error(`Unexpected op: ${op}`);
      },
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 8 });
      const first = sessions.append(created.uploadId, 0, Uint8Array.of(1, 2, 3, 4));
      await started;
      await expect(
        sessions.append(created.uploadId, 0, Uint8Array.of(5, 6, 7, 8)),
      ).rejects.toMatchObject({
        status: 409,
        code: "attachment_upload_offset_mismatch",
      });
      releaseFirst();
      await expect(first).resolves.toEqual({ received: 4 });
    } finally {
      await sessions.dispose();
    }
  });

  it("releases an attachment session once when dispose races an expiry sweep", async () => {
    let now = 0;
    const { sessions } = createSessions({
      now: () => now,
      idleTtlMs: 1_000,
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      await sessions.create({ threadId: "thread-a", name: "a.bin", size: 2 });
      await sessions.create({ threadId: "thread-b", name: "b.bin", size: 2 });
      now = 5_000;
      await Promise.all([
        sessions.dispose(),
        sessions.create({ threadId: "thread-c", name: "c.bin", size: 2 }),
      ]);
      const names = [...pendingAttachmentDirectoryNames()];
      expect(names).not.toContain(getThreadAttachmentDirName("thread-a"));
      expect(names).not.toContain(getThreadAttachmentDirName("thread-b"));
      expect(names).toEqual([getThreadAttachmentDirName("thread-c")]);
      await sessions.dispose();
      expect([...pendingAttachmentDirectoryNames()]).toEqual([]);
    } finally {
      await sessions.dispose();
    }
  });

  it("leaves the native upload offset unchanged after rejecting an overrun", async () => {
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 3 });
      await expect(
        sessions.append(created.uploadId, 0, Uint8Array.of(1, 2, 3, 4)),
      ).rejects.toMatchObject({
        status: 413,
        code: "attachment_too_large",
      });
      const finished = await sessions.append(created.uploadId, 0, Uint8Array.of(1, 2, 3));
      expect(finished.received).toBe(3);
      expect(readFileSync(finished.path!)).toEqual(Buffer.from([1, 2, 3]));
    } finally {
      await sessions.dispose();
    }
  });

  it("rejects the 17th attachment upload", async () => {
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      for (let index = 0; index < MAX_ACTIVE_ATTACHMENT_UPLOADS; index += 1) {
        await sessions.create({ threadId: "thread-1", name: `f${index}.bin`, size: 1 });
      }
      await expect(
        sessions.create({ threadId: "thread-1", name: "overflow.bin", size: 1 }),
      ).rejects.toMatchObject({
        status: 429,
        code: "attachment_upload_limit",
        message: "Too many attachment uploads are in progress.",
      });
    } finally {
      await sessions.dispose();
    }
  });

  it("removes a stale orphan attachment part and keeps a fresh one", async () => {
    let now = 10_000;
    const { attachmentsDir, sessions } = createSessions({
      now: () => now,
      idleTtlMs: 1_000,
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const live = await sessions.create({ threadId: "thread-1", name: "live.bin", size: 4 });
      const threadDir = getThreadAttachmentDir({ attachmentsDir }, "thread-1");
      const livePart = join(threadDir, `.upload-${live.uploadId}.part`);
      const stale = join(threadDir, ".upload-stale-id.part");
      const fresh = join(threadDir, ".upload-fresh-id.part");
      await writeFile(stale, Buffer.from([1]));
      await writeFile(fresh, Buffer.from([2]));
      const ancient = new Date(0);
      const current = new Date(now);
      await utimes(livePart, ancient, ancient);
      await utimes(stale, ancient, ancient);
      await utimes(fresh, current, current);
      await sessions.create({ threadId: "thread-1", name: "next.bin", size: 4 });
      expect(existsSync(livePart)).toBe(true);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      await sessions.dispose();
    }
  });

  it("admits exactly 16 of 17 concurrent creates in the managed owner", async () => {
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const results = await Promise.allSettled(
        Array.from({ length: MAX_ACTIVE_ATTACHMENT_UPLOADS + 1 }, (_, index) =>
          sessions.create({ threadId: "thread-1", name: `f${index}.bin`, size: 1 }),
        ),
      );
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
        MAX_ACTIVE_ATTACHMENT_UPLOADS,
      );
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({
        status: 429,
        code: "attachment_upload_limit",
      });
    } finally {
      await sessions.dispose();
    }
  });

  it("completes and cancels uploads cleanly without leaving .part files or directory retains", async () => {
    const { attachmentsDir, sessions } = createSessions({
      chunkBytes: 2,
      maxBytes: 16,
    });
    try {
      const finishedUpload = await sessions.create({
        threadId: "thread-1",
        name: "a.bin",
        size: 5,
      });
      const finishedPart = join(
        getThreadAttachmentDir({ attachmentsDir }, "thread-1"),
        `.upload-${finishedUpload.uploadId}.part`,
      );
      await sessions.append(finishedUpload.uploadId, 0, Uint8Array.of(1, 2));
      await sessions.append(finishedUpload.uploadId, 2, Uint8Array.of(3, 4));
      const finished = await sessions.append(finishedUpload.uploadId, 4, Uint8Array.of(5));
      expect(readFileSync(finished.path!)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
      expect(existsSync(finishedPart)).toBe(false);
      expect([...pendingAttachmentDirectoryNames()]).not.toContain(
        getThreadAttachmentDirName("thread-1"),
      );

      const cancelled = await sessions.create({ threadId: "thread-1", name: "b.bin", size: 5 });
      const cancelledPart = join(
        getThreadAttachmentDir({ attachmentsDir }, "thread-1"),
        `.upload-${cancelled.uploadId}.part`,
      );
      await sessions.append(cancelled.uploadId, 0, Uint8Array.of(1, 2));
      await sessions.cancel(cancelled.uploadId);
      expect(existsSync(cancelledPart)).toBe(false);
      expect([...pendingAttachmentDirectoryNames()]).not.toContain(
        getThreadAttachmentDirName("thread-1"),
      );
    } finally {
      await sessions.dispose();
    }
  });

  it("claims concurrent uploads of the same name without losing either file", async () => {
    const { attachmentsDir, sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const [first, second] = await Promise.all([
        sessions.create({ threadId: "thread-1", name: "same.bin", size: 2 }),
        sessions.create({ threadId: "thread-1", name: "same.bin", size: 2 }),
      ]);
      const [a, b] = await Promise.all([
        sessions.append(first.uploadId, 0, Uint8Array.of(1, 2)),
        sessions.append(second.uploadId, 0, Uint8Array.of(3, 4)),
      ]);
      expect(new Set([a.path, b.path])).toEqual(
        new Set([
          join(getThreadAttachmentDir({ attachmentsDir }, "thread-1"), "same.bin"),
          join(getThreadAttachmentDir({ attachmentsDir }, "thread-1"), "same (2).bin"),
        ]),
      );
      expect([readFileSync(a.path!), readFileSync(b.path!)]).toEqual(
        expect.arrayContaining([Buffer.from([1, 2]), Buffer.from([3, 4])]),
      );
    } finally {
      await sessions.dispose();
    }
  });
});

describe("AttachmentUploadSessions parallel chunks", () => {
  const chunk = (start: number, length: number) =>
    Uint8Array.from({ length }, (_, index) => start + index);

  it("keeps v1 sequential behaviour: in order, received is the running total, path on the last chunk", async () => {
    const { sessions } = createSessions({ chunkBytes: 4, maxBytes: 64 });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "seq.bin", size: 10 });
      await expect(sessions.append(created.uploadId, 0, chunk(0, 4))).resolves.toEqual({
        received: 4,
      });
      await expect(sessions.append(created.uploadId, 4, chunk(4, 4))).resolves.toEqual({
        received: 8,
      });
      const last = await sessions.append(created.uploadId, 8, chunk(8, 2));
      expect(Object.keys(last).sort()).toEqual(["path", "received"]);
      expect(last.received).toBe(10);
      expect(readFileSync(last.path!)).toEqual(Buffer.from(chunk(0, 10)));
      await expect(sessions.append(created.uploadId, 0, chunk(0, 4))).rejects.toMatchObject({
        status: 404,
        code: "attachment_upload_not_found",
      });
    } finally {
      await sessions.dispose();
    }
  });

  it("finalizes once with every byte in order when chunks complete out of order", async () => {
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 64,
      maxParallelChunks: 4,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "par.bin", size: 14 });
      expect(created.maxParallelChunks).toBe(4);
      const early = [];
      for (const offset of [12, 8, 4]) {
        const res = await sessions.append(
          created.uploadId,
          offset,
          chunk(offset, Math.min(4, 14 - offset)),
        );
        expect(res.path).toBeUndefined();
        early.push(res.received);
      }
      expect(early).toEqual([2, 6, 10]);
      const finished = await sessions.append(created.uploadId, 0, chunk(0, 4));
      expect(finished.received).toBe(14);
      expect(readFileSync(finished.path!)).toEqual(Buffer.from(chunk(0, 14)));

      const concurrent = await sessions.create({
        threadId: "thread-1",
        name: "par-conc.bin",
        size: 14,
      });
      const all = await Promise.all(
        [12, 4, 0, 8].map((offset) =>
          sessions.append(concurrent.uploadId, offset, chunk(offset, Math.min(4, 14 - offset))),
        ),
      );
      const finalized = all.filter((item) => item.path !== undefined);
      expect(finalized).toHaveLength(1);
      expect(finalized[0]?.received).toBe(14);
      expect(readFileSync(finalized[0]!.path!)).toEqual(Buffer.from(chunk(0, 14)));
    } finally {
      await sessions.dispose();
    }
  });

  it("acknowledges a duplicate chunk without rewriting it", async () => {
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 64,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "dup.bin", size: 8 });
      await sessions.append(created.uploadId, 0, chunk(0, 4));
      await expect(sessions.append(created.uploadId, 0, chunk(100, 4))).resolves.toEqual({
        received: 4,
      });
      const finished = await sessions.append(created.uploadId, 4, chunk(4, 4));
      expect(readFileSync(finished.path!)).toEqual(Buffer.from(chunk(0, 8)));
    } finally {
      await sessions.dispose();
    }
  });

  it("answers 429 attachment_upload_busy beyond maxParallelChunks and accepts the retry", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let inFlight = 0;
    const createPayloads: Record<string, unknown>[] = [];
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 64,
      maxParallelChunks: 2,
      invoke: async (op, params) => {
        if (op === "host.upload.create") {
          createPayloads.push(params);
          return {
            uploadId: "22222222-2222-4222-8222-222222222222",
            chunkBytes: 4,
            maxParallelChunks: 2,
          } as never;
        }
        if (op === "host.upload.append") {
          if (inFlight >= 2) {
            return {
              error: {
                code: "attachment_upload_busy",
                status: 429,
                message: "Too many attachment chunks are being written for this upload.",
              },
            } as never;
          }
          inFlight += 1;
          if (inFlight === 2) firstStarted();
          await gate;
          inFlight -= 1;
          return (
            params.offset === 8
              ? { received: 12, path: "/attachments/thread-1/busy.bin" }
              : { received: 4 }
          ) as never;
        }
        if (op === "host.upload.dispose") return { disposed: true } as never;
        throw new Error(`Unexpected op: ${op}`);
      },
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "busy.bin", size: 12 });
      expect(createPayloads[0]?.maxParallelChunks).toBe(2);
      const first = sessions.append(created.uploadId, 0, chunk(0, 4));
      const second = sessions.append(created.uploadId, 4, chunk(4, 4));
      await started;
      await expect(sessions.append(created.uploadId, 8, chunk(8, 4))).rejects.toMatchObject({
        status: 429,
        code: "attachment_upload_busy",
      });
      releaseFirst();
      await Promise.all([first, second]);
      const finished = await sessions.append(created.uploadId, 8, chunk(8, 4));
      expect(finished).toEqual({ received: 12, path: "/attachments/thread-1/busy.bin" });
    } finally {
      await sessions.dispose();
    }
  });

  it("retains the directory while cancelling an in-flight write and releases once it settles", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let cancelled = false;
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 64,
      invoke: async (op) => {
        if (op === "host.upload.create") {
          return {
            uploadId: "33333333-3333-4333-8333-333333333333",
            chunkBytes: 4,
            maxParallelChunks: 4,
          } as never;
        }
        if (op === "host.upload.append") {
          if (cancelled) {
            return {
              error: {
                code: "attachment_upload_not_found",
                status: 404,
                message: "The attachment upload was not found.",
              },
            } as never;
          }
          firstStarted();
          await gate;
          return {
            error: {
              code: "attachment_upload_not_found",
              status: 404,
              message: "The attachment upload was not found.",
            },
          } as never;
        }
        if (op === "host.upload.cancel") {
          if (cancelled) {
            return {
              error: {
                code: "attachment_upload_not_found",
                status: 404,
                message: "The attachment upload was not found.",
              },
            } as never;
          }
          cancelled = true;
          return { cancelled: true, retiring: true } as never;
        }
        if (op === "host.upload.dispose") return { disposed: true } as never;
        throw new Error(`Unexpected op: ${op}`);
      },
    });
    try {
      const created = await sessions.create({ threadId: "thread-retire", name: "c.bin", size: 8 });
      const inFlight = sessions.append(created.uploadId, 0, chunk(0, 4)).catch((e: unknown) => e);
      await started;
      await expect(sessions.cancel(created.uploadId)).resolves.toBeUndefined();
      expect([...pendingAttachmentDirectoryNames()]).toContain(
        getThreadAttachmentDirName("thread-retire"),
      );
      await expect(sessions.append(created.uploadId, 4, chunk(4, 4))).rejects.toMatchObject({
        status: 404,
      });
      await expect(sessions.cancel(created.uploadId)).rejects.toMatchObject({ status: 404 });
      releaseFirst();
      await expect(inFlight).resolves.toMatchObject({
        status: 404,
        code: "attachment_upload_not_found",
      });
      expect([...pendingAttachmentDirectoryNames()]).not.toContain(
        getThreadAttachmentDirName("thread-retire"),
      );
    } finally {
      await sessions.dispose();
    }
  });

  it("leaves a chunk missing after a failed write so it can be retried", async () => {
    let failOffset4 = true;
    const managedRoot = profile();
    const invokeNative = bindManagedHost(managedRoot);
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 64,
      invoke: async (op, params) => {
        if (op === "host.upload.append" && params.offset === 4 && failOffset4) {
          failOffset4 = false;
          return {
            error: {
              code: "attachment_storage_error",
              status: 500,
              message: "Unable to write the attachment chunk.",
            },
          } as never;
        }
        return invokeNative(op, params);
      },
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "retry.bin", size: 12 });
      await sessions.append(created.uploadId, 0, chunk(0, 4));
      await expect(sessions.append(created.uploadId, 4, chunk(4, 4))).rejects.toMatchObject({
        status: 500,
        code: "attachment_storage_error",
      });
      await expect(sessions.append(created.uploadId, 0, chunk(0, 4))).resolves.toEqual({
        received: 4,
      });
      await expect(sessions.append(created.uploadId, 8, chunk(8, 4))).resolves.toEqual({
        received: 8,
      });
      const finished = await sessions.append(created.uploadId, 4, chunk(4, 4));
      expect(finished.received).toBe(12);
      expect(readFileSync(finished.path!)).toEqual(Buffer.from(chunk(0, 12)));
    } finally {
      await sessions.dispose();
    }
  });

  it("rejects misaligned offsets, offsets past the end and wrongly sized chunks", async () => {
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 64,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "x.bin", size: 6 });
      await expect(sessions.append(created.uploadId, 2, chunk(0, 4))).rejects.toMatchObject({
        status: 409,
      });
      await expect(sessions.append(created.uploadId, 8, chunk(0, 4))).rejects.toMatchObject({
        status: 409,
      });
      await expect(sessions.append(created.uploadId, 0, chunk(0, 3))).rejects.toMatchObject({
        status: 400,
      });
      await expect(sessions.append(created.uploadId, 4, chunk(0, 3))).rejects.toMatchObject({
        status: 413,
      });
    } finally {
      await sessions.dispose();
    }
  });

  it("waits for native dispose to settle before releasing directory retains", async () => {
    let releaseDispose!: () => void;
    let disposeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      disposeStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseDispose = resolve;
    });
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 64,
      invoke: async (op) => {
        if (op === "host.upload.create") {
          return {
            uploadId: "44444444-4444-4444-8444-444444444444",
            chunkBytes: 4,
            maxParallelChunks: 4,
          } as never;
        }
        if (op === "host.upload.dispose") {
          disposeStarted();
          await gate;
          return { disposed: true } as never;
        }
        throw new Error(`Unexpected op: ${op}`);
      },
    });
    try {
      await sessions.create({ threadId: "thread-fin", name: "fin.bin", size: 4 });
      let disposed = false;
      const disposePromise = sessions.dispose().then(() => {
        disposed = true;
      });
      await started;
      expect(disposed).toBe(false);
      expect([...pendingAttachmentDirectoryNames()]).toContain(
        getThreadAttachmentDirName("thread-fin"),
      );
      releaseDispose();
      await disposePromise;
      expect(disposed).toBe(true);
      expect([...pendingAttachmentDirectoryNames()]).not.toContain(
        getThreadAttachmentDirName("thread-fin"),
      );
    } finally {
      await sessions.dispose();
    }
  });
});
