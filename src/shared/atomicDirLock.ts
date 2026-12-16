import { mkdirSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { mkdir, realpath, rmdir, rm, stat, utimes } from "node:fs/promises";
import { resolve } from "node:path";

/** Exponential backoff settings for {@link lock} and {@link lockSync}. */
export interface AtomicDirLockRetryOptions {
  retries?: number;
  factor?: number;
  minTimeout?: number;
  maxTimeout?: number;
}

/** Options controlling directory-based advisory lock acquisition and renewal. */
export interface AtomicDirLockOptions {
  /** Age in milliseconds after which an existing lock directory is considered stale. Default: 10_000. */
  stale?: number;
  /** Heartbeat interval in milliseconds for async {@link lock}, clamped to `[1000, stale / 2]`. */
  update?: number;
  /** Number of retries or exponential backoff configuration when the lock is held. Default: 0. */
  retries?: number | AtomicDirLockRetryOptions;
  /** Resolve symlinks on `targetPath` before deriving `<target>.lock`. Default: `false`. */
  realpath?: boolean;
  /** Called if refreshing the async lock's mtime fails while the lock is held. */
  onCompromised?: (error: Error) => void;
}

interface LockHeldError extends Error {
  code: "ELOCKED";
  file: string;
}

interface ResolvedRetryOptions {
  retries: number;
  factor: number;
  minTimeout: number;
  maxTimeout: number;
}

const activeLockCleanups = new Map<string, () => void>();

function createLockedError(targetFile: string): LockHeldError {
  return Object.assign(new Error("Lock file is already being held"), {
    code: "ELOCKED" as const,
    file: targetFile,
  });
}

function isErrnoWithCode(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function resolveTargetSync(targetPath: string, useRealpath: boolean): string {
  return useRealpath ? realpathSync(targetPath) : resolve(targetPath);
}

async function resolveTargetAsync(targetPath: string, useRealpath: boolean): Promise<string> {
  return useRealpath ? await realpath(targetPath) : resolve(targetPath);
}

function lockDirPath(resolvedTarget: string): string {
  return `${resolvedTarget}.lock`;
}

function resolveTimingOptions(options: AtomicDirLockOptions | undefined): {
  staleMs: number;
  updateMs: number;
} {
  const staleMs = options?.stale ?? 10_000;
  const halfStale = staleMs / 2;
  const requestedUpdate = options?.update ?? halfStale;
  const updateMs =
    halfStale >= 1000
      ? Math.min(Math.max(requestedUpdate, 1000), halfStale)
      : Math.max(1, Math.min(requestedUpdate, Math.floor(halfStale)));
  return { staleMs, updateMs };
}

function resolveRetryOptions(retriesOption: AtomicDirLockOptions["retries"]): ResolvedRetryOptions {
  if (retriesOption === undefined) {
    return { retries: 0, factor: 2, minTimeout: 1000, maxTimeout: Number.POSITIVE_INFINITY };
  }
  if (typeof retriesOption === "number") {
    return {
      retries: Math.max(0, Math.floor(retriesOption)),
      factor: 2,
      minTimeout: 1000,
      maxTimeout: Number.POSITIVE_INFINITY,
    };
  }
  return {
    retries: Math.max(0, Math.floor(retriesOption.retries ?? 10)),
    factor: retriesOption.factor ?? 2,
    minTimeout: retriesOption.minTimeout ?? 1000,
    maxTimeout: retriesOption.maxTimeout ?? Number.POSITIVE_INFINITY,
  };
}

function retryDelayMs(attempt: number, config: ResolvedRetryOptions): number {
  const raw = config.minTimeout * config.factor ** attempt;
  return Math.max(0, Math.min(raw, config.maxTimeout));
}

function removeLockDirSync(lockPath: string): void {
  try {
    rmdirSync(lockPath);
  } catch (error) {
    if (!isErrnoWithCode(error, "ENOENT")) throw error;
  }
}

async function removeLockDirAsync(lockPath: string): Promise<void> {
  try {
    await rmdir(lockPath);
  } catch (error) {
    if (!isErrnoWithCode(error, "ENOENT")) throw error;
  }
}

function tryAcquireOnceSync(lockPath: string, staleMs: number): boolean {
  try {
    mkdirSync(lockPath);
    return true;
  } catch (error) {
    if (!isErrnoWithCode(error, "EEXIST")) throw error;
  }

  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (statError) {
    if (isErrnoWithCode(statError, "ENOENT")) {
      try {
        mkdirSync(lockPath);
        return true;
      } catch (retryError) {
        if (isErrnoWithCode(retryError, "EEXIST")) return false;
        throw retryError;
      }
    }
    throw statError;
  }

  if (Date.now() - mtimeMs < staleMs) return false;

  rmSync(lockPath, { recursive: true, force: true });
  try {
    mkdirSync(lockPath);
    return true;
  } catch (reacquireError) {
    if (isErrnoWithCode(reacquireError, "EEXIST")) return false;
    throw reacquireError;
  }
}

async function tryAcquireOnceAsync(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    await mkdir(lockPath);
    return true;
  } catch (error) {
    if (!isErrnoWithCode(error, "EEXIST")) throw error;
  }

  let mtimeMs: number;
  try {
    mtimeMs = (await stat(lockPath)).mtimeMs;
  } catch (statError) {
    if (isErrnoWithCode(statError, "ENOENT")) {
      try {
        await mkdir(lockPath);
        return true;
      } catch (retryError) {
        if (isErrnoWithCode(retryError, "EEXIST")) return false;
        throw retryError;
      }
    }
    throw statError;
  }

  if (Date.now() - mtimeMs < staleMs) return false;

  await rm(lockPath, { recursive: true, force: true });
  try {
    await mkdir(lockPath);
    return true;
  } catch (reacquireError) {
    if (isErrnoWithCode(reacquireError, "EEXIST")) return false;
    throw reacquireError;
  }
}

/**
 * Synchronously acquire an OS-native atomic directory lock at `<targetPath>.lock`.
 * Returns an idempotent release callback.
 */
export function lockSync(targetPath: string, options?: AtomicDirLockOptions): () => void {
  const resolvedTarget = resolveTargetSync(targetPath, options?.realpath === true);
  const lockPath = lockDirPath(resolvedTarget);
  const { staleMs } = resolveTimingOptions(options);
  const retryConfig = resolveRetryOptions(options?.retries);

  for (let attempt = 0; ; attempt++) {
    if (tryAcquireOnceSync(lockPath, staleMs)) break;
    if (attempt >= retryConfig.retries) {
      throw createLockedError(resolvedTarget);
    }
    const waitMs = retryDelayMs(attempt, retryConfig);
    if (waitMs > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeLockCleanups.get(lockPath)?.();
    activeLockCleanups.delete(lockPath);
    removeLockDirSync(lockPath);
  };
}

/**
 * Asynchronously acquire an OS-native atomic directory lock at `<targetPath>.lock`.
 * Keeps the lock directory's mtime fresh on an unref'd interval until released.
 */
export async function lock(
  targetPath: string,
  options?: AtomicDirLockOptions,
): Promise<() => Promise<void>> {
  const resolvedTarget = await resolveTargetAsync(targetPath, options?.realpath === true);
  const lockPath = lockDirPath(resolvedTarget);
  const { staleMs, updateMs } = resolveTimingOptions(options);
  const retryConfig = resolveRetryOptions(options?.retries);

  for (let attempt = 0; ; attempt++) {
    if (await tryAcquireOnceAsync(lockPath, staleMs)) break;
    if (attempt >= retryConfig.retries) {
      throw createLockedError(resolvedTarget);
    }
    const waitMs = retryDelayMs(attempt, retryConfig);
    if (waitMs > 0) {
      await new Promise<void>((done) => setTimeout(done, waitMs));
    }
  }

  let released = false;
  let updating = false;
  const stopTimer = () => {
    released = true;
    clearInterval(timer);
  };
  const timer = setInterval(() => {
    if (released || updating) return;
    updating = true;
    const now = new Date();
    void utimes(lockPath, now, now)
      .catch((error: unknown) => {
        if (released) return;
        stopTimer();
        activeLockCleanups.delete(lockPath);
        const err = error instanceof Error ? error : new Error(String(error));
        options?.onCompromised?.(err);
      })
      .finally(() => {
        updating = false;
      });
  }, updateMs);
  timer.unref();
  activeLockCleanups.set(lockPath, stopTimer);

  return async () => {
    if (released) return;
    stopTimer();
    activeLockCleanups.delete(lockPath);
    await removeLockDirAsync(lockPath);
  };
}

/** Synchronously release a directory lock at `<targetPath>.lock`, if present. */
export function releaseLockSync(
  targetPath: string,
  options?: Pick<AtomicDirLockOptions, "realpath">,
): void {
  const resolvedTarget = resolveTargetSync(targetPath, options?.realpath === true);
  const lockPath = lockDirPath(resolvedTarget);
  activeLockCleanups.get(lockPath)?.();
  activeLockCleanups.delete(lockPath);
  removeLockDirSync(lockPath);
}

/** Asynchronously release a directory lock at `<targetPath>.lock`, if present. */
export async function releaseLock(
  targetPath: string,
  options?: Pick<AtomicDirLockOptions, "realpath">,
): Promise<void> {
  const resolvedTarget = await resolveTargetAsync(targetPath, options?.realpath === true);
  const lockPath = lockDirPath(resolvedTarget);
  activeLockCleanups.get(lockPath)?.();
  activeLockCleanups.delete(lockPath);
  await removeLockDirAsync(lockPath);
}
