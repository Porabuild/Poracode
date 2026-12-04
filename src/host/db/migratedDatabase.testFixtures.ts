import { constants, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, initDatabase } from "./connection";

const TEMPLATE_FILENAME = "state.sqlite";
const NATIVE_BINDING_ENV = "PORACODE_BETTER_SQLITE3_NATIVE_BINDING";

/** One closed, fully migrated template per file; cases copy and reopen it. */
export interface ClosedDatabaseTemplate {
  /** Copy the closed template to a database filename in a fresh directory. */
  copyInto(directory: string, filename?: string): string;
  /** Remove the template's own directory. */
  cleanup(): void;
}

export function createClosedDatabaseTemplate(nativeBindingEnv?: string): ClosedDatabaseTemplate {
  const directory = mkdtempSync(join(tmpdir(), "poracode-db-template-"));
  const template = join(directory, TEMPLATE_FILENAME);
  const previousBinding = process.env[NATIVE_BINDING_ENV];
  const restoreBinding = () => {
    if (previousBinding === undefined) delete process.env[NATIVE_BINDING_ENV];
    else process.env[NATIVE_BINDING_ENV] = previousBinding;
  };
  if (nativeBindingEnv) process.env[NATIVE_BINDING_ENV] = nativeBindingEnv;

  try {
    try {
      initDatabase(template);
    } finally {
      // closeDatabase() checkpoints the WAL before close; restore the binding
      // even when that close throws.
      try {
        closeDatabase();
      } finally {
        restoreBinding();
      }
    }
  } catch (error) {
    // Never leak a half-built template directory.
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  return {
    copyInto(targetDirectory: string, filename = TEMPLATE_FILENAME): string {
      const target = join(targetDirectory, filename);
      // COPYFILE_EXCL: a reused directory must not overwrite existing state.
      copyFileSync(template, target, constants.COPYFILE_EXCL);
      return target;
    },
    cleanup(): void {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
