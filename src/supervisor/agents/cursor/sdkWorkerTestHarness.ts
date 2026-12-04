import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll } from "vitest";
import { CursorSdkWorkerClient } from "./sdkWorkerClient";

const tempDirectories: string[] = [];
const children: ChildProcess[] = [];
// The esbuild bundle is immutable within one test-file run: build once, then
// replay the bytes into each invocation's fresh workerPath. beforeAll drops the
// cache at the start of every run so a watch-mode rerun or a non-isolated pool
// reusing this module can never serve a bundle built from older sources.
let cachedWorkerBundle: Buffer | undefined;

beforeAll(() => {
  cachedWorkerBundle = undefined;
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

export interface CursorSdkWorkerHarnessOptions {
  /**
   * Directory under the SDK root that holds the entry, mimicking a bundled
   * `dist/` layout whose installation manifest lives in the ancestor.
   */
  entrySubdirectory?: string;
  /** Spawn the client without a configured package root. Defaults to false. */
  omitPackageRoot?: boolean;
  workerEnv?: NodeJS.ProcessEnv;
}

export async function createCursorSdkWorkerHarness(
  sdkSource: string,
  options?: CursorSdkWorkerHarnessOptions,
): Promise<{
  directory: string;
  sdkRoot: string;
  entryPath: string;
  client: CursorSdkWorkerClient;
  child: ChildProcess;
}> {
  const directory = mkdtempSync(join(tmpdir(), "poracode-cursor-sdk-worker-"));
  tempDirectories.push(directory);
  const sdkRoot = join(directory, "fake-sdk");
  const entryDirectory = options?.entrySubdirectory
    ? join(sdkRoot, options.entrySubdirectory)
    : sdkRoot;
  mkdirSync(entryDirectory, { recursive: true });
  const entryPath = join(entryDirectory, "index.mjs");
  writeFileSync(entryPath, sdkSource, "utf8");

  const configuredWorkerPath = process.env.PORACODE_CURSOR_SDK_WORKER_TEST_PATH;
  const workerPath = configuredWorkerPath ?? join(directory, "cursor-sdk-worker.mjs");
  if (!configuredWorkerPath) {
    if (cachedWorkerBundle) {
      writeFileSync(workerPath, cachedWorkerBundle);
    } else {
      const workerSource = resolve(dirname(fileURLToPath(import.meta.url)), "sdkWorker.ts");
      const esbuildArgs = [
        "run",
        "esbuild",
        workerSource,
        "--bundle",
        "--platform=node",
        "--format=esm",
        "--target=node24",
        `--outfile=${workerPath}`,
      ];
      execFileSync("bun", esbuildArgs, { stdio: "pipe" });
      cachedWorkerBundle = readFileSync(workerPath);
    }
  }
  const child = spawn(process.execPath, [workerPath], {
    cwd: resolve(dirname(fileURLToPath(import.meta.url)), "../../../.."),
    env: { ...process.env, CURSOR_API_KEY: "inherited-test-key", ...options?.workerEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const client = new CursorSdkWorkerClient(
    child,
    {
      entryPath,
      ...(options?.omitPackageRoot ? {} : { packageRoot: sdkRoot }),
    },
    directory,
    5_000,
  );
  await client.waitUntilReady(5_000);
  return { directory, sdkRoot, entryPath, client, child };
}
