import { useEffect, useState, type ReactNode } from "react";
import {
  Check,
  Lock,
  LockOpen,
  RotateCcw,
  Save,
  Settings2,
  Square,
  UsersRound,
} from "lucide-react";
import { Separator } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/shallow";
import type { Thread, ThreadConfig, ToolCallPayload } from "@/shared/contracts";
import {
  MAX_CREW_ROLES,
  crewBindingFromSavedCrew,
  type CrewMemberSelection,
  type SavedCrew,
  type ThreadCrewBinding,
} from "@/shared/crew";
import {
  addRole,
  crewSummary,
  isCrewEdited,
  isCrewNameValid,
  isLeadEdited,
  isRoleEdited,
  leadSelectionOf,
  removeRole,
  resetBinding,
  saveAsNewCrew,
  saveToCrew,
  savedCrewFor,
  setPolicy,
  updateRole,
  type CrewRosterModel,
} from "@/renderer/components/crew/crewComposerModel";
import { useCrewHelperOptions } from "@/renderer/components/crew/crewHelperOptions";
import { useLeadHandoffConfirm } from "@/renderer/components/crew/LeadHandoffConfirm";
import { CREW_ROLE_TEMPLATE_DESCRIPTORS } from "@/renderer/components/crew/crewRoleTemplates";
import { CrewMemberRow } from "@/renderer/components/crew/CrewMemberRow";
import { HEADER_ICON_BUTTON_CLASS } from "@/renderer/components/crew/CrewRosterPanel";
import { AddCrewRoleMenu } from "@/renderer/components/crew/AddCrewRoleMenu";
import { Input } from "@/renderer/components/common/Input";
import { OptionMenu } from "@/renderer/components/common/OptionMenu";
import { filterHiddenModels, withModelVisible } from "@/shared/agentSelection";
import { modelVisibilityKey } from "@/renderer/components/common/ProviderModelMenu/parts/providerIdentity";
import { useHostAgentStatuses } from "@/renderer/hooks/useHostAgentStatuses";
import { useHostSetting } from "@/renderer/state/pairedHostSettings";
import { useAppStore } from "@/renderer/state/appStore";
import { useProject } from "@/renderer/state/useThread";
import { getRuntimeItemPayload } from "@/renderer/state/slices/runtimeEventSlice";
import { getRuntimeItemStoreSelector } from "./ChatPane/chatPaneSelectors";
import { selectActiveSubAgentParentItemIds } from "@/renderer/state/subAgentSelectors";
import { isCrossagentTool, readSubAgentType } from "./ChatPane/parts/items/toolDisplay";
import { AnimatedFraction } from "@/renderer/components/common/AnimatedNumber";
import { useCrewLibrary } from "@/renderer/state/crewLibrary";
import { changeThreadConfig } from "@/renderer/actions/threadRuntimeActions";
import { openCrewsSettings } from "@/renderer/actions/panelActions";
import { machineKeyForLocation } from "@/shared/machines";
import { patchConfigForModelChange } from "./buildModelPickerControls";
import { ThreadDocksPlacementToggle } from "./ThreadDocksPlacementToggle";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import {
  ThreadDockCollapseButton,
  ThreadDockHeader,
  ThreadDockIconButton,
  ThreadDockList,
  ThreadDockOlderRows,
  ThreadDockSection,
  partitionOlderAgentRows,
} from "./ThreadDockUI";

const EMPTY_OLDER_IDS: readonly string[] = Object.freeze([]);
const EMPTY_OLDER_FAILED: readonly boolean[] = Object.freeze([]);

export function CrewDockSection(props: {
  threadId: string;
  thread: Thread;
  binding: ThreadCrewBinding;
  runIds: readonly string[];
  /** Settled Crossagents runs kept in the crew dock (up to 4 inline when idle). */
  olderRunIds?: readonly string[];
  /** Parallel to `olderRunIds`: whether each settled run failed, resolved by the merged view. */
  olderRunFailed?: readonly boolean[];
  renderRun: (id: string, taskOnly: boolean) => ReactNode;
  showPlacementToggle: boolean;
}) {
  const { t } = useLingui();
  const project = useProject(props.thread.projectId);
  const location = project?.location;
  const resolvedHost =
    props.thread.remoteServerId ?? project?.remoteServerId ?? project?.location.remoteServerId;
  const statuses = useHostAgentStatuses(resolvedHost, location);
  const machineKey = machineKeyForLocation({
    ...(location ?? { kind: "native" }),
    ...(resolvedHost ? { remoteServerId: resolvedHost } : {}),
  });
  const { crews, upsertCrew } = useCrewLibrary(machineKey);
  const helperOptions = useCrewHelperOptions(machineKey);
  const leadHandoff = useLeadHandoffConfirm(props.thread);
  const saved = savedCrewFor(props.binding, crews);
  const lead = leadSelectionOf(props.thread.agentKind, props.thread.config);
  const effectiveAgentStatus = statuses.find((status) => status.kind === props.thread.agentKind);
  const hiddenModelsKey = modelVisibilityKey(
    props.thread.agentKind,
    props.thread.presentationMode,
    effectiveAgentStatus?.capabilities.runtimeLabel,
  );
  const hiddenModels = useHostSetting(isRemoteSession() ? undefined : resolvedHost, "hiddenModels");
  const hiddenModelIds = hiddenModels[hiddenModelsKey];

  const roleTemplates = CREW_ROLE_TEMPLATE_DESCRIPTORS.map(({ brief, label, ...template }) => ({
    ...template,
    label: t(label),
    ...(brief ? { brief: t(brief) } : {}),
  }));
  const defaultHelper = helperOptions.defaultSelectionFor(lead);

  const roleForRun = useAppStore(
    useShallow((state) =>
      Object.fromEntries(
        props.runIds.map((id) => {
          const item = getRuntimeItemStoreSelector(props.threadId, id)(state);
          const payload = item
            ? getRuntimeItemPayload<ToolCallPayload>(item, "tool_call")
            : undefined;
          const args =
            payload?.args && typeof payload.args === "object" && !Array.isArray(payload.args)
              ? (payload.args as Record<string, unknown>)
              : undefined;
          return [id, payload?.subAgentType ?? readSubAgentType(args)];
        }),
      ),
    ),
  );
  const roleKey = (label: string | undefined) => label?.trim().toLowerCase();
  // Normalized role keys of every live Crossagents run on the thread — the
  // active-item selector sees dismissed rows too, so a member's icon keeps
  // working after the user hides its run from this dock. The stop action
  // below stays scoped to the visible `runIds`.
  const runningRoleKeys = useAppStore(
    useShallow((state) => {
      const keys = new Set<string>();
      for (const id of selectActiveSubAgentParentItemIds(state, props.threadId)) {
        const item = getRuntimeItemStoreSelector(props.threadId, id)(state);
        const payload = item
          ? getRuntimeItemPayload<ToolCallPayload>(item, "tool_call")
          : undefined;
        if (!payload || !isCrossagentTool(payload)) continue;
        if (item?.state === "completed" && payload.status !== "running") continue;
        const args =
          payload.args && typeof payload.args === "object" && !Array.isArray(payload.args)
            ? (payload.args as Record<string, unknown>)
            : undefined;
        const key = roleKey(payload.subAgentType ?? readSubAgentType(args));
        if (key) keys.add(key);
      }
      return [...keys].sort();
    }),
  );
  const roleGroups = props.binding.roles.map((role) => ({
    role,
    ids: props.runIds.filter((id) => roleKey(roleForRun[id]) === roleKey(role.label)),
  }));
  const matchedIds = new Set(roleGroups.flatMap((group) => group.ids));
  const otherIds = props.runIds.filter((id) => !matchedIds.has(id));
  const completedCount = useAppStore(
    (state) =>
      props.runIds.filter((id) => {
        const item = getRuntimeItemStoreSelector(props.threadId, id)(state);
        const payload = item
          ? getRuntimeItemPayload<ToolCallPayload>(item, "tool_call")
          : undefined;
        return item?.state === "completed" && payload?.status !== "running";
      }).length,
  );
  const olderRunIds = props.olderRunIds ?? EMPTY_OLDER_IDS;
  const olderRunFailed = props.olderRunFailed ?? EMPTY_OLDER_FAILED;
  const {
    inlineIds: inlineOlderRunIds,
    hiddenIds: hiddenOlderRunIds,
    hiddenFailedCount,
    disclosureVariant,
  } = partitionOlderAgentRows(props.runIds.length > 0, olderRunIds, olderRunFailed);
  const runningIds = useAppStore(
    useShallow((state) =>
      props.runIds.filter((id) => {
        const item = getRuntimeItemStoreSelector(props.threadId, id)(state);
        const payload = item
          ? getRuntimeItemPayload<ToolCallPayload>(item, "tool_call")
          : undefined;
        return item?.state !== "completed" || payload?.status === "running";
      }),
    ),
  );
  const canStopRuns = !isRemoteSession();
  const [collapsed, setCollapsed] = useState(false);
  const [editingRoleId, setEditingRoleId] = useState<string | undefined>();
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const label = props.binding.name ?? t`Crew`;
  const differs = isCrewEdited(props.binding, lead, saved);

  useEffect(() => {
    if (!editingName) return;
    document.querySelector<HTMLInputElement>("input[data-crew-dock-name-input]")?.focus();
  }, [editingName]);

  // Mirrors the composer's lead-change path: a model switch rewrites the
  // model-dependent fields (context size, thinking) before the caller's overrides.
  function leadConfigFor(next: CrewMemberSelection): ThreadConfig {
    const modelPatch =
      next.model !== lead.model && effectiveAgentStatus
        ? patchConfigForModelChange(
            effectiveAgentStatus.capabilities,
            next.model,
            {
              ...(next.effort ? { effort: next.effort } : {}),
              ...(next.contextSize ? { contextSize: next.contextSize } : {}),
              ...(next.fast !== undefined ? { fast: next.fast } : {}),
            },
            props.thread.agentKind,
          )
        : { model: next.model };
    return {
      ...props.thread.config,
      ...modelPatch,
      effort: next.effort ?? "",
      fast: next.fast ?? false,
      ...(next.contextSize ? { contextSize: next.contextSize } : {}),
    };
  }

  const rosterModel: CrewRosterModel = {
    binding: props.binding,
    lead,
    ...(saved ? { savedCrew: saved } : {}),
    helperOptions,
    roleTemplates,
    leadProviders: effectiveAgentStatus
      ? leadHandoff.buildLeadProviders({
          kind: props.thread.agentKind,
          label: effectiveAgentStatus.label,
          ...(effectiveAgentStatus.icon ? { icon: effectiveAgentStatus.icon } : {}),
          capabilities: withModelVisible(
            filterHiddenModels(effectiveAgentStatus.capabilities, hiddenModelIds),
            effectiveAgentStatus.capabilities,
            lead.model,
          ),
          presentationMode: "gui" as const,
        })
      : [],
    ...(defaultHelper ? { defaultHelper } : {}),
    summary: crewSummary(
      helperOptions.modelLabelOf(lead),
      props.binding.roles,
      helperOptions.modelLabelOf,
    ),
    isDraft: false,
    isDisabled: !props.thread.canResumeWithConfig && props.thread.status !== "launching",
    onBindingChange: (next: ThreadCrewBinding) =>
      changeThreadConfig(props.threadId, { ...props.thread.config, crew: next }),
    onEditInSettings: () => openCrewsSettings(props.binding.crewId, machineKey),
    onLeadChange: (next: CrewMemberSelection) => {
      if (next.agentKind !== lead.agentKind) {
        leadHandoff.requestLeadHandoff(next, props.binding);
        return;
      }
      changeThreadConfig(props.threadId, leadConfigFor(next));
    },
    onSaveToCrew: (nextSaved: SavedCrew, nextBinding: ThreadCrewBinding) => {
      upsertCrew(nextSaved);
      changeThreadConfig(props.threadId, { ...props.thread.config, crew: nextBinding });
    },
    onSaveAsNewCrew: (nextSaved: SavedCrew, nextBinding: ThreadCrewBinding) => {
      upsertCrew(nextSaved);
      changeThreadConfig(props.threadId, { ...props.thread.config, crew: nextBinding });
    },
  };

  const saveOptions = [
    { id: "save-to", label: t`Save to ${saved?.name ?? label}` },
    { id: "save-as-new", label: t`Save as new crew:` },
  ];

  function handleReset() {
    if (!saved) return;
    const config =
      saved.lead.agentKind === lead.agentKind
        ? leadConfigFor({ ...saved.lead })
        : props.thread.config;
    changeThreadConfig(props.threadId, { ...config, crew: resetBinding(saved) });
    setEditingRoleId(undefined);
  }

  function handleSaveToCrew() {
    if (!saved) return;
    const nextSaved = saveToCrew(saved, props.binding, lead);
    rosterModel.onSaveToCrew(nextSaved, crewBindingFromSavedCrew(nextSaved));
  }

  function beginSaveAsNew() {
    setNameDraft(saved ? t`${saved.name} copy` : t`My crew`);
    setEditingName(true);
  }

  function commitSaveAsNew() {
    if (!isCrewNameValid(nameDraft)) return;
    const nextSaved = saveAsNewCrew(nameDraft, props.binding, lead);
    rosterModel.onSaveAsNewCrew(nextSaved, crewBindingFromSavedCrew(nextSaved));
    setEditingName(false);
  }

  function handleAddRole(selection: CrewMemberSelection) {
    const result = addRole(props.binding, roleTemplates, selection);
    if (!result.roleId) return;
    rosterModel.onBindingChange(result.binding);
    setEditingRoleId(result.roleId);
  }

  return (
    <>
      <ThreadDockSection placement="right" collapsed={collapsed}>
        {editingName ? (
          <div className="flex min-h-9 items-center gap-1.5 px-3 py-1">
            <Input
              data-crew-dock-name-input=""
              aria-label={t`Crew name`}
              maxLength={40}
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitSaveAsNew();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setEditingName(false);
                }
              }}
              variant="secondary"
              className="h-6 min-w-0 flex-1 text-xs font-semibold"
            />
            <ThreadDockIconButton
              label={t`Save`}
              isDisabled={!isCrewNameValid(nameDraft)}
              onPress={commitSaveAsNew}
            >
              <Check className="size-3.5" />
            </ThreadDockIconButton>
          </div>
        ) : (
          <ThreadDockHeader
            icon={UsersRound}
            title={label}
            collapse={{ collapsed, onToggle: () => setCollapsed(!collapsed) }}
            actions={
              <>
                {props.showPlacementToggle ? (
                  <ThreadDocksPlacementToggle placement="right" />
                ) : null}
                <ThreadDockIconButton
                  label={
                    props.binding.policy === "crew-only"
                      ? t`Crew only: automatic delegation uses this crew; you can request other agents`
                      : t`Crew first: may also use other agents`
                  }
                  tooltip={props.binding.policy === "crew-only" ? t`Crew only` : t`Crew first`}
                  ariaPressed={props.binding.policy === "crew-only"}
                  onPress={() =>
                    rosterModel.onBindingChange(
                      setPolicy(
                        props.binding,
                        props.binding.policy === "crew-only" ? "crew-first" : "crew-only",
                      ),
                    )
                  }
                >
                  {props.binding.policy === "crew-only" ? (
                    <Lock className="size-3.5" />
                  ) : (
                    <LockOpen className="size-3.5" />
                  )}
                </ThreadDockIconButton>
                {saved && differs ? (
                  <ThreadDockIconButton
                    label={t`Reset to ${saved.name}`}
                    tooltip={t`Reset to ${saved.name}`}
                    onPress={handleReset}
                  >
                    <RotateCcw className="size-3.5" />
                  </ThreadDockIconButton>
                ) : null}
                {saved && differs ? (
                  <OptionMenu
                    value=""
                    placeholder={t`Save`}
                    tooltip={t`Save`}
                    icon={<Save className="size-3.5" />}
                    iconOnly
                    options={saveOptions}
                    buttonVariant="ghost"
                    className={HEADER_ICON_BUTTON_CLASS}
                    onChange={(action) => {
                      if (action === "save-to") handleSaveToCrew();
                      else if (action === "save-as-new") beginSaveAsNew();
                    }}
                  />
                ) : !saved ? (
                  <ThreadDockIconButton
                    label={t`Save as crew:`}
                    tooltip={t`Save as crew:`}
                    onPress={beginSaveAsNew}
                  >
                    <Save className="size-3.5" />
                  </ThreadDockIconButton>
                ) : null}
                <ThreadDockIconButton
                  label={t`Edit crews in settings`}
                  tooltip={t`Edit crews in settings`}
                  onPress={() => rosterModel.onEditInSettings?.()}
                >
                  <Settings2 className="size-3.5" />
                </ThreadDockIconButton>
                <ThreadDockCollapseButton
                  collapsed={collapsed}
                  label={collapsed ? t`Expand ${label}` : t`Collapse ${label}`}
                  onPress={() => setCollapsed(!collapsed)}
                />
              </>
            }
          >
            {props.runIds.length > 0 || olderRunIds.length > 0 ? (
              <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-muted">
                {props.runIds.length > 0 ? (
                  <AnimatedFraction value={completedCount} total={props.runIds.length} />
                ) : (
                  olderRunIds.length
                )}
              </span>
            ) : null}
          </ThreadDockHeader>
        )}
        {!collapsed ? (
          <ThreadDockList placement="right" collapsed={false} gap="1">
            <div>
              <CrewMemberRow
                model={rosterModel}
                selection={lead}
                isLead
                isEdited={isLeadEdited(lead, saved)}
                isEditing={false}
                providerTone={
                  props.thread.status === "working" || props.thread.status === "launching"
                    ? "working"
                    : "active"
                }
                subProviderInMeta
                fallbackStatus={effectiveAgentStatus}
                onEditToggle={() => {}}
                onSelectionChange={rosterModel.onLeadChange}
                onRoleChange={() => {}}
                onRemoveRole={() => {}}
              />
              <Separator className="my-1 h-px w-full bg-[var(--hairline-soft)]" />
            </div>
            {roleGroups.map(({ role, ids }) => {
              // The icon tone tracks live runs on every client — including
              // runs dismissed from the visible list — while the stop action
              // itself is gated to local sessions and the rows still shown.
              const roleHasRunning = ids.some((id) => runningIds.includes(id));
              const hasRunning = canStopRuns && roleHasRunning;
              const roleIsRunning = runningRoleKeys.includes(roleKey(role.label) ?? "");
              return (
                <div key={role.id}>
                  <div>
                    <CrewMemberRow
                      model={rosterModel}
                      selection={role.selection}
                      role={role}
                      isLead={false}
                      isEdited={Boolean(saved && isRoleEdited(role, saved))}
                      isEditing={editingRoleId === role.id}
                      providerTone={roleIsRunning ? "working" : "active"}
                      subProviderInMeta
                      fallbackStatus={statuses.find((s) => s.kind === role.selection.agentKind)}
                      extraTrailing={
                        hasRunning ? (
                          <span className="opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                            <ThreadDockIconButton
                              danger
                              compact
                              label={t`Stop ${role.label} runs`}
                              tooltip={t`Stop ${role.label} runs`}
                              onPress={() =>
                                runningIds
                                  .filter((id) => ids.includes(id))
                                  .forEach((id) => {
                                    const runId = id.startsWith("sub:") ? id.slice(4) : id;
                                    void readBridge().cancelCrossagentRun({
                                      threadId: props.threadId,
                                      runId,
                                    });
                                  })
                              }
                            >
                              <Square className="size-3" />
                            </ThreadDockIconButton>
                          </span>
                        ) : null
                      }
                      onEditToggle={() =>
                        setEditingRoleId((current) => (current === role.id ? undefined : role.id))
                      }
                      onSelectionChange={(selection) =>
                        rosterModel.onBindingChange(
                          updateRole(props.binding, role.id, { selection }),
                        )
                      }
                      onRoleChange={(patch) => {
                        rosterModel.onBindingChange(updateRole(props.binding, role.id, patch));
                        if (patch.id && patch.id !== role.id) setEditingRoleId(patch.id);
                      }}
                      onRemoveRole={() => {
                        rosterModel.onBindingChange(removeRole(props.binding, role.id));
                        setEditingRoleId(undefined);
                      }}
                    />
                  </div>
                  {ids.length > 0 ? (
                    <div data-crew-role-runs={role.id} className="ml-[10px] min-w-0">
                      {ids.map((id) => props.renderRun(id, true))}
                    </div>
                  ) : null}
                </div>
              );
            })}
            <div className="pt-0.5">
              <AddCrewRoleMenu
                providers={helperOptions.providers}
                isDisabled={props.binding.roles.length >= MAX_CREW_ROLES}
                selectionFor={helperOptions.selectionFor}
                onAdd={handleAddRole}
              />
            </div>
            {otherIds.length > 0 ? (
              <div>
                <div className="px-1.5 pb-0.5 pt-2 text-[11px] font-medium text-muted">
                  {t`Other agents`}
                </div>
                <div data-crew-role-runs="other" className="min-w-0">
                  {otherIds.map((id) => props.renderRun(id, false))}
                </div>
              </div>
            ) : null}
            {inlineOlderRunIds.map((id) => props.renderRun(id, false))}
            {hiddenOlderRunIds.length > 0 ? (
              <li className="list-none pt-1">
                <ThreadDockOlderRows
                  key={disclosureVariant}
                  variant={disclosureVariant}
                  count={hiddenOlderRunIds.length}
                  failedCount={hiddenFailedCount}
                >
                  {hiddenOlderRunIds.map((id) => props.renderRun(id, false))}
                </ThreadDockOlderRows>
              </li>
            ) : null}
          </ThreadDockList>
        ) : null}
      </ThreadDockSection>
      {leadHandoff.confirmDialog}
    </>
  );
}
