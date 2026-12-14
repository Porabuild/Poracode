import { bindNativeStorage } from "@/host/db/nativeStorage";
import { readThreadWithFence } from "@/host/db/runtimeItems";
import { z } from "zod";

const resultSchema = z.strictObject({
  summary: z.string().max(2_000).nullable(),
  changedFiles: z.array(z.string()).max(100),
});

/** Binds schedule result reads to the active managed profile generation. */
export function nativeScheduleRunResultItems() {
  const { request } = bindNativeStorage();
  return async (threadId: string, cursor: number) => {
    if (!Number.isSafeInteger(cursor) || cursor < -1)
      throw new Error("Invalid scheduled run runtime cursor.");
    const result = resultSchema.parse(
      await readThreadWithFence(threadId, () =>
        request("read_schedule_run_result_items", { threadId, cursor }),
      ),
    );
    if (new Set(result.changedFiles).size !== result.changedFiles.length)
      throw new Error("Native schedule run result contains duplicate changed files.");
    return result;
  };
}
