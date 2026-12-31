import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, afterAll, expect, it } from "vitest";
import { buildSyntheticServerEntry } from "./serverTestBundle";
import { ensureDeclaredAssetsDir } from "./testDeclaredAssets";
const execute = promisify(execFile);
let directory: string, entry: string, marker: string;
const pendingRuns = new Set<Promise<unknown>>();
beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "poracode-cli-loading-"));
  mkdirSync(join(directory, "lib"));
  mkdirSync(join(directory, "resources", "wsl-helpers"), { recursive: true });
  entry = join(directory, "lib", "server.cjs");
  marker = join(directory, "composition-loaded");
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ name: "poracode", version: "2.0.0-fixture" }),
  );
  writeFileSync(
    join(directory, "probe.cjs"),
    "globalThis.__serverFixture = {create() {throw new Error('Owned composition probe');}, stopDiagnostics() {return Promise.resolve();}};",
  );
  writeFileSync(
    join(directory, "cancel-probe.cjs"),
    `const {writeFileSync} = require('node:fs'); globalThis.__serverFixture = {onImport() {process.emit('SIGINT');}, create() {throw new Error('Cancelled composition must not be constructed');}, stopDiagnostics() {writeFileSync(${JSON.stringify(join(directory, "diagnostics-stopped"))}, 'joined'); return Promise.resolve();}};`,
  );
  await buildSyntheticServerEntry(entry, marker);
});
afterAll(async () => {
  // A test can hit its own timeout while its execFile child is still inside
  // the 15s kill window; settle every tracked child before removing the
  // fixture directory it is executing from.
  await Promise.allSettled([...pendingRuns]);
  rmSync(directory, { recursive: true, force: true });
});
function run(args: string[], preload = "probe.cjs", target?: { marker: string; profile: string }) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORACODE_BASE_DIR: target?.profile ?? join(directory, "profile"),
    PORACODE_WSL_HELPERS_DIR: ensureDeclaredAssetsDir(),
    NODE_PATH: fileURLToPath(new URL("../../node_modules/", import.meta.url)),
  };
  delete env.NODE_OPTIONS;
  delete env.PORACODE_APP_VERSION;
  // The probe env is set or cleared on every child so a per-case override
  // can never leak into a sibling invocation through the parent environment.
  if (target) env.PORACODE_TEST_SERVER_IMPORT_PROBE = target.marker;
  else delete env.PORACODE_TEST_SERVER_IMPORT_PROBE;
  const child = execute(process.execPath, ["--require", join(directory, preload), entry, ...args], {
    env,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024,
  });
  pendingRuns.add(child);
  void child.then(
    () => pendingRuns.delete(child),
    () => pendingRuns.delete(child),
  );
  return child;
}
it("gives every other command to the program of the release", async () => {
  // Node itself stands in for the program: it is an executable everywhere.
  const program = join(
    directory,
    "bin",
    process.platform === "win32" ? "poracode.exe" : "poracode",
  );
  mkdirSync(join(directory, "bin"));
  if (process.platform === "win32") copyFileSync(process.execPath, program);
  else symlinkSync(process.execPath, program);
  try {
    const answered = await run(["-p", "process.env.PORACODE_APP_VERSION"]);
    expect(answered.stdout.trim()).toBe("2.0.0-fixture");
    await expect(run(["-e", "process.exit(7)"])).rejects.toMatchObject({ code: 7 });
  } finally {
    rmSync(join(directory, "bin"), { recursive: true, force: true });
  }
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(join(directory, "profile.host-v1"))).toBe(false);
});
it("says what it answers when the runtime carries no program", async () => {
  await expect(run(["projects", "list"])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("no poracode program"),
  });
  expect(existsSync(marker)).toBe(false);
});
it("redirects composition probes to per-invocation markers", async () => {
  const controlMarker = join(directory, "marker-redirect-control");
  const controlProfile = join(directory, "profile-redirect-control");
  rmSync(marker, { force: true });
  rmSync(marker + ".database", { force: true });
  await expect(
    run(["serve", "--host", "127.0.0.1", "--port", "0", "--no-open"], "probe.cjs", {
      marker: controlMarker,
      profile: controlProfile,
    }),
  ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Owned composition probe") });
  // The env override wins over the bundled fallback: the redirected marker
  // appears while the shared fallback marker stays untouched, so the
  // concurrent cases' marker-absence assertions are not vacuous.
  expect(existsSync(controlMarker)).toBe(true);
  expect(existsSync(marker)).toBe(false);
});
it("loads the same composition when serve actually starts and reports a bounded startup failure", async () => {
  rmSync(marker, { force: true });
  await expect(
    run(["serve", "--host", "127.0.0.1", "--port", "0", "--no-open"]),
  ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Owned composition probe") });
  expect(existsSync(marker)).toBe(true);
});
it("handles shutdown during composition loading before acquiring ownership or constructing the host", async () => {
  rmSync(marker, { force: true });
  const result = await run(
    ["serve", "--host", "127.0.0.1", "--port", "0", "--no-open"],
    "cancel-probe.cjs",
  );
  expect(existsSync(marker)).toBe(true);
  expect(existsSync(join(directory, "diagnostics-stopped"))).toBe(true);
  expect(existsSync(join(directory, "profile.host-v1"))).toBe(false);
  expect(result.stderr).not.toContain("Cancelled composition must not be constructed");
});
