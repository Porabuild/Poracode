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
        sessions.append(created.uploadId, 0, Uint8Array.of(1, 2, 3, 4)),
        sessions.append(created.uploadId, 0, Uint8Array.of(5, 6, 7, 8)),
      ]);
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      const fulfilled = results.find(
        (result): result is PromiseFulfilledResult<{ received: number; path?: string }> =>
          result.status === "fulfilled",
      );
      expect(rejected?.reason).toMatchObject({
        status: 409,
        code: "attachment_upload_offset_mismatch",
      });
      expect(fulfilled?.value.received).toBe(4);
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

  it("opens the part once per upload and closes it when the upload ends", async () => {
    const realOpen = fsPromises.open;
    const handles: fsPromises.FileHandle[] = [];
    const openSpy = vi.spyOn(fsPromises, "open");
    openSpy.mockImplementation(((
      path: Parameters<typeof realOpen>[0],
      flags?: Parameters<typeof realOpen>[1],
    ) =>
      realOpen(path, flags).then((handle) => {
        handles.push(handle);
        vi.spyOn(handle, "close");
        return handle;
      })) as typeof fsPromises.open);
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 2,
      maxBytes: 16,
    });
    try {
      const finishedUpload = await sessions.create({
        threadId: "thread-1",
        name: "a.bin",
        size: 5,
      });
      await sessions.append(finishedUpload.uploadId, 0, Uint8Array.of(1, 2));
      await sessions.append(finishedUpload.uploadId, 2, Uint8Array.of(3, 4));
      const finished = await sessions.append(finishedUpload.uploadId, 4, Uint8Array.of(5));
      expect(readFileSync(finished.path!)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
      expect(handles).toHaveLength(1);
      expect(handles[0]!.close).toHaveBeenCalledTimes(1);

      const cancelled = await sessions.create({ threadId: "thread-1", name: "b.bin", size: 5 });
      await sessions.append(cancelled.uploadId, 0, Uint8Array.of(1, 2));
      await sessions.cancel(cancelled.uploadId);
      expect(handles).toHaveLength(2);
      expect(handles[1]!.close).toHaveBeenCalledTimes(1);
    } finally {
      openSpy.mockRestore();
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

type WriteControl = {
  /** Positions whose writes wait for `release(position)` before touching the file. */
  hold: Set<number>;
  /** Positions whose next write fails once. */
  failOnce: Set<number>;
  writes: number[];
  started: (position: number) => Promise<void>;
  release: (position: number) => void;
};

function controlWrites(): { control: WriteControl; restore: () => void } {
  const realOpen = fsPromises.open;
  const gates = new Map<number, () => void>();
  const startWaiters = new Map<number, Array<() => void>>();
  const startedPositions = new Set<number>();
  const control: WriteControl = {
    hold: new Set(),
    failOnce: new Set(),
    writes: [],
    started: (position) =>
      startedPositions.has(position)
        ? Promise.resolve()
        : new Promise((resolve) => {
            startWaiters.set(position, [...(startWaiters.get(position) ?? []), resolve]);
          }),
    release: (position) => {
      control.hold.delete(position);
      gates.get(position)?.();
      gates.delete(position);
    },
  };
  const openSpy = vi.spyOn(fsPromises, "open");
  openSpy.mockImplementation(((
    path: Parameters<typeof realOpen>[0],
    flags?: Parameters<typeof realOpen>[1],
  ) =>
    realOpen(path, flags).then((handle) => {
      const write = handle.write.bind(handle);
      (handle as { write: unknown }).write = async (
        buffer: Uint8Array,
        offset?: number | null,
        length?: number | null,
        position?: number | null,
      ) => {
        const at = position ?? 0;
        control.writes.push(at);
        startedPositions.add(at);
        for (const resolve of startWaiters.get(at) ?? []) resolve();
        if (control.hold.has(at)) await new Promise<void>((resolve) => gates.set(at, resolve));
        if (control.failOnce.delete(at)) throw new Error("injected write failure");
        return write(buffer, offset, length, position);
      };
      return handle;
    })) as typeof fsPromises.open);
  return {
    control,
    restore: () => {
      control.hold.clear();
      for (const resolve of gates.values()) resolve();
      gates.clear();
      openSpy.mockRestore();
    },
  };
}

describe("AttachmentUploadSessions parallel chunks", () => {
  const chunk = (start: number, length: number) =>
    Uint8Array.from({ length }, (_, index) => start + index);

  it("keeps v1 sequential behaviour: in order, received is the running total, path on the last chunk", async () => {
    const attachmentsDir = await tempDir();
    const sessions = new AttachmentUploadSessions({ attachmentsDir, chunkBytes: 4, maxBytes: 64 });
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
    const { control, restore } = controlWrites();
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 4,
      maxBytes: 64,
      maxParallelChunks: 4,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "par.bin", size: 14 });
      for (const position of [0, 4, 8, 12]) control.hold.add(position);
      const issued = [12, 4, 0, 8].map((offset) =>
        sessions.append(created.uploadId, offset, chunk(offset, Math.min(4, 14 - offset))),
      );
      await Promise.all([0, 4, 8, 12].map((position) => control.started(position)));
      // Complete out of order; the last write to land is chunk 0.
      const early: Array<Awaited<(typeof issued)[number]>> = [];
      for (const [position, promise] of [
        [12, issued[0]!],
        [8, issued[3]!],
        [4, issued[1]!],
      ] as const) {
        control.release(position);
        early.push(await promise);
      }
      expect(early.every((result) => result.path === undefined)).toBe(true);
      expect(early.map((result) => result.received)).toEqual([2, 6, 10]);
      control.release(0);
      const finished = await issued[2]!;
      expect(finished.received).toBe(14);
      expect(readFileSync(finished.path!)).toEqual(Buffer.from(chunk(0, 14)));
    } finally {
      restore();
      await sessions.dispose();
    }
  });

  it("acknowledges a duplicate chunk without rewriting it", async () => {
    const { control, restore } = controlWrites();
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 4,
      maxBytes: 64,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "dup.bin", size: 8 });
      await sessions.append(created.uploadId, 0, chunk(0, 4));
      await expect(sessions.append(created.uploadId, 0, chunk(100, 4))).resolves.toEqual({
        received: 4,
      });
      expect(control.writes).toEqual([0]);
      const finished = await sessions.append(created.uploadId, 4, chunk(4, 4));
      expect(readFileSync(finished.path!)).toEqual(Buffer.from(chunk(0, 8)));
    } finally {
      restore();
      await sessions.dispose();
    }
  });

  it("answers 429 attachment_upload_busy beyond maxParallelChunks and accepts the retry", async () => {
    const { control, restore } = controlWrites();
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 4,
      maxBytes: 64,
      maxParallelChunks: 2,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "busy.bin", size: 12 });
      control.hold.add(0);
      control.hold.add(4);
      const first = sessions.append(created.uploadId, 0, chunk(0, 4));
      const second = sessions.append(created.uploadId, 4, chunk(4, 4));
      await Promise.all([control.started(0), control.started(4)]);
      await expect(sessions.append(created.uploadId, 8, chunk(8, 4))).rejects.toMatchObject({
        status: 429,
        code: "attachment_upload_busy",
      });
      control.release(0);
      control.release(4);
      await Promise.all([first, second]);
      const finished = await sessions.append(created.uploadId, 8, chunk(8, 4));
      expect(readFileSync(finished.path!)).toEqual(Buffer.from(chunk(0, 12)));
    } finally {
      restore();
      await sessions.dispose();
    }
  });

  it("cancels with writes in flight: succeeds, 404s those writes, and removes the part once they settle", async () => {
    const { control, restore } = controlWrites();
    const attachmentsDir = await tempDir();
    const sessions = new AttachmentUploadSessions({ attachmentsDir, chunkBytes: 4, maxBytes: 64 });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "cancel.bin", size: 8 });
      const part = join(
        getThreadAttachmentDir({ attachmentsDir }, "thread-1"),
        `.upload-${created.uploadId}.part`,
      );
      control.hold.add(0);
      const inFlight = sessions.append(created.uploadId, 0, chunk(0, 4));
      const inFlightOutcome = inFlight.catch((error: unknown) => error);
      await control.started(0);
      await expect(sessions.cancel(created.uploadId)).resolves.toBeUndefined();
      expect(existsSync(part)).toBe(true);
      await expect(sessions.append(created.uploadId, 4, chunk(4, 4))).rejects.toMatchObject({
        status: 404,
      });
      await expect(sessions.cancel(created.uploadId)).rejects.toMatchObject({ status: 404 });
      control.release(0);
      await expect(inFlightOutcome).resolves.toMatchObject({
        status: 404,
        code: "attachment_upload_not_found",
      });
      await vi.waitFor(() => expect(existsSync(part)).toBe(false));
      expect([...pendingAttachmentDirectoryNames()]).not.toContain(
        getThreadAttachmentDirName("thread-1"),
      );
    } finally {
      restore();
      await sessions.dispose();
    }
  });

  it("does not sweep an idle-expired session while a write is in flight", async () => {
    const { control, restore } = controlWrites();
    let now = 0;
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      now: () => now,
      idleTtlMs: 1_000,
      chunkBytes: 4,
      maxBytes: 64,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "idle.bin", size: 8 });
      control.hold.add(0);
      const inFlight = sessions.append(created.uploadId, 0, chunk(0, 4));
      await control.started(0);
      now = 10_000;
      await sessions.create({ threadId: "thread-2", name: "other.bin", size: 4 });
      control.release(0);
      await expect(inFlight).resolves.toEqual({ received: 4 });
    } finally {
      restore();
      await sessions.dispose();
    }
  });

  it("leaves a chunk missing after a failed write so it can be retried", async () => {
    const { control, restore } = controlWrites();
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 4,
      maxBytes: 64,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "retry.bin", size: 12 });
      await sessions.append(created.uploadId, 0, chunk(0, 4));
      control.failOnce.add(4);
      await expect(sessions.append(created.uploadId, 4, chunk(4, 4))).rejects.toThrow(
        /injected write failure/,
      );
      // Chunk 0 is untouched and counted; the failed chunk is still missing.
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
      restore();
      await sessions.dispose();
    }
  });

  it("rejects misaligned offsets, offsets past the end and wrongly sized chunks", async () => {
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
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

  it("waits for an in-flight finalize during dispose instead of discarding its part file", async () => {
    let releaseTruncate!: () => void;
    let truncateStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      truncateStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseTruncate = resolve;
    });
    const realOpen = fsPromises.open;
    const openSpy = vi.spyOn(fsPromises, "open").mockImplementation((async (...args) => {
      const handle = await realOpen(...args);
      const realTruncate = handle.truncate.bind(handle);
      handle.truncate = (async (len?: number) => {
        truncateStarted();
        await gate;
        return realTruncate(len);
      }) as typeof handle.truncate;
      return handle;
    }) as typeof fsPromises.open);
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 4,
      maxBytes: 64,
    });
    try {
      const created = await sessions.create({ threadId: "thread-1", name: "fin.bin", size: 4 });
      const appendPromise = sessions.append(created.uploadId, 0, chunk(0, 4));
      await started;
      let disposed = false;
      const disposePromise = sessions.dispose().then(() => {
        disposed = true;
      });
      await Promise.resolve();
      expect(disposed).toBe(false);
      releaseTruncate();
      const finished = await appendPromise;
      await disposePromise;
      expect(disposed).toBe(true);
      expect(readFileSync(finished.path!)).toEqual(Buffer.from(chunk(0, 4)));
    } finally {
      openSpy.mockRestore();
      await sessions.dispose();
    }
  });

  it("counts retiring sessions with in-flight writes toward MAX_ACTIVE_ATTACHMENT_UPLOADS", async () => {
    const { control, restore } = controlWrites();
    const sessions = new AttachmentUploadSessions({
      attachmentsDir: await tempDir(),
      chunkBytes: 4,
      maxBytes: 64,
    });
    try {
      const first = await sessions.create({ threadId: "thread-1", name: "a.bin", size: 8 });
      control.hold.add(0);
      const writing = sessions.append(first.uploadId, 0, chunk(0, 4)).catch(() => undefined);
      await control.started(0);
      await sessions.cancel(first.uploadId);
      // 1 retiring session + 15 active sessions = 16 (at cap); the 17th must be rejected.
      for (let i = 0; i < 15; i += 1) {
        await sessions.create({ threadId: "thread-1", name: `b-${i}.bin`, size: 4 });
      }
      await expect(
        sessions.create({ threadId: "thread-1", name: "overflow.bin", size: 4 }),
      ).rejects.toMatchObject({ status: 429, code: "attachment_upload_limit" });
      control.release(0);
      await writing;
    } finally {
      restore();
      await sessions.dispose();
    }
  });
});
