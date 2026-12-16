import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach } from "vitest";
import { closeDatabase, initDatabase } from "./connection";
import { createClosedDatabaseTemplate } from "./migratedDatabase.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import { dbUpsertThread } from "./threadWrites.testFixtures";
import { nativeBindingEnv, testThread } from "./runtimeItems.testFixtures";

export function installWorkspaceGrantFixture(): void {
  let template: ReturnType<typeof createClosedDatabaseTemplate>;
  let directory: string | undefined;
  let previousBinding: string | undefined;
  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });
  beforeEach(() => {
    previousBinding = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    directory = undefined;
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join(tmpdir(), "poracode-workspace-grants-"));
    initDatabase(template.copyInto(directory));
    dbUpsertProject(
      {
        id: "project-1",
        name: "Project",
        location: { kind: "posix", path: "/primary" },
        createdAt: "2026-01-01",
      },
      0,
    );
    dbUpsertThread(testThread(), 0);
    dbUpsertThread({ ...testThread(), id: "thread-2" }, 1);
  });
  afterEach(() => {
    try {
      closeDatabase();
    } finally {
      try {
        if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
      } finally {
        if (previousBinding === undefined)
          delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
        else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = previousBinding;
      }
    }
  });
}
