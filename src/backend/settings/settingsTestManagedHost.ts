// Test-only managed-host adapter. Production settings access always goes
// through hostd; isolated SettingsAuthority tests install this adapter so they
// can exercise real file CAS/durability and fault injection without SQLite.
import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

let managedRoot: string | undefined;
let platformOverride: NodeJS.Platform = process.platform;
let operationHooks: {
  beforeRead?: () => void | Promise<void>;
  beforeReplace?: () => void | Promise<void>;
  onReplaceCheckpoint?: () => void | Promise<void>;
} = {};
let wrapExistingWriter = true;

export function configureSettingsTestManagedHost(
  root: string,
  options: {
    platform?: NodeJS.Platform;
    beforeRead?: () => void | Promise<void>;
    beforeReplace?: () => void | Promise<void>;
    onReplaceCheckpoint?: () => void | Promise<void>;
    wrapExistingWriter?: boolean;
  } = {},
): void {
  managedRoot = root;
  platformOverride = options.platform ?? process.platform;
  operationHooks = options;
  wrapExistingWriter = options.wrapExistingWriter ?? true;
}

async function readSettings(root: string): Promise<string | null> {
  try {
    return await readFile(join(root, "settings.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function replaceSettings(
  root: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const contents = params.contents;
  const expectedContents = params.expectedContents;
  if (typeof contents !== "string") throw new Error("managed settings contents are required");
  if (expectedContents !== null && typeof expectedContents !== "string")
    throw new Error("managed settings baseline is required");
  if ((await readSettings(root)) !== expectedContents)
    return { ok: false, reason: "baseline_mismatch" };

  const target = join(root, "settings.json");
  const temporary = `${target}.${randomUUID()}.tmp`;
  let committed = false;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await operationHooks.onReplaceCheckpoint?.();
      await file.writeFile(contents, "utf8");
      await operationHooks.onReplaceCheckpoint?.();
      await file.sync();
      await operationHooks.onReplaceCheckpoint?.();
    } finally {
      await file.close();
    }
    for (let attempt = 0; ; attempt += 1) {
      await operationHooks.onReplaceCheckpoint?.();
      if ((await readSettings(root)) !== expectedContents)
        return { ok: false, reason: "baseline_mismatch" };
      try {
        await rename(temporary, target);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    committed = true;
    try {
      if (platformOverride !== "win32") {
        const directory = await open(dirname(target), "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
      return { ok: true };
    } catch (error) {
      return { ok: true, directorySyncError: String(error) };
    }
  } finally {
    if (!committed) await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function dispatchSettingsTestHost(
  root: string,
  op: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (op === "host.settings.read") {
    await operationHooks.beforeRead?.();
    return { contents: await readSettings(root) };
  }
  if (op === "host.settings.replace") {
    await operationHooks.beforeReplace?.();
    return await replaceSettings(root, params);
  }
  throw new Error(`Unknown settings test host operation: ${op}`);
}

type TestWriter = {
  readonly required: boolean;
  readonly isReady: boolean;
  readonly managedRoot: string | undefined;
  executeOp<T>(
    op: string,
    params: Record<string, unknown>,
    onLostReply?: (cause: unknown) => Error,
  ): Promise<T>;
};

let activeOwner: TestWriter | undefined;

export function getSettingsTestAsyncDatabaseWrites<T extends TestWriter>(
  currentOwner: T | null,
): T | TestWriter | null {
  if (!managedRoot) return currentOwner;
  if (currentOwner?.required && currentOwner.managedRoot === managedRoot) {
    activeOwner = currentOwner;
    return currentOwner;
  }
  // Preserve a real unmanaged test writer for database operations. Settings
  // authority fixtures use the fake managed owner only when there is no owner;
  // this avoids making unrelated project/runtime reads falsely require native
  // activity custody.
  if (currentOwner && !wrapExistingWriter) return currentOwner;
  if (currentOwner) {
    const delegated = new Proxy(currentOwner, {
      get(writer, property) {
        if (property === "required") return true;
        if (property === "managedRoot") return managedRoot;
        if (property === "executeOp")
          return async <Result>(
            op: string,
            params: Record<string, unknown>,
            onLostReply?: (cause: unknown) => Error,
          ) => {
            if (op === "host.settings.read" || op === "host.settings.replace")
              return (await dispatchSettingsTestHost(managedRoot!, op, params)) as Result;
            return await currentOwner.executeOp<Result>(op, params, onLostReply);
          };
        const value = Reflect.get(writer, property, writer);
        return typeof value === "function" ? value.bind(writer) : value;
      },
    });
    activeOwner = delegated;
    return delegated as T | TestWriter;
  }
  activeOwner = fixtureOwner;
  return fixtureOwner;
}

/** Exports used only when esbuild aliases the production modules in the
 * subprocess crash fixture. */
export function getAsyncDatabaseWrites(): TestWriter | null {
  return getSettingsTestAsyncDatabaseWrites(null);
}

export function bindSettingsTestManagedHost(root: string) {
  if (root !== managedRoot)
    throw new Error("Settings test host does not own the requested profile.");
  const boundOwner =
    activeOwner?.required && activeOwner.managedRoot === root ? activeOwner : fixtureOwner;
  const assertActive = () => {
    if (managedRoot !== root || !boundOwner.isReady)
      throw new Error("Settings test host generation is no longer active.");
  };
  const invoke = async <T>(op: `host.${string}`, params: Record<string, unknown>): Promise<T> => {
    assertActive();
    const result = await boundOwner.executeOp<T>(op, params);
    assertActive();
    return result;
  };
  return Object.assign(invoke, { assertActive });
}

export const bindManagedHost = bindSettingsTestManagedHost;

const fixtureOwner: TestWriter = {
  required: true,
  isReady: true,
  get managedRoot() {
    return managedRoot;
  },
  executeOp: async <T>(op: string, params: Record<string, unknown>): Promise<T> => {
    if (!managedRoot) throw new Error("Settings test host is not configured.");
    return (await dispatchSettingsTestHost(managedRoot, op, params)) as T;
  },
};
