import { useState } from "react";
import type { ReactNode } from "react";
import { Button, Disclosure, toast } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { ToggleSwitch } from "@/renderer/components/common";
import type { ComposerMcpConfigKey } from "@/renderer/components/composer/composerMcpServers";
import { mcpTransportSummary } from "@/renderer/components/mcp/mcpFormUtils";
import { sharedSettingsServerPersistence } from "@/renderer/components/mcp/mcpServersMutation";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { friendlyError } from "@/shared/messages";
import { SettingRow } from "@/renderer/views/SettingsOverlay/parts/SettingsForm";
import {
  useAgentSettingsHost,
  useHostAgentSettingValues,
  useHostSettingsReady,
} from "./AgentSettingsHostContext";

type CustomMcpServers = ReturnType<typeof useSharedSettings.getState>["mcpServers"];
const EMPTY_CUSTOM_MCP: CustomMcpServers = [];

/**
 * Poracode's own built-in MCP servers. They are host features rather than
 * provider features, so any agent panel that opts into this section offers the
 * same set.
 */
const BUILT_IN_MCP_KEYS = [
  "browserMcp",
  "crossagentMcp",
  "chromeMcp",
  "computerUse",
] as const satisfies readonly (ComposerMcpConfigKey | "computerUse")[];
type BuiltInMcpKey = (typeof BUILT_IN_MCP_KEYS)[number];

function readMcpSettings(
  settings: Readonly<Record<string, boolean | string>> | undefined,
): Record<BuiltInMcpKey, boolean> {
  return {
    browserMcp: settings?.browserMcp === true,
    // Delegation is routed back through the agent's own session, so it is safe
    // by default. An explicit false remains an opt-out for users who do not
    // want delegation.
    crossagentMcp: settings?.crossagentMcp !== false,
    chromeMcp: settings?.chromeMcp === true,
    computerUse: settings?.computerUse === true,
  };
}

/**
 * Collapsible built-in + configured MCP server list with a staged Save, shared
 * by the agent settings panels that manage MCP servers themselves. The caller
 * supplies the description because only it knows how its own threads pick the
 * change up.
 */
export function ProviderMcpServersSection(props: { agentKind: string; description: ReactNode }) {
  const { t } = useLingui();
  const { agentKind } = props;
  const settingsHost = useAgentSettingsHost();
  const ready = useHostSettingsReady();

  // MCP servers are staged locally so a batch of toggles applies to running
  // directory instances with a single Save.
  const savedMcp = readMcpSettings(useHostAgentSettingValues(agentKind));
  const savedCustomMcp = useSharedSettings((state) =>
    settingsHost.isRemote ? EMPTY_CUSTOM_MCP : (state.mcpServers ?? EMPTY_CUSTOM_MCP),
  );
  const [mcpBaseline, setMcpBaseline] = useState(savedMcp);
  const [draftMcp, setDraftMcp] = useState(savedMcp);
  const [customMcpBaseline, setCustomMcpBaseline] = useState(savedCustomMcp);
  const [draftCustomMcp, setDraftCustomMcp] = useState(savedCustomMcp);
  const [mcpSaving, setMcpSaving] = useState(false);

  const customMcpDirty =
    !settingsHost.isRemote &&
    (draftCustomMcp.length !== customMcpBaseline.length ||
      draftCustomMcp.some((server, index) => server.enabled !== customMcpBaseline[index]?.enabled));
  const mcpDirty =
    customMcpDirty || BUILT_IN_MCP_KEYS.some((key) => draftMcp[key] !== mcpBaseline[key]);

  // Re-sync staged baselines when switching hosts or when a remote host's
  // settings document finishes loading while the form is still clean.
  const savedSyncKey = `${settingsHost.key}:${ready ? "ready" : "loading"}:${JSON.stringify(savedMcp)}`;
  const [prevHostKey, setPrevHostKey] = useState(settingsHost.key);
  const [prevSyncKey, setPrevSyncKey] = useState(savedSyncKey);
  const [prevCustomMcp, setPrevCustomMcp] = useState(savedCustomMcp);
  if (
    prevHostKey !== settingsHost.key ||
    prevSyncKey !== savedSyncKey ||
    prevCustomMcp !== savedCustomMcp
  ) {
    setPrevCustomMcp(savedCustomMcp);
    const switchedHost = prevHostKey !== settingsHost.key;
    setPrevHostKey(settingsHost.key);
    setPrevSyncKey(savedSyncKey);
    if (switchedHost || !mcpDirty) {
      setMcpBaseline(savedMcp);
      setDraftMcp(savedMcp);
      setCustomMcpBaseline(savedCustomMcp);
      setDraftCustomMcp(savedCustomMcp);
    }
  }

  const builtInMcpCount = BUILT_IN_MCP_KEYS.length;
  const isDisabled = mcpSaving || !ready || !settingsHost.isOnline;

  const saveMcpSettings = async () => {
    if (isDisabled) return;
    setMcpSaving(true);
    try {
      const builtInUpdates: Record<string, boolean> = {};
      for (const key of BUILT_IN_MCP_KEYS) {
        if (draftMcp[key] !== mcpBaseline[key]) {
          builtInUpdates[key] = draftMcp[key];
        }
      }
      if (!settingsHost.isRemote && customMcpDirty) {
        await sharedSettingsServerPersistence().saveServers(draftCustomMcp, customMcpBaseline);
        setCustomMcpBaseline(draftCustomMcp);
      }
      if (Object.keys(builtInUpdates).length > 0) {
        // Persist settings before reloading so the host supervisor reads the updated flags.
        await settingsHost.saveAgentSettings(agentKind, builtInUpdates);
      }
      await settingsHost.callProcedure("reloadAgentMcpServers", { agentKind });
      setMcpBaseline(draftMcp);
      toast.success(t`MCP servers updated.`);
    } catch (error) {
      toast.danger(friendlyError(error));
    } finally {
      setMcpSaving(false);
    }
  };

  return (
    <div className="border-t border-border/10 pt-3">
      <div className="flex items-start gap-4">
        <Disclosure className="min-w-0 flex-1">
          <Disclosure.Heading>
            <Disclosure.Trigger className="flex w-full min-w-0 items-start gap-3 py-1 text-left">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">
                  <Trans>MCP servers</Trans>
                </p>
                <p className="text-xs text-muted">{props.description}</p>
              </div>
              <span className="rounded-full bg-foreground/10 px-2 py-0.5 text-xs tabular-nums text-muted">
                {builtInMcpCount + (settingsHost.isRemote ? 0 : draftCustomMcp.length)}
              </span>
              <Disclosure.Indicator className="mt-1 size-3.5 shrink-0 text-muted" />
            </Disclosure.Trigger>
          </Disclosure.Heading>

          <Disclosure.Content>
            <Disclosure.Body className="space-y-3 pt-2">
              <div className="space-y-0.5">
                <McpToggleRow
                  title={t`Browser`}
                  description={<Trans>Poracode's built-in browser tools.</Trans>}
                  isSelected={draftMcp.browserMcp}
                  isDisabled={isDisabled}
                  onChange={(value) =>
                    setDraftMcp((current) => ({ ...current, browserMcp: value }))
                  }
                />
                <McpToggleRow
                  title={t`Crossagents`}
                  description={<Trans>Delegate work to other AI agents.</Trans>}
                  isSelected={draftMcp.crossagentMcp}
                  isDisabled={isDisabled}
                  onChange={(value) =>
                    setDraftMcp((current) => ({ ...current, crossagentMcp: value }))
                  }
                />
                <McpToggleRow
                  title={t`Chrome`}
                  description={<Trans>Control an external Chrome browser.</Trans>}
                  isSelected={draftMcp.chromeMcp}
                  isDisabled={isDisabled}
                  onChange={(value) => setDraftMcp((current) => ({ ...current, chromeMcp: value }))}
                />
                <McpToggleRow
                  title={t`Computer Use`}
                  description={<Trans>Control the desktop.</Trans>}
                  isSelected={draftMcp.computerUse}
                  isDisabled={isDisabled}
                  onChange={(value) =>
                    setDraftMcp((current) => ({ ...current, computerUse: value }))
                  }
                />
              </div>

              {!settingsHost.isRemote ? (
                <div className="border-t border-border/10 pt-3">
                  <div className="mb-1 flex items-baseline gap-2">
                    <p className="text-xs font-semibold text-foreground">
                      <Trans>Configured MCP servers</Trans>
                    </p>
                    <span className="text-xs tabular-nums text-muted">{draftCustomMcp.length}</span>
                  </div>
                  {draftCustomMcp.length === 0 ? (
                    <p className="py-2 text-[11px] text-muted/60">
                      <Trans>No configured MCP servers yet</Trans>
                    </p>
                  ) : (
                    <div className="space-y-0.5">
                      {draftCustomMcp.map((server) => (
                        <McpToggleRow
                          key={server.id}
                          title={server.name}
                          description={
                            <span className="truncate font-mono text-[11px]">
                              {server.description || mcpTransportSummary(server.transport)}
                            </span>
                          }
                          ariaLabel={
                            server.enabled ? t`Disable ${server.name}` : t`Enable ${server.name}`
                          }
                          isSelected={server.enabled}
                          isDisabled={isDisabled}
                          onChange={(enabled) =>
                            setDraftCustomMcp((current) =>
                              current.map((item) =>
                                item.id === server.id ? { ...item, enabled } : item,
                              ),
                            )
                          }
                        />
                      ))}
                    </div>
                  )}
                </div>
              ) : null}
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>

        <Button
          size="sm"
          variant="primary"
          className="h-7 min-h-7 shrink-0 px-3 text-[11px]"
          aria-label={t`Save MCP servers`}
          isDisabled={!mcpDirty || isDisabled}
          isPending={mcpSaving}
          onPress={() => void saveMcpSettings()}
        >
          <Trans>Save</Trans>
        </Button>
      </div>
    </div>
  );
}

function McpToggleRow(props: {
  title: string;
  description: ReactNode;
  ariaLabel?: string;
  isSelected: boolean;
  isDisabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <SettingRow title={props.title} description={props.description} className="py-1.5">
      <ToggleSwitch
        aria-label={props.ariaLabel ?? props.title}
        isSelected={props.isSelected}
        isDisabled={props.isDisabled === true}
        size="sm"
        onChange={props.onChange}
      />
    </SettingRow>
  );
}
