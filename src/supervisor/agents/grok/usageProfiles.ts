import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  collectCursorFromApiKey,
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
import { readCursorSdkEnvironmentKey } from "../cursor/sdkLoaderSupport";
import {
  grokAuthContainer,
  parseGrokAuth,
  pickGrokField,
  pickGrokRaw,
} from "../../runtime/grokCredentials";
import { refreshRejectedGrokToken } from "../../runtime/grokTokenRefresh";
import type { UsageProfileCollector, UsageProfileSource } from "../../runtime/usageProfileTypes";
import { grokProfileHomePath } from "./profile";

interface GrokUsageProfileOptions {
  activeWslDistros?: () => readonly string[];
  platform?: NodeJS.Platform;
  resolveWslAuthPath?: (distro: string, relativeAuthPath: string) => Promise<string | undefined>;
}

interface ResolvedCliAuth {
  scope: string;
  authPath: string | undefined;
  token: OAuthToken | undefined;
  accountIdentity: string | undefined;
}

function sha256Hex(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function jwtAccountClaim(accessToken: string): string | undefined {
  const parts = accessToken.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const subject = claims.sub ?? claims.user_id ?? claims.email;
    return typeof subject === "string" && subject.trim() ? subject.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract non-rotating account custody markers from `auth.json` without hashing
 * volatile `access_token` / `refresh_token` / `expires_at` values rewritten by
 * in-flight or CLI OAuth refreshes.
 */
function parseCliAuthWithIdentity(
  content: string,
): { token: OAuthToken; accountIdentity: string | undefined } | undefined {
  const token = parseGrokAuth(content);
  if (!token) return undefined;
  let accountIdentity: string | undefined;
  try {
    const parsed = JSON.parse(content) as unknown;
    const found = grokAuthContainer(parsed);
    if (found) {
      const { container, name } = found;
      const email = pickGrokField(container, ["email"])?.value;
      const createTime = pickGrokRaw(container, ["create_time", "createTime"])?.value;
      const issuer = pickGrokField(container, ["oidc_issuer", "oidcIssuer"])?.value;
      const clientId = token.raw?.clientId;
      const jwtSub = jwtAccountClaim(token.accessToken);
      if (email || createTime !== undefined || jwtSub) {
        accountIdentity = JSON.stringify([
          email ?? null,
          createTime ?? null,
          jwtSub ?? null,
          issuer ?? null,
          clientId ?? null,
          name ?? null,
        ]);
      }
    }
  } catch {
    // Fall through to the credential fingerprint below.
  }
  // Without an account marker, a shared OAuth client cannot prove continuity.
  accountIdentity ??= sha256Hex(["credential", token.refreshToken ?? token.accessToken]);
  return { token, accountIdentity };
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
  const savedBaseKey = settings.agentSettings.grok?.sdkApiKey;
  const baseApiKey =
    (typeof savedBaseKey === "string" && savedBaseKey.trim()) ||
    readCursorSdkEnvironmentKey(host.env);

  const collectors: UsageProfileCollector[] = [baseGrokUsageCollector(baseApiKey)];
  const seen = new Set<string>(["grok"]);

  for (const instance of Object.values(settings.agentInstances)) {
    if (
      (instance.driver !== "grok" && instance.driver !== "cursor") ||
      instance.enabled === false
    ) {
      continue;
    }
    const id = agentProfileKind("grok", instance.id);
    if (seen.has(id)) continue;

    const apiKey = readCursorSdkEnvironmentKey({
      GROK_BUILD_API_KEY: instance.environment?.GROK_BUILD_API_KEY?.value,
      CURSOR_API_KEY: instance.environment?.CURSOR_API_KEY?.value,
    });
    let managed: string | undefined;
    try {
      managed = grokProfileHomePath(instance.id, { ...host.env });
    } catch {
      managed = undefined;
    }
    if (!managed && !apiKey) continue;

    seen.add(id);
    collectors.push(
      grokProfileUsageCollector({
        providerId: id,
        apiKey,
        managedHome: managed,
        nativeHome: home,
        isWindows,
        distros,
        wslAuthPath,
      }),
    );
  }
  return { collectors };
}

function baseGrokUsageCollector(apiKey: string | undefined): UsageProfileCollector {
  return {
    providerId: "grok",
    cacheIdentity: async (host) => {
      // Only read the local cookie secret here; never invoke getOAuthToken, which can trigger a refresh POST.
      const cookie = await host.credentials.getSecret("grok", "cookie");
      return sha256Hex(["grok-usage-v3", apiKey ?? null, cookie ?? null]);
    },
    collect: async (host) => {
      if (!apiKey) {
        return collectGrok(host);
      }
      const sdkSnap = await collectCursorFromApiKey(host, apiKey, "grok");
      if (sdkSnap.status === "ok" || sdkSnap.status === "rate-limited") {
        return sdkSnap;
      }
      const cliSnap = await collectGrok(host);
      return cliSnap.status === "ok" ? cliSnap : sdkSnap;
    },
  };
}

function grokProfileUsageCollector(input: {
  providerId: string;
  apiKey: string | undefined;
  managedHome: string | undefined;
  nativeHome: string | undefined;
  isWindows: boolean;
  distros: readonly string[];
  wslAuthPath: (distro: string, relativeAuthPath: string) => Promise<string | undefined>;
}): UsageProfileCollector {
  const { providerId, apiKey, managedHome, nativeHome, isWindows, distros, wslAuthPath } = input;
  let cliAuthPromise: Promise<ResolvedCliAuth> | undefined;

  const resolveProfileCliAuth = (): Promise<ResolvedCliAuth> =>
    (cliAuthPromise ??= (async () => {
      if (!managedHome) {
        return { scope: "none", authPath: undefined, token: undefined, accountIdentity: undefined };
      }
      const nativePath = nativeHome
        ? join(nativeHome, managedHome.slice(2), "auth.json")
        : undefined;
      if (nativePath) {
        const nativeAuth = await readFile(nativePath, "utf8").then(
          parseCliAuthWithIdentity,
          () => undefined,
        );
        if (nativeAuth || !isWindows) {
          return {
            scope: nativeAuth ? "native" : "none",
            authPath: nativePath,
            token: nativeAuth?.token,
            accountIdentity: nativeAuth?.accountIdentity,
          };
        }
      }
      if (isWindows) {
        for (const distro of distros) {
          const wslPath = await wslAuthPath(distro, `${managedHome}/auth.json`).catch(
            () => undefined,
          );
          if (!wslPath) continue;
          const wslAuth = await readFile(wslPath, "utf8").then(
            parseCliAuthWithIdentity,
            () => undefined,
          );
          if (wslAuth) {
            return {
              scope: `wsl:${distro}`,
              authPath: wslPath,
              token: wslAuth.token,
              accountIdentity: wslAuth.accountIdentity,
            };
          }
        }
      }
      return {
        scope: "none",
        authPath: nativePath,
        token: undefined,
        accountIdentity: undefined,
      };
    })());

  // The same card may contain a CLI fallback after an SDK request failed.
  const identity = ({ scope, authPath, token, accountIdentity }: ResolvedCliAuth) =>
    sha256Hex([
      "grok-profile-usage-v3",
      apiKey ?? null,
      scope,
      authPath ?? null,
      Boolean(token),
      accountIdentity ?? null,
    ]);
  let rotatedIdentity: string | undefined;
  const collectScopedCli = async (host: HostPort, auth: ResolvedCliAuth) => {
    const scoped: HostPort = {
      ...host,
      credentials: {
        getOAuthToken: async () => auth.token,
        getSecret: async () => undefined,
        ...(auth.authPath
          ? {
              refreshOAuthToken: (_id, rejected) =>
                refreshProfileToken(host, auth.authPath!, rejected, (content) => {
                  const rotated = parseCliAuthWithIdentity(content);
                  if (rotated) rotatedIdentity = identity({ ...auth, ...rotated });
                }),
            }
          : {}),
      },
    };
    return { ...(await collectGrok(scoped)), providerId };
  };

  return {
    providerId,
    cacheIdentity: async () => identity(await resolveProfileCliAuth()),
    rotatedCacheIdentity: () => rotatedIdentity,
    collect: async (host) => {
      if (apiKey) {
        const sdkSnap = await collectCursorFromApiKey(host, apiKey, providerId);
        if (sdkSnap.status === "ok" || sdkSnap.status === "rate-limited") {
          return sdkSnap;
        }
        const auth = await resolveProfileCliAuth();
        if (auth.token) {
          const cliSnap = await collectScopedCli(host, auth);
          if (cliSnap.status === "ok") return cliSnap;
        }
        return sdkSnap;
      }
      return collectScopedCli(host, await resolveProfileCliAuth());
    },
  };
}

async function refreshProfileToken(
  host: HostPort,
  authPath: string,
  rejected: OAuthToken,
  onPersisted: (content: string) => void,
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
        if (readFileSync(path, "utf8") !== before) return;
        writeFileAtomic(path, data, { encoding: "utf8", mode: 0o600 });
        onPersisted(data);
      },
    },
    authPath,
  );
}
