import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { stageAgentPlugins } from "../../scripts/prepare-agent-plugins.mjs";

const roots: string[] = [];

// A FIFO regression must not block the Vitest worker. Each real entry point
// runs in an owned child; the peer is only a cleanup backstop for a broken reader.
describe.skipIf(process.platform === "win32")("runtime file admission", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it.each(["source-plugin", "source-node", "stage-source", "stage-destination"])(
    "refuses a %s FIFO without a peer",
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), "poracode-file-admission-"));
      roots.push(root);
      const spec = await fixture(root, kind);
      const fifo = spec.fifo;
      let child: ChildProcess | undefined;
      let completion: Promise<unknown> | undefined;
      let backstop: ReturnType<typeof setTimeout> | undefined;
      let intervention = false;
      let stderr = "";
      try {
        child = fork(
          resolve(import.meta.dirname, "testFixtures/runtimeFileAdmissionChild.mjs"),
          [],
          {
            execArgv: [],
            env: {
              ...process.env,
              NODE_OPTIONS: "",
            },
            stdio: ["ignore", "ignore", "pipe", "ipc"],
          },
        );
        child.stderr?.on("data", (data: Buffer) => {
          stderr = (stderr + data.toString()).slice(-2_000);
        });
        completion = once(child, "close");
        const exitedEarly = completion.then(() => {
          throw new Error(`File admission child exited: ${stderr}`);
        });
        void exitedEarly.catch(() => undefined);
        const readyPromise = Promise.race([once(child, "message"), exitedEarly]);
        child.send(spec);
        const [ready] = (await readyPromise) as [{ kind: string; error?: string }];
        expect(ready).toMatchObject({ kind: "ready" });
        await rm(fifo, { force: true });
        execFileSync("mkfifo", [fifo]);
        const response = Promise.race([once(child, "message"), exitedEarly]);
        backstop = setTimeout(() => {
          intervention = true;
          const peer = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
          try {
            writeSync(peer, "export {};");
          } finally {
            closeSync(peer);
          }
        }, 500);
        child.send("run");
        const [result] = (await response) as [{ kind: string; completed: boolean; error?: string }];
        clearTimeout(backstop);
        await completion;
        expect(intervention).toBe(false);
        expect(child.connected).toBe(false);
        const regularFileError = expect.stringMatching(/regular file/);
        expect(result).toMatchObject({
          kind: "result",
          completed: false,
          error: regularFileError,
        });
      } finally {
        clearTimeout(backstop);
        if (
          child &&
          typeof child.pid === "number" &&
          child.pid > 0 &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          child.kill("SIGTERM");
          await Promise.race([completion, delay(2_000)]);
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await completion;
          }
        }
      }
    },
  );
});

async function fixture(root: string, kind: string) {
  const sourceAgentsDir = join(root, "src/supervisor/agents");
  const destinationBase = join(root, "stage");
  for (const path of [
    "src/backend",
    "src/build",
    "src/host",
    "src/main",
    "src/server",
    "src/shared",
    "src/supervisor",
    "packages/agents-usage/src",
    "packages/poracode-cli/lib",
    "resources/plugins",
    "native/pty-job-owner",
    "native/execd/src",
    "native/crates/poracode-framing/src",
    "native/crates/poracode-terminal/src",
    "native/crates/poracode-winres/src",
    "src/shared/contracts",
    "scripts",
    "scripts/lib",
  ])
    await mkdir(join(root, path), { recursive: true });
  for (const path of [
    "tsdown.config.ts",
    "tsconfig.json",
    "package.json",
    "bun.lock",
    "bunfig.toml",
    "scripts/prepare-agent-plugins.mjs",
    "scripts/prepare-pty-job-owner.mjs",
    "scripts/prepare-execd.mjs",
    "scripts/lib/native-helper-prepare.mjs",
    "src/build/nativeLauncherIdentity.ts",
    "native/Cargo.toml",
    "native/Cargo.lock",
    "native/rust-toolchain.toml",
    "native/pty-job-owner/Cargo.toml",
    "native/pty-job-owner/main.rs",
    "native/execd/Cargo.toml",
    "native/execd/src/main.rs",
    "native/crates/poracode-framing/src/lib.rs",
    "native/crates/poracode-terminal/src/lib.rs",
    "native/crates/poracode-winres/src/lib.rs",
    "src/shared/contracts/execd.ts",
    "src/shared/contracts/execdArtifact.ts",
    "src/shared/execdArtifact.ts",
    "src/shared/readBoundedRuntimeFile.ts",
    "src/shared/runtimeResourceInventory.ts",
    "src/shared/windowsGuiExecutable.ts",
    "scripts/server-native-overlay.mjs",
    "scripts/server-release-install.mjs",
    "scripts/server-host-tools.mjs",
    "packages/poracode-cli/lib/completion.mjs",
    "packages/poracode-cli/lib/desktopBundle.mjs",
    "packages/poracode-cli/lib/installPaths.mjs",
    "packages/poracode-cli/lib/artifact.mjs",
    "packages/poracode-cli/lib/errors.mjs",
  ])
    await writeFile(join(root, path), "{}");
  await mkdir(join(sourceAgentsDir, "fixture/plugin"), { recursive: true });
  await writeFile(join(sourceAgentsDir, "fixture/plugin/plugin.json"), "{}");
  await writeFile(join(sourceAgentsDir, "fixture/plugin/hook-spec.json"), "{}");
  if (kind.startsWith("source"))
    return {
      kind,
      root,
      module: resolve(import.meta.dirname, "runtimeSourceDeclaration.ts"),
      fifo:
        kind === "source-plugin"
          ? join(sourceAgentsDir, "fixture/plugin/plugin.json")
          : join(root, "src/supervisor/runtime.ts"),
    };
  stageAgentPlugins({ sourceAgentsDir, destinationBase });
  return {
    kind,
    module: resolve(import.meta.dirname, "../../scripts/prepare-agent-plugins.mjs"),
    fifo:
      kind === "stage-source"
        ? join(sourceAgentsDir, "fixture/plugin/hook-spec.json")
        : join(destinationBase, "fixture/hook-spec.json"),
    options: { sourceAgentsDir, destinationBase },
  };
}
