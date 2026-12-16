import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll } from "vitest";
import { getNativeHookBinaryFilename, nativeHookTargetId } from "./installerBase";

/** Unit tests inspect generated commands without running a provider or requiring a Cargo build. */
export function stageTestHookBinary() {
  const previous = process.env.PORACODE_WSL_HELPERS_DIR;
  let root: string;
  beforeAll(() => {
    const target = nativeHookTargetId();
    if (!target) throw new Error("Unsupported native hook test target");
    root = mkdtempSync(join(tmpdir(), "poracode-test-hook-"));
    const dir = join(root, "hook", target);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, getNativeHookBinaryFilename()), "fixture");
    process.env.PORACODE_WSL_HELPERS_DIR = root;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.PORACODE_WSL_HELPERS_DIR;
    else process.env.PORACODE_WSL_HELPERS_DIR = previous;
    if (root) rmSync(root, { recursive: true, force: true });
  });
}
