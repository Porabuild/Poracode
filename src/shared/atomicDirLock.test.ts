import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lock, lockSync, releaseLock, releaseLockSync } from "./atomicDirLock";

let dir: string;

beforeEach(() => {
  mkdirSync("tmp", { recursive: true });
  dir = mkdtempSync(join(process.cwd(), "tmp", "atomic-dir-lock-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("atomicDirLock", () => {
  it("acquires and releases sync locks at <target>.lock and fails with ELOCKED when held", () => {
    const target = join(dir, "resource.json");
    const lockPath = `${target}.lock`;

    const release = lockSync(target);
    expect(existsSync(lockPath)).toBe(true);

    let thrown: unknown;
    try {
      lockSync(target);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("already being held");
    expect((thrown as { code?: unknown }).code).toBe("ELOCKED");

    release();
    expect(existsSync(lockPath)).toBe(false);
    // Idempotent second release.
    release();
    expect(existsSync(lockPath)).toBe(false);

    const reacquired = lockSync(target);
    expect(existsSync(lockPath)).toBe(true);
    reacquired();
  });

  it("acquires and releases async locks and supports releaseLock / releaseLockSync", async () => {
    const target = join(dir, "async-resource");
    const lockPath = `${target}.lock`;

    const release = await lock(target);
    expect(existsSync(lockPath)).toBe(true);
    await expect(lock(target)).rejects.toMatchObject({ code: "ELOCKED" });

    await release();
    expect(existsSync(lockPath)).toBe(false);
    await release();

    await lock(target);
    expect(existsSync(lockPath)).toBe(true);
    await releaseLock(target);
    expect(existsSync(lockPath)).toBe(false);
    // Safe when already released.
    await releaseLock(target);

    lockSync(target);
    expect(existsSync(lockPath)).toBe(true);
    releaseLockSync(target);
    expect(existsSync(lockPath)).toBe(false);
    releaseLockSync(target);
  });

  it("recovers stale locks for both sync and async acquisition", async () => {
    const syncTarget = join(dir, "stale-sync");
    mkdirSync(`${syncTarget}.lock`);
    const past = new Date(Date.now() - 20_000);
    utimesSync(`${syncTarget}.lock`, past, past);

    const releaseSync = lockSync(syncTarget, { stale: 5_000 });
    expect(existsSync(`${syncTarget}.lock`)).toBe(true);
    expect(Date.now() - statSync(`${syncTarget}.lock`).mtimeMs).toBeLessThan(2_000);
    releaseSync();

    const asyncTarget = join(dir, "stale-async");
    mkdirSync(`${asyncTarget}.lock`);
    utimesSync(`${asyncTarget}.lock`, past, past);

    const releaseAsync = await lock(asyncTarget, { stale: 5_000 });
    expect(existsSync(`${asyncTarget}.lock`)).toBe(true);
    expect(Date.now() - statSync(`${asyncTarget}.lock`).mtimeMs).toBeLessThan(2_000);
    await releaseAsync();
  });

  it("retries async acquisition with exponential backoff until released or exhausted", async () => {
    const target = join(dir, "retry-target");
    const releaseHolder = await lock(target);

    setTimeout(() => {
      void releaseHolder();
    }, 80);

    const releaseWaiter = await lock(target, {
      retries: { retries: 6, factor: 1.5, minTimeout: 25, maxTimeout: 100 },
    });
    expect(existsSync(`${target}.lock`)).toBe(true);
    await releaseWaiter();

    const holdAgain = await lock(target);
    try {
      await expect(
        lock(target, {
          retries: { retries: 2, factor: 1.5, minTimeout: 10, maxTimeout: 20 },
        }),
      ).rejects.toMatchObject({ code: "ELOCKED" });
    } finally {
      await holdAgain();
    }
  });

  it("refreshes mtime on the update interval while held and stops after release", async () => {
    const target = join(dir, "heartbeat");
    const lockPath = `${target}.lock`;

    const release = await lock(target, { stale: 250, update: 50 });
    const oldTime = new Date(Date.now() - 200);
    utimesSync(lockPath, oldTime, oldTime);
    const beforeRefresh = statSync(lockPath).mtimeMs;

    await new Promise((resolve) => setTimeout(resolve, 160));
    const afterRefresh = statSync(lockPath).mtimeMs;
    expect(afterRefresh).toBeGreaterThan(beforeRefresh);

    await release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("invokes onCompromised if the lock directory disappears while held", async () => {
    const target = join(dir, "compromised");
    const lockPath = `${target}.lock`;
    const onCompromised = vi.fn<(error: Error) => void>();

    const release = await lock(target, {
      stale: 100,
      update: 30,
      onCompromised,
    });

    await rm(lockPath, { recursive: true, force: true });
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(onCompromised).toHaveBeenCalledTimes(1);
    expect(onCompromised.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    await expect(release()).resolves.toBeUndefined();
  });

  it("fails closed on non-EEXIST mkdir errors", async () => {
    const missingParentTarget = join(dir, "does-not-exist", "lockfile");
    expect(() => lockSync(missingParentTarget)).toThrow(/ENOENT/);
    await expect(lock(missingParentTarget)).rejects.toThrow(/ENOENT/);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails closed on permission errors without treating them as ELOCKED or stale",
    () => {
      const readOnlyDir = join(dir, "readonly");
      mkdirSync(readOnlyDir, { mode: 0o555 });
      try {
        expect(() => lockSync(join(readOnlyDir, "target"))).toThrow(/EACCES|EPERM/);
      } finally {
        chmodSync(readOnlyDir, 0o755);
      }
    },
  );

  it("respects realpath option for symlink targets and non-existent targets", async () => {
    const realFile = join(dir, "real-file.txt");
    writeFileSync(realFile, "ok");
    const linkFile = join(dir, "link-file.txt");
    symlinkSync(realFile, linkFile);

    const releaseReal = await lock(linkFile, { realpath: true });
    expect(existsSync(`${realpathSync(realFile)}.lock`)).toBe(true);
    expect(existsSync(`${linkFile}.lock`)).toBe(false);
    await releaseReal();

    const missingTarget = join(dir, "not-yet-created.json");
    const releaseMissing = lockSync(missingTarget, { realpath: false });
    expect(existsSync(`${missingTarget}.lock`)).toBe(true);
    releaseMissing();
  });
});
