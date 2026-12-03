import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import { agentInstanceIdSchema, type ProjectLocation } from "@/shared/contracts";
import { resolveGrokSessionDir } from "@/shared/grokSessionMedia";
import { poracodeManagedProfileDir } from "@/shared/poracodePaths";
import { getCachedWslHomeDirectory, resolveTildePath } from "../base";
import { ensureWslDirectory } from "../plugin/installerBase";

export const grokCliEnv = {
  CURSOR_API_KEY: "",
  GROK_BUILD_API_KEY: "",
  CURSOR_AUTH_TOKEN: "",
};

const CLI_PROFILE_ENV = {
  ...grokCliEnv,
  XAI_API_KEY: "",
  GROK_API_KEY: "",
  GROK_CODE_XAI_API_KEY: "",
  GROK_AUTH: "",
  GROK_AUTH_PROVIDER_COMMAND: "",
  GROK_OIDC_ISSUER: "",
  GROK_OIDC_CLIENT_ID: "",
  // Do not load an ambient config overlay or account-owned compatibility hooks.
  GROK_CONFIG: "",
  GROK_CONFIG_PATH: "",
  GROK_CLAUDE_HOOKS_ENABLED: "false",
  GROK_CLAUDE_MCPS_ENABLED: "false",
  GROK_CLAUDE_SKILLS_ENABLED: "false",
  GROK_CURSOR_HOOKS_ENABLED: "false",
  GROK_CURSOR_MCPS_ENABLED: "false",
  GROK_CURSOR_SKILLS_ENABLED: "false",
};

/** The same target-relative path owns login, sessions, and provider skills. */
export function grokProfileHomePath(id: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!agentInstanceIdSchema.safeParse(id).success) {
    throw new Error("Invalid Grok Build profile id.");
  }
  return poracodeManagedProfileDir("grok-profiles", id, env);
}

export function cachedGrokProfileHome(path: string, location: ProjectLocation): string | undefined {
  if (location.kind !== "wsl") return join(homedir(), path.slice(2));
  const home = getCachedWslHomeDirectory(location.distro);
  return home ? `${home}/${path.slice(2)}` : undefined;
}

export async function prepareGrokProfileHome(
  path: string,
  location: ProjectLocation,
): Promise<string> {
  const home = await resolveTildePath(path, location);
  if (location.kind === "wsl") {
    if (!home.startsWith("/"))
      throw new Error(`Cannot resolve Grok Build profile home in ${location.distro}.`);
    await ensureWslDirectory(location.distro, home, { mode: 0o700 });
    await ensureWslDirectory(location.distro, posix.dirname(grokProfileSocket(home, location)), {
      mode: 0o700,
    });
  } else {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(dirname(grokProfileSocket(home, location)), { recursive: true, mode: 0o700 });
  }
  return home;
}

export function grokProfileEnv(home: string, location: ProjectLocation): Record<string, string> {
  return {
    ...CLI_PROFILE_ENV,
    GROK_HOME: home,
    GROK_AUTH_PATH: location.kind === "wsl" ? `${home}/auth.json` : join(home, "auth.json"),
    GROK_LEADER_SOCKET: "",
  };
}

function grokProfileSocket(home: string, location: ProjectLocation): string {
  // Unix sockets have a smaller path limit than managed profile directories.
  const path = location.kind === "wsl" ? posix : { join, dirname };
  const pathFromUserHome = path.dirname(path.dirname(home));
  const id = createHash("sha256").update(home).digest("hex").slice(0, 20);
  return path.join(pathFromUserHome, "..", "grok-sockets", id);
}

export function grokProfileArgs(
  home: string | undefined,
  location: ProjectLocation,
  args: string[],
): string[] {
  if (!home) return args;
  const socket = grokProfileSocket(home, location);
  return ["--leader-socket", socket, ...args];
}

/** Resolve images only against the profile's known target home. */
export function resolveGrokProfileSessionDir(
  id: string,
  location: ProjectLocation,
  sessionId: string,
): string | null {
  const grokHome = cachedGrokProfileHome(grokProfileHomePath(id), location);
  return grokHome
    ? resolveGrokSessionDir({ projectLocation: location, sessionId, grokHome, homeDir: "" })
    : null;
}
