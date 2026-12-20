import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { detectHeadlessServerEntrypoint, findRepoRoot } from "./harness/paths.ts";
import { ProcessCleanup } from "./harness/processCleanup.ts";
import { startRealHost, type RealHostHandle } from "./harness/realHost.ts";
import { ProfileClient, waitForProfileState } from "./helpers/concurrencyProfileClient.ts";
import { acquireDeviceCredential, allocateLoopbackPort } from "./helpers/profileClientFactory.ts";
import { expectOk } from "./helpers/sharedHostWorkload.ts";

/**
 * E.2 observable-effect families against the REAL host (real PTY + real git
 * repo). This is the real-host peer for the device family journeys: the
 * keystroke family's typed bytes must come back as PTY echo through
 * `terminal-output`, and the git family's action (`gitStageAll`, the exact
 * procedure the device journeys drive) must change the repo index — read back
 * through the harness with `git status`, never through a device-side journal.
 *
 * Gated like the other real-host suites: it runs only when the built headless
 * server artifact exists (CI builds it; device-less runs skip).
 */
const realHostEntrypoint = detectHeadlessServerEntrypoint(findRepoRoot());

const STAGED_RELATIVE_PATH = "family-git/family-staged.txt";

it.skipIf(!realHostEntrypoint)(
  "terminal keystroke echoes on a real PTY and the git family stages into the real repo index",
  async () => {
    const repoRoot = findRepoRoot();
    const cleanup = new ProcessCleanup();
    let host: RealHostHandle | undefined;
    let client: ProfileClient | undefined;
    try {
      host = await startRealHost({
        port: await allocateLoopbackPort(),
        cleanup,
        baseDirRoot: join(repoRoot, "tmp", ".tmp", "real-host-observable"),
      });
      const credential = await acquireDeviceCredential(host, "observable-effects");
      client = await ProfileClient.create({
        handle: host,
        label: "observable",
        accessToken: credential.accessToken,
      });
      const snapshot = await client.fetchJson("snapshot", "/api/snapshot");
      expectOk(snapshot.status, "snapshot", snapshot.body);
      const project = (
        snapshot.body as { projects: Array<{ location: { kind: string; path: string } }> }
      ).projects[0]!;
      expect(project.location.kind).toBe(process.platform === "win32" ? "windows" : "posix");
      const projectPath = project.location.path;

      // --- terminal-keystroke family against a REAL PTY ---------------------
      const shellId = "observable-shell";
      const started = await client.fetchJson("terminal-start", "/api/terminal/start", {
        method: "POST",
        body: {
          shellId,
          projectLocation: project.location,
          initialSize: { cols: 80, rows: 24 },
        },
      });
      expectOk(started.status, "terminal/start", started.body);

      const watch = await ProfileClient.create({
        handle: host,
        label: "observable-watch",
        accessToken: credential.accessToken,
      });
      try {
        expect((await watch.watchTerminalReliable(shellId, shellId)).status).toBe("ready");
        if (process.platform === "win32") {
          await waitForProfileState(
            [watch],
            () => />\s*$/u.test(watch.terminalState(shellId)?.assembledText ?? ""),
            20_000,
            "Missing PowerShell prompt",
          );
        }
        const typedLine =
          process.platform === "win32"
            ? "Write-Output 'poracode-qualify'"
            : "echo poracode-qualify";
        const written = await client.fetchJson(
          "terminal-write",
          `/api/threads/${shellId}/terminal/write`,
          { method: "POST", body: { data: `${typedLine}\r` } },
        );
        expectOk(written.status, "terminal/write", written.body);
        await waitForProfileState(
          [watch],
          () =>
            watch
              .terminalState(shellId)
              ?.assembledText.includes(
                process.platform === "win32" ? "poracode-qualify\r\n" : typedLine,
              ) === true,
          20_000,
          "Missing PTY keystroke output",
        );
      } finally {
        await watch.close();
      }
      // --- git family against a REAL repo -----------------------------------
      // Write the file the way the app does (procedures, not harness-side
      // writes), then drive the exact family action the device journeys drive.
      const created = await client.gitProcedure("git-create-file", "createProjectEntry", {
        projectLocation: project.location,
        path: STAGED_RELATIVE_PATH,
        type: "file",
      });
      expectOk(created.status, "createProjectEntry", created.body);
      const readBack = await client.gitProcedure("git-read-file", "readProjectFile", {
        projectLocation: project.location,
        path: STAGED_RELATIVE_PATH,
      });
      expectOk(readBack.status, "readProjectFile", readBack.body);
      const modifiedAtMs = (readBack.body as { modifiedAtMs?: number }).modifiedAtMs;
      expect(typeof modifiedAtMs).toBe("number");
      const writtenFile = await client.gitProcedure("git-write-file", "writeProjectFile", {
        projectLocation: project.location,
        path: STAGED_RELATIVE_PATH,
        content: "staged by the real-host git family journey\n",
        baseModifiedAtMs: modifiedAtMs,
      });
      expectOk(writtenFile.status, "writeProjectFile", writtenFile.body);
      const staged = await client.gitProcedure("git-stage-all", "gitStageAll", {
        projectLocation: project.location,
      });
      expectOk(staged.status, "gitStageAll", staged.body);

      // Observable effect, read through the harness from the REAL repo: the
      // family action must have changed the repo index.
      const porcelain = execFileSync("git", ["status", "--porcelain"], {
        cwd: projectPath,
        encoding: "utf8",
      });
      expect(
        porcelain.split("\n").some((line) => line.startsWith(`A  ${STAGED_RELATIVE_PATH}`)),
        `git status must show the staged file, got: ${porcelain}`,
      ).toBe(true);
      const status = await client.gitProcedure("git-status", "getGitStatus", {
        projectLocation: project.location,
      });
      expectOk(status.status, "getGitStatus after stage", status.body);
      const stagedPaths = (status.body as { staged?: Array<{ path?: string }> }).staged ?? [];
      expect(stagedPaths.some((entry) => entry.path === STAGED_RELATIVE_PATH)).toBe(true);
    } finally {
      await client?.close();
      await cleanup.shutdown();
    }
  },
  120_000,
);
