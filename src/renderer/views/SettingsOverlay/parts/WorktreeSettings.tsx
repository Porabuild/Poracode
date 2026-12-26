import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { startTransition } from "react";
import { useLingui } from "@lingui/react/macro";
import type { WorktreeStorageMode } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { buildWslProjectDistrosKey } from "@/renderer/state/projectKeys";
import {
  selectBrowserBridgeServer,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import { isBrowserClientRuntime } from "@/renderer/clientRuntime";
import { Select } from "@/renderer/components/common";
import { SettingRow, SettingsGroup, SettingsPage } from "./SettingsForm";
import { useLocalizedOptions, worktreeStorageModeOptions } from "./settingsOptions";
import { WorktreeBaseFolderField } from "./WorktreeBaseFolderField";
import { useScopedHostSettings, type SettingsHostTarget } from "./useScopedHostSettings";

export function WorktreeSettings(props: SettingsHostTarget) {
  const { t } = useLingui();
  const storageMode = useSharedSettings((s) => s.worktreeStorageMode);
  const setStorageMode = useSharedSettings((s) => s.setWorktreeStorageMode);
  const basePath = useSharedSettings((s) => s.worktreeBasePath);
  const setBasePath = useSharedSettings((s) => s.setWorktreeBasePath);
  const wslBasePath = useSharedSettings((s) => s.wslWorktreeBasePath);
  const setWslBasePath = useSharedSettings((s) => s.setWslWorktreeBasePath);
  const browserDesktopId = useRemoteServersStore((state) =>
    isBrowserClientRuntime()
      ? selectBrowserBridgeServer(state)
        ? remoteConnectionKey(selectBrowserBridgeServer(state)!)
        : undefined
      : undefined,
  );
  const host = useScopedHostSettings(props);
  const selectedRemoteDesktopId = props.connectionKey ?? browserDesktopId;
  const mode = host.remote ? host.settings?.worktreeStorageMode : storageMode;
  const hasWslProject = useAppStore((s) =>
    Boolean(
      buildWslProjectDistrosKey(
        selectedRemoteDesktopId
          ? s.projects.filter((project) => project.remoteServerId === selectedRemoteDesktopId)
          : s.projects,
      ),
    ),
  );

  const isGlobal = mode === "global";
  const modeOptions = useLocalizedOptions(worktreeStorageModeOptions);

  return (
    <SettingsPage
      title={t`Worktrees`}
      description={t`Where new git worktrees are created. Existing worktrees stay where they are.`}
    >
      {mode === undefined ? (
        <p role="status" className="text-xs text-muted">{t`Settings unavailable`}</p>
      ) : (
        <SettingsGroup>
          <SettingRow
            anchorId="worktrees.storageLocation"
            title={t`Storage location`}
            description={t`One global folder, or nested inside each project at .poracode/worktrees.`}
          >
            <Select
              aria-label={t`Worktree storage location`}
              className="w-[200px] shrink-0"
              options={modeOptions}
              value={mode}
              onChange={(value) =>
                startTransition(() =>
                  host.remote
                    ? host.update({ worktreeStorageMode: value as WorktreeStorageMode })
                    : setStorageMode(value as WorktreeStorageMode),
                )
              }
            />
          </SettingRow>

          {isGlobal ? (
            <SettingRow
              anchorId="worktrees.baseFolder"
              title={t`Base folder`}
              description={t`Global folder for worktrees (a Dev Drive speeds up builds).`}
            >
              <WorktreeBaseFolderField
                isWsl={false}
                value={host.remote ? (host.settings?.worktreeBasePath ?? "") : basePath}
                onChange={(next) =>
                  host.remote ? host.update({ worktreeBasePath: next }) : setBasePath(next)
                }
                {...(selectedRemoteDesktopId ? { remoteDesktopId: selectedRemoteDesktopId } : {})}
              />
            </SettingRow>
          ) : null}

          {isGlobal && hasWslProject ? (
            <SettingRow
              anchorId="worktrees.wslBaseFolder"
              title={t`WSL base folder`}
              description={t`Worktree root for WSL projects (a Linux path).`}
            >
              <WorktreeBaseFolderField
                isWsl
                value={host.remote ? (host.settings?.wslWorktreeBasePath ?? "") : wslBasePath}
                onChange={(next) =>
                  host.remote ? host.update({ wslWorktreeBasePath: next }) : setWslBasePath(next)
                }
                {...(selectedRemoteDesktopId ? { remoteDesktopId: selectedRemoteDesktopId } : {})}
              />
            </SettingRow>
          ) : null}
        </SettingsGroup>
      )}
    </SettingsPage>
  );
}
