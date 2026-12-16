import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { stripAnsiPreservingLayout } from "@/shared/ansi";
import type { ProjectLocation } from "@/shared/contracts";
import { assertAgentLaunchAllowed } from "@/supervisor/agentLaunchGuard";
import { startOneShotTransport } from "@/shared/native/providerTransportClient";
import { stopProviderTransport } from "@/shared/native/stopProviderTransport";
import {
  buildAgentCommand,
  prepareAgentLocationEnvironment,
  type CommandSpec,
} from "./agents/base";
import { markOneShotOutput, stripOneShotBanner } from "./oneShotOutputMarker";
import { processEnvRecord } from "./processEnv";
import { spawnExecdPty } from "./pty/execdPtySpawn";

export interface OneShotSpecOptions {
  /**
   * Run the one-shot in a throwaway scratch cwd instead of the project cwd.
   * Some CLIs (e.g. `agy`) key their "last conversation per workspace" cache
   * on the working directory, so a one-shot launched in the project cwd would
   * overwrite that entry and get mistaken for the real interactive session by
   * `discoverSessionRef`. One-shots embed all input in the prompt, so the cwd
   * is irrelevant to the result.
   */
  isolateCwd?: boolean | undefined;
  env?: Record<string, string> | undefined;
  /**
   * Fence the command's output with a sentinel so login-shell banners (WSL
   * MOTD, rc-file notices) can be stripped before the output is parsed. Only
   * for one-shots whose stdout is parsed as a whole; leave it off for callers
   * that stream stdout to the user. See {@link markOneShotOutput}.
   */
  markOutput?: boolean | undefined;
}

/**
 * Swap a location's working directory for a platform-appropriate scratch dir,
 * keeping every other field (distro, kind) intact. WSL must stay a Linux path
 * inside the distro; native uses the OS temp dir.
 */
export function isolatedCwdLocation(location: ProjectLocation): ProjectLocation {
  if (location.kind === "wsl") {
    return { ...location, linuxPath: "/tmp" };
  }
  return { ...location, path: tmpdir() };
}

export async function buildOneShotSpec(
  location: ProjectLocation,
  command: string,
  args: string[],
  options?: OneShotSpecOptions,
): Promise<CommandSpec> {
  const effectiveLocation = options?.isolateCwd ? isolatedCwdLocation(location) : location;
  await prepareAgentLocationEnvironment(effectiveLocation);
  const spec = buildAgentCommand(effectiveLocation, command, args, undefined, options?.env);
  return options?.markOutput ? markOneShotOutput(spec) : spec;
}

/**
 * Resolve the spawn spec and spawn implementation for a `buildOneShotCommand`
 * result in one place, so every one-shot caller honors the two command flags
 * identically: `isolateCwd` neutralizes the working directory (see
 * `OneShotSpecOptions`) and `pty` selects the terminal-backed spawner for CLIs
 * that only emit their answer when attached to a tty (e.g. `agy -p`). Output
 * is always sentinel-fenced (`markOutput: true`) so login-shell banners are
 * stripped before the spawner resolves — see `markOneShotOutput`.
 */
export async function prepareOneShot(
  location: ProjectLocation,
  cmd: {
    command: string;
    args: string[];
    isolateCwd?: boolean;
    pty?: boolean;
    env?: Record<string, string>;
  },
): Promise<{ spec: CommandSpec; spawn: typeof spawnAgent }> {
  const spec = await buildOneShotSpec(location, cmd.command, cmd.args, {
    isolateCwd: cmd.isolateCwd,
    markOutput: true,
    ...(cmd.env ? { env: cmd.env } : {}),
  });
  return { spec, spawn: cmd.pty ? spawnAgentPty : spawnAgent };
}

export function spawnAgent(
  spec: CommandSpec,
  input: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }

    // Mock-QA enforcement: one-shot prompt runs execute a real provider CLI
    // with real credentials, so mock sessions refuse them like thread launches
    // (a throw here rejects the promise).
    assertAgentLaunchAllowed("one-shot");
    const env = processEnvRecord();
    for (const [key, value] of Object.entries(spec.env ?? {})) {
      if (typeof value === "string") env[key] = value;
      else delete env[key];
    }
    const { child, ready } = startOneShotTransport({
      command: spec.command,
      args: spec.args,
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      env,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let launchError: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopPromise: Promise<void> | undefined;
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const clearTimeoutTimer = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    };
    const clearLifetime = () => {
      clearTimeoutTimer();
      signal?.removeEventListener("abort", onAbort);
    };
    const finishFailure = (error: Error) => {
      if (settled) return;
      settled = true;
      clearLifetime();
      reject(error);
    };
    const stop = () => {
      stopPromise ??= stopProviderTransport(child).catch((error: unknown) => {
        finishFailure(
          aborted
            ? new Error("Aborted")
            : timedOut
              ? new Error("Agent timed out")
              : error instanceof Error
                ? error
                : new Error(String(error)),
        );
      });
    };
    const onAbort = () => {
      aborted = true;
      stop();
    };
    child.messages.on("data", (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const output = message as { kind?: unknown; stream?: unknown; data?: unknown };
      if (
        output.kind !== "terminalOutput" ||
        (output.stream !== "stdout" && output.stream !== "stderr") ||
        typeof output.data !== "string"
      )
        return;
      const decoded = decoders[output.stream].write(Buffer.from(output.data, "base64"));
      if (output.stream === "stdout") stdout += decoded;
      else stderr += decoded;
    });
    child.on("error", (err) => {
      launchError = err;
    });
    child.once("spawn", () => {
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          stop();
        }, timeoutMs);
        timer.unref?.();
      }
    });
    // ChildProcess timeout is tied to the leader's lifetime, not inherited
    // pipes that may remain open for a short drain after the command exits.
    child.once("exit", clearTimeoutTimer);
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearLifetime();
      stdout += decoders.stdout.end();
      stderr += decoders.stderr.end();
      const output = stripOneShotBanner(stdout).trim();
      if (aborted || signal?.aborted) {
        reject(new Error("Aborted"));
      } else if (timedOut) {
        reject(new Error("Agent timed out"));
      } else if (launchError) {
        reject(launchError);
      } else if (code === 0 && output) {
        resolve(output);
      } else {
        reject(new Error(stderr.trim() || `Agent exited with code ${code}`));
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    void ready.catch((error: unknown) => {
      launchError = error instanceof Error ? error : new Error(String(error));
    });
    child.stdin.end(input);
  });
}

export function spawnAgentPty(
  spec: CommandSpec,
  input: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }

    // Mock-QA enforcement: see the child_process lane above.
    assertAgentLaunchAllowed("one-shot");

    let pty;
    try {
      pty = spawnExecdPty(spec.command, spec.args, {
        cols: 120,
        rows: 30,
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        env: { ...processEnvRecord(), ...spec.env },
      });
    } catch (error) {
      reject(error);
      return;
    }

    let output = "";
    let timedOut = false;

    const killPty = () => {
      try {
        pty.kill();
      } catch {
        // PTY may already be gone.
      }
    };
    const onAbort = () => {
      killPty();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killPty();
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    const dataDisposable = pty.onData((data) => {
      output += data;
    });
    const exitDisposable = pty.onExit(({ exitCode }) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      dataDisposable.dispose();
      exitDisposable.dispose();

      const text = stripOneShotBanner(stripAnsiPreservingLayout(output)).trim();
      if (signal?.aborted) {
        reject(new Error("Aborted"));
      } else if (timedOut) {
        reject(new Error("Agent timed out"));
      } else if (exitCode === 0 && text) {
        resolve(text);
      } else {
        reject(new Error(text || `Agent exited with code ${exitCode}`));
      }
    });

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    if (input) pty.write(input);
  });
}
