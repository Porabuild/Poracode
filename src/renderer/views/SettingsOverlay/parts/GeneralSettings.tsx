import { startTransition } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { NewThreadMode } from "@/shared/contracts";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { isRemoteSession, isWindows } from "@/renderer/bridge";
import type { AiContentLanguage, LocaleSetting } from "@/shared/locale";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { aiLanguageOptions, localeOptions } from "@/renderer/i18n/locales";
import { Button } from "@heroui/react";
import { MultiSelect, Select, ToggleSwitch } from "@/renderer/components/common";
import { isIosInstallBrowser, promptInstall, useCanInstall } from "@/renderer/pwa/install";
import { SettingRow, SettingsGroup, SettingsPage, SettingsSection } from "./SettingsForm";
import {
  keepAwakeConditionOptions,
  newThreadModeOptions,
  resolveKeepAwakeSelection,
  useLocalizedOptions,
} from "./settingsOptions";
import { SidebarShortcutsSelector } from "./SidebarShortcutsSelector";

export function GeneralSettings() {
  const { t } = useLingui();
  const compactLayout = useCompactLayout();
  const locale = useSharedSettings((state) => state.locale);
  const setLocale = useSharedSettings((state) => state.setLocale);
  const gitTextLanguage = useSharedSettings((state) => state.gitTextLanguage);
  const setGitTextLanguage = useSharedSettings((state) => state.setGitTextLanguage);
  const preventSleepWhen = useSharedSettings((state) => state.preventSleepWhen);
  const setPreventSleepWhen = useSharedSettings((state) => state.setPreventSleepWhen);
  const preventScreenLockWhen = useSharedSettings((state) => state.preventScreenLockWhen);
  const setPreventScreenLockWhen = useSharedSettings((state) => state.setPreventScreenLockWhen);
  const closeToTray = useSharedSettings((state) => state.closeToTray);
  const setCloseToTray = useSharedSettings((state) => state.setCloseToTray);
  const launchAtStartup = useSharedSettings((state) => state.launchAtStartup);
  const setLaunchAtStartup = useSharedSettings((state) => state.setLaunchAtStartup);
  const startMinimized = useSharedSettings((state) => state.startMinimized);
  const setStartMinimized = useSharedSettings((state) => state.setStartMinimized);
  const newThreadMode = useSharedSettings((state) => state.newThreadMode);
  const setNewThreadMode = useSharedSettings((state) => state.setNewThreadMode);
  const rightPanelFollowsThread = usePanelStore((state) => state.rightPanelFollowsThread);
  const setRightPanelFollowsThread = usePanelStore((state) => state.setRightPanelFollowsThread);
  const homeScopeEnabled = useSharedSettings((state) => state.homeScopeEnabled);
  const setHomeScopeEnabled = useSharedSettings((state) => state.setHomeScopeEnabled);
  const newsLineEnabled = useSharedSettings((state) => state.newsLineEnabled);
  const setNewsLineEnabled = useSharedSettings((state) => state.setNewsLineEnabled);
  const newsLineActivity = useSharedSettings((state) => state.newsLineActivity);
  const setNewsLineActivity = useSharedSettings((state) => state.setNewsLineActivity);
  const editorLspEnabled = useSharedSettings((state) => state.editorLspEnabled);
  const setEditorLspEnabled = useSharedSettings((state) => state.setEditorLspEnabled);
  const remote = isRemoteSession();
  const windows = !remote && isWindows();
  const canInstallApp = useCanInstall();
  const showIosInstallHelp = remote && isIosInstallBrowser();

  const newThreadOptions = useLocalizedOptions(newThreadModeOptions);
  const keepAwakeOptions = useLocalizedOptions(keepAwakeConditionOptions);
  const keepAwakeSummary = (conditions: readonly string[]) =>
    conditions.length === 0
      ? t({ message: "Never", comment: "Keep-awake setting with no conditions selected" })
      : keepAwakeOptions
          .filter((option) => conditions.includes(option.id))
          .map((option) => option.label)
          .join(", ");
  const resolvedLocaleOptions = localeOptions.map((option) => ({
    id: option.id,
    label: typeof option.label === "string" ? option.label : t(option.label),
  }));
  const resolvedAiLanguageOptions = aiLanguageOptions.map((option) => ({
    id: option.id,
    label: typeof option.label === "string" ? option.label : t(option.label),
  }));

  return (
    <SettingsPage title={t`General`}>
      {remote && (canInstallApp || showIosInstallHelp) ? (
        <SettingsGroup>
          <SettingRow
            title={t`Install app`}
            description={
              showIosInstallHelp ? (
                <Trans>In Safari, tap Share, then Add to Home Screen.</Trans>
              ) : (
                <Trans>Install Poracode for faster access and offline launch.</Trans>
              )
            }
          >
            {canInstallApp ? (
              <Button variant="tertiary" size="sm" onPress={() => void promptInstall()}>
                <Trans>Install</Trans>
              </Button>
            ) : (
              <span />
            )}
          </SettingRow>
        </SettingsGroup>
      ) : null}

      <SettingsSection title={t`Language`}>
        <SettingsGroup>
          <SettingRow
            anchorId="general.language"
            title={t`Language`}
            description={<Trans>Interface display language.</Trans>}
          >
            <Select
              aria-label={t`Language`}
              className="w-[180px] shrink-0"
              options={resolvedLocaleOptions}
              value={locale}
              onChange={(value) => {
                startTransition(() => {
                  setLocale(value as LocaleSetting);
                });
              }}
            />
          </SettingRow>

          <SettingRow
            anchorId="general.commitPrLanguage"
            title={t`Commit & PR language`}
            description={<Trans>Language for AI-generated commits and pull requests.</Trans>}
          >
            <Select
              aria-label={t`Commit & PR language`}
              className="w-[180px] shrink-0"
              options={resolvedAiLanguageOptions}
              value={gitTextLanguage}
              onChange={(value) => setGitTextLanguage(value as AiContentLanguage)}
            />
          </SettingRow>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title={t`Workspace & interface`}>
        <SettingsGroup>
          {!compactLayout && (
            <SettingRow
              anchorId="general.defaultNewThread"
              title={t`Default new thread`}
              description={<Trans>Open new threads as a full page or a side-by-side panel.</Trans>}
            >
              <Select
                aria-label={t`Default new thread`}
                className="w-[180px] shrink-0"
                options={newThreadOptions}
                value={newThreadMode}
                onChange={(value) => {
                  startTransition(() => {
                    setNewThreadMode(value as NewThreadMode);
                  });
                }}
              />
            </SettingRow>
          )}

          {!compactLayout && (
            <SettingRow
              anchorId="general.rightPanelFollowsThread"
              title={t`Sync right panel to active thread`}
              description={<Trans>Follow the focused thread's project and worktree.</Trans>}
            >
              <ToggleSwitch
                aria-label={t`Sync right panel to active thread`}
                isSelected={rightPanelFollowsThread}
                onChange={(selected) => {
                  startTransition(() => {
                    setRightPanelFollowsThread(selected);
                  });
                }}
              />
            </SettingRow>
          )}

          <SettingRow
            anchorId="general.homeScope"
            title={t`Home scope`}
            description={<Trans>Show a projectless Home scope for OS-level agent sessions.</Trans>}
          >
            <ToggleSwitch
              aria-label={t`Home scope`}
              isSelected={homeScopeEnabled}
              onChange={(selected) => {
                startTransition(() => {
                  setHomeScopeEnabled(selected);
                });
              }}
            />
          </SettingRow>

          <SettingRow
            anchorId="general.sidebarShortcuts"
            title={t`Sidebar shortcuts`}
            description={<Trans>Choose which shortcuts appear in the sidebar footer.</Trans>}
          >
            <SidebarShortcutsSelector />
          </SettingRow>

          <SettingRow
            anchorId="general.newsLine"
            title={t`News line`}
            description={<Trans>Show updates and tips below the new-thread composer.</Trans>}
          >
            <ToggleSwitch
              aria-label={t`News line`}
              isSelected={newsLineEnabled}
              onChange={(selected) => {
                startTransition(() => {
                  setNewsLineEnabled(selected);
                });
              }}
            />
          </SettingRow>

          {newsLineEnabled ? (
            <SettingRow
              anchorId="general.newsLineActivity"
              title={t`Activity highlights`}
              description={
                <Trans>
                  Include your streaks, prompt counts, and usage limits in the news line.
                </Trans>
              }
            >
              <ToggleSwitch
                aria-label={t`Activity highlights`}
                isSelected={newsLineActivity}
                onChange={(selected) => {
                  startTransition(() => {
                    setNewsLineActivity(selected);
                  });
                }}
              />
            </SettingRow>
          ) : null}
        </SettingsGroup>
      </SettingsSection>

      {!remote && (
        <SettingsSection title={t`System`}>
          <SettingsGroup>
            {windows && (
              <SettingRow
                anchorId="general.launchAtStartup"
                title={t`Launch at startup`}
                description={<Trans>Start Poracode when signing in to Windows.</Trans>}
              >
                <ToggleSwitch
                  aria-label={t`Launch at startup`}
                  isSelected={launchAtStartup}
                  onChange={(selected) => {
                    startTransition(() => {
                      setLaunchAtStartup(selected);
                    });
                  }}
                />
              </SettingRow>
            )}

            {windows && (
              <SettingRow
                anchorId="general.startMinimized"
                title={t`Start minimized`}
                description={<Trans>Launch directly into the system tray.</Trans>}
              >
                <ToggleSwitch
                  aria-label={t`Start minimized`}
                  isSelected={startMinimized}
                  onChange={(selected) => {
                    startTransition(() => {
                      setStartMinimized(selected);
                    });
                  }}
                />
              </SettingRow>
            )}

            <SettingRow
              anchorId="general.closeToTray"
              title={t`Close to tray`}
              description={<Trans>Keep running in the system tray when closing the window.</Trans>}
            >
              <ToggleSwitch
                aria-label={t`Close to tray`}
                isSelected={closeToTray}
                onChange={(selected) => {
                  startTransition(() => {
                    setCloseToTray(selected);
                  });
                }}
              />
            </SettingRow>

            <SettingRow
              anchorId="general.preventSleep"
              title={t`Prevent system sleep`}
              description={
                <Trans>Keep the system awake while selected conditions are active.</Trans>
              }
            >
              <MultiSelect
                aria-label={t`Prevent system sleep`}
                className="w-[240px] shrink-0"
                options={keepAwakeOptions}
                value={preventSleepWhen}
                summary={keepAwakeSummary(preventSleepWhen)}
                onChange={(value) => {
                  startTransition(() => {
                    setPreventSleepWhen(resolveKeepAwakeSelection(preventSleepWhen, value));
                  });
                }}
              />
            </SettingRow>

            <SettingRow
              anchorId="general.preventScreenLock"
              title={t`Prevent screen lock`}
              description={
                <Trans>Keep the display awake while selected conditions are active.</Trans>
              }
            >
              <MultiSelect
                aria-label={t`Prevent screen lock`}
                className="w-[240px] shrink-0"
                options={keepAwakeOptions}
                value={preventScreenLockWhen}
                summary={keepAwakeSummary(preventScreenLockWhen)}
                onChange={(value) => {
                  startTransition(() => {
                    setPreventScreenLockWhen(
                      resolveKeepAwakeSelection(preventScreenLockWhen, value),
                    );
                  });
                }}
              />
            </SettingRow>

            <SettingRow
              anchorId="general.editorLsp"
              title={t`Editor LSP`}
              description={<Trans>Language server completions, types, and diagnostics.</Trans>}
            >
              <ToggleSwitch
                aria-label={t`Editor LSP`}
                isSelected={editorLspEnabled}
                onChange={(selected) => {
                  startTransition(() => {
                    setEditorLspEnabled(selected);
                  });
                }}
              />
            </SettingRow>
          </SettingsGroup>
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
