import {
  RemoteEnvironmentImageCache,
  type RemoteEnvironmentImageBytes,
  type RemoteEnvironmentImageCacheOptions,
} from "./clientEnvironmentImages";

interface ImageFetchCall {
  readonly requestPath: string;
  readonly signal: AbortSignal;
  resolve: (bytes: Uint8Array, contentType?: string) => void;
  reject: (error: unknown) => void;
}

/** Fetches deliberately remain settleable after abort to exercise owner fencing. */
export function createImageCacheHarness(options: Partial<RemoteEnvironmentImageCacheOptions> = {}) {
  const fetches: ImageFetchCall[] = [];
  const waiters = new Map<number, Set<(fetch: ImageFetchCall) => void>>();
  const created: string[] = [];
  const revoked: string[] = [];
  const cache = new RemoteEnvironmentImageCache({
    fetchBytes: (requestPath, signal) =>
      new Promise<RemoteEnvironmentImageBytes>((resolve, reject) => {
        const fetch: ImageFetchCall = {
          requestPath,
          signal,
          resolve: (bytes, contentType = "image/png") => resolve({ bytes, contentType }),
          reject,
        };
        const index = fetches.push(fetch) - 1;
        for (const notify of waiters.get(index) ?? []) notify(fetch);
        waiters.delete(index);
      }),
    createObjectUrl: () => {
      const url = `blob:${created.length + 1}`;
      created.push(url);
      return url;
    },
    revokeObjectUrl: (url) => {
      revoked.push(url);
    },
    ...options,
  });
  const waitForFetch = (index: number): Promise<ImageFetchCall> => {
    const existing = fetches[index];
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const callbacks = waiters.get(index) ?? new Set();
      waiters.set(index, callbacks);
      const timer = setTimeout(() => {
        callbacks.delete(notify);
        if (callbacks.size === 0) waiters.delete(index);
        reject(
          new Error(
            `Timed out waiting for fetch ${index}; recorded ${fetches.length} fetches: ${fetches.map((fetch) => fetch.requestPath).join(", ")}`,
          ),
        );
      }, 1000);
      const notify = (fetch: ImageFetchCall) => {
        clearTimeout(timer);
        resolve(fetch);
      };
      callbacks.add(notify);
    });
  };
  return { cache, fetches, created, revoked, waitForFetch };
}
