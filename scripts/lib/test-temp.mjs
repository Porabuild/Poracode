import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMP_KEYS = new Set(["TEMP", "TMP"]);

/**
 * Runs `run(env)` with a private temporary folder on Windows, then deletes it.
 *
 * Windows cannot delete a folder while a file in it is open, so a test whose
 * background threads outlive it by a moment leaves its folder behind. Other
 * systems delete open files and keep their own temporary folder.
 *
 * `PORACODE_TEST_TEMP_DIR` picks the parent folder, for example on a Dev Drive.
 * Keep it outside any Git checkout: some tests need a folder without one.
 */
export async function withTestTemp(env, run, { platform = process.platform } = {}) {
  if (platform !== "win32") return run(env);
  const parent = env.PORACODE_TEST_TEMP_DIR?.trim() || tmpdir();
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "poracode-test-"));
  // Windows variable names ignore case, so a differently spelled copy could win.
  const rest = Object.entries(env).filter(([key]) => !TEMP_KEYS.has(key.toUpperCase()));
  try {
    return await run({ ...Object.fromEntries(rest), TEMP: dir, TMP: dir });
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn(`[test-temp] could not delete ${dir}: ${error.message}`);
    }
  }
}
