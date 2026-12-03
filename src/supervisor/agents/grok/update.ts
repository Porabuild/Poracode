import { resolveSharedUpdateCommand } from "@/shared/agents/updateResolver";
import type { AgentUpdateInfo } from "@/shared/contracts";
import type { AgentEnvContext, AgentUpdater } from "../base";

export const grokUpdateInfo = {
  builtIn: { binary: "grok", args: ["update"] },
  homebrewCask: "grok-build",
  npm: "@xai-official/grok",
  // The native updater cannot spawn npm.cmd; npm 12 needs approval for the
  // postinstall that replaces ~/.grok/bin/grok.exe.
  preferPackageManagerOnWindows: ["npm-global"],
  windowsNpmInstallArgs: ["--allow-scripts=@xai-official/grok"],
  latestVersionUrls: [
    "https://x.ai/cli/stable",
    "https://storage.googleapis.com/grok-build-public-artifacts/cli/stable",
  ],
} satisfies AgentUpdateInfo;

export function isUnifiedGrokVersion(version: string | undefined): boolean {
  return Number(version?.split(".")[0]) >= 2;
}

function installedPackageManagerUpdate(
  envKind: AgentEnvContext["envKind"],
  executablePath: string | undefined,
) {
  return resolveSharedUpdateCommand({
    update: grokUpdateInfo,
    envKind,
    executablePath,
    installedPackageManagerOnly: true,
  });
}

export const grokUpdater = {
  disableBuiltInUpdateFallback: true,
  buildUpdateCommand(ctx, status, installPath) {
    return installedPackageManagerUpdate(ctx.envKind, installPath ?? status.executablePath);
  },
  resolveLatestVersionUpdateInfo(status, installPath) {
    if (!status) return {};
    const cliInstalled = status.runtimeVariants?.acp?.installed ?? status.installed;
    if (cliInstalled && !status.version) return {};
    const manager = installedPackageManagerUpdate(
      status.envKind ?? (process.platform === "win32" ? "windows" : "posix"),
      installPath ?? status.executablePath,
    );
    if (manager?.strategy === "brew") {
      return { homebrewCask: grokUpdateInfo.homebrewCask };
    }
    if (manager) {
      return { npm: grokUpdateInfo.npm };
    }
    if (!cliInstalled || isUnifiedGrokVersion(status.version)) {
      return {
        latestVersionUrls: [
          "https://x.ai/cli/unified/latest",
          "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest",
        ],
      };
    }
    return undefined;
  },
} satisfies AgentUpdater;
