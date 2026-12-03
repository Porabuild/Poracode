import { msg } from "@lingui/core/macro";
import {
  canUpdateCursorSdk,
  cursorSdkInstallCommand,
  cursorRuntimeInstallState,
  cursorSdkUpdateCommand,
} from "@/renderer/components/providers/cursor/runtimeInstall";
import {
  CURSOR_SDK_MAX_EXCLUSIVE_MAJOR,
  CURSOR_SDK_MIN_SUPPORTED_VERSION,
  CURSOR_SDK_PACKAGE_NAME,
} from "@/shared/agents/cursorSdkPackage";
import type { NativeAgentRuntimeSlots } from "./nativeAgentRuntimes";

export {
  canUpdateCursorSdk,
  cursorRuntimeInstallState,
  cursorSdkInstallCommand,
  cursorSdkUpdateCommand,
} from "@/renderer/components/providers/cursor/runtimeInstall";

/** Cursor's install-source vocabulary; only Cursor knows what these mean. */
function cursorSdkSourceLabel(source: string) {
  if (source === "global-npm") return msg`global npm`;
  if (source === "global-pnpm") return msg`global pnpm`;
  if (source === "project") return msg`project managed`;
  if (source === "configured") return msg`custom path`;
  if (source === "node-path") return "NODE_PATH";
  if (source === "global-explicit" || source === "global-inferred") return msg`global`;
  return undefined;
}

export const cursorRuntimeSlots: NativeAgentRuntimeSlots = {
  runtimes: [
    {
      id: "sdk",
      badge: "SDK",
      installedTag: msg`SDK installed`,
      notInstalledTag: msg`SDK not installed`,
      installLabel: (environment) =>
        environment ? msg`Install Grok Build SDK in ${environment}` : msg`Install Grok Build SDK`,
      installCommand: cursorSdkInstallCommand,
      detect: (status) => {
        const state = cursorRuntimeInstallState(status);
        return {
          installed: state.sdkInstalled,
          ...(state.sdkVersion ? { version: state.sdkVersion } : {}),
          ...(state.sdkInstallationSource
            ? { installationSource: state.sdkInstallationSource }
            : {}),
        };
      },
      sourceLabel: cursorSdkSourceLabel,
      update: {
        actionLabel: (environment) =>
          environment ? msg`Update Grok Build SDK in ${environment}` : msg`Update Grok Build SDK`,
        buttonLabel: msg`Update SDK`,
        menuLabel: msg`Grok Build SDK update targets`,
        updatedToast: (nextVersion) => msg`Grok Build SDK updated to v${nextVersion}.`,
        failureToast: msg`Unable to update Grok Build SDK.`,
        upToDateToast: msg`Grok Build SDK is up to date.`,
        canUpdate: canUpdateCursorSdk,
        command: (status, project, targetVersion) =>
          targetVersion ? cursorSdkUpdateCommand(status, project, targetVersion) : undefined,
        npmPackage: {
          name: CURSOR_SDK_PACKAGE_NAME,
          minVersion: CURSOR_SDK_MIN_SUPPORTED_VERSION,
          maxExclusiveMajor: CURSOR_SDK_MAX_EXCLUSIVE_MAJOR,
        },
      },
    },
  ],
};
