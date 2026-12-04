import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  collectGrok,
  refreshGrokOAuthToken,
  type HostPort,
  type OAuthToken,
} from "@poracode/agents-usage";
import { writeFileAtomic } from "@/shared/atomicFile";
import { agentProfileKind } from "@/shared/contracts";
import type { SharedSettings } from "@/shared/settings";
import { isInternalWslDistro, toWslUncPath } from "@/shared/wsl";
import { resolveTildePath } from "../base";
import { parseGrokAuth } from "../../runtime/grokCredentials";
import { refreshRejectedGrokToken } from "../../runtime/grokTokenRefresh";
import type { UsageProfileCollector, UsageProfileSource } from "../../runtime/usageProfileTypes";
import { grokProfileHomePath } from "./profile";

interface GrokUsageProfileOptions {
  activeWslDistros?: () => readonly string[];
  platform?: NodeJS.Platform;
  resolveWslAuthPath?: (distro: string, relativeAuthPath: string) => Promise<string | undefined>;
}

async function resolveScopedWslAuthPath(
  distro: string,
  relativeAuthPath: string,
): Promise<string | undefined> {
  const linuxPath = await resolveTildePath(relativeAuthPath, {
    kind: "wsl",
    distro,
    linuxPath: "/",
    uncPath: toWslUncPath(distro, "/"),
  });
  return linuxPath.startsWith("/") ? toWslUncPath(distro, linuxPath) : undefined;
}

export function createGrokUsageProfileSource(
  settings: SharedSettings,
  host: HostPort,
  options: GrokUsageProfileOptions = {},
): UsageProfileSource {
  const home = host.homeDirectory?.();
  const isWindows = (options.platform ?? process.platform) === "win32";
  const distros = isWindows
    ? [...new Set(options.activeWslDistros?.())].filter(
        (distro) => distro && !/[\\/\0]/u.test(distro) && !isInternalWslDistro(distro),
      )
    : [];
  const wslAuthPath = options.resolveWslAuthPath ?? resolveScopedWslAuthPath;
  const collectors: UsageProfileCollector[] = [];
  for (const instance of Object.values(settings.agentInstances)) {
    if (instance.driver !== "grok" || instance.enabled === false) continue;
    try {
      const managed = grokProfileHomePath(instance.id, { ...host.env });
      const id = agentProfileKind("grok", instance.id);
      const nativePath = home ? join(home, managed.slice(2), "auth.json") : undefined;
      if (!isWindows) {
        collectors.push(grokUsageCollector(id, "native", async () => nativePath));
        continue;
      }

      // Usage requests without a target cannot distinguish Windows from WSL.
      // Keep that legacy id addressable so its cached readings are retired.
      collectors.push(grokUsageCollector(id, "unknown", async () => undefined));
      collectors.push(grokUsageCollector(`${id}@native`, "native", async () => nativePath, id));
      for (const distro of distros) {
        const scope = `wsl:${encodeURIComponent(distro)}`;
        collectors.push(
          grokUsageCollector(
            `${id}@${scope}`,
            scope,
            () => wslAuthPath(distro, `${managed}/auth.json`),
            id,
          ),
        );
      }
    } catch {
      // The launch adapter also rejects invalid managed profile IDs.
    }
  }
  return { collectors };
}

function grokUsageCollector(
  providerId: string,
  scope: string,
  resolveAuthPath: () => Promise<string | undefined>,
  policyProviderId?: string,
): UsageProfileCollector {
  let credentialView:
    | Promise<{ authPath: string | undefined; token: OAuthToken | undefined }>
    | undefined;
  const credential = () =>
    (credentialView ??= resolveAuthPath().then(async (authPath) => ({
      authPath,
      token: authPath
        ? await readFile(authPath, "utf8").then(parseGrokAuth, () => undefined)
        : undefined,
    })));

  return {
    providerId,
    ...(policyProviderId ? { policyProviderId } : {}),
    cacheIdentity: async () => {
      const { authPath, token } = await credential();
      return createHash("sha256")
        .update(JSON.stringify(["grok-profile-usage-v2", scope, authPath, token?.accessToken]))
        .digest("hex");
    },
    collect: async (host) => {
      if (scope === "unknown") {
        return { providerId, status: "unsupported", fetchedAt: host.now(), windows: [] };
      }
      const { authPath, token } = await credential();
      const scoped: HostPort = {
        ...host,
        credentials: {
          getOAuthToken: async () => token,
          getSecret: async () => undefined,
          ...(authPath
            ? {
                refreshOAuthToken: (_id, rejected) => refreshProfileToken(host, authPath, rejected),
              }
            : {}),
        },
      };
      return { ...(await collectGrok(scoped)), providerId };
    },
  };
}

async function refreshProfileToken(
  host: HostPort,
  authPath: string,
  rejected: OAuthToken,
): Promise<OAuthToken | undefined> {
  const before = await readFile(authPath, "utf8").catch(() => undefined);
  // A concurrent login or logout owns the replacement credential.
  if (!before || parseGrokAuth(before)?.accessToken !== rejected.accessToken) return undefined;
  return refreshRejectedGrokToken(
    rejected,
    {
      now: () => host.now(),
      refresh: (input, now) => refreshGrokOAuthToken(host.http, input, now),
      readFile: () => before,
      writeFile: (path, data) => {
        if (readFileSync(path, "utf8") === before)
          writeFileAtomic(path, data, { encoding: "utf8", mode: 0o600 });
      },
    },
    authPath,
  );
}
