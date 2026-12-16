import { isMainThread } from "node:worker_threads";
import { startDatabaseReadProcess } from "./databaseReadProcess.testFixtures";

if (isMainThread) {
  startDatabaseReadProcess(process.argv[1]!);
} else {
  void import("./databaseReadWorkerThread.testFixtures").then(
    ({ startDatabaseReadWorkerThreadFixture }) => startDatabaseReadWorkerThreadFixture(),
  );
}
