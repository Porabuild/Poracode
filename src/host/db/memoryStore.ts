import { memoryThreadModeSchema } from "@/shared/memory";
import { bindNativeStorage } from "./nativeStorage";

export async function readMemoryThreadMode(threadId: string) {
  return memoryThreadModeSchema.parse(
    await bindNativeStorage().request("read_memory_thread_mode", { threadId }),
  );
}
