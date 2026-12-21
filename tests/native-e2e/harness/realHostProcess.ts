import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { LOOPBACK_HOST, STARTUP_TIMEOUT_MS } from "./constants.ts";
import { currentClientProtocolHeaders } from "./httpIo.ts";
import { loadProtocolManifest } from "./manifest.ts";
import { detectServerNativeBinding } from "./paths.ts";
import { ProcessCleanup } from "./processCleanup.ts";
import { createLineRedactor, redactLogLine } from "./secrets.ts";
import type { HarnessBlocker, PairingControlResponse } from "./types.ts";
import { callHostControl } from "@/shared/hostOwnership/hostControlClient";
import { readHostControlDiscovery } from "@/shared/hostOwnership/hostControlDiscovery";
import { resolveHostRootPaths, type HostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import { REAL_HOST_FIXTURE_KEY } from "./realHostRoot";
import { launchWindowsHost } from "./windowsHostJob";

const windowsHosts = new WeakMap<ChildProcess, { retire(): Promise<void> }>();

export interface HeadlessLaunch {
  child: ChildProcess;
  readonly profileNamespace: string;
  readonly dataRoot: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly hostPort: number;
  readonly entrypoint: string;
  readonly repoRoot: string;
  readonly env: NodeJS.ProcessEnv;
}

export function supportsProcessGroups(): boolean {
  return process.platform === "darwin" || process.platform === "linux";
}

/** First UTF-8 locale the host provides, cached per worker. Empty when the
 * `locale` probe is unavailable, in which case the inherited locale stands. */
const HERMETIC_UTF8_LOCALES = ["C.UTF-8", "C.utf8", "en_US.UTF-8", "en_US.utf8"] as const;

let cachedUtf8Locale: string | null | undefined;

function detectUtf8Locale(): string | null {
  if (cachedUtf8Locale !== undefined) return cachedUtf8Locale;
  try {
    const result = spawnSync("locale", ["-a"], { encoding: "utf8" });
    const available = new Set(
      `${result.stdout ?? ""}`
        .split(/\s+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    );
    cachedUtf8Locale = HERMETIC_UTF8_LOCALES.find((candidate) => available.has(candidate)) ?? null;
  } catch {
    cachedUtf8Locale = null;
  }
  return cachedUtf8Locale;
}

export function isolatePassiveProviderDiscovery(inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PORACODE_MOCK_AGENTS") delete env[key];
  }
  env.PORACODE_MOCK_AGENTS = "1";
  return env;
}

export async function launchHeadlessServer(input: {
  readonly host: string;
  readonly port: number;
  readonly repoRoot: string;
  readonly entrypoint: string;
  readonly profileNamespace: string;
  readonly startupTimeoutMs?: number;
  readonly cleanup?: ProcessCleanup;
  readonly isolatePassiveDiscovery?: boolean;
}): Promise<HeadlessLaunch> {
  const nativeBinding = detectServerNativeBinding(input.repoRoot);
  const env: NodeJS.ProcessEnv = {
    ...(input.isolatePassiveDiscovery ? isolatePassiveProviderDiscovery(process.env) : process.env),
    PORACODE_BASE_DIR: input.profileNamespace,
    PORACODE_SECRET_STORAGE_KEY: REAL_HOST_FIXTURE_KEY,
    PORACODE_REMOTE_ACCESS_HOST: input.host,
    PORACODE_REMOTE_ACCESS_PORT: String(input.port),
    PORACODE_REMOTE_ACCESS_ADVERTISED_HOST: input.host,
    PORACODE_APP_VERSION: "native-e2e",
    PORACODE_HEADLESS_SERVER: "1",
    PORACODE_IS_DEV: "0",
  };
  // The server spawns each PTY via `$SHELL -l`, so an interactive fish
  // inherits this env. Fish (4.x) probes terminal capabilities on startup
  // and blocks until they are answered; the test recorder never answers, so
  // warmup writes are accepted but never executed. A fish rc would also load
  // the repo `.envrc` through the fixture cwd. Pin a POSIX shell that starts
  // without queries or rc hooks, plus a UTF-8 locale (bash readline mangles
  // multibyte marker bytes under a C locale); the PTY stays real, as do the
  // host, cursor assertions, and timeouts.
  if (existsSync("/bin/bash")) {
    env.SHELL = "/bin/bash";
  } else if (existsSync("/bin/sh")) {
    env.SHELL = "/bin/sh";
  }
  const utf8Locale = detectUtf8Locale();
  if (utf8Locale) {
    env.LC_ALL = utf8Locale;
    env.LANG = utf8Locale;
  }
  if (nativeBinding) env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBinding;

  const paths = resolveHostRootPaths(input.profileNamespace);
  const windowsHost =
    process.platform === "win32"
      ? await launchWindowsHost(input.entrypoint, input.repoRoot, env)
      : undefined;
  const child =
    windowsHost?.child ??
    spawn(process.execPath, [input.entrypoint], {
      cwd: input.repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: supportsProcessGroups(),
    });
  if (windowsHost) {
    windowsHosts.set(child, windowsHost);
    child.once("exit", () => {
      void windowsHost.retire().catch(() => undefined);
    });
  }
  input.cleanup?.trackChild(child, windowsHost ? () => stopHeadlessChild(child) : undefined);
  attachRedactedOutput(child);

  let port: number;
  try {
    port = await waitForEnvironment(
      input.host,
      input.port,
      input.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
      child,
      paths,
    );
  } catch (error) {
    await windowsHost?.retire();
    throw error;
  }
  const httpBaseUrl = `http://${input.host}:${port}/`;
  const wsBaseUrl = `ws://${input.host}:${port}/`;
  return {
    child,
    profileNamespace: input.profileNamespace,
    dataRoot: paths.dataRoot,
    httpBaseUrl,
    wsBaseUrl,
    hostPort: port,
    entrypoint: input.entrypoint,
    repoRoot: input.repoRoot,
    env,
  };
}

export async function requestPairingJson(
  entrypoint: string,
  profileNamespace: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<PairingControlResponse> {
  const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [entrypoint, "pair", "--json"], {
        cwd: repoRoot,
        env: { ...env, PORACODE_BASE_DIR: profileNamespace },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", reject);
      child.once("exit", (code) => resolve({ stdout, stderr, code }));
    },
  );
  if (result.code !== 0) {
    throw new Error(
      `pair --json exited ${String(result.code)}: ${redactLogLine(result.stderr || result.stdout)}`,
    );
  }
  const parsed = JSON.parse(result.stdout.trim()) as { pairingUrl?: unknown };
  if (typeof parsed.pairingUrl !== "string" || parsed.pairingUrl.length === 0) {
    throw new Error("pair --json returned no pairingUrl.");
  }
  return {
    pairingUrl: parsed.pairingUrl,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  };
}

export function pairingTokenFromPairingUrl(pairingUrl: string): string | null {
  return new URLSearchParams(new URL(pairingUrl).hash.replace(/^#/, "")).get("token");
}

export async function exchangeAndAddProject(
  httpBaseUrl: string,
  credential: string,
  fixtureDir: string,
): Promise<HarnessBlocker | undefined> {
  const tokenResponse = await fetch(new URL("/oauth/token", httpBaseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes: ["session:read", "projects:manage"],
      client: { label: "native-e2e", deviceType: "desktop" },
    }),
  });
  if (!tokenResponse.ok) {
    return {
      code: "project-seed-unavailable",
      message: `Token exchange failed while seeding the git fixture (${String(tokenResponse.status)}).`,
    };
  }
  const token = (await tokenResponse.json()) as { accessToken?: unknown };
  if (typeof token.accessToken !== "string") {
    return {
      code: "project-seed-unavailable",
      message: "Token exchange did not return an access token for project seeding.",
    };
  }
  const add = await fetch(new URL("/api/projects/command", httpBaseUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token.accessToken}`,
      "content-type": "application/json",
      ...currentClientProtocolHeaders("POST"),
    },
    body: JSON.stringify({ kind: "add-existing", path: fixtureDir, name: "native-e2e-fixture" }),
  });
  if (!add.ok) {
    const errorCode = await add
      .json()
      .then((body: { error?: { code?: unknown } }) => body.error?.code)
      .catch(() => undefined);
    return {
      code: "project-seed-unavailable",
      message: `Public project add-existing failed (${String(add.status)}${
        typeof errorCode === "string" ? ` ${errorCode}` : ""
      }). The production CLI has no separate seed command.`,
    };
  }
  return undefined;
}

export async function waitForEnvironment(
  host: string,
  requestedPort: number,
  timeoutMs: number,
  child: ChildProcess,
  paths: HostRootPaths,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "environment endpoint never became ready";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Headless server exited ${String(child.exitCode)} during startup.`);
    }
    try {
      let port = requestedPort;
      if (port === 0) {
        // Let the host bind atomically. Its control socket has a separate port.
        const { result } = await callHostControl(paths, "describe");
        if (!result.endpoint) throw new Error("Host has not published its endpoint");
        const endpoint = new URL(result.endpoint);
        if (endpoint.protocol !== "http:" || !endpoint.port)
          throw new Error("Invalid host endpoint");
        port = Number(endpoint.port);
      } else {
        // Never send a readiness request to a competitor that took the port.
        readHostControlDiscovery(paths);
      }
      const response = await fetch(
        new URL("/.well-known/poracode/environment", `http://${host}:${port}/`),
        { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) },
      );
      if (response.ok) {
        const body = (await response.json()) as { protocolVersion?: unknown };
        const expected = loadProtocolManifest().protocolVersion;
        if (body.protocolVersion === expected) return port;
        lastError = `environment protocolVersion ${String(body.protocolVersion)} != ${String(expected)}`;
      } else {
        lastError = `environment HTTP ${String(response.status)}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for production environment: ${lastError}`);
}

export function attachRedactedOutput(child: ChildProcess): void {
  const write = (chunk: string) => {
    if (chunk.trim().length === 0) return;
    process.stderr.write(chunk);
  };
  const stdout = createLineRedactor(write);
  const stderr = createLineRedactor(write);
  child.stdout?.on("data", stdout);
  child.stderr?.on("data", stderr);
}

export async function stopHeadlessChild(child: ChildProcess): Promise<void> {
  const windowsHost = windowsHosts.get(child);
  if (windowsHost) {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        // Only the assigned bootstrap can receive this private shutdown signal.
        if (child.connected) child.disconnect();
        await new Promise<void>((resolve, reject) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const timer = setTimeout(() => reject(new Error("Host shutdown timed out")), 10000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    } finally {
      await windowsHost.retire();
      windowsHosts.delete(child);
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        if (child.pid && supportsProcessGroups()) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // gone
      }
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      if (child.pid && supportsProcessGroups()) process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export { LOOPBACK_HOST };
