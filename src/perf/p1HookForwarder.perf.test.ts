import {
  FORWARD_RUNTIME_FILE,
  renderNativeHookPowerShellWrapper,
  renderNativeHookWrapper,
} from "@/perf/legacyHookFixture";
/**
 * P1 — hook forwarder end to end (PostToolUse, 2 KiB stdin, local 204 sink).
 *
 * Real assets: `forward.mjs` + `plugin.json` for the Claude reference implementation,
 * the shared hook runtime, and `renderNativeHookWrapper` from the benchmark fixture.
 * Each invocation is spawn-to-exit time including the POST.
 *
 * Baseline (RESULTS.md): node forward.mjs 64.9 ms, sh wrapper -> node 76.3 ms.
 * Regression budget: 3x. Post-fix target (Phase 3/4): a Rust `poracode-hook`
 * helper around the 3.8 ms `poracode-mcp-relay --hello` floor.
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { report, sized, stats } from "./benchUtil";

const PLUGIN_ASSET_FILES = ["plugin.json", "hook-spec.json"] as const;

function getNativeHookBinaryFilename(): string {
  return process.platform === "win32" ? "poracode-hook.exe" : "poracode-hook";
}

const CLAUDE_PLUGIN_SRC = join(import.meta.dirname, "../supervisor/agents/claude/plugin");
const RUNTIME_SRC = join(import.meta.dirname, "fixtures/legacy-hook", FORWARD_RUNTIME_FILE);
const REPO_ROOT = join(import.meta.dirname, "../..");
const SECRET = "perf-secret";
const workRoot = mkdtempSync(join(tmpdir(), "poracode-p1-hook-"));

function hookTargetId(): string | undefined {
  if (process.platform === "darwin") return "darwin-universal";
  if (process.platform === "win32")
    return process.arch === "x64" || process.arch === "arm64" ? `win32-${process.arch}` : undefined;
  if (process.platform === "linux")
    return process.arch === "x64" || process.arch === "arm64" ? `linux-${process.arch}` : undefined;
  return undefined;
}

/** Staged helper first, then the local Cargo profiles the prepare script uses. */
function resolveHookBinary(): string | undefined {
  if (process.env.PORACODE_HOOK_BINARY) {
    return existsSync(process.env.PORACODE_HOOK_BINARY)
      ? process.env.PORACODE_HOOK_BINARY
      : undefined;
  }
  const filename = getNativeHookBinaryFilename();
  const targetId = hookTargetId();
  const candidates = [
    ...(targetId ? [join(REPO_ROOT, "resources", "wsl-helpers", "hook", targetId, filename)] : []),
    join(REPO_ROOT, "native", "target", "debug", filename),
    join(REPO_ROOT, "native", "target", "release", filename),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

const hookBinary = resolveHookBinary();

function stagePlugin(name: string, wrapperBody: string): string {
  const dir = join(workRoot, name);
  mkdirSync(dir, { recursive: true });
  for (const file of PLUGIN_ASSET_FILES)
    copyFileSync(join(CLAUDE_PLUGIN_SRC, file), join(dir, file));
  copyFileSync(
    join(import.meta.dirname, "fixtures/legacy-hook/forward.mjs"),
    join(dir, "forward.mjs"),
  );
  copyFileSync(RUNTIME_SRC, join(dir, FORWARD_RUNTIME_FILE));
  const wrapper = join(
    dir,
    process.platform === "win32" ? "poracode-hook.cmd" : "poracode-hook.sh",
  );
  writeFileSync(wrapper, wrapperBody, "utf8");
  chmodSync(wrapper, 0o755);
  if (process.platform === "win32") {
    writeFileSync(
      join(dir, "poracode-hook.ps1"),
      renderNativeHookPowerShellWrapper({
        electronPath: process.execPath,
        nodePath: process.execPath,
      }),
      "utf8",
    );
  }
  if (hookBinary) {
    const target = join(dir, getNativeHookBinaryFilename());
    copyFileSync(hookBinary, target);
    chmodSync(target, 0o755);
  }
  return dir;
}

function payload2k(index: number): string {
  const base = {
    session_id: "11111111-2222-3333-4444-555555555555",
    transcript_path: "/tmp/perf/transcript.jsonl",
    cwd: "/tmp/perf",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: `ls -la src/${index}`, description: "List files" },
    tool_response: { stdout: "", stderr: "", interrupted: false, isImage: false },
  };
  const filler = 2048 - JSON.stringify(base).length;
  base.tool_response.stdout = "-rw-r--r--  1 user  staff  1234 Dec 10 12:00 file.ts\n"
    .repeat(Math.ceil(filler / 54))
    .slice(0, Math.max(0, filler));
  return JSON.stringify(base);
}

function cleanEnv(url: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("PORACODE_") || key === "ELECTRON_RUN_AS_NODE" || key === "NODE_OPTIONS")
      continue;
    if (key.startsWith("VITEST") || key === "TEST" || key === "NODE_ENV") continue;
    env[key] = value;
  }
  return {
    ...env,
    PORACODE_HOOK_URL: url,
    PORACODE_HOOK_SECRET: SECRET,
    PORACODE_THREAD_ID: "perf-thread",
    PORACODE_AGENT_KIND: "claude",
  };
}

function runOnce(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin: string,
  cwd: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${command} exited ${code}`));
      else resolve(performance.now() - start);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

describe("P1 hook forwarder", () => {
  it("keeps forward.mjs and poracode-hook spawn modes inside the budget", async () => {
    if (!hookBinary) {
      throw new Error(
        "poracode-hook binary is not staged; run `node scripts/prepare-hook.mjs --host-only --dev --force` before the P1 perf lane",
      );
    }
    const received: { auth: string | undefined; intent: unknown }[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          received.push({ auth: req.headers.authorization, intent: body.intent });
        } catch {
          received.push({ auth: req.headers.authorization, intent: null });
        }
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;

    const nodeDir = stagePlugin(
      "node",
      renderNativeHookWrapper({ electronPath: process.execPath, nodePath: process.execPath }),
    );
    const iterations = sized(5, 30);
    const env = cleanEnv(url);
    const modes = [
      {
        name: "node_forward_mjs",
        command: process.execPath,
        args: [join(nodeDir, "forward.mjs"), "PostToolUse"],
        budgetMs: 600,
      },
      {
        name: process.platform === "win32" ? "cmd_wrapper_node" : "sh_wrapper_node",
        command:
          process.platform === "win32"
            ? (process.env.ComSpec ?? "cmd.exe")
            : join(nodeDir, "poracode-hook.sh"),
        args:
          process.platform === "win32"
            ? ["/d", "/c", ".\\poracode-hook.cmd", "PostToolUse"]
            : ["PostToolUse"],
        budgetMs: 600,
      },
      {
        name: "rust_poracode_hook",
        command: join(nodeDir, getNativeHookBinaryFilename()),
        args: ["PostToolUse"],
        budgetMs: 15,
      },
    ];

    const output: Record<string, unknown> = {};
    try {
      for (const mode of modes) {
        await runOnce(mode.command, mode.args, env, payload2k(-1), nodeDir); // warm-up
        const receivedBefore = received.length;
        const samples: number[] = [];
        for (let index = 0; index < iterations; index += 1) {
          samples.push(await runOnce(mode.command, mode.args, env, payload2k(index), nodeDir));
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        const measured = stats(samples);
        const delivered = received.slice(receivedBefore);
        output[mode.name] = {
          msPerInvocation: measured,
          iterations,
          sinkReceived: delivered.length,
        };
        expect(delivered.length).toBe(iterations);
        expect(delivered.every((entry) => entry.auth === `Bearer ${SECRET}`)).toBe(true);
        expect(delivered.every((entry) => entry.intent === "session.turn_started")).toBe(true);
        // Node baseline 64.9/76.3 ms; the native target is under 15 ms median.
        expect(measured.median).toBeLessThan(mode.budgetMs);
      }
      report("p1-hook-forwarder", { iterations, modes: output });
    } finally {
      server.close();
    }
  });
});
