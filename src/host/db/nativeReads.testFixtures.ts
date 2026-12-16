import { afterEach, beforeEach, vi } from "vitest";
import * as reads from "./asyncReads";
import { AsyncDatabaseWrites, getAsyncDatabaseWrites } from "./asyncWrites";
import { getSqlite, registerBeforeDatabaseClose } from "./connection";
import { executeDatabaseRead } from "./databaseReadOperations.testFixtures";
import type {
  DatabaseReadArguments,
  DatabaseReadOperation,
  DatabaseReadResult,
} from "./databaseReadOperations";
import { resolveHostDbWriterBinary } from "./rustWriter";

/**
 * Isolated DB fixtures exercise the synchronous write queue and can reopen a
 * profile mid-test. Give their reads a real Rust process without switching
 * their writes to async or connecting a second process to a managed owner.
 */
let reader: AsyncDatabaseWrites | undefined;
const closing: Promise<void>[] = [];
function releaseReader() {
  if (reader) {
    const current = reader;
    closing.push(Promise.resolve().then(() => current.close()));
  }
  reader = undefined;
}
registerBeforeDatabaseClose(releaseReader);

const managedRead = reads.readDatabaseAsync;

async function readFixture<K extends DatabaseReadOperation>(
  operation: K,
  args: DatabaseReadArguments<K>,
): Promise<DatabaseReadResult<K>> {
  if (getAsyncDatabaseWrites()) return managedRead(operation, args);
  const db = getSqlite();
  const owner = (reader ??= new AsyncDatabaseWrites(db.name, resolveHostDbWriterBinary()));
  await owner.waitUntilReady();
  if (reader !== owner) throw new Error("Read fixture changed during startup.");
  return reads.readThroughRustWriter(owner, operation, args);
}

beforeEach(() => {
  const spy = vi.spyOn(reads, "readDatabaseAsync").mockImplementation(readFixture);
  return () => spy.mockRestore();
});
afterEach(async () => {
  releaseReader();
  await Promise.all(closing.splice(0));
});

// Run the same assertions against Rust and the instrumented SQL oracle.
// Only the latter executes on the connection whose statements we capture.
export async function checkNativeAndSqlProjection(run: () => Promise<void>) {
  await run();
  await vi
    .mocked(reads.readDatabaseAsync)
    .withImplementation(async (operation, args) => executeDatabaseRead(operation, args), run);
}
