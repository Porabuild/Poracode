import { RemoteClientError } from "./clientErrors";

/** Host refusal code for a chunk request beyond the upload's parallel write limit. */
const ATTACHMENT_UPLOAD_BUSY_CODE = "attachment_upload_busy";
const BUSY_RETRY_MAX_ATTEMPTS = 10;
const BUSY_RETRY_BASE_DELAY_MS = 50;
const BUSY_RETRY_MAX_DELAY_MS = 500;

export interface ParallelChunkResult {
  readonly received: number;
  readonly path?: string;
}

/**
 * Uploads `blob` as fixed-size chunks with up to `parallel` requests in flight
 * (chunked upload version 2). Chunk indices are issued in order and each chunk's
 * bytes are read from the blob just before its request, so at most `parallel`
 * chunks are held in memory. A chunk refused with `attachment_upload_busy` is
 * retried with a short, bounded backoff. The first failure stops issuing and is
 * rethrown; the caller cancels the upload. Resolves with the path carried by the
 * response that completed the last missing chunk.
 */
export async function uploadBlobChunksInParallel(input: {
  readonly blob: Blob;
  readonly chunkBytes: number;
  readonly parallel: number;
  readonly sendChunk: (
    offset: number,
    data: Uint8Array,
    signal: AbortSignal,
  ) => Promise<ParallelChunkResult>;
}): Promise<string> {
  const { blob, chunkBytes, sendChunk } = input;
  const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const chunkCount = Math.ceil(blob.size / chunkBytes);
  const workerCount = Math.max(1, Math.min(input.parallel, chunkCount));
  const controller = new AbortController();
  let nextIndex = 0;
  let stopped = false;
  const isStopped = () => stopped;

  return new Promise<string>((resolve, reject) => {
    const fail = (error: unknown) => {
      if (stopped) return;
      stopped = true;
      controller.abort();
      reject(error);
    };
    const finish = (path: string) => {
      if (stopped) return;
      stopped = true;
      controller.abort();
      resolve(path);
    };

    const sendWithBusyRetry = async (
      offset: number,
      data: Uint8Array,
    ): Promise<ParallelChunkResult> => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await sendChunk(offset, data, controller.signal);
        } catch (error) {
          const busy =
            error instanceof RemoteClientError &&
            error.status === 429 &&
            error.code === ATTACHMENT_UPLOAD_BUSY_CODE;
          if (!busy || attempt + 1 >= BUSY_RETRY_MAX_ATTEMPTS || stopped) throw error;
          await delay(Math.min(BUSY_RETRY_BASE_DELAY_MS * 2 ** attempt, BUSY_RETRY_MAX_DELAY_MS));
          if (stopped) throw error;
        }
      }
    };

    const worker = async (): Promise<void> => {
      while (!isStopped() && nextIndex < chunkCount) {
        const offset = nextIndex * chunkBytes;
        nextIndex += 1;
        const bytes = new Uint8Array(await blob.slice(offset, offset + chunkBytes).arrayBuffer());
        if (stopped) return;
        const expected = Math.min(chunkBytes, blob.size - offset);
        if (bytes.byteLength !== expected) throw new Error("Attachment upload made no progress.");
        const result = await sendWithBusyRetry(offset, bytes);
        if (result.received < bytes.byteLength || result.received > blob.size) {
          throw new Error("Attachment upload reported an unexpected size.");
        }
        if (result.path !== undefined) {
          if (result.received !== blob.size) {
            throw new Error("Attachment upload finished before every byte was received.");
          }
          finish(result.path);
          return;
        }
      }
    };

    void Promise.all(Array.from({ length: workerCount }, () => worker().catch(fail))).then(() => {
      // Every chunk was acknowledged and none carried the finalized path.
      fail(new Error("Attachment upload did not finish."));
    });
  });
}
