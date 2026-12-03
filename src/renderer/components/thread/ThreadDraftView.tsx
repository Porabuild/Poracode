import { isRetiredPickerKind } from "@/renderer/components/providers/providerManifest";
import { composerDraftStorage } from "@/renderer/state/composerDraftStorage";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type {
  AgentStatus,
  Project,
  ProjectDraftConfig,
  ProviderDraftConfig,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { HOME_PROJECT_NAME, isHomeProject } from "@/shared/homeScope";
import { defaultSharedSettings } from "@/shared/settings";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { resolveNewThreadMcpConfig } from "@/shared/contracts";
import { useImplicitMcpServers } from "@/renderer/components/composer/implicitMcpServers";
import { getConfigNormalizer } from "@/renderer/components/providers/providerComposer";
import { composerRuntimeRequirement } from "@/renderer/components/providers/composerRuntimeRequirement";
import { useGitStore } from "@/renderer/state/gitStore";
import { openCrewsSettings } from "@/renderer/actions/panelActions";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { modelVisibilityKey } from "@/renderer/components/common/ProviderModelMenu/parts/providerIdentity";
import type { ProviderModelSelection } from "@/renderer/components/common/ProviderModelMenu/parts/types";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePairedHostSettings } from "@/renderer/state/pairedHostSettings";
import { useCrewLibrary } from "@/renderer/state/crewLibrary";
import type { DraftContent } from "@/renderer/state/slices/types";
import { useAppStore } from "@/renderer/state/appStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useAgentSlashCommandCatalog } from "@/renderer/hooks/useAgentSlashCommandCatalog";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { dispatchProjectDraftConfig } from "@/renderer/state/managedRootCatalog/rootCatalogIntents";
import {
  capabilitiesForPresentation,
  filterHiddenModels,
  resolveComposerPresentationMode,
  supportsWorkflowMode,
} from "@/shared/agentSelection";
import { normalizeProviderModelConfig } from "@/renderer/components/providers/modelConfig";
import type { ProviderModelPreference } from "@/shared/settings";
import {
  appendProviderComposerControls,
  buildModelPickerControls,
  buildProviderModelMenuProviders,
  patchConfigForModelChange,
  resolveModelSelectionEdit,
} from "./buildModelPickerControls";
import {
  modelFamilyForModel,
  resolveFamilyPresentationTransition,
} from "@/shared/modelFamilySelection";
import { i18n } from "@/renderer/i18n/i18n";
import { machineKeyForLocation } from "@/shared/machines";
import {
  agentWithCapabilities,
  runtimeVariantForDraft,
  formatAgentList,
  resolveContextSizeValue,
  resolveEffortValue,
  resolveFastValue,
  resolveModelValue,
  resolveApprovalPolicyValue,
  resolvePreferredAgentKind,
  resolveProviderDraftConfig,
  resolveProviderModelPreference,
  resolveSavedProviderDraftConfig,
  resolveThinkingValue,
  launchSelectionFields,
} from "./threadDraftViewHelpers";
import { composerSelectionEvent, type ComposerSelectionOrigin } from "./composerSelectionMutation";
import { applyThreadConfigMutation, type SelectionMutationEvent } from "@/shared/selectionBinding";
import { isThreadConfigEqual } from "@/shared/contracts/config";
import {
  canLeadCrew,
  crewBindingFromSavedCrew,
  isThreadConfigCrewEqual,
  type CrewMemberSelection,
  type SavedCrew,
  type ThreadCrewBinding,
} from "@/shared/crew";
import { friendlyError } from "@/shared/messages";
import { NewsLine } from "@/renderer/components/newsLine/NewsLine";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { PresentationModeTabs } from "./PresentationModeTabs";
import { ProjectSwitchMenu } from "./ProjectSwitchMenu";
import {
  ThreadDraftComposerArea,
  type DraftStartInput,
  type DraftStartResult,
} from "./ThreadDraftComposerArea";
import { applyCrewComposerControls } from "@/renderer/components/crew/applyCrewComposerControls";
import {
  CREW_ROLE_TEMPLATE_DESCRIPTORS,
  DEFAULT_CREW_ROLE_ID,
} from "@/renderer/components/crew/crewRoleTemplates";
import {
  crewPickerEntry,
  crewSummary,
  crewModelLabelOf,
  draftCrewFromConfig,
  leadSelectionOf,
  newCrewBinding,
  savedCrewFor,
} from "@/renderer/components/crew/crewComposerModel";
import { useCrewHelperOptions } from "@/renderer/components/crew/crewHelperOptions";
import { useSavedCrewLead } from "@/renderer/components/crew/useSavedCrewLead";
import {
  ThreadDraftCompactHeader,
  ThreadDraftDropIndicators,
  ThreadDraftHero,
  type ThreadDraftDropIndicator,
} from "./ThreadDraftChrome";
import {
  projectDraftWithCrew,
  useStableComposerAnchor,
  withoutDraftCrew,
} from "./draftViewHelpers";

export function ThreadDraftView(props: {
  project: Project;
  agentStatuses: AgentStatus[];
  /**
   * True when the supervisor hasn't yet returned agent statuses for this
   * project's environment (first launch, no cache).  The composer shows a
   * "Detecting agents…" placeholder instead of the "No supported agents"
   * prompt while this is true.
   */
  isDetectingAgents?: boolean;
  lastDraftConfig?: ProjectDraftConfig;
  /** Isolated selection state (e.g. Side Chat) that does not mutate project/global defaults. */
  draftSelection?: {
    initial: {
      agentKind: AgentStatus["kind"];
      agentInstanceId?: string | undefined;
      config: ThreadConfig;
    };
    onChange?: (selection: {
      agentKind: AgentStatus["kind"];
      agentInstanceId?: string | undefined;
      config: ThreadConfig;
    }) => void;
  };
  isolatedDraft?: {
    composerId: string;
    initialContent?: DraftContent;
    onChange?: (content: DraftContent) => void;
  };
  composerVariant?: "draft" | "active";
  submitLabel?: string;
  hideHero?: boolean;
  compact?: boolean;
  /** Bottom-anchored embedded chat draft: structured providers, no workspace controls. */
  chatOnly?: boolean;
  quickComposer?: boolean;
  composerPlaceholder?: string;
  restoreWorktreeSelectionToken?: number;
  /**
   * Override whether unmodified Enter submits instead of inserting a newline.
   * Defaults to submit on desktop (Electron and desktop PWA) and newline on
   * compact/mobile PWA.
   */
  submitOnEnter?: boolean;
  /** Override mount autofocus for embedded draft-composer surfaces. */
  autoFocusComposer?: boolean;
  /**
   * True while this surface's submission is in flight. A pending submission
   * must stay mounted through connection changes so its failure checkpoint can
   * still recover the submitted editor content.
   */
  submissionPending?: boolean;
  pickFiles?: () => Promise<string[] | null>;
  importFiles?: (files: readonly File[]) => Promise<string[]>;

  paneAlign?: "left" | "center" | "right";
  showCloseButton?: boolean;
  isDragging?: boolean;
  dropIndicator?: ThreadDraftDropIndicator;
  paneIndex?: number;
  paneCount?: number;
  /**
   * True when this draft pane sits in the top-left and there is no group header
   * above it. Adds a class so CSS can pad the header to clear the macOS
   * traffic-light controls when the sidebar is collapsed.
   */
  headerNeedsTrafficLightPad?: boolean | undefined;
  /** Pane id when rendered as a draft pane; absent for the top-level draft view. */
  paneId?: string | undefined;
  droppableRef?: React.RefObject<HTMLDivElement | null>;
  onClose?: (() => void) | undefined;
  dragHandleRef?: React.RefCallback<Element>;
  onProjectChange?: (projectId: string) => void;
  onStart: (input: DraftStartInput) => DraftStartResult | Promise<DraftStartResult>;
}) {
  const {
    project,
    agentStatuses,
    lastDraftConfig: suppliedLastDraftConfig,
    onStart,
    headerNeedsTrafficLightPad = false,
  } = props;
  const isIsolatedSelection = props.draftSelection !== undefined;
  const isolatedSelectionRef = useRef(props.draftSelection);
  isolatedSelectionRef.current = props.draftSelection;
  const initialIsolatedSelection = props.draftSelection?.initial;
  const isolatedLastDraftConfig = useMemo<ProjectDraftConfig | undefined>(
    () =>
      initialIsolatedSelection
        ? {
            ...initialIsolatedSelection.config,
            agentKind: initialIsolatedSelection.agentKind,
            worktreeMode: false,
          }
        : undefined,
    [initialIsolatedSelection],
  );
  const lastDraftConfig: ProjectDraftConfig | undefined = isIsolatedSelection
    ? isolatedLastDraftConfig
    : (composerDraftStorage()?.selection("project", project.id) ?? suppliedLastDraftConfig);
  const implicitMcpServers = useImplicitMcpServers();
  const gitBranch = useGitStore((s) => s.statuses[project.id]?.branch);
  const remoteSession = isRemoteSession();
  const settingsHost = remoteSession ? undefined : project.location.remoteServerId;
  const remoteDraft = remoteSession || project.remoteServerId !== undefined;
  const pairedHostSettings = usePairedHostSettings(settingsHost);
  const localDisabledAgents = useSharedSettings((settings) => settings.disabledAgents);
  const localHiddenModels = useSharedSettings((settings) => settings.hiddenModels);
  const disabledAgents = settingsHost
    ? (pairedHostSettings?.settings?.disabledAgents ?? defaultSharedSettings.disabledAgents)
    : localDisabledAgents;
  const hiddenModels = settingsHost
    ? (pairedHostSettings?.settings?.hiddenModels ?? defaultSharedSettings.hiddenModels)
    : localHiddenModels;
  const crewMachineKey = machineKeyForLocation(project.location);
  const { crews: savedCrews, upsertCrew } = useCrewLibrary(crewMachineKey);
  const helperOptions = useCrewHelperOptions(crewMachineKey);
  const sharedSettingsHydrated = useSharedSettings((s) => s.sharedSettingsHydrated);
  const newsLineEnabled = useSharedSettings((s) => s.newsLineEnabled);
  const draftVisit = useAppStore((s) => s.draftVisit);
  const compactLayout = useCompactLayout();
  const isHomeScope = isHomeProject(project);
  const scopeLabel = isHomeScope ? HOME_PROJECT_NAME : undefined;
  const remoteConnection = useRemoteServersStore((state) => {
    const { remoteServerId } = project;
    if (!remoteServerId) return "local";
    // Projected projects carry the CONNECTION key, which for a host-owned
    // environment is the locally minted id, not the child host identity.
    if (!state.servers.some((server) => remoteConnectionKey(server) === remoteServerId)) {
      return "missing";
    }
    return state.runtime[remoteServerId]?.status ?? "connecting";
  });
  const hostUpdateRestarting = useRemoteServersStore((state) =>
    project.remoteServerId ? state.hostUpdateRestarts[project.remoteServerId] !== undefined : false,
  );
  const remoteConnectionMessage = useRemoteServersStore((state) =>
    project.remoteServerId ? state.runtime[project.remoteServerId]?.message : undefined,
  );
  const awaitingHostVisibility =
    settingsHost !== undefined && remoteConnection === "online" && !pairedHostSettings;

  // Debugging showed config-only edits were rebuilding the provider/model
  // payload. Keep the installed-agent list stable unless the source inputs
  // actually change.
  const installedAgents = useMemo(
    () =>
      agentStatuses.filter(
        (status) =>
          status.installed &&
          !isRetiredPickerKind(status.kind) &&
          status.capabilities.presentationModes?.length !== 0 &&
          !disabledAgents.includes(status.kind) &&
          (!props.chatOnly ||
            (
              status.capabilities.presentationModes ?? [status.capabilities.presentationMode]
            ).includes("gui")),
      ),
    [agentStatuses, disabledAgents, props.chatOnly],
  );
  const preferredAgentKind = resolvePreferredAgentKind(installedAgents, lastDraftConfig);
  const [agentKind, setAgentKind] = useState<AgentStatus["kind"] | undefined>(preferredAgentKind);
  const effectiveAgentKind = installedAgents.some((status) => status.kind === agentKind)
    ? agentKind
    : preferredAgentKind;
  const selectedAgent =
    installedAgents.find((status) => status.kind === effectiveAgentKind) ?? installedAgents[0];
  useAgentSlashCommandCatalog(project.remoteServerId, selectedAgent?.kind);
  // One complete draft config: own empty/false carriers, absence, and the
  // selection binding survive restore, edits, persistence, and launch. The
  // scalar reads below are display projections only.
  const [draftConfig, setDraftConfig] = useState<ProviderDraftConfig>(() => {
    if (initialIsolatedSelection) {
      const { crew: _crew, ...initialProviderConfig } = initialIsolatedSelection.config;
      return {
        model: initialProviderConfig.model ?? "",
        effort: initialProviderConfig.effort ?? "",
        ...(initialProviderConfig.contextSize !== undefined
          ? { contextSize: initialProviderConfig.contextSize }
          : {}),
        ...(initialProviderConfig.fast !== undefined ? { fast: initialProviderConfig.fast } : {}),
        ...(initialProviderConfig.thinking !== undefined
          ? { thinking: initialProviderConfig.thinking }
          : {}),
        mode: initialProviderConfig.mode ?? "agent",
        approvalPolicy: initialProviderConfig.approvalPolicy ?? "",
        approvalsReviewer: initialProviderConfig.approvalsReviewer ?? "",
        sandboxMode: initialProviderConfig.sandboxMode ?? "",
        ...(initialProviderConfig.runtimeVariant
          ? { runtimeVariant: initialProviderConfig.runtimeVariant }
          : {}),
        ...(initialProviderConfig.selectionBinding
          ? { selectionBinding: initialProviderConfig.selectionBinding }
          : {}),
      };
    }
    const initialContext =
      lastDraftConfig &&
      lastDraftConfig.agentKind === preferredAgentKind &&
      lastDraftConfig.contextSize
        ? lastDraftConfig.contextSize
        : !preferredAgentKind || isHomeScope
          ? undefined
          : useSharedSettings.getState().providerConfigs[preferredAgentKind]?.contextSize;
    const initialRuntime =
      lastDraftConfig?.agentKind === preferredAgentKind
        ? lastDraftConfig?.runtimeVariant
        : preferredAgentKind && !isHomeScope
          ? useSharedSettings.getState().providerConfigs[preferredAgentKind]?.runtimeVariant
          : undefined;
    return {
      model: "",
      effort: "",
      ...(initialRuntime ? { runtimeVariant: initialRuntime } : {}),
      ...(initialContext !== undefined ? { contextSize: initialContext } : {}),
      mode: "agent",
      approvalPolicy: "",
      approvalsReviewer: "",
      sandboxMode: "",
    };
  });
  const [draftCrew, setDraftCrew] = useState<ThreadCrewBinding | undefined>(() =>
    draftCrewFromConfig(lastDraftConfig?.crew, savedCrews),
  );
  const [draftCrewExplicitlyCleared, setDraftCrewExplicitlyCleared] = useState(
    () => lastDraftConfig?.crew === null,
  );
  const [crewOpenSignal, setCrewOpenSignal] = useState(0);
  const [crewOpenPending, setCrewOpenPending] = useState(false);
  useEffect(() => {
    if (!crewOpenPending) return;
    setCrewOpenPending(false);
    setCrewOpenSignal((current) => current + 1);
  }, [crewOpenPending]);
  const model = draftConfig.model;
  const effort = draftConfig.effort ?? "";
  const contextSize = draftConfig.contextSize;
  const fast = draftConfig.fast ?? false;
  const thinking = draftConfig.thinking ?? false;
  const mode = (draftConfig.mode ?? "agent") as "agent" | "plan" | "autopilot";
  const approvalPolicy = draftConfig.approvalPolicy ?? "";
  const approvalsReviewer = draftConfig.approvalsReviewer ?? "";
  const sandboxMode = draftConfig.sandboxMode ?? "";
  // Per-draft `@`-mentions of a composer MCP. These are NOT the persistent
  // enablement (that lives in `enabledMcpServers`); they capture a one-off
  // mention in this draft and reset with every new thread. The effective launch
  // flag is `mention || (persistent && scope available)`, computed below.
  const [browserMcpMention, setBrowserMcpMention] = useState(false);
  const [crossagentMcpMention, setCrossagentMcpMention] = useState(false);
  const [chromeMcpMention, setChromeMcpMention] = useState(false);
  const [computerUseMention, setComputerUseMention] = useState(false);
  // The provider's workflow mode is a per-draft choice: it multiplies usage,
  // so it is never written to the persisted draft or model preferences.
  const [workflows, setWorkflows] = useState(false);
  const [worktreeMode, setWorktreeMode] = useState(
    isHomeScope ? false : (lastDraftConfig?.worktreeMode ?? false),
  );
  const effectiveWorktreeMode = isHomeScope || props.chatOnly ? false : worktreeMode;
  const lastAppliedAgentKindRef = useRef<AgentStatus["kind"] | undefined>(undefined);

  // Presentation-mode picker — only meaningful for adapters that advertise
  // multiple modes. The render fork in ThreadView consumes `presentationMode`
  // off the Thread row, but we resolve it here so the user's last choice for
  // this provider is remembered across new-thread drafts.
  const lastPresentationModeByAgent = useSharedSettings((s) => s.lastPresentationModeByAgent);
  const setLastPresentationMode = useSharedSettings((s) => s.setLastPresentationMode);
  // Persistent composer MCP enablement (standing default across new threads).
  const enabledMcpServers = useSharedSettings((s) => s.enabledMcpServers);
  const disabledBuiltInMcpServers = useSharedSettings((s) => s.disabledBuiltInMcpServers);
  const supportedPresentationModes = selectedAgent
    ? (selectedAgent.capabilities.presentationModes ?? [
        selectedAgent.capabilities.presentationMode,
      ])
    : [];
  // CLI/Chat reachability is aggregated across all installed providers — the
  // picker stays enabled whenever some provider can serve the mode, even if
  // the currently-selected one can't. Clicking an unreachable-for-this-agent
  // tab swaps to a fallback provider rather than being blocked.
  const anyAgentSupports = (presentation: ThreadPresentationMode): boolean =>
    installedAgents.some((agent) => {
      const modes = agent.capabilities.presentationModes ?? [agent.capabilities.presentationMode];
      return modes.includes(presentation);
    });
  const supportsTerminalMode = anyAgentSupports("terminal");
  const supportsGuiMode = anyAgentSupports("gui");
  const supportsModePicker = supportsTerminalMode && supportsGuiMode;
  const [presentationMode, setPresentationMode] = useState<ThreadPresentationMode>(() =>
    props.chatOnly
      ? "gui"
      : resolveComposerPresentationMode(selectedAgent, lastPresentationModeByAgent),
  );
  const selectedRuntimeVariant =
    presentationMode === "gui" && selectedAgent
      ? runtimeVariantForDraft(selectedAgent, draftConfig.runtimeVariant)
      : undefined;
  const selectedAgentForConfig = useMemo(
    () =>
      selectedAgent
        ? agentWithCapabilities(selectedAgent, presentationMode, selectedRuntimeVariant)
        : undefined,
    [selectedAgent, presentationMode, selectedRuntimeVariant],
  );
  const hiddenModelIds = selectedAgentForConfig
    ? hiddenModels[
        modelVisibilityKey(
          selectedAgentForConfig.kind,
          presentationMode,
          selectedAgentForConfig.capabilities.runtimeLabel,
        )
      ]
    : undefined;
  const selectedAgentFilteredCapabilities = useMemo(
    () =>
      selectedAgentForConfig
        ? filterHiddenModels(selectedAgentForConfig.capabilities, hiddenModelIds)
        : undefined,
    [selectedAgentForConfig, hiddenModelIds],
  );
  const selectedAgentForDefaults = useMemo(
    () =>
      remoteDraft &&
      selectedAgentForConfig &&
      selectedAgentFilteredCapabilities?.models.length &&
      selectedAgentFilteredCapabilities !== selectedAgentForConfig.capabilities &&
      !isIsolatedSelection &&
      !draftCrew
        ? { ...selectedAgentForConfig, capabilities: selectedAgentFilteredCapabilities }
        : selectedAgentForConfig,
    [
      remoteDraft,
      selectedAgentForConfig,
      selectedAgentFilteredCapabilities,
      isIsolatedSelection,
      draftCrew,
    ],
  );
  const previousPresentationAgentKindRef = useRef<AgentStatus["kind"] | undefined>(
    selectedAgent?.kind,
  );
  // Re-resolve when the first provider arrives after an empty draft, or on a
  // provider switch when the new provider can't serve the current mode. Why
  // this set of deps:
  //   - `lastPresentationModeByAgent` is the user's per-provider memory; we
  //     intentionally read the *latest* value at provider-switch time but
  //     don't want intra-session writes to retrigger this effect (the user
  //     hasn't changed providers, so their current selection wins).
  //   - `supportedPresentationModes` and `presentationMode` are derived from
  //     `selectedAgent` and `effectiveAgentKind`; including them would either
  //     duplicate the trigger or fire mid-edit on unrelated state.
  // Provider picks can switch CLI/Chat explicitly when the chosen provider
  // only supports the other surface; provider-change re-resolution handles the
  // same fallback for status/default changes.
  useEffect(() => {
    const previousAgentKind = previousPresentationAgentKindRef.current;
    previousPresentationAgentKindRef.current = selectedAgent?.kind;
    if (!selectedAgent) return;
    if (props.chatOnly) {
      setPresentationMode("gui");
      return;
    }
    if (!previousAgentKind) {
      setPresentationMode(
        resolveComposerPresentationMode(selectedAgent, lastPresentationModeByAgent),
      );
      return;
    }
    if (supportedPresentationModes.includes(presentationMode)) return;
    setPresentationMode(
      resolveComposerPresentationMode(selectedAgent, lastPresentationModeByAgent),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only re-run on provider change
  }, [effectiveAgentKind]);

  // --- Per-provider config memory (app-wide via shared settings) ---
  // Root projects persist `lastDraftConfig` host-side as an explicit narrow
  // intent; the store write keeps the local paint immediate, and a failed
  // command is surfaced while the next authoritative pass restores the host
  // value. The ref keeps the wrapper identity stable for effect deps.
  const updateProjectDraftConfigStore = useAppStore((s) => s.updateProjectDraftConfig);
  const updateProjectDraftConfigRef = useRef(
    (projectId: string, nextDraftConfig: ProjectDraftConfig) => {
      const rememberedConfig: ProjectDraftConfig =
        nextDraftConfig.mode === "plan" ? { ...nextDraftConfig, mode: "agent" } : nextDraftConfig;
      updateProjectDraftConfigStore(projectId, rememberedConfig);
      dispatchProjectDraftConfig(projectId, rememberedConfig);
    },
  );
  const updateProjectDraftConfig = updateProjectDraftConfigRef.current;
  const setProviderConfig = useSharedSettings((s) => s.setProviderConfig);
  const setProviderModelPreference = useSharedSettings((s) => s.setProviderModelPreference);
  const effectiveAgentKindRef = useRef(effectiveAgentKind);
  const providerConfigsRef = useRef<Record<string, ProviderDraftConfig>>({});
  const providerModelPreferencesRef = useRef<
    Record<string, Record<string, ProviderModelPreference>>
  >({});
  const initialLastDraftConfigRef = useRef(lastDraftConfig);
  const hasLocalConfigEditRef = useRef(false);
  const crewLeadRestoredRef = useRef(false);
  const pendingClientSelectionRef = useRef<AgentStatus["kind"] | undefined>(undefined);
  const hasLocalContextEditRef = useRef(false);
  effectiveAgentKindRef.current = effectiveAgentKind;
  // Spread is required: the effects below mutate `providerConfigsRef.current[kind]`
  // in place to keep effort/model selections in sync mid-render. Assigning the
  // store reference directly would mutate Zustand state and skip subscribers.
  providerConfigsRef.current = isIsolatedSelection
    ? {}
    : Object.fromEntries(
        Object.entries(useSharedSettings.getState().providerConfigs).map(([kind, config]) => [
          kind,
          withoutDraftCrew(config),
        ]),
      );
  providerModelPreferencesRef.current = isIsolatedSelection
    ? {}
    : {
        ...useSharedSettings.getState().providerModelPreferences,
      };

  function persistProviderModelPreference(providerKind: string, config: ProviderDraftConfig) {
    const preference: ProviderModelPreference = {
      ...(config.effort ? { effort: config.effort } : {}),
      ...(config.fast !== undefined ? { fast: config.fast } : {}),
    };
    providerModelPreferencesRef.current = {
      ...providerModelPreferencesRef.current,
      [providerKind]: {
        ...providerModelPreferencesRef.current[providerKind],
        [config.model]: preference,
      },
    };
    setProviderModelPreference(providerKind, config.model, preference);
  }

  function persistProviderConfig(providerKind: string, config: ProviderDraftConfig) {
    const providerConfig = withoutDraftCrew(config);
    providerConfigsRef.current[providerKind] = providerConfig;
    if (isIsolatedSelection) return;
    if (!isHomeScope) {
      setProviderConfig(
        providerKind,
        providerConfig.mode === "plan" ? { ...providerConfig, mode: "agent" } : providerConfig,
      );
    }
    persistProviderModelPreference(providerKind, providerConfig);
  }

  function persistProjectDraftConfig(
    nextDraftConfig: ProjectDraftConfig,
    crew: ThreadCrewBinding | null | undefined = draftCrew,
    explicitlyCleared = draftCrewExplicitlyCleared,
    persistClientSelection = false,
  ) {
    const selection = projectDraftWithCrew(nextDraftConfig, crew, explicitlyCleared);
    if (props.draftSelection) {
      const current = props.draftSelection;
      const { agentKind: selectedKind, worktreeMode: _worktreeMode, ...configFields } = selection;
      if (
        (persistClientSelection || !current.initial.config.model) &&
        (selectedKind !== current.initial.agentKind ||
          !isThreadConfigEqual(configFields, current.initial.config))
      ) {
        current.onChange?.({
          agentKind: selectedKind,
          ...(selectedKind === current.initial.agentKind && current.initial.agentInstanceId
            ? { agentInstanceId: current.initial.agentInstanceId }
            : {}),
          config: configFields,
        });
      }
      return;
    }
    if (persistClientSelection) {
      composerDraftStorage()?.saveSelection("project", project.id, selection);
      pendingClientSelectionRef.current = undefined;
    }
    // A remote catalog can start out stale or incomplete. A model picked
    // automatically for display must never replace the host's remembered draft.
    if (remoteDraft && !persistClientSelection) return;
    updateProjectDraftConfig(project.id, selection);
  }

  // The one commit for a complete draft selection: component state, the
  // per-provider config, and the project draft record land together with every
  // own field intact, so no projection can drop an empty/false carrier or the
  // selection binding.
  function commitDraftConfig(
    kind: AgentStatus["kind"],
    config: ProviderDraftConfig,
    crewOverride?: ThreadCrewBinding | null,
    persistClientSelection = true,
  ) {
    const crew = crewOverride === undefined ? draftCrew : crewOverride;
    const explicitlyCleared =
      crewOverride === null || (crewOverride === undefined && draftCrewExplicitlyCleared);
    if (crewOverride !== undefined) {
      setDraftCrew(crew ?? undefined);
      setDraftCrewExplicitlyCleared(crewOverride === null);
    }
    const providerConfig = withoutDraftCrew(config);
    setDraftConfig(providerConfig);
    lastAppliedAgentKindRef.current = kind;
    persistProviderConfig(kind, providerConfig);
    persistProjectDraftConfig(
      { ...providerConfig, agentKind: kind, worktreeMode: effectiveWorktreeMode },
      crew,
      explicitlyCleared,
      persistClientSelection,
    );
  }

  function commitDraftCrew(next: ThreadCrewBinding | null) {
    const binding = next ?? undefined;
    const explicitlyCleared = next === null;
    hasLocalConfigEditRef.current = true;
    setDraftCrew(binding);
    setDraftCrewExplicitlyCleared(explicitlyCleared);
    if (effectiveAgentKind) {
      persistProjectDraftConfig(
        {
          ...withoutDraftCrew(draftConfig),
          agentKind: effectiveAgentKind,
          worktreeMode: effectiveWorktreeMode,
        },
        binding,
        explicitlyCleared,
        true,
      );
    }
  }

  useEffect(() => {
    if (isIsolatedSelection || hasLocalConfigEditRef.current) return;
    const restoredCrew = draftCrewFromConfig(lastDraftConfig?.crew, savedCrews);
    const explicitlyCleared = lastDraftConfig?.crew === null;
    if (
      isThreadConfigCrewEqual(draftCrew, restoredCrew) &&
      draftCrewExplicitlyCleared === explicitlyCleared
    ) {
      return;
    }
    setDraftCrew(restoredCrew);
    setDraftCrewExplicitlyCleared(explicitlyCleared);
  }, [
    draftCrew,
    draftCrewExplicitlyCleared,
    isIsolatedSelection,
    lastDraftConfig?.crew,
    savedCrews,
  ]);

  const persistProviderConfigRef = useRef(persistProviderConfig);
  const persistProjectDraftConfigRef = useRef(persistProjectDraftConfig);
  const commitDraftConfigRef = useRef(commitDraftConfig);
  persistProviderConfigRef.current = persistProviderConfig;
  persistProjectDraftConfigRef.current = persistProjectDraftConfig;
  commitDraftConfigRef.current = commitDraftConfig;

  function handleSwitchBranch(branch: string, createNew: boolean) {
    readBridge()
      .gitSwitchBranch({
        projectLocation: project.location,
        branch,
        createNew,
      })
      .then((result) => {
        // Immediately patch the store so the UI updates without waiting
        // for the file-watcher → refreshProject cascade.
        const store = useGitStore.getState();
        const status = store.statuses[project.id];
        if (status) {
          store.setStatus(project.id, {
            ...status,
            branch: result.branch,
            tracking: result.tracking,
            ahead: result.ahead,
            behind: result.behind,
          });
        }
      })
      .catch((err: unknown) => {
        console.error("[git] switch branch failed", err);
        toast.danger(friendlyError(err));
      });
  }

  useEffect(() => {
    if (effectiveAgentKind && agentKind !== effectiveAgentKind) {
      setAgentKind(effectiveAgentKind);
    }
  }, [agentKind, effectiveAgentKind]);

  useEffect(() => {
    if (!selectedAgentForConfig || !selectedAgentForDefaults || !effectiveAgentKind) {
      return;
    }

    const explicitSelection = pendingClientSelectionRef.current === effectiveAgentKind;
    const alreadyApplied = lastAppliedAgentKindRef.current === effectiveAgentKind;
    if (awaitingHostVisibility && !explicitSelection && !hasLocalConfigEditRef.current) return;
    if (
      alreadyApplied &&
      !explicitSelection &&
      (!remoteDraft || hasLocalConfigEditRef.current || isIsolatedSelection || draftCrew)
    ) {
      return;
    }
    // An empty catalog resolves the model to "". Committing that sets
    // lastAppliedAgentKindRef, and this effect re-runs when the status object
    // changes, so the latch would ignore the catalog when it arrives.
    if (selectedAgentForDefaults.capabilities.models.length === 0) {
      return;
    }

    const savedProjectModelIsAvailable =
      remoteDraft &&
      lastDraftConfig?.agentKind === effectiveAgentKind &&
      Boolean(lastDraftConfig.model.trim()) &&
      selectedAgentForConfig.capabilities.models.some(
        (candidate) => candidate.id === lastDraftConfig.model,
      );
    const initialIsolated = isolatedSelectionRef.current?.initial;
    const saved =
      explicitSelection && alreadyApplied
        ? draftConfig
        : isIsolatedSelection
          ? effectiveAgentKind === initialIsolated?.agentKind && initialIsolated
            ? withoutDraftCrew(initialIsolated.config)
            : providerConfigsRef.current[effectiveAgentKind]
          : resolveSavedProviderDraftConfig(
              effectiveAgentKind,
              lastDraftConfig,
              isHomeScope ? {} : providerConfigsRef.current,
              providerModelPreferencesRef.current,
              // Surface-aware restoration: a saved family member keeps its own
              // carriers; unscoped per-model preferences are never replayed onto it.
              savedProjectModelIsAvailable
                ? selectedAgentForConfig.capabilities
                : selectedAgentForDefaults.capabilities,
            );
    const resolved = resolveProviderDraftConfig(
      explicitSelection || savedProjectModelIsAvailable
        ? selectedAgentForConfig
        : selectedAgentForDefaults,
      saved,
    );
    // Revisit an untouched default when the host's catalog or visibility
    // changes. Ordinary control normalization is handled by the next effect.
    if (alreadyApplied && !explicitSelection && resolved.model === model) return;
    // Persist per-provider config app-wide, last-used provider per project.
    commitDraftConfigRef.current(effectiveAgentKind, resolved, undefined, explicitSelection);
  }, [
    awaitingHostVisibility,
    draftConfig,
    draftCrew,
    effectiveAgentKind,
    isIsolatedSelection,
    model,
    remoteDraft,
    selectedAgentForConfig,
    selectedAgentForDefaults,
    project.id,
    lastDraftConfig,
    effectiveWorktreeMode,
    isHomeScope,
    updateProjectDraftConfig,
    setProviderConfig,
  ]);

  useEffect(() => {
    if (!selectedAgentForConfig || !effectiveAgentKind) {
      return;
    }
    if (!model) {
      return;
    }
    // The model resolves to "" and effort, Fast, and thinking resolve against
    // empty maps. Persisting either one writes the probe gap into the draft.
    if (selectedAgentForConfig.capabilities.models.length === 0) {
      return;
    }

    const nextModel = resolveModelValue(selectedAgentForConfig, model);
    if (
      nextModel !== model &&
      remoteDraft &&
      !hasLocalConfigEditRef.current &&
      !isIsolatedSelection &&
      !draftCrew
    ) {
      return;
    }
    if (
      nextModel === model &&
      modelFamilyForModel(selectedAgentForConfig.capabilities, nextModel)
    ) {
      // A family member owns its display coordinates: the exact UID already
      // resolves, and the stored carriers — inert seeds or a meaningful legacy
      // override kept visible for the strict resolver — must not be rewritten
      // into ladder defaults on restore.
      return;
    }
    const nextEffort = resolveEffortValue(selectedAgentForConfig, nextModel, effort);
    const nextContext = resolveContextSizeValue(selectedAgentForConfig, nextModel, contextSize);
    const nextFast = resolveFastValue(selectedAgentForConfig, nextModel, fast);
    const nextThinking = resolveThinkingValue(selectedAgentForConfig, nextModel, thinking);
    if (
      nextModel !== model ||
      nextEffort !== effort ||
      nextContext !== contextSize ||
      nextFast !== fast ||
      nextThinking !== thinking
    ) {
      setDraftConfig(({ contextSize: _previousContext, ...current }) => ({
        ...current,
        model: nextModel,
        effort: nextEffort,
        ...(nextContext !== undefined ? { contextSize: nextContext } : {}),
        fast: nextFast,
        thinking: nextThinking,
      }));

      // Persist the corrected values
      const corrected: ProviderDraftConfig = {
        ...providerConfigsRef.current?.[effectiveAgentKind],
        model: nextModel,
        effort: nextEffort,
        ...(nextContext ? { contextSize: nextContext } : {}),
        fast: nextFast,
        thinking: nextThinking,
      };
      persistProviderConfigRef.current(effectiveAgentKind, corrected);
      persistProjectDraftConfigRef.current({
        agentKind: effectiveAgentKind,
        model: nextModel,
        effort: nextEffort,
        ...(nextContext ? { contextSize: nextContext } : {}),
        fast: nextFast,
        thinking: nextThinking,
        mode,
        approvalPolicy,
        approvalsReviewer,
        sandboxMode,
        worktreeMode: effectiveWorktreeMode,
      });
    }
  }, [
    effort,
    draftCrew,
    isIsolatedSelection,
    remoteDraft,
    contextSize,
    fast,
    thinking,
    model,
    selectedAgentForConfig,
    effectiveAgentKind,
    mode,
    approvalPolicy,
    approvalsReviewer,
    sandboxMode,
    effectiveWorktreeMode,
    isHomeScope,
    project.id,
    updateProjectDraftConfig,
    setProviderConfig,
  ]);

  useEffect(() => {
    if (
      isIsolatedSelection ||
      !sharedSettingsHydrated ||
      !selectedAgentForConfig ||
      !effectiveAgentKind ||
      !model
    ) {
      return;
    }
    if (selectedAgentForConfig.capabilities.models.length === 0) return;
    if (hasLocalConfigEditRef.current) return;
    // A draft put on its saved crew's lead keeps it: the per-model preference does not apply.
    if (crewLeadRestoredRef.current) return;

    const settings = useSharedSettings.getState();
    providerConfigsRef.current = Object.fromEntries(
      Object.entries(settings.providerConfigs).map(([kind, config]) => [
        kind,
        withoutDraftCrew(config),
      ]),
    );
    providerModelPreferencesRef.current = { ...settings.providerModelPreferences };
    // A family member's carriers in state are authoritative on this surface;
    // the unscoped per-model preference replay must not overwrite them (the
    // same UID accepts the other surface's carrier semantics).
    if (modelFamilyForModel(selectedAgentForConfig.capabilities, model)) return;
    const preference = resolveProviderModelPreference(
      effectiveAgentKind,
      model,
      settings.providerConfigs,
      settings.providerModelPreferences,
    );
    if (!preference) return;

    const resolved = resolveProviderDraftConfig(selectedAgentForConfig, {
      model,
      ...(preference.effort !== undefined ? { effort: preference.effort } : {}),
      ...(contextSize ? { contextSize } : {}),
      ...(preference.fast !== undefined ? { fast: preference.fast } : {}),
      thinking,
      mode,
      approvalPolicy,
      approvalsReviewer,
      sandboxMode,
    });
    const nextEffort = resolved.effort ?? "";
    const nextFast = resolved.fast ?? false;
    if (nextEffort === effort && nextFast === fast) return;

    setDraftConfig((current) => ({ ...current, effort: nextEffort, fast: nextFast }));
    const corrected: ProviderDraftConfig = {
      model,
      effort: nextEffort,
      ...(contextSize ? { contextSize } : {}),
      ...(resolved.fast !== undefined ? { fast: resolved.fast } : {}),
      ...(resolved.thinking !== undefined ? { thinking: resolved.thinking } : {}),
      mode,
      approvalPolicy,
      approvalsReviewer,
      sandboxMode,
    };
    persistProviderConfigRef.current(effectiveAgentKind, corrected);
    persistProjectDraftConfigRef.current({
      agentKind: effectiveAgentKind,
      ...corrected,
      worktreeMode: effectiveWorktreeMode,
    });
  }, [
    isIsolatedSelection,
    sharedSettingsHydrated,
    selectedAgentForConfig,
    effectiveAgentKind,
    model,
    effort,
    contextSize,
    fast,
    thinking,
    mode,
    approvalPolicy,
    approvalsReviewer,
    sandboxMode,
    effectiveWorktreeMode,
  ]);

  useEffect(() => {
    if (isIsolatedSelection || isHomeScope || !sharedSettingsHydrated || awaitingHostVisibility) {
      return;
    }
    if (!selectedAgentForConfig || !effectiveAgentKind) {
      return;
    }
    // A restore commit writes model "" and sets lastAppliedAgentKindRef, so
    // the kind-change effect will not apply the catalog when it arrives.
    if (selectedAgentForConfig.capabilities.models.length === 0) {
      return;
    }
    // A draft put on its saved crew's lead keeps it until edited: the remembered
    // config does not restore over it.
    if (crewLeadRestoredRef.current && !hasLocalConfigEditRef.current) return;
    const initialLastDraftConfig = initialLastDraftConfigRef.current;
    const hasInitialProjectDraft =
      initialLastDraftConfig?.agentKind === effectiveAgentKind &&
      Boolean(initialLastDraftConfig.model.trim());
    // An own empty context is an exact saved carrier, not a missing one.
    const hasInitialContext =
      hasInitialProjectDraft && initialLastDraftConfig.contextSize !== undefined;
    const shouldInheritContext = !hasInitialContext && !hasLocalContextEditRef.current;
    if (hasLocalConfigEditRef.current && !shouldInheritContext) {
      return;
    }
    if (hasInitialContext) {
      return;
    }

    const providerConfigs = useSharedSettings.getState().providerConfigs;
    const providerModelPreferences = useSharedSettings.getState().providerModelPreferences;
    const providerConfig = providerConfigs[effectiveAgentKind];
    if (!providerConfig) {
      return;
    }
    providerConfigsRef.current = Object.fromEntries(
      Object.entries(providerConfigs).map(([kind, config]) => [kind, withoutDraftCrew(config)]),
    );
    providerModelPreferencesRef.current = { ...providerModelPreferences };

    if (hasLocalConfigEditRef.current) {
      // A family member's own context — an empty carrier included — is exact
      // selection state its binding may record; deferred inheritance only
      // fills a missing one.
      if (
        contextSize !== undefined &&
        modelFamilyForModel(selectedAgentForConfig.capabilities, model)
      ) {
        return;
      }
      const nextContext = resolveContextSizeValue(
        selectedAgentForConfig,
        model,
        providerConfig.contextSize,
      );
      if (nextContext === contextSize) {
        return;
      }
      const { contextSize: _previousContext, ...current } = draftConfig;
      const next = { ...current, ...(nextContext ? { contextSize: nextContext } : {}) };
      setDraftConfig(next);
      persistProjectDraftConfigRef.current({
        ...next,
        agentKind: effectiveAgentKind,
        worktreeMode: effectiveWorktreeMode,
      });
      return;
    }

    const savedProjectModelIsAvailable =
      hasInitialProjectDraft &&
      selectedAgentForConfig.capabilities.models.some(
        (candidate) => candidate.id === initialLastDraftConfig?.model,
      );
    const saved = resolveSavedProviderDraftConfig(
      effectiveAgentKind,
      hasInitialProjectDraft ? initialLastDraftConfig : undefined,
      providerConfigs,
      providerModelPreferences,
      // Same surface-aware restoration contract as the provider-switch effect.
      savedProjectModelIsAvailable
        ? selectedAgentForConfig.capabilities
        : (selectedAgentForDefaults ?? selectedAgentForConfig).capabilities,
    );
    const resolved = resolveProviderDraftConfig(
      savedProjectModelIsAvailable
        ? selectedAgentForConfig
        : (selectedAgentForDefaults ?? selectedAgentForConfig),
      saved,
    );
    const nextModel = resolved.model;
    const nextEffort = resolved.effort ?? "";
    const nextContext = resolved.contextSize;
    const nextFast = resolved.fast ?? false;
    const nextThinking = resolved.thinking ?? false;
    const nextMode = (resolved.mode ?? "agent") as "agent" | "plan" | "autopilot";
    const nextApproval = resolved.approvalPolicy ?? "";
    const nextReviewer = resolved.approvalsReviewer ?? "";
    const nextSandbox = resolved.sandboxMode ?? "";

    if (
      nextModel === model &&
      nextEffort === effort &&
      nextContext === contextSize &&
      nextFast === fast &&
      nextThinking === thinking &&
      nextMode === mode &&
      nextApproval === approvalPolicy &&
      nextReviewer === approvalsReviewer &&
      nextSandbox === sandboxMode
    ) {
      return;
    }

    setDraftConfig(resolved);
    lastAppliedAgentKindRef.current = effectiveAgentKind;

    if (
      !hasInitialProjectDraft &&
      (providerConfig.model !== nextModel ||
        providerConfig.effort !== nextEffort ||
        providerConfig.contextSize !== nextContext ||
        providerConfig.fast !== nextFast ||
        providerConfig.thinking !== nextThinking ||
        providerConfig.mode !== nextMode ||
        providerConfig.approvalPolicy !== nextApproval ||
        providerConfig.approvalsReviewer !== nextReviewer ||
        providerConfig.sandboxMode !== nextSandbox)
    ) {
      persistProviderConfigRef.current(effectiveAgentKind, resolved);
    }

    persistProjectDraftConfigRef.current({
      ...resolved,
      agentKind: effectiveAgentKind,
      worktreeMode: effectiveWorktreeMode,
    });
  }, [
    awaitingHostVisibility,
    isIsolatedSelection,
    sharedSettingsHydrated,
    selectedAgentForConfig,
    selectedAgentForDefaults,
    effectiveAgentKind,
    lastDraftConfig,
    draftConfig,
    model,
    effort,
    contextSize,
    fast,
    thinking,
    mode,
    approvalPolicy,
    approvalsReviewer,
    sandboxMode,
    project.id,
    effectiveWorktreeMode,
    isHomeScope,
    updateProjectDraftConfig,
    setProviderConfig,
  ]);

  const allHiddenModels = hiddenModels;
  const providerModelProviders = useMemo(
    () =>
      buildProviderModelMenuProviders(installedAgents, {
        includeAlternatePresentations: true,
        lockPresentation: props.chatOnly === true,
        resolvePresentationMode: (agent) => {
          const supported = agent.capabilities.presentationModes ?? [
            agent.capabilities.presentationMode,
          ];
          return supported.includes(presentationMode)
            ? presentationMode
            : resolveComposerPresentationMode(agent, lastPresentationModeByAgent);
        },
        hiddenModelsByAgent: allHiddenModels,
      }),
    [
      installedAgents,
      presentationMode,
      lastPresentationModeByAgent,
      allHiddenModels,
      props.chatOnly,
    ],
  );
  // Deliberate family surface switches (presentation button, or picker rows
  // that carry a different presentation mode) must prove an exact mapping onto
  // the target relation before the mode commits: `undefined` means family
  // semantics are not involved and the ordinary path applies, `null` means the
  // mapping is unprovable and the surface AND config are retained behind a
  // visible failure, and a patch commits mode + config together. Event-path
  // only — hydration and restore never consult this.
  const familyTransitionFailureToast = () =>
    toast.danger(i18n._(msg`Can't use this model selection on that surface`));
  function resolveSurfaceTransition(
    targetAgent: AgentStatus,
    targetMode: ThreadPresentationMode,
  ): Partial<ThreadConfig> | null | undefined {
    if (!selectedAgentForConfig) return undefined;
    return resolveFamilyPresentationTransition(
      selectedAgentForConfig.capabilities,
      agentWithCapabilities(targetAgent, targetMode).capabilities,
      {
        model,
        effort,
        fast,
        ...(thinking ? { thinking: true } : {}),
        ...(contextSize ? { contextSize } : {}),
      },
    );
  }
  // Commit a proven transition: the full draft config resolves against the
  // TARGET surface's capabilities (the patch's exact UID plus carriers), then
  // mode and state land together so no correction effect reinterprets them.
  // Reduce one deliberate edit's complete result through the shared selection
  // mutation for its actual (or target) owner. `resolved` may carry a restored
  // stamp; only the event decides the returned binding.
  function mutateDraftSelection(
    resolved: ProviderDraftConfig,
    ownerKind: AgentStatus["kind"],
    ownerMode: ThreadPresentationMode,
    event: SelectionMutationEvent,
  ): ProviderDraftConfig {
    const { selectionBinding: _resolvedRecord, ...next } = resolved;
    return applyThreadConfigMutation({
      previous: draftConfig,
      next,
      owner: { agentKind: ownerKind, presentationMode: ownerMode },
      event,
    });
  }
  // A surface or owner change outside a proven transition retargets: the old
  // intent is dropped and controls are kept.
  function retargetPresentation(next: ThreadPresentationMode) {
    setPresentationMode(next);
    setDraftConfig(({ selectionBinding: _droppedRecord, ...current }) => current);
  }
  // Commit a proven transition: the full draft config resolves against the
  // TARGET surface's capabilities (the patch's exact UID plus carriers), then
  // mode and state land together so no correction effect reinterprets them. A
  // resolved target member is a fresh member event on the target relation and
  // owner; anything else is a retarget.
  function applyFamilySurfaceTransition(
    targetAgent: AgentStatus,
    targetMode: ThreadPresentationMode,
    transitionPatch: Partial<ThreadConfig>,
    crewOverride?: ThreadCrewBinding | null,
  ) {
    const targetAgentForConfig = agentWithCapabilities(targetAgent, targetMode);
    const resolved = resolveProviderDraftConfig(targetAgentForConfig, {
      ...draftConfig,
      ...(transitionPatch.model !== undefined ? { model: transitionPatch.model } : {}),
      ...(transitionPatch.effort !== undefined ? { effort: transitionPatch.effort } : {}),
      ...(transitionPatch.fast !== undefined ? { fast: transitionPatch.fast } : {}),
    });
    const relation = modelFamilyForModel(targetAgentForConfig.capabilities, resolved.model);
    setPresentationMode(targetMode);
    if (targetAgent.kind !== selectedAgent?.kind) {
      setAgentKind(targetAgent.kind);
    }
    commitDraftConfig(
      targetAgent.kind,
      mutateDraftSelection(
        resolved,
        targetAgent.kind,
        targetMode,
        relation ? { type: "family-member-edit", relation } : { type: "owner-retarget" },
      ),
      crewOverride,
    );
  }
  const latestConfigPatchRef = useRef<
    (
      patch: Partial<ThreadConfig>,
      origin?: ComposerSelectionOrigin,
      crewOverride?: ThreadCrewBinding | null,
    ) => void
  >(() => undefined);
  // Returns false when nothing was committed: a missing provider or a refused family edit.
  const latestProviderModelChangeRef = useRef<
    (
      next: ProviderModelSelection,
      overrides?: {
        crew?: ThreadCrewBinding | null;
        effort?: string;
        fast?: boolean;
        contextSize?: string;
        /** An automatic saved-crew restore, not a user edit: keep a refusal silent. */
        suppressFailureToast?: boolean;
      },
    ) => boolean
  >(() => false);
  const onConfigPatch = (
    patch: Partial<ThreadConfig>,
    origin?: ComposerSelectionOrigin,
    crewOverride?: ThreadCrewBinding | null,
  ) => {
    if ("browserMcp" in patch) {
      // Per-draft mention flag — not part of ProviderDraftConfig, so it bypasses
      // the resolver/persistence below. Set by an `@browser` mention, cleared by
      // removing its composer chip.
      setBrowserMcpMention(patch.browserMcp === true);
      return;
    }
    if ("crossagentMcp" in patch) {
      // Per-draft mention flag — same bypass as browserMcp above.
      setCrossagentMcpMention(patch.crossagentMcp === true);
      return;
    }
    if ("chromeMcp" in patch) {
      // Per-draft mention flag — same bypass as browserMcp above.
      setChromeMcpMention(patch.chromeMcp === true);
      return;
    }
    if ("computerUse" in patch) {
      // Per-draft mention flag — same bypass as browserMcp above.
      setComputerUseMention(patch.computerUse === true);
      return;
    }
    if ("workflows" in patch) {
      // Per-draft workflow mode — same bypass as the mention flags above.
      setWorkflows(patch.workflows === true);
      return;
    }
    if (!selectedAgentForConfig) return;
    hasLocalConfigEditRef.current = true;
    if ("contextSize" in patch) {
      hasLocalContextEditRef.current = true;
    }
    if (selectedAgentForConfig.capabilities.models.length === 0) {
      // Probe gap: resolving substitutes model "" and commitDraftConfig latches
      // lastApplied, so the saved model never returns. Keep the edit local.
      setDraftConfig((current) => ({ ...current, ...patch }));
      pendingClientSelectionRef.current = selectedAgentForConfig.kind;
      return;
    }
    // A family member's own carrier presence is exact; ordinary models keep
    // resolving from their displayed effort/Fast/thinking values.
    const current = modelFamilyForModel(selectedAgentForConfig.capabilities, model)
      ? draftConfig
      : { ...draftConfig, effort, fast, thinking };
    const resolved = resolveProviderDraftConfig(selectedAgentForConfig, { ...current, ...patch });
    // The same event classification as the thread composer: the producing
    // leaf's origin decides whether a member edit may mint, carrier touches
    // revoke their axes, and unrelated edits retain still-matching intent.
    const next = mutateDraftSelection(
      resolved,
      selectedAgentForConfig.kind,
      presentationMode,
      composerSelectionEvent(patch, origin, selectedAgentForConfig.capabilities),
    );
    // A retained family-row no-op writes nothing.
    const crewChanged =
      crewOverride !== undefined && !isThreadConfigCrewEqual(draftCrew, crewOverride);
    if (Object.keys(patch).length === 0 && isThreadConfigEqual(next, draftConfig) && !crewChanged) {
      return;
    }

    // Keep local state and persisted config in one transaction so menu
    // selection animations do not receive a second delayed state update.
    if (effectiveAgentKind) {
      commitDraftConfig(effectiveAgentKind, next, crewOverride);
    } else {
      setDraftConfig(next);
    }
  };
  latestConfigPatchRef.current = onConfigPatch;

  latestProviderModelChangeRef.current = (
    {
      agentKind: nextKind,
      model: nextModel,
      presentationMode: nextPresentationMode,
      runtimeVariant: pickedRuntimeVariant,
      selectionIntent,
    },
    overrides,
  ) => {
    if (!selectedAgent || !selectedAgentForConfig) return false;
    hasLocalConfigEditRef.current = true;
    // Workflow mode is chosen per model, like the native composers.
    setWorkflows(false);
    const targetPresentationMode = props.chatOnly
      ? "gui"
      : (nextPresentationMode ?? presentationMode);
    const nextRuntimeVariant =
      targetPresentationMode === "gui"
        ? pickedRuntimeVariant === "sdk" || pickedRuntimeVariant === "acp"
          ? pickedRuntimeVariant
          : nextKind === selectedAgent.kind
            ? selectedRuntimeVariant
            : undefined
        : undefined;
    const pickedRuntime = pickedRuntimeVariant !== undefined;
    const runtimeSwitch =
      (pickedRuntime && nextRuntimeVariant !== draftConfig.runtimeVariant) ||
      (targetPresentationMode === "terminal" && selectedRuntimeVariant !== undefined);
    if (nextKind !== selectedAgent.kind || runtimeSwitch) {
      const targetAgent = installedAgents.find((agent) => agent.kind === nextKind);
      if (!targetAgent) return false;
      const targetAgentForConfig = agentWithCapabilities(
        targetAgent,
        targetPresentationMode,
        nextRuntimeVariant,
      );

      // An explicit cross-provider row is honored atomically at the TARGET
      // surface: the clicked model and the row's intent resolve there on their
      // own — never through the source family mapping. A plain clicked row has
      // no family semantics (a source-family transition would either fail on a
      // family-less target or select the mapped source tuple instead of the
      // clicked row), and a family row must adopt the target's declared
      // default, not retain the source selection. The source family mapping
      // only governs same-provider surface switches below.
      const targetSaved = isHomeScope
        ? undefined
        : resolveSavedProviderDraftConfig(targetAgent.kind, undefined, providerConfigsRef.current);
      const targetBase = { ...targetSaved, runtimeVariant: nextRuntimeVariant };
      delete targetBase.effort;
      delete targetBase.fast;
      let resolved: ProviderDraftConfig;
      let targetRelation: ReturnType<typeof modelFamilyForModel>;
      // A pick onto a family member of the target provider resolves through
      // the atomic selection edit — honoring the event's row intent — instead
      // of replaying per-model preferences onto the family's axes.
      if (modelFamilyForModel(targetAgentForConfig.capabilities, nextModel)) {
        // A new provider's family row adopts its default. Native model IDs may
        // be shared across profiles, so the source UID must not turn this into
        // a retain-current event in the target provider's family.
        const patch = resolveModelSelectionEdit(
          targetAgentForConfig.capabilities,
          {
            ...targetBase,
            model: "",
          },
          selectionIntent === "family"
            ? { kind: "family", model: nextModel }
            : { kind: "model", model: nextModel },
          { showFailureToast: !overrides?.suppressFailureToast },
        );
        if (patch === null) {
          // An automatic restore is not a user edit: a refusal stays silent.
          if (!overrides?.suppressFailureToast) familyTransitionFailureToast();
          return false;
        }
        targetRelation =
          selectionIntent === "family"
            ? modelFamilyForModel(targetAgentForConfig.capabilities, patch.model ?? nextModel)
            : undefined;
        resolved = resolveProviderDraftConfig(targetAgentForConfig, {
          ...targetBase,
          model: patch.model ?? nextModel,
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          ...(patch.fast !== undefined ? { fast: patch.fast } : {}),
        });
      } else {
        const targetPreference = resolveProviderModelPreference(
          nextKind as AgentStatus["kind"],
          nextModel,
          providerConfigsRef.current,
          providerModelPreferencesRef.current,
        );
        resolved = resolveProviderDraftConfig(targetAgentForConfig, {
          ...targetBase,
          model: nextModel,
          ...(targetPreference?.effort !== undefined ? { effort: targetPreference.effort } : {}),
          ...(targetPreference?.fast !== undefined ? { fast: targetPreference.fast } : {}),
        });
      }
      if (overrides?.effort !== undefined) resolved.effort = overrides.effort;
      if (overrides?.fast !== undefined) resolved.fast = overrides.fast;
      if (overrides?.contextSize) resolved.contextSize = overrides.contextSize;
      // The target config is valid: commit the surface and preserve the source
      // provider's draft snapshot together with the target selection.
      if (targetPresentationMode !== presentationMode) {
        setPresentationMode(targetPresentationMode);
      }
      if (effectiveAgentKind) {
        persistProviderConfig(effectiveAgentKind, draftConfig);
      }
      // Only a deliberate target family row establishes fresh target intent;
      // any other cross-provider pick drops the source record.
      setAgentKind(nextKind as AgentStatus["kind"]);
      commitDraftConfig(
        nextKind as AgentStatus["kind"],
        mutateDraftSelection(
          resolved,
          nextKind as AgentStatus["kind"],
          targetPresentationMode,
          targetRelation
            ? { type: "family-member-edit", relation: targetRelation }
            : { type: "owner-retarget" },
        ),
        overrides?.crew,
      );
      return true;
    } else {
      const picked = normalizeProviderModelConfig(
        selectedAgentForConfig.kind,
        { model: nextModel },
        selectedAgentForConfig.capabilities.models,
      );
      const targetModel = picked.model ?? nextModel;
      // A picker row that carries a different presentation mode is a deliberate
      // surface switch: resolve the family mapping before the mode commits.
      if (targetPresentationMode !== presentationMode) {
        const transition = resolveSurfaceTransition(selectedAgent, targetPresentationMode);
        if (transition !== undefined) {
          if (transition === null) {
            familyTransitionFailureToast();
            return false;
          }
          applyFamilySurfaceTransition(
            selectedAgent,
            targetPresentationMode,
            transition,
            overrides?.crew,
          );
          return true;
        }
        retargetPresentation(targetPresentationMode);
      }
      // A pick into or out of a family relation resolves through the shared
      // edit helper at this event boundary: a projected family row keeps the
      // `family` intent ({} retains the exact current member), every exact row
      // — a favorite or recent of the representative included — selects its
      // exact member, and `null` is a visible rejection. No preference replay:
      // encoded axes live in the UID and config-bound carriers stay as
      // requested.
      if (
        (selectedAgentForConfig.capabilities.modelFamilies?.length ?? 0) > 0 &&
        (modelFamilyForModel(selectedAgentForConfig.capabilities, targetModel) ||
          modelFamilyForModel(selectedAgentForConfig.capabilities, model))
      ) {
        const patch = resolveModelSelectionEdit(
          selectedAgentForConfig.capabilities,
          draftConfig,
          selectionIntent === "family"
            ? { kind: "family", model: targetModel }
            : { kind: "model", model: targetModel },
          { showFailureToast: !overrides?.suppressFailureToast },
        );
        // An empty family retain still reaches the reduction so a stale record
        // can drop; only a family row may mint.
        if (patch) {
          const nextPatch = {
            ...patch,
            ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
            ...(overrides?.fast !== undefined ? { fast: overrides.fast } : {}),
            ...(overrides?.contextSize ? { contextSize: overrides.contextSize } : {}),
          };
          latestConfigPatchRef.current(
            nextPatch,
            selectionIntent === "family" ? { kind: "family-resolved" } : { kind: "raw-pick" },
            overrides?.crew,
          );
          return true;
        }
        return false;
      }
      const modelPreference = resolveProviderModelPreference(
        effectiveAgentKind as AgentStatus["kind"],
        targetModel,
        providerConfigsRef.current,
        providerModelPreferencesRef.current,
      );
      const modelPatch = patchConfigForModelChange(
        selectedAgentForConfig.capabilities,
        targetModel,
        {
          ...(modelPreference?.effort !== undefined ? { effort: modelPreference.effort } : {}),
          ...(contextSize ? { contextSize } : {}),
          ...(modelPreference?.fast !== undefined
            ? { fast: modelPreference.fast }
            : picked.fast !== undefined
              ? { fast: picked.fast }
              : {}),
        },
        effectiveAgentKind ?? selectedAgent.kind,
      );
      latestConfigPatchRef.current(
        {
          ...modelPatch,
          ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
          ...(overrides?.fast !== undefined ? { fast: overrides.fast } : {}),
          ...(overrides?.contextSize ? { contextSize: overrides.contextSize } : {}),
        },
        undefined,
        overrides?.crew,
      );
      return true;
    }
  };

  const roleTemplates = CREW_ROLE_TEMPLATE_DESCRIPTORS.map(({ brief, label, ...template }) => ({
    ...template,
    label: i18n._(label),
    ...(brief ? { brief: i18n._(brief) } : {}),
  }));
  const leadProviders = buildProviderModelMenuProviders(installedAgents, {
    presentationMode,
    includeRuntimeVariants: true,
    hiddenModelsByAgent: allHiddenModels,
  }).filter((provider) => canLeadCrew(provider.capabilities, presentationMode));
  const leadRuntimeVariant =
    presentationMode === "gui"
      ? selectedRuntimeVariant
      : leadProviders.find((provider) => provider.kind === selectedAgent?.kind)?.runtimeVariant;
  const draftLead = selectedAgent
    ? leadSelectionOf(selectedAgent.kind, { ...draftConfig, runtimeVariant: leadRuntimeVariant })
    : undefined;
  const draftLeadCanLead = Boolean(
    selectedAgentForConfig && canLeadCrew(selectedAgentForConfig.capabilities, presentationMode),
  );
  const activeSavedCrew = savedCrewFor(draftCrew, savedCrews);
  const applySavedCrew = useSavedCrewLead({
    activeSavedCrew,
    lead: draftLead,
    leadProviders,
    presentationMode,
    canFollow:
      !isIsolatedSelection &&
      sharedSettingsHydrated &&
      draftLeadCanLead &&
      Boolean(model) &&
      Boolean(selectedAgentForConfig?.capabilities.models.length),
    hasLocalEditRef: hasLocalConfigEditRef,
    restoredRef: crewLeadRestoredRef,
    pickRef: latestProviderModelChangeRef,
  });
  const crewsOffered = presentationMode === "gui" || draftLeadCanLead;
  const defaultHelper = draftLead ? helperOptions.defaultSelectionFor(draftLead) : undefined;
  const modelLabelOf = (selection: CrewMemberSelection) =>
    crewModelLabelOf(installedAgents, selection);
  function handleDraftCrewChoice(choice: { crewId: string } | { newCrew: true }) {
    if (!draftLead || !draftLeadCanLead) {
      toast.danger(
        i18n._(
          msg`${selectedAgent?.capabilities.models.find((candidate) => candidate.id === model)?.label ?? model} can't lead a crew. Pick another model first.`,
        ),
      );
      return;
    }
    if ("newCrew" in choice) {
      const sidekick = roleTemplates.find((template) => template.id === DEFAULT_CREW_ROLE_ID);
      if (!defaultHelper || !sidekick) return;
      commitDraftCrew(newCrewBinding(defaultHelper, sidekick));
      setCrewOpenPending(true);
      return;
    }
    const saved = savedCrews.find((crew) => crew.id === choice.crewId);
    if (!saved) return;
    // A lead the family resolver refuses stays silent, as before.
    if (applySavedCrew(saved) === "unavailable") {
      commitDraftCrew(crewBindingFromSavedCrew(saved));
      const target = leadProviders.find((provider) => provider.kind === saved.lead.agentKind);
      toast.warning(
        i18n._(
          msg`${target?.label ?? saved.lead.agentKind} isn't available, so ${modelLabelOf(draftLead)} stays the lead.`,
        ),
      );
    }
  }
  const crewSection = crewsOffered
    ? {
        entries: savedCrews.map((crew) =>
          crewPickerEntry(crew, helperOptions.modelLabelOf, {
            lead: i18n._(msg`Lead`),
            readOnly: i18n._(msg`Read-only`),
          }),
        ),
        ...(draftCrew?.crewId ? { currentCrewId: draftCrew.crewId } : {}),
        ...(draftCrew ? { current: { name: draftCrew.name ?? i18n._(msg`Crew`) } } : {}),
        canCreate: draftLeadCanLead && defaultHelper !== undefined,
        onSelect: handleDraftCrewChoice,
      }
    : undefined;
  const crewRoster =
    draftCrew && draftLead && crewsOffered
      ? {
          binding: draftCrew,
          lead: draftLead,
          ...(activeSavedCrew ? { savedCrew: activeSavedCrew } : {}),
          helperOptions,
          roleTemplates,
          leadProviders,
          ...(defaultHelper ? { defaultHelper } : {}),
          summary: crewSummary(
            modelLabelOf(draftLead),
            draftCrew.roles,
            helperOptions.modelLabelOf,
          ),
          isDraft: true,
          isDisabled: false,
          onBindingChange: (binding: ThreadCrewBinding) => commitDraftCrew(binding),
          onEditInSettings: () => openCrewsSettings(draftCrew.crewId, crewMachineKey),
          onLeadChange: (selection: CrewMemberSelection) => {
            if (
              selection.agentKind !== draftLead.agentKind ||
              selection.model !== draftLead.model ||
              selection.runtimeVariant !== draftLead.runtimeVariant
            ) {
              latestProviderModelChangeRef.current(
                {
                  agentKind: selection.agentKind,
                  model: selection.model,
                  presentationMode,
                  ...(selection.runtimeVariant ? { runtimeVariant: selection.runtimeVariant } : {}),
                },
                {
                  effort: selection.effort ?? "",
                  fast: selection.fast ?? false,
                  ...(selection.contextSize ? { contextSize: selection.contextSize } : {}),
                },
              );
            } else {
              latestConfigPatchRef.current({
                effort: selection.effort ?? "",
                fast: selection.fast ?? false,
                ...(selection.contextSize ? { contextSize: selection.contextSize } : {}),
              });
            }
          },
          onSaveToCrew: (crew: SavedCrew, binding: ThreadCrewBinding) => {
            upsertCrew(crew);
            commitDraftCrew(binding);
          },
          onSaveAsNewCrew: (crew: SavedCrew, binding: ThreadCrewBinding) => {
            upsertCrew(crew);
            commitDraftCrew(binding);
          },
        }
      : undefined;

  const baseDraftControls = useMemo(() => {
    if (!selectedAgent || !selectedAgentForConfig) return [];
    const filteredCaps = selectedAgentFilteredCapabilities ?? selectedAgentForConfig.capabilities;
    return buildModelPickerControls({
      providers: providerModelProviders,
      selectedAgentKind: selectedAgent.kind,
      model,
      effort,
      ...(contextSize ? { contextSize } : {}),
      fast,
      thinking,
      workflows,
      includeWorkflowsToggle: true,
      capabilities: filteredCaps,
      presentationMode,
      ...(selectedRuntimeVariant ? { currentRuntimeVariant: selectedRuntimeVariant } : {}),
      machineKey: crewMachineKey,
      onProviderModelChange: (next) =>
        latestProviderModelChangeRef.current(next, draftCrew ? { crew: null } : undefined),
      onConfigPatch: (patch, origin) => latestConfigPatchRef.current(patch, origin),
    });
  }, [
    selectedAgent,
    selectedAgentForConfig,
    selectedAgentFilteredCapabilities,
    providerModelProviders,
    selectedRuntimeVariant,
    model,
    effort,
    contextSize,
    fast,
    thinking,
    workflows,
    presentationMode,
    crewMachineKey,
    draftCrew,
  ]);

  const draftControls = (() => {
    if (!selectedAgent || !selectedAgentForConfig) return [];
    const filteredCaps = selectedAgentFilteredCapabilities ?? selectedAgentForConfig.capabilities;
    const composed = appendProviderComposerControls(baseDraftControls, {
      agentKind: selectedAgent.kind,
      capabilities: filteredCaps,
      config: {
        model,
        effort,
        ...(contextSize ? { contextSize } : {}),
        ...(fast ? { fast } : {}),
        ...(thinking ? { thinking } : {}),
        mode,
        approvalPolicy,
        approvalsReviewer,
        sandboxMode,
      },
      presentationMode,
      isDisabled: false,
      onConfigChange: (patch, origin) => latestConfigPatchRef.current(patch, origin),
    });
    if (!crewSection) return composed;
    return applyCrewComposerControls(composed, {
      crewSection,
      ...(crewRoster ? { roster: crewRoster } : {}),
      openSignal: crewOpenSignal,
    });
  })();

  // Stable centering for the full (non-compact) draft view: center once, then
  // pin the input's top edge so the composer no longer jumps when it grows.
  // Declared before the early returns below to keep hook order consistent.
  // Agent detection can render the draft view before the composer DOM exists.
  // Only arm the anchor once the selected-agent branch can actually mount it.
  const {
    containerRef: anchorContainerRef,
    blockRef: anchorBlockRef,
    spacerRef: anchorSpacerRef,
  } = useStableComposerAnchor(
    !props.compact && !props.quickComposer && !props.chatOnly && !!selectedAgent,
  );

  if (!props.submissionPending && remoteConnection === "connecting" && !hostUpdateRestarting) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <PixelLoader size="md" />
        <p className="text-sm text-muted">
          <Trans>Connecting to host…</Trans>
        </p>
      </div>
    );
  }
  if (
    !props.submissionPending &&
    !hostUpdateRestarting &&
    remoteConnection !== "local" &&
    remoteConnection !== "online"
  ) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <h1 className="text-2xl font-semibold tracking-tight">
          <Trans>Connection error</Trans>
        </h1>
        <p className="text-muted">
          {remoteConnectionMessage ?? (
            <Trans>This project's remote server is offline. Reconnect it to start a thread.</Trans>
          )}
        </p>
      </div>
    );
  }

  if (!selectedAgent) {
    if (props.isDetectingAgents) {
      // The app-level discovery overlay owns the animated scan. A hidden scan
      // leaves this lightweight loading state usable below its progress pill.
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
          <PixelLoader size="md" />
          <p className="text-sm text-muted">
            <Trans>Detecting agents…</Trans>
          </p>
        </div>
      );
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <h1 className="text-2xl font-semibold tracking-tight">
          <Trans>No supported agents detected</Trans>
        </h1>
        <p className="text-muted">
          <Trans>
            Install{" "}
            {formatAgentList(
              props.agentStatuses
                .filter((status) => !isRetiredPickerKind(status.kind))
                .map((s) => s.label),
            )}{" "}
            to create a thread.
          </Trans>
        </p>
      </div>
    );
  }

  const alignClass =
    props.paneAlign === "right" ? "ml-auto" : props.paneAlign === "left" ? "mr-auto" : "mx-auto";
  const paddingClass = "px-2";
  const compactComposer = props.compact || props.quickComposer;
  // The quick-composer surface renders width-hugging chrome-free, so it opts out
  // of the full-height sizing, max-widths, and padding the standard/compact views use.
  const rootSizeClass = props.quickComposer ? "w-full" : "h-full min-h-0";
  const bodySizeClass = props.quickComposer ? "w-full" : "h-full min-h-0 w-full max-w-[1040px]";
  const bodyPaddingClass = props.quickComposer
    ? ""
    : `${paddingClass} px-3 pb-2 ${props.compact ? "" : "pt-2"}`;
  const blockMaxWidthClass = props.quickComposer
    ? ""
    : props.hideHero
      ? "max-w-[920px]"
      : "max-w-[720px]";
  // Wait for authoritative settings so an opted-out user never mounts (or fetches
  // for) the line on defaults, and leave compact layouts to the composer alone.
  const showNewsLine =
    newsLineEnabled && sharedSettingsHydrated && !compactLayout && !props.chatOnly;

  const handlePresentationChange = (next: ThreadPresentationMode) => {
    // A deliberate switch while inside a family relation must prove an exact
    // mapping onto the target relation BEFORE the mode commits: without one,
    // the surface and config are retained behind a visible failure — never a
    // silent carrier reinterpretation or an adaptive fallback.
    const commitTransition = (targetAgent: AgentStatus) => {
      const transition = resolveSurfaceTransition(targetAgent, next);
      if (transition === undefined) return false;
      if (transition === null) {
        familyTransitionFailureToast();
        return true;
      }
      applyFamilySurfaceTransition(targetAgent, next, transition);
      return true;
    };
    // If the active provider can't serve this surface, swap to another
    // installed provider that can — the provider-switch effect will then
    // reload the per-provider config snapshot.
    if (!supportedPresentationModes.includes(next)) {
      // A surface that only needs an installable runtime keeps the provider so
      // the composer can offer that install instead of silently switching away.
      if (composerRuntimeRequirement(selectedAgent, next)) {
        retargetPresentation(next);
        return;
      }
      const fallback = installedAgents.find((agent) => {
        const modes = agent.capabilities.presentationModes ?? [agent.capabilities.presentationMode];
        return modes.includes(next);
      });
      if (!fallback) return;
      if (commitTransition(fallback)) return;
      retargetPresentation(next);
      pendingClientSelectionRef.current = fallback.kind;
      setAgentKind(fallback.kind);
      return;
    }
    if (commitTransition(selectedAgent)) return;
    retargetPresentation(next);
    // Drop config values that the new presentation surface doesn't
    // support (e.g. Codex plan mode is ACP-only).
    const normalizer = effectiveAgentKind ? getConfigNormalizer(effectiveAgentKind) : undefined;
    if (!normalizer) return;
    const patch = normalizer({
      capabilities: capabilitiesForPresentation(selectedAgent.capabilities, next),
      config: {
        model,
        effort,
        ...(contextSize ? { contextSize } : {}),
        ...(fast ? { fast } : {}),
        ...(thinking ? { thinking } : {}),
        mode,
        approvalPolicy,
        approvalsReviewer,
        sandboxMode,
      },
      presentationMode: next,
    });
    if (Object.keys(patch).length > 0) onConfigPatch(patch);
  };

  // Effective launch flag for each composer MCP: a per-draft `@`-mention OR a
  // persistent standing default whose scope the current provider/presentation
  // actually supports. A persistent enable with a "none" scope must NOT set the
  // config flag — otherwise the composer would show a phantom "on" state and the
  // scope-reset effect there would fight it.
  const mcpConfig = resolveNewThreadMcpConfig(
    { enabledMcpServers, disabledBuiltInMcpServers },
    selectedAgent.capabilities,
    presentationMode,
    project.location,
    {
      browser: browserMcpMention,
      crossagents: crossagentMcpMention,
      chrome: chromeMcpMention,
      "computer-use": computerUseMention,
    },
    implicitMcpServers,
  );
  const launchApprovalPolicy = selectedAgentForConfig?.capabilities.approvalPolicies.length
    ? resolveApprovalPolicyValue(selectedAgentForConfig, approvalPolicy)
    : approvalPolicy;

  return (
    <div
      ref={props.droppableRef}
      data-draft-composer=""
      data-poracode-attachment-drop-target=""
      className={`relative flex ${rootSizeClass} flex-col ${props.isDragging ? "opacity-50" : ""}`}
    >
      <ThreadDraftDropIndicators dropIndicator={props.dropIndicator} />
      {props.compact && !props.quickComposer && !props.chatOnly && (
        <ThreadDraftCompactHeader
          alignClass={alignClass}
          dragHandleRef={props.dragHandleRef}
          headerNeedsTrafficLightPad={headerNeedsTrafficLightPad}
          onClose={props.onClose}
          projectId={project.id}
          {...(scopeLabel ? { scopeLabel } : {})}
          {...(props.paneId ? { paneId: props.paneId } : {})}
          showCloseButton={props.showCloseButton}
        />
      )}
      <div
        ref={compactComposer ? undefined : anchorContainerRef}
        data-draft-body=""
        className={`${compactComposer ? alignClass : "mx-auto"} relative flex ${bodySizeClass} flex-col ${bodyPaddingClass}`}
      >
        {props.chatOnly ? (
          props.hideHero ? (
            <div className="min-h-0 flex-1" />
          ) : (
            <div className="flex min-h-0 flex-1 text-muted opacity-40">
              <ThreadDraftHero compact />
            </div>
          )
        ) : props.quickComposer ? null : props.compact ? (
          <ThreadDraftHero compact={props.compact} />
        ) : (
          // Spacer whose height is driven by useStableComposerAnchor to keep the
          // composer centered initially, then anchored as it grows.
          <div
            ref={anchorSpacerRef}
            aria-hidden
            className="w-full shrink-0"
            data-draft-composer-anchor-spacer=""
          />
        )}

        {/* Composer block: centered initially, then anchored by the input's top edge. */}
        <div
          ref={compactComposer ? undefined : anchorBlockRef}
          data-draft-composer-block=""
          className={`${compactComposer ? alignClass : "mx-auto shrink-0"} w-full ${blockMaxWidthClass} ${props.quickComposer ? "quick-composer-control-surface" : ""}`}
        >
          {props.chatOnly ? null : (
            <div data-draft-controls="" className="mb-1 flex items-center justify-between gap-2">
              <ProjectSwitchMenu
                currentProjectId={project.id}
                variant="compact"
                {...(props.paneId ? { paneId: props.paneId } : {})}
                {...(props.onProjectChange ? { onSelectProject: props.onProjectChange } : {})}
              />
              <PresentationModeTabs
                presentationMode={presentationMode}
                supportsTerminal={supportsTerminalMode}
                supportsGui={supportsGuiMode}
                compact={compactLayout}
                onChange={handlePresentationChange}
              />
            </div>
          )}
          <ThreadDraftComposerArea
            project={project}
            {...(props.paneId ? { paneId: props.paneId } : {})}
            {...(props.isolatedDraft ? { isolatedDraft: props.isolatedDraft } : {})}
            {...(props.composerVariant ? { composerVariant: props.composerVariant } : {})}
            {...(props.submitLabel ? { submitLabel: props.submitLabel } : {})}
            {...(props.restoreWorktreeSelectionToken !== undefined
              ? { restoreWorktreeSelectionToken: props.restoreWorktreeSelectionToken }
              : {})}
            selectedAgent={selectedAgentForConfig ?? selectedAgent}
            controls={draftControls}
            config={{
              ...launchSelectionFields(draftConfig, selectedAgentForConfig?.capabilities),
              ...(selectedRuntimeVariant ? { runtimeVariant: selectedRuntimeVariant } : {}),
              ...(workflows &&
              selectedAgentForConfig &&
              supportsWorkflowMode(selectedAgentForConfig.capabilities, model)
                ? { workflows: true }
                : {}),
              ...(mode ? { mode } : {}),
              ...(launchApprovalPolicy ? { approvalPolicy: launchApprovalPolicy } : {}),
              ...(approvalsReviewer ? { approvalsReviewer } : {}),
              ...(sandboxMode ? { sandboxMode } : {}),
              ...mcpConfig,
              ...(draftCrew
                ? { crew: draftCrew }
                : draftCrewExplicitlyCleared
                  ? { crew: null }
                  : {}),
            }}
            compact={compactComposer}
            {...(props.chatOnly ? { hideWorkspaceControls: true } : {})}
            paneCount={props.paneCount}
            gitBranch={gitBranch}
            worktreeMode={effectiveWorktreeMode}
            supportsModePicker={supportsModePicker}
            presentationMode={presentationMode}
            {...(props.composerPlaceholder ? { placeholder: props.composerPlaceholder } : {})}
            {...(props.submitOnEnter !== undefined ? { submitOnEnter: props.submitOnEnter } : {})}
            {...(props.autoFocusComposer !== undefined
              ? { autoFocus: props.autoFocusComposer }
              : {})}
            {...(props.pickFiles ? { pickFiles: props.pickFiles } : {})}
            {...(props.importFiles ? { importFiles: props.importFiles } : {})}

            onConfigChange={onConfigPatch}
            onWorktreeModeChange={setWorktreeMode}
            onSwitchBranch={handleSwitchBranch}
            onRememberPresentationMode={() => {
              if (!props.chatOnly) setLastPresentationMode(selectedAgent.kind, presentationMode);
            }}
            onStart={onStart}
          />
        </div>
        {/* Absorbs the slack below the anchored composer in the full draft view.
            The news line lives here so it can never move the composer. */}
        {compactComposer ? null : (
          <div data-draft-slack="" className="flex min-h-0 w-full flex-1 flex-col items-center">
            {showNewsLine ? (
              <NewsLine
                key={draftVisit}
                visitKey={draftVisit}
                className={`mt-3 w-full ${blockMaxWidthClass}`}
              />
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
