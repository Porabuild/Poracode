import type { ThreadContextUsage } from "@/shared/contracts";
import type { PersistedCompletedTurn, PersistedRuntimeItem } from "./runtimeItems";
import type { RuntimeAtomicBatchWriter, RuntimeWriteFlush } from "./runtimeWriteQueue";
import {
  getProfileConnection,
  isManagedProfileConnection,
  type ProfileConnection,
} from "./profileConnection";
import { getAsyncDatabaseWrites } from "./asyncWrites";

/** Per-connection injection for fault and reference tests. The shipped host
 * never imports the reference implementation. Managed connections always
 * refuse synchronous commits, including during drains and owner loss. */
interface TestWriter {
  write: RuntimeWriteFlush;
  batch: RuntimeAtomicBatchWriter;
  replaceItems(threadId: string, items: PersistedRuntimeItem[]): Promise<void>;
  clear(threadId: string): Promise<void>;
  replaceSnapshot(
    threadId: string,
    items: PersistedRuntimeItem[],
    turns: PersistedCompletedTurn[],
    usage: ThreadContextUsage | null | undefined,
  ): Promise<void>;
}
const bindings = new WeakMap<ProfileConnection, TestWriter | null>();
export function bindNativeRuntimeWriter(sqlite: ProfileConnection) {
  bindings.set(sqlite, null);
}
export function bindRuntimeWriterForTests(sqlite: ProfileConnection, writer: TestWriter) {
  if (isManagedProfileConnection(sqlite))
    throw new Error("A managed profile cannot install a synchronous runtime test writer.");
  if (!bindings.has(sqlite)) bindings.set(sqlite, writer);
}
export function standaloneRuntimeFixture() {
  const profile = getProfileConnection();
  if (isManagedProfileConnection(profile))
    throw new Error("Managed runtime writes require the native host.");
  const writer = bindings.get(profile);
  if (!writer || getAsyncDatabaseWrites()?.required)
    throw new Error("Runtime writes require the native host.");
  return writer;
}
