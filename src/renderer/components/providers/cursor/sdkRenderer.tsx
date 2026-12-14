import type { AgentStatus } from "@/shared/contracts";
import { i18n } from "@/renderer/i18n/i18n";
import { msg } from "@lingui/core/macro";
import type { ComposerControl } from "@/renderer/components/thread/ThreadComposer";
import {
  CURSOR_SDK_MAX_EXCLUSIVE_MAJOR,
  CURSOR_SDK_MIN_SUPPORTED_VERSION,
  CURSOR_SDK_PACKAGE_NAME,
} from "@/shared/agents/cursorSdkPackage";
import { resolveUnrestrictedPermissionConfig } from "@/shared/agents/unrestrictedPermissions";
import {
  canUpdateCursorSdk,
  cursorRuntimeInstallState,
  cursorSdkUpdateCommand,
} from "./runtimeInstall";
import { reserveCursorSdkPackage } from "./sdkPackageOperation";
import { fullAccessToggle, planWorkToggle } from "../composerControlBuilders";
import { AUTO_PERMISSION_LABEL } from "../permissionModeControls";
import {
  registerComposerRuntimeUpdate,
  type CombinedRuntimeUpdate,
  type ComposerControlsFactory,
} from "../providerComposer";
import { registerGuiSlashCommands } from "../providerSlashCommands";
import {
  buildStandardGuiSlashCommands,
  resolveStandardLocalSlashAction,
} from "../standardGuiSlashCommands";

const sdkPackageQuery = {
  name: CURSOR_SDK_PACKAGE_NAME,
  minVersion: CURSOR_SDK_MIN_SUPPORTED_VERSION,
  maxExclusiveMajor: CURSOR_SDK_MAX_EXCLUSIVE_MAJOR,
};

export function registerSdkRenderer(kind: string) {
  // The SDK runtime reports only feature-detected session commands (`/summarize`
  // on @cursor/sdk >= 1.2.0), appended to Poracode's composer-local set (mode,
  // model, fast). ACP sessions keep the commands their runtime reports via
  // `available_commands_update` instead.
  registerGuiSlashCommands(kind, {
    isEnabled: ({ runtimeLabel }) => runtimeLabel === "SDK",
    includeSessionCommands: true,
    buildCommands: buildStandardGuiSlashCommands,
    resolveLocalAction: resolveStandardLocalSlashAction,
  });
  registerComposerRuntimeUpdate(kind, ({ agentStatus, project }) => {
    const runtimeLabel = agentStatus.capabilities.runtimeLabel;
    if (runtimeLabel !== "SDK") return undefined;
    const sdk = cursorRuntimeInstallState(agentStatus);
    const updatable = canUpdateCursorSdk(agentStatus);
    return {
      label: i18n._(msg`Grok Build SDK`),
      installed: sdk.sdkInstalled,
      ...(sdk.sdkVersion ? { installedVersion: sdk.sdkVersion } : {}),
      ...(updatable
        ? {
            commandForVersion: (version: string) =>
              cursorSdkUpdateCommand(agentStatus, project, version),
            npmPackage: sdkPackageQuery,
            reservePackage: (hostKey) => reserveCursorSdkPackage(agentStatus, hostKey),
          }
        : {}),
    };
  });
}

export function sdkPackageUpdateFor(agentStatus: AgentStatus): CombinedRuntimeUpdate {
  const runtime = cursorRuntimeInstallState(agentStatus);
  return {
    id: "sdk",
    label: msg`Grok Build SDK`,
    installed: runtime.sdkInstalled,
    ...(runtime.sdkVersion ? { installedVersion: runtime.sdkVersion } : {}),
    channel: {
      kind: "npm-package",
      query: sdkPackageQuery,
      ...(canUpdateCursorSdk(agentStatus)
        ? {
            commandForVersion: (project, version) =>
              cursorSdkUpdateCommand(agentStatus, project, version),
            reservePackage: (hostKey) => reserveCursorSdkPackage(agentStatus, hostKey),
          }
        : {}),
    },
  };
}

export const sdkComposerControls: ComposerControlsFactory = ({
  capabilities,
  config,
  isDisabled,
  onConfigChange,
}) => {
  const hasPlanMode = capabilities.modes.includes("plan");
  const isPlanMode = config.mode === "plan";
  const unrestricted = resolveUnrestrictedPermissionConfig(capabilities);
  const isFullAccess =
    (unrestricted.approvalPolicy === undefined ||
      config.approvalPolicy === unrestricted.approvalPolicy) &&
    (unrestricted.sandboxMode === undefined || config.sandboxMode === unrestricted.sandboxMode);

  const controls: ComposerControl[] = [
    ...(hasPlanMode
      ? [
          planWorkToggle({
            isPlanMode,
            isDisabled,
            onChange: (isSelected) => onConfigChange({ mode: isSelected ? "plan" : "agent" }),
          }),
        ]
      : []),
    ...(capabilities.approvalPolicies.length > 0
      ? [
          fullAccessToggle({
            isFullAccess,
            isDisabled,
            // `default` is Cursor Auto-review, the SDK's declared Auto posture.
            restrictedLabel: "Auto",
            restrictedDisplayLabel: AUTO_PERMISSION_LABEL,
            onChange: (isSelected) => {
              if (isSelected) {
                onConfigChange(unrestricted);
                return;
              }
              onConfigChange({
                approvalPolicy: "default",
                ...(capabilities.sandboxModes.length > 0
                  ? {
                      sandboxMode:
                        capabilities.sandboxModes.find(({ id }) => id !== unrestricted.sandboxMode)
                          ?.id ??
                        capabilities.sandboxModes[0]?.id ??
                        "workspace-write",
                    }
                  : {}),
              });
            },
          }),
        ]
      : []),
  ];

  return controls;
};
