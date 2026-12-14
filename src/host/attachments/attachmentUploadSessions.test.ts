import { existsSync, readFileSync } from "node:fs";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_ACTIVE_ATTACHMENT_UPLOADS } from "@/shared/attachmentUpload";
import { useNativeRemoteProfile } from "@/host/remote/nativeRemoteProfile.testFixtures";
import {
  getThreadAttachmentDir,
  getThreadAttachmentDirName,
  pendingAttachmentDirectoryNames,
} from "./attachmentStorage";
import { AttachmentUploadSessionError, AttachmentUploadSessions } from "./attachmentUploadSessions";

const profile = useNativeRemoteProfile();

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
    const { sessions } = createSessions({
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 4 });
      const results = await Promise.allSettled([
        sessions.append(created.uploadId, 0, Uint8Array.of(1, 2)),
        sessions.append(created.uploadId, 0, Uint8Array.of(3, 4)),
      ]);
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      const fulfilled = results.find(
        (result): result is PromiseFulfilledResult<{ received: number }> =>
          result.status === "fulfilled",
      );
      expect(rejected?.reason).toMatchObject({
        status: 409,
        code: "attachment_upload_offset_mismatch",
      });
      expect(fulfilled?.value).toEqual({ received: 2 });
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
