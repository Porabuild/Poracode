import { toWslUncPath } from "@/shared/wsl";
import { msg } from "@/shared/messages";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { ProjectLocation } from "@/shared/contracts";
import { buildAgentCommand, primeProjectShellEnv } from "../agents/base";
import {
  WSL_PROCESS_EXEC_MAX_INPUT_BYTES,
  WSL_PROCESS_EXEC_MAX_OUTPUT_BYTES,
  type WslBridgeClient,
} from "../wsl/bridge/client";
import { markDistroBinaryExecutable, resolveDistroArch } from "../wsl/runtime";
import { deployFilesToWslHome, resolveWslHelpersDir } from "../wsl/wslDeploy";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { runNativeCommand } from "@/shared/native/runNativeCommand";
import type { ForgeHttp, ForgeHttpResponse } from "./api";

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_NATIVE_REPLY_BYTES = 68 * 1024 * 1024;

function nodeUsesEnvironmentProxy(): boolean {
  return (
    process.env.NODE_USE_ENV_PROXY === "1" ||
    process.execArgv.includes("--use-env-proxy") ||
    /(?:^|\s)--use-env-proxy(?:\s|$)/u.test(process.env.NODE_OPTIONS ?? "")
  );
}

function nativeHttpEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ["NODE_EXTRA_CA_CERTS"]) {
    const value = process.env[key];
    if (value) environment[key] = value;
  }
  return environment;
}

function environmentProxy(url: string): { proxyUrl?: string; noProxy?: string } {
  if (!nodeUsesEnvironmentProxy()) return {};
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return {};
  }
  const keys =
    protocol === "https:"
      ? ["HTTPS_PROXY", "https_proxy"]
      : ["HTTP_PROXY", "http_proxy"];
  const proxyUrl = keys.map((key) => process.env[key]).find((value) => Boolean(value));
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  return {
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(noProxy ? { noProxy } : {}),
  };
}

function decodeNativeHttpResponse(stdout: string): ForgeHttpResponse {
  const value: unknown = JSON.parse(stdout);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid native forge response");
  const reply = value as Record<string, unknown>;
  if (
    reply.ok !== true ||
    !Number.isInteger(reply.status) ||
    (reply.status as number) < 100 ||
    (reply.status as number) > 599 ||
    !reply.headers ||
    typeof reply.headers !== "object" ||
    Array.isArray(reply.headers) ||
    typeof reply.bodyBase64 !== "string" ||
    reply.bodyBase64.length > Math.ceil(MAX_BYTES / 3) * 4
  ) {
    throw new Error("Invalid native forge response");
  }
  const body = Buffer.from(reply.bodyBase64, "base64");
  if (
    body.length > MAX_BYTES ||
    body.toString("base64") !== reply.bodyBase64 ||
    Object.values(reply.headers).some((header) => typeof header !== "string")
  ) {
    throw new Error("Invalid native forge response");
  }
  return {
    status: reply.status as number,
    headers: reply.headers as Record<string, string>,
    body: body.toString("utf8"),
  };
}

function wslForgeHttpBinaryPath(helpersDir: string | undefined, arch: "x64" | "arm64" | null) {
  if (!helpersDir || !arch) return undefined;
  const path = join(helpersDir, "forge-http", `linux-${arch}`, "poracode-forge-http");
  return existsSync(path) ? path : undefined;
}

async function runWslForgeHttp(
  location: Extract<ProjectLocation, { kind: "wsl" }>,
  client: WslBridgeClient,
  input: Parameters<ForgeHttp>[0],
): Promise<ForgeHttpResponse> {
  const arch = await resolveDistroArch(location.distro);
  const source = wslForgeHttpBinaryPath(resolveWslHelpersDir(), arch);
  if (!source) throw new Error("WSL forge HTTP helper is unavailable");
  const deployed = await deployFilesToWslHome(
    location.distro,
    [{ src: source, relDest: "forge-http/poracode-forge-http" }],
  );
  if (!deployed) throw new Error("WSL forge HTTP helper could not be staged");
  const binary = `${deployed.linuxBaseDir}/forge-http/poracode-forge-http`;
  if (!(await markDistroBinaryExecutable(location.distro, binary))) {
    throw new Error("WSL forge HTTP helper is not executable");
  }
  const result = await client.processExec(location, {
    command: binary,
    args: ["--forge-http-stdio"],
    cwd: location.linuxPath,
    loginEnv: true,
    timeoutMs: 32_000,
    maxInputBytes: WSL_PROCESS_EXEC_MAX_INPUT_BYTES,
    maxOutputBytes: WSL_PROCESS_EXEC_MAX_OUTPUT_BYTES,
    input: JSON.stringify({
      url: input.url,
      method: input.method,
      headers: input.headers,
      ...(input.body === undefined ? {} : { body: input.body }),
    }),
  });
  if (!result.ok) throw new Error("WSL forge HTTP helper failed");
  return decodeNativeHttpResponse(result.stdout);
}

const ENV_KEYS = [
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "HOME",
  "APPDATA",
  "XDG_CONFIG_HOME",
  "GLAB_CONFIG_DIR",
  "TEA_CONFIG",
  "GITLAB_HOST",
  "GITLAB_URI",
  "GITLAB_SUBFOLDER",
  "GITLAB_TOKEN",
  "GITLAB_ACCESS_TOKEN",
  "GLAB_TOKEN",
  "GITEA_HOST",
  "GITEA_TOKEN",
  "FORGEJO_HOST",
  "FORGEJO_TOKEN",
  "BITBUCKET_ACCESS_TOKEN",
  "BITBUCKET_EMAIL",
  "BITBUCKET_API_TOKEN",
  "AZURE_DEVOPS_EXT_PAT",
  "AZURE_DEVOPS_ORG_SERVICE_URL",
  "CAFE_HOST",
  "CAFE_TOKEN",
  "CAFE_AUTH_FILE",
];

export class ForgeRuntime {
  constructor(private readonly wslClient: () => WslBridgeClient | undefined) {}

  async run(
    location: ProjectLocation,
    command: string,
    args: string[],
    env?: Record<string, string>,
    acceptDiff = false,
    input?: string,
  ): Promise<string> {
    if (location.kind === "wsl") {
      const client = this.wslClient();
      if (!client) throw new Error(msg("forge.wslUnavailable"));
      const result = await client.processExec(location, {
        command,
        args,
        cwd: location.linuxPath,
        loginEnv: true,
        timeoutMs: 30_000,
        ...(env ? { env } : {}),
        ...(input === undefined ? {} : { input }),
      });
      if (result.ok || (acceptDiff && result.exitCode === 1)) return result.stdout;
      throw new Error(msg("forge.commandFailed", { command }));
    }
    if (location.kind === "posix") await primeProjectShellEnv(location.path);
    try {
      const spec = buildAgentCommand(location, command, args, undefined, env);
      return (
        await runNativeCommand(spec.command, spec.args, {
          cwd: spec.cwd ?? location.path,
          timeout: 30_000,
          maxBuffer: MAX_BYTES,
          env: { ...process.env, ...spec.env, ...env },
          ...(input === undefined ? {} : { input }),
        })
      ).stdout;
    } catch (error) {
      if (acceptDiff && (error as { code?: unknown }).code === 1)
        return String((error as { stdout?: unknown }).stdout ?? "");
      // Child-process error messages include argv/stdout. Credential commands
      // are deliberately diagnosed without serializing either.
      // eslint-disable-next-line preserve-caught-error -- The cause can contain credentials.
      throw new Error(msg("forge.commandFailed", { command }));
    }
  }

  async environment(location: ProjectLocation): Promise<Record<string, string>> {
    if (location.kind === "posix") await primeProjectShellEnv(location.path);
    if (location.kind !== "wsl")
      return Object.fromEntries(
        ENV_KEYS.flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : [])),
      );
    const client = this.wslClient();
    if (!client) throw new Error(msg("forge.wslUnavailable"));
    return client.forgeEnvironment(location);
  }

  async read(location: ProjectLocation, path: string): Promise<string | null> {
    try {
      if (location.kind !== "wsl") return await readFile(path, "utf8");
      const result = await this.wslClient()!.readFile(location, path, {
        maxBytes: 2 * 1024 * 1024,
      });
      return result.tooLarge ? null : Buffer.from(result.contentBase64, "base64").toString("utf8");
    } catch (error) {
      if (
        location.kind !== "wsl" &&
        !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
      )
        // eslint-disable-next-line preserve-caught-error -- Keep credential configuration diagnostics private.
        throw new Error(msg("forge.configUnreadable"));
      return null;
    }
  }

  async temporary<T>(
    location: ProjectLocation,
    files: Record<string, string>,
    operation: (dir: string) => Promise<T>,
  ): Promise<T> {
    const dir =
      location.kind === "wsl"
        ? (await this.run(location, "mktemp", ["-d", "/tmp/poracode-forge-XXXXXX"])).trim()
        : await mkdtemp(join(tmpdir(), "poracode-forge-"));
    if (!dir || (location.kind === "wsl" && !/^\/tmp\/poracode-forge-[A-Za-z0-9]+$/.test(dir)))
      throw new Error(msg("forge.responseInvalid"));
    try {
      for (const [name, body] of Object.entries(files)) {
        if (!name || name === "." || name === ".." || /[\\/]/u.test(name))
          throw new Error(msg("forge.responseInvalid"));
        if (location.kind === "wsl")
          await this.wslClient()!.writeNewFile(
            { ...location, linuxPath: dir, uncPath: toWslUncPath(location.distro, dir) },
            `${dir}/${name}`,
            Buffer.from(body),
          );
        else await writeFile(join(dir, name), body, { flag: "wx", mode: 0o600 });
      }
      return await operation(dir);
    } finally {
      if (location.kind === "wsl")
        await this.wslClient()!.rm(
          { ...location, linuxPath: "/tmp", uncPath: toWslUncPath(location.distro, "/tmp") },
          dir,
          { recursive: true, force: true },
        );
      else await rm(dir, { recursive: true, force: true });
    }
  }

  http(location: ProjectLocation): ForgeHttp {
    return async (input) => {
      try {
        if (location.kind === "wsl") {
          const client = this.wslClient();
          if (!client) throw new Error(msg("forge.wslUnavailable"));
          return await runWslForgeHttp(location, client, input);
        }
        const binary = tryResolveHostdBinary();
        if (!binary) throw new Error("Native host is unavailable");
        const proxy = environmentProxy(input.url);
        const { stdout } = await runNativeCommand(binary, ["--forge-http-stdio"], {
          timeout: 32_000,
          maxBuffer: MAX_NATIVE_REPLY_BYTES,
          env: nativeHttpEnvironment(),
          input: JSON.stringify({
            url: input.url,
            method: input.method,
            headers: input.headers,
            ...(input.body === undefined ? {} : { body: input.body }),
            ...proxy,
          }),
        });
        return decodeNativeHttpResponse(stdout);
      } catch {
        throw new Error(msg("forge.networkFailed"));
      }
    };
  }

  async patch(
    location: ProjectLocation,
    path: string,
    before: string | null,
    after: string | null,
    previousPath = path,
  ): Promise<string> {
    return this.temporary(location, { old: before ?? "", new: after ?? "" }, async (dir) => {
      const diff = await this.run(
        location,
        "git",
        ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--", `${dir}/old`, `${dir}/new`],
        undefined,
        true,
      );
      const hunk = diff.indexOf("@@ ");
      const a = JSON.stringify(`a/${previousPath}`),
        b = JSON.stringify(`b/${path}`);
      const header = `diff --git ${a} ${b}\n${before === null ? "new file mode 100644\n" : after === null ? "deleted file mode 100644\n" : previousPath !== path ? `rename from ${JSON.stringify(previousPath)}\nrename to ${JSON.stringify(path)}\n` : ""}`;
      if (hunk < 0)
        return diff.includes("Binary files")
          ? `${header}Binary files ${a} and ${b} differ\n`
          : before === null || after === null || previousPath !== path
            ? header
            : "";
      return `${header}--- ${before === null ? "/dev/null" : a}\n+++ ${after === null ? "/dev/null" : b}\n${diff.slice(hunk)}`;
    });
  }
}

export function runtimeConfigPath(env: Record<string, string>, ...parts: string[]): string {
  const paths = env.HOME?.startsWith("/") ? posix : { join };
  return paths.join(
    env.XDG_CONFIG_HOME || env.APPDATA || paths.join(env.HOME || homedir(), ".config"),
    ...parts,
  );
}
