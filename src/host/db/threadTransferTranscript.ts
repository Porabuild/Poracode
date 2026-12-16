import { z } from "zod";
import { persistedCompletedTurnSchema } from "@/shared/ipc/schemas";
import { getAsyncDatabaseWrites } from "./asyncWrites";
import { fenceRefusalError } from "./runtimeItems";
import {
  beginRuntimeFence,
  flushRuntimeFence,
  readRuntimeFenceAsync,
  releaseRuntimeFence,
} from "./runtimePersistenceRuntime";

const descriptor = z
  .object({
    itemCount: z.number().int().positive(),
    throughItemId: z.string().min(1),
    turns: z.array(persistedCompletedTurnSchema),
    attachmentCandidatePaths: z.array(z.string()),
  })
  .nullable();

export type StagedThreadTransferTranscript = NonNullable<z.infer<typeof descriptor>>;

/** Release the source as soon as Rust pins its own WAL read snapshot.
 * Staging owns the path until compression completes, even on cancellation. */
export async function dbStageThreadTransferTranscript(
  threadId: string,
  itemsGzipPath: string,
): Promise<StagedThreadTransferTranscript | null> {
  const writer = getAsyncDatabaseWrites();
  if (!writer?.required) throw new Error("Thread export requires the managed native writer.");
  const token = beginRuntimeFence(threadId);
  let completion: Promise<unknown> | undefined;
  try {
    const flushed = await flushRuntimeFence(token);
    if (flushed.kind !== "committed") throw fenceRefusalError(threadId, flushed);
    await readRuntimeFenceAsync(token, () => {
      if (getAsyncDatabaseWrites() !== writer) throw new Error("Thread export owner changed.");
      const pinned = Promise.withResolvers<void>();
      completion = writer.stageThreadTransfer(threadId, itemsGzipPath, pinned.resolve);
      void completion.then(
        () => pinned.reject(new Error("Missing transfer snapshot receipt.")),
        pinned.reject,
      );
      return pinned.promise;
    });
    return descriptor.parse(await completion);
  } finally {
    releaseRuntimeFence(token);
    await completion?.catch(() => undefined);
  }
}
