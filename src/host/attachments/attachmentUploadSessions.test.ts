import { existsSync, readFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_ACTIVE_ATTACHMENT_UPLOADS } from "@/shared/attachmentUpload";
import {
  getThreadAttachmentDir,
  getThreadAttachmentDirName,
  pendingAttachmentDirectoryNames,
} from "./attachmentStorage";
import { AttachmentUploadSessionError, AttachmentUploadSessions } from "./attachmentUploadSessions";

const { mkdir, mkdtemp, rm, utimes, writeFile } = fsPromises;

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
}));

const directories: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "poracode-attachment-upload-"));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("AttachmentUploadSessions", () => {
  it("writes two chunks and suffixes a colliding name", async () => {
    const attachmentsDir = await tempDir();
    const sessions = new AttachmentUploadSessions({
      attachmentsDir,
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
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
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
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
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
    const attachmentsDir = await tempDir();
    let now = 0;
    const sessions = new AttachmentUploadSessions({
      attachmentsDir,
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
    const attachmentsDir = await tempDir();
    const sessions = new AttachmentUploadSessions({
      attachmentsDir,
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

  it("rejects a concurrent attachment append", async () => {
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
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
    const attachmentsDir = await tempDir();
    let now = 0;
    const sessions = new AttachmentUploadSessions({
      attachmentsDir,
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

  it("retries an attachment chunk after a failed positional write", async () => {
    let failures = 1;
    const realOpen = fsPromises.open;
    const openSpy = vi.spyOn(fsPromises, "open");
    openSpy.mockImplementation(((
      path: Parameters<typeof realOpen>[0],
      flags?: Parameters<typeof realOpen>[1],
    ) =>
      realOpen(path, flags).then((handle) => {
        const write = handle.write.bind(handle);
        const mutable = handle as {
          write(
            buffer: Uint8Array,
            offset?: number | null,
            length?: number | null,
            position?: number | null,
          ): Promise<{ bytesWritten: number; buffer: Uint8Array }>;
        };
        mutable.write = async (buffer, offset, length, position) => {
          if (failures > 0) {
            failures -= 1;
            await write(Buffer.from([9, 9, 9, 9, 9]), 0, 5, position ?? 0);
            throw new Error("injected write failure");
          }
          return write(buffer, offset, length, position);
        };
        return handle;
      })) as typeof fsPromises.open);
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 4,
      maxBytes: 16,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 4 });
      await expect(sessions.append(created.uploadId, 0, Uint8Array.of(1, 2, 3, 4))).rejects.toThrow(
        /injected write failure/,
      );
      const finished = await sessions.append(created.uploadId, 0, Uint8Array.of(1, 2, 3, 4));
      expect(finished.received).toBe(4);
      expect(readFileSync(finished.path!)).toEqual(Buffer.from([1, 2, 3, 4]));
    } finally {
      openSpy.mockRestore();
      await sessions.dispose();
    }
  });

  it("rejects the 17th attachment upload", async () => {
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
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
    const attachmentsDir = await tempDir();
    let now = 10_000;
    const sessions = new AttachmentUploadSessions({
      attachmentsDir,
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

  it("admits exactly 16 of 17 concurrent creates while mkdir is pending", async () => {
    let releaseMkdir: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseMkdir = resolve;
    });
    let enteredMkdir = 0;
    const realMkdir = fsPromises.mkdir;
    const mkdirSpy = vi.spyOn(fsPromises, "mkdir").mockImplementation((async (
      ...args: Parameters<typeof realMkdir>
    ) => {
      enteredMkdir += 1;
      await gate;
      return realMkdir(...args);
    }) as typeof fsPromises.mkdir);
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 4,
      maxBytes: 16,
    });
    let rejectedEarly = 0;
    const results: Array<PromiseSettledResult<Awaited<ReturnType<typeof sessions.create>>>> = [];
    const creates = Array.from({ length: MAX_ACTIVE_ATTACHMENT_UPLOADS + 1 }, (_, index) =>
      sessions.create({ threadId: "thread-1", name: `f${index}.bin`, size: 1 }).then(
        (value) => {
          results.push({ status: "fulfilled", value });
        },
        (reason: unknown) => {
          rejectedEarly += 1;
          results.push({ status: "rejected", reason });
        },
      ),
    );
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (enteredMkdir + rejectedEarly >= MAX_ACTIVE_ATTACHMENT_UPLOADS + 1) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(enteredMkdir).toBe(MAX_ACTIVE_ATTACHMENT_UPLOADS);
      expect(rejectedEarly).toBe(1);
      releaseMkdir();
      await Promise.all(creates);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      expect(fulfilled).toHaveLength(MAX_ACTIVE_ATTACHMENT_UPLOADS);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({
        status: 429,
        code: "attachment_upload_limit",
      });
    } finally {
      releaseMkdir();
      await Promise.all(creates);
      mkdirSpy.mockRestore();
      await sessions.dispose();
    }
  });

  it("discards the session when claiming the finished part fails", async () => {
    const attachmentsDir = await tempDir();
    const sessions = new AttachmentUploadSessions({
      attachmentsDir,
      chunkBytes: 4,
      maxBytes: 16,
    });
    const linkError = Object.assign(new Error("injected link failure"), { code: "EACCES" });
    const linkSpy = vi.spyOn(fsPromises, "link").mockRejectedValue(linkError);
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 4 });
      const part = join(
        getThreadAttachmentDir({ attachmentsDir }, "thread-1"),
        `.upload-${created.uploadId}.part`,
      );
      await expect(sessions.append(created.uploadId, 0, Uint8Array.of(1, 2, 3, 4))).rejects.toBe(
        linkError,
      );
      expect(existsSync(part)).toBe(false);
      expect([...pendingAttachmentDirectoryNames()]).toEqual([]);
      await expect(sessions.append(created.uploadId, 4, Uint8Array.of(1))).rejects.toMatchObject({
        status: 404,
        code: "attachment_upload_not_found",
      });
    } finally {
      linkSpy.mockRestore();
      await sessions.dispose();
    }
  });
});
