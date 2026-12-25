import { RemoteClientError } from "@/shared/remote/clientErrors";
import { DraftRecoveryNotice } from "@/renderer/components/composer/DraftRecoveryNotice";
import { mergeDraftContent, composerSeedQueue } from "@/renderer/state/projectReferences";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "@heroui/react";
import { Monitor, Settings2, Webhook } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type {
  AgentStatus,
  GitBranchInfo,
  Project,
  PromptSegment,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { MAX_EXPERIMENT_CANDIDATES } from "@/shared/contracts";
import { hasSelectableReasoning } from "@/shared/agentSelection";
import { mergeMcpServers } from "@/shared/contracts/mcpServer";
import { isHomeProject } from "@/shared/homeScope";
import { hasSendablePromptContent, skillSegmentFromSlashCommand } from "@/shared/promptContent";
import { friendlyError } from "@/shared/messages";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { isQuickComposerWindow, isRemoteSession, readBridge } from "@/renderer/bridge";
import { hostRunsOnThisMachine } from "@/renderer/state/hostLocality";
import { useAttachmentImageAuthority } from "@/renderer/components/thread/threadImageAuthority";
import { hasAnyClientBridge } from "@/renderer/clientRuntime";
import {
  AttachmentBar,
  ComputerUseChip,
  McpChip,
} from "@/renderer/components/composer/AttachmentBar";
import { type ComposerCustomMcpItem } from "@/renderer/components/composer/ComposerAddMenu";
import { LiveVoiceButton } from "@/renderer/components/composer/LiveVoiceControls";
import { useImplicitMcpServers } from "@/renderer/components/composer/implicitMcpServers";
import {
  captureTurnClientContext,
  useTurnClientContextCapture,
} from "@/renderer/components/composer/turnClientContext";
import { composerCustomMcpItems } from "@/renderer/components/composer/composerCustomMcpServers";
import {
  composerMcpServers,
  COMPUTER_USE_MCP_ID,
  mcpTogglePatch,
  providerMcpSettingEnabled,
  providerOwnsMcpConfig,
} from "@/renderer/components/composer/composerMcpServers";
import { openAttachmentLightbox } from "@/renderer/components/composer/ImageLightbox";
import { useComposerImageTarget } from "@/renderer/components/composer/composerImageTargets";
import {
  pluginLabelsForMcpServers,
  pluginMentionsForAvailableMcp,
  withoutPluginBackedMcpMentions,
} from "@/renderer/components/composer/pluginBackedMcp";
import { openPdfPreview } from "@/renderer/components/pdf/openPdfPreview";
import {
  MentionInput,
  type McpMentionItem,
  type MentionInputHandle,
} from "@/renderer/components/composer/MentionInput";
import { useThreadMentionItems } from "@/renderer/components/composer/useThreadMentionItems";
import { useCrewMentionItems } from "@/renderer/components/crew/useCrewMentionItems";
import { storableAttachment, useAttachments } from "@/renderer/components/composer/useAttachments";
import { ComposerVoiceInput } from "@/renderer/components/composer/ComposerVoiceInput";
import type { VoiceInputHandle } from "@/renderer/components/composer/VoiceInputButton";
import { useDictationSubmit } from "@/renderer/components/composer/useDictationSubmit";
import { getComputerUseScope } from "@/renderer/components/composer/computerUseScope";
import type { CanvasAreaPrompt } from "@/shared/canvasAreaPrompt";
import { useBrowserAttachInbox } from "@/renderer/state/browserAttachInbox";
import { useBrowserAttachInboxDrain } from "./useBrowserAttachInboxDrain";
import {
  drainComposerInputsInto,
  useComposerInputInbox,
} from "@/renderer/state/composerInputInbox";
import { flattenSegments } from "@/renderer/components/composer/serializeMentions";
import {
  BranchSelector,
  generateWorktreeBranch,
  type BranchSelection,
  type BranchSelectorProps,
} from "@/renderer/components/common/BranchSelector/BranchSelector";
import { resolveModelLabel } from "@/renderer/components/providers/modelDisplay";
import { launchExperiment } from "@/renderer/actions/experimentActions";
import { updateProjectWorktreeBaseBranch } from "@/renderer/actions/projectActions";
import {
  ExperimentDraftTargets,
  type ExperimentDraftCandidate,
} from "@/renderer/components/experiment/ExperimentDraftTargets";
import { useAppStore } from "@/renderer/state/appStore";
import { useResidentProjectMcpServers } from "@/renderer/state/projectSettings/useResidentProjectMcpServers";
import {
  preserveDraftSubmission,
  materializeDraftSegments,
  dispatchDraftSubmission,
  acceptDraftSubmission,
  retireFailedDraftSubmission,
  wasDraftLaunchErrorNotified,
  hasStagedClientDraftAsset,
  draftSubmissionUploadScope,
  type DraftSubmission,
} from "@/renderer/actions/clientDraftSubmission";
import { composerDraftStorage } from "@/renderer/state/composerDraftStorage";
import {
  readClientSubmission,
  claimClientSubmission,
  subscribeClientDraftSubmissions,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
import {
  activeDraftSubmission,
  isActiveDraftSubmission,
  isCurrentDraftCheckpoint,
  retainActiveDraftSubmission,
} from "@/renderer/state/composerDrafts/activeDraftSubmissions";
import { registerMountedProjectDraft } from "@/renderer/state/mountedProjectDrafts";

import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { isDraftContentNonEmpty, type DraftContent } from "@/renderer/state/slices/types";
import { ThreadCommandPanel } from "./ThreadCommandPanel";
import {
  usePluginMentionItems,
  useSkillSlashCommandState,
} from "@/renderer/components/skills/useSkills";
import { ThreadAgentUpdateDock } from "./ThreadAgentUpdateDock";
import { RemoteHostUpdateDock } from "./RemoteHostUpdateDock";
import { ThreadAuthRequiredDock } from "./ThreadAuthRequiredDock";
import { composerRuntimeRequirement } from "../providers/composerRuntimeRequirement";
import { ThreadRuntimeInstallDock } from "./ThreadRuntimeInstallDock";
import { ThreadComposer, type ComposerControl } from "./ThreadComposer";
import { isPlanModeControl } from "../providers/composerControlBuilders";
import { supportsUsableFastMode } from "./threadDraftViewHelpers";
import {
  bindLeadingSkillUnlessLocalAction,
  filterSlashCommands,
  handleSlashCommandPanelKeyDown,
  rebindSkillSegments,
  resolveAvailableSlashCommands,
  resolveLocalActionUnlessSkill,
} from "./threadSlashCommands";
import { useKeybindingStore } from "@/renderer/commands/keybindingStore";
import { handleComposerControlShortcut } from "./threadComposerShortcuts";
import {
  DraftRepositoryControl,
  WorktreeOnlyLabel,
} from "@/renderer/components/repositories/DraftRepositoryControl";
import { RepositoryLaunchFailure } from "@/renderer/components/repositories/RepositoryLaunchFailure";
import { useDraftRepositories } from "@/renderer/components/repositories/useDraftRepositories";
import { useWorktreeControl } from "@/renderer/components/repositories/useWorktreeControl";
import { WorktreeRepositoryControl } from "@/renderer/components/repositories/WorktreeRepositoryControl";
import {
  launchesWithoutRepositories,
  planRepositoryLaunch,
} from "@/renderer/actions/repositoryWorktreeActions";
import {
  dismissRepositoryFailure,
  repositoryDraft,
  returnToRepositoryDraft,
  useRepositorySelectionStore,
  type RepositoryLaunchAttempt,
} from "@/renderer/state/projectRepositories/repositorySelectionStore";
import { WorktreeModeSelect, type WorktreeMode } from "./WorktreeModeSelect";
import { useDraftLiveVoice } from "./useDraftLiveVoice";
import {
  isCurrentCheckoutRef,
  localBranchNameFromRef,
  resolveWorktreeOriginRef,
} from "@/shared/worktreeBaseRef";
import { resolveImplicitThreadWorktreeBase } from "@/shared/threadWorktreeLaunch";

import {
  DraftComposerAddMenu,
  DraftComposerAfterControls,
  HookInstallProposal,
  type DraftComposerAddMenuProps,
  type DraftStartInput,
  type DraftStartOutcome,
  type DraftStartResult,
} from "./DraftHookInstallProposal";

const EMPTY_BRANCHES: GitBranchInfo[] = [];

export type { DraftStartInput, DraftStartOutcome, DraftStartResult };

export function ThreadDraftComposerArea(props: {
  project: Project;
  paneId?: string;
  /** Ephemeral surface-owned draft storage (e.g. Side Chat) that never touches the project's shared draft. */
  isolatedDraft?: {
    composerId: string;
    initialContent?: DraftContent;
    onChange?: (content: DraftContent) => void;
  };
  composerVariant?: "draft" | "active";
  submitLabel?: string;
  selectedAgent: AgentStatus;
  controls: ComposerControl[];
  config: ThreadConfig;
  compact: boolean | undefined;
  /** Embedded clients cannot manage branches or experiment workspaces. */
  hideWorkspaceControls?: boolean;
  paneCount: number | undefined;
  gitBranch: string | undefined;
  worktreeMode: boolean;
  supportsModePicker: boolean;
  presentationMode: ThreadPresentationMode;
  placeholder?: string;
  /** Restores the selection replaced by a one-shot worktree target when this token changes. */
  restoreWorktreeSelectionToken?: number;
  /**
   * Override whether unmodified Enter submits instead of inserting a newline.
   * Defaults to submit on desktop (Electron and desktop PWA) and newline on
   * compact/mobile PWA.
   */
  submitOnEnter?: boolean;
  /** Override mount autofocus without changing the active submit behavior. */
  autoFocus?: boolean;
  pickFiles?: () => Promise<string[] | null>;
  importFiles?: (files: readonly File[]) => Promise<string[]>;

  onConfigChange: (patch: Partial<ThreadConfig>) => void;
  onWorktreeModeChange: (worktreeMode: boolean) => void;
  onSwitchBranch: NonNullable<BranchSelectorProps["onSwitchBranch"]>;
  onRememberPresentationMode: () => void;
  onActiveInputChange?: (active: boolean) => void;
  onStart: (input: DraftStartInput) => DraftStartResult | Promise<DraftStartResult>;
}) {
  const { t } = useLingui();
  const [prompt, setPrompt] = useState("");
  const implicitMcpServers = useImplicitMcpServers();
  const captureClientContext = useTurnClientContextCapture();
  const promptRef = useRef("");
  const [hasContent, setHasContent] = useState(false);
  // Set to true while an agent-binary update is running for this project's env.
  // Locks the composer Send so the user can't fire a thread mid-upgrade — the
  // launched agent would race with the still-running install and could pick up
  // either binary, which is a confusing state to debug.
  const [agentUpdating, setAgentUpdating] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submissionInFlightRef = useRef(false);
  const restoringDraftRef = useRef(true);
  const [experimentMode, setExperimentMode] = useState(false);
  const [experimentCandidates, setExperimentCandidates] = useState<ExperimentDraftCandidate[]>([]);
  const [experimentBaseBranch, setExperimentBaseBranch] = useState<string | null>(null);
  const compactLayout = useCompactLayout();
  // Two independent facts. A browser client is a different kind of client: no
  // native file paths, no desktop-internal event frames, its own input
  // conventions. A project on another host lives on a machine whose files,
  // installs and settings this one does not share. Each use below names the one
  // it depends on; `hostIsLocalToClient` is for what needs both absent.
  const isBrowserClient = isRemoteSession();
  const projectOnThisMachine = hostRunsOnThisMachine(props.project);
  const hostIsLocalToClient = projectOnThisMachine && !isBrowserClient;
  const { importFiles } = props;
  const autoFocus = props.autoFocus ?? ((props.paneCount ?? 1) === 1 && !isBrowserClient);
  const isQuickComposer = hasAnyClientBridge() ? isQuickComposerWindow() : false;
  const voiceInputEnabled = useSharedSettings((s) => s.audio.showVoiceInputButton);
  const showVoiceInputButton = voiceInputEnabled;
  // Persistent (standing-default) composer MCP enablement, keyed by MCP id.
  const persistentMcpServers = useSharedSettings((s) => s.enabledMcpServers);
  const disabledBuiltInMcpServers = useSharedSettings((s) => s.disabledBuiltInMcpServers);
  const setMcpServerEnabled = useSharedSettings((s) => s.setMcpServerEnabled);
  const userCustomMcpServers = useSharedSettings((s) => s.mcpServers);
  const providerMcpSettings = useSharedSettings((s) => s.agentSettings[props.selectedAgent.kind]);
  const mentionRef = useRef<MentionInputHandle>(null);
  const voiceInputRef = useRef<VoiceInputHandle>(null);
  const dictation = useDictationSubmit(voiceInputRef);
  // A send that waited for dictation runs with the draft's state at that point.
  const submitSegmentsRef = useRef<typeof submitSegments>(null);
  useLayoutEffect(() => {
    submitSegmentsRef.current = submitSegments;
  });
  const attachments = useAttachments({
    onDraftChange: () => checkpointDraft(),
    source: {
      ...(props.project.remoteServerId ? { remoteServerId: props.project.remoteServerId } : {}),
    },
  });
  const activeInput = hasContent || dictation.dictating || attachments.attachments.length > 0;
  const emitActiveInputChange = useEffectEvent((active: boolean) => {
    props.onActiveInputChange?.(active);
  });
  useEffect(() => {
    emitActiveInputChange(activeInput);
  }, [activeInput]);
  // Remote-project attachments are stored on the paired desktop; resolve
  // previews through its image endpoint instead of the local-file protocol.
  const remoteDesktopId = props.project.remoteServerId;
  const hostUpdateRestarting = useRemoteServersStore((state) =>
    remoteDesktopId ? state.hostUpdateRestarts[remoteDesktopId] !== undefined : false,
  );
  const { imageUrlForPath: attachmentImageUrlForPath, readiness: remoteImageReadiness } =
    useAttachmentImageAuthority(remoteDesktopId);
  const inboxKey = props.isolatedDraft?.composerId ?? props.paneId ?? `draft:${props.project.id}`;
  const fallbackInboxKey = props.isolatedDraft ? inboxKey : `draft:${props.project.id}`;
  const projectId = props.project.id;

  const pendingComposerInputs = useComposerInputInbox((s) => s.itemsByComposer[inboxKey]);
  const pendingFallbackComposerInputs = useComposerInputInbox((s) =>
    inboxKey === fallbackInboxKey ? undefined : s.itemsByComposer[fallbackInboxKey],
  );
  const submittedRef = useRef(false);
  const draftVoice = useDraftLiveVoice(submittedRef, inboxKey);
  const { liveVoiceActive, pendingOperationCount, cancel: cancelDraftVoice } = draftVoice;
  useBrowserAttachInboxDrain(inboxKey, (input) => {
    cancelDraftVoice();
    attachments.addPicked(input);
  });
  function attachImage(file: File, area?: Partial<CanvasAreaPrompt>) {
    cancelDraftVoice();
    void draftVoice
      .trackOperation(() => attachments.addClipboardImage(file, area))
      .catch((error: unknown) => toast.danger(friendlyError(error)));
  }
  // Sending clears the composer, so it takes no images until that settles.
  useComposerImageTarget(inboxKey, !isSubmitting, (images) => {
    for (const { file, ...area } of images) attachImage(file, area);
    if (!compactLayout) requestAnimationFrame(() => mentionRef.current?.focus());
  });
  const initialPendingWorktreeSelection = props.isolatedDraft
    ? null
    : (useAppStore.getState().pendingDraftWorktreeSelections[props.project.id] ?? null);
  const [branchSelection, setBranchSelection] = useState<BranchSelection | null>(
    initialPendingWorktreeSelection,
  );
  const worktreeSelectionRestoreRef = useRef<{
    branchSelection: BranchSelection | null;
    worktreeMode: boolean;
  } | null>(
    initialPendingWorktreeSelection
      ? { branchSelection: null, worktreeMode: props.worktreeMode }
      : null,
  );
  const previousRestoreTokenRef = useRef(props.restoreWorktreeSelectionToken);
  const pendingWorktreeSelection = useAppStore(
    (s) => s.pendingDraftWorktreeSelections[props.project.id],
  );
  const pendingComposerSeed = useAppStore((s) => s.pendingComposerSeeds[props.project.id]);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const commandListId = useId();
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [controlOpenRequest, setControlOpenRequest] = useState<{
    target: "model" | "effort" | "crew";
    nonce: number;
  } | null>(null);
  const saveDraftContent = useAppStore((s) => s.saveDraftContent);
  const clearDraftContent = useAppStore((s) => s.clearDraftContent);
  const latestSegmentsRef = useRef<PromptSegment[]>([]);
  const mountedDraftActionsRef = useRef({
    getAttachments: attachments.getDraftAttachments,
    restoreAttachments: attachments.restore,
    saveDraftContent,
  });
  mountedDraftActionsRef.current = {
    getAttachments: attachments.getDraftAttachments,
    restoreAttachments: attachments.restore,
    saveDraftContent,
  };
  const [initialDraft] = useState(() => ({
    content: props.isolatedDraft
      ? props.isolatedDraft.initialContent
      : useAppStore.getState().draftContents[projectId],
    deferred: props.isolatedDraft ? undefined : activeDraftSubmission("project", projectId),
  }));
  const deferredDraftRef = useRef(initialDraft.deferred);
  const { commands: skillCommands, resolved: skillCommandsResolved } = useSkillSlashCommandState(
    props.project.location,
    props.selectedAgent.kind,
    props.presentationMode,
    props.project.pluginOverrides,
  );
  const pluginMentions = usePluginMentionItems(
    props.project.location,
    props.selectedAgent.kind,
    props.presentationMode,
    props.project.pluginOverrides,
  );
  const slashLookupContext = {
    agentKind: props.selectedAgent.kind,
    presentationMode: props.presentationMode,
    runtimeLabel: props.selectedAgent.capabilities.runtimeLabel,
  };
  const availableCommands = resolveAvailableSlashCommands(
    undefined,
    props.selectedAgent.capabilities.slashCommands,
    {
      ...slashLookupContext,
      hasEffort: hasSelectableReasoning(props.selectedAgent.capabilities, props.config.model),
      supportsFast: supportsUsableFastMode(props.selectedAgent.capabilities, props.config.model),
      skillCommands,
      disabledSkillNames: props.selectedAgent.capabilities.disabledSkillNames,
    },
  );
  const filteredCommands = filterSlashCommands(availableCommands, slashQuery);
  const showCommandPanel = filteredCommands.length > 0;
  const authRequired = props.selectedAgent.authState === "missing";
  const runtimeRequirement = composerRuntimeRequirement(
    props.selectedAgent,
    props.presentationMode,
  );
  const isHomeScope = isHomeProject(props.project);
  const threadMentions = useThreadMentionItems(
    isHomeScope
      ? {
          kind: "workspace",
          projectId: props.project.id,
          currentWorktreePath: branchSelection?.worktreePath,
        }
      : {
          kind: "project",
          projectId: props.project.id,
          currentWorktreePath: branchSelection?.worktreePath,
        },
  );
  const crewMentions = useCrewMentionItems(props.config);
  // Registry-driven MCP toggles. The "+" add menu now flips the *persistent*
  // enablement (a standing default applied to every new thread), keyed by MCP
  // id — not the per-thread config flag. A new MCP server means adding one
  // descriptor to the registry.
  const availableComposerMcpServers = composerMcpServers.filter(
    (descriptor) =>
      disabledBuiltInMcpServers[descriptor.id] !== true &&
      !implicitMcpServers.includes(descriptor.id),
  );
  const providerOwnsMcp = providerOwnsMcpConfig(props.selectedAgent.capabilities);
  // A desktop project on a paired host launches there, and that host's
  // provider settings are not present in this renderer. A browser client does
  // hydrate the shared store from the host it is bound to, so there the
  // settings read here are the project host's and the provider-owned MCP set
  // can still be rendered.
  const settingsAreProjectHosts = projectOnThisMachine || isBrowserClient;
  const providerOwnsMcpForComposer = providerOwnsMcp && settingsAreProjectHosts;
  const mcpServers = availableComposerMcpServers.map((descriptor) => ({
    descriptor,
    enabled: providerOwnsMcpForComposer
      ? providerMcpSettingEnabled(
          props.selectedAgent.capabilities,
          providerMcpSettings,
          descriptor.configKey,
        )
      : persistentMcpServers[descriptor.id] === true,
    visible: providerOwnsMcp
      ? providerOwnsMcpForComposer &&
        descriptor.isAvailable(props.project.location) &&
        providerMcpSettingEnabled(
          props.selectedAgent.capabilities,
          providerMcpSettings,
          descriptor.configKey,
        )
      : descriptor.getScope(
          props.selectedAgent.capabilities,
          props.presentationMode,
          props.project.location,
        ) !== "none",
    onToggle: (next: boolean) => {
      if (!providerOwnsMcp) {
        setMcpServerEnabled(descriptor.id, next);
      }
    },
  }));
  useResidentProjectMcpServers(props.project);
  // User-configured MCP servers (global + this project's workspace scope).
  // Toggling flips the server's persistent `enabled` flag — the same switch as
  // the MCP Servers settings page — because custom servers bind at launch from
  // settings, not from per-thread config. The launch-time merge helper decides
  // which workspace entries override global ones, so the menu can't drift from
  // what actually launches. Provider-owned MCP rows are shown read-only here;
  // their settings page remains the single place that changes them.
  const projectCustomMcpServers = props.project.mcpServers ?? [];
  const mergedCustomMcpServers = mergeMcpServers(userCustomMcpServers, projectCustomMcpServers);
  const visibleCustomMcpServers = providerOwnsMcp
    ? providerOwnsMcpForComposer
      ? mergedCustomMcpServers.filter((server) => server.enabled)
      : []
    : mergedCustomMcpServers;
  const customMcpServers: ComposerCustomMcpItem[] = composerCustomMcpItems({
    servers: visibleCustomMcpServers,
    userServers: userCustomMcpServers,
    projectServers: projectCustomMcpServers,
    projectId: props.project.id,
    projectLocation: props.project.location,
    editable: !providerOwnsMcp,
  });
  // Composer chips represent per-thread *mentions* only: a server whose config
  // flag is on for this draft but that isn't persistently enabled. Persistently
  // enabled servers are on for every thread and show no chip.
  const mentionedMcpServers = availableComposerMcpServers.filter(
    (descriptor) =>
      props.config[descriptor.configKey] === true &&
      persistentMcpServers[descriptor.id] !== true &&
      (!providerOwnsMcp || providerOwnsMcpForComposer),
  );

  // Worktree creation lives in the composer toolbar. Transferring uncommitted
  // changes is only meaningful when the new worktree forks from the current
  // (dirty) checkout.
  const projectStatus = useGitStore((s) => s.statuses[props.project.id]);
  const projectBranches = useGitStore(
    (s) => s.branches[props.project.id]?.branches ?? EMPTY_BRANCHES,
  );
  const projectDefaultBranch = useGitStore((s) => s.branches[props.project.id]?.defaultBranch);
  const hasUncommittedChanges =
    !!projectStatus && projectStatus.staged.length + projectStatus.unstaged.length > 0;
  const trackingWorktreeBase =
    projectStatus &&
    props.gitBranch &&
    projectStatus.branch === props.gitBranch &&
    projectStatus.tracking
      ? projectStatus.tracking
      : undefined;
  // New worktrees fork from the project's pinned base, else the repository's
  // default branch (the remote HEAD, e.g. `origin/main`), rather than whatever
  // the main checkout is on. Fall back to the checkout only when neither is
  // known. A pin whose branch no longer exists is ignored.
  const pinnedWorktreeBranch = props.project.worktreeBaseBranch;
  const implicitWorktreeBase = resolveImplicitThreadWorktreeBase(
    pinnedWorktreeBranch,
    projectBranches,
    projectDefaultBranch,
    trackingWorktreeBase,
  );
  const defaultWorktreeBase = implicitWorktreeBase ?? props.gitBranch;
  // Experiments launch from a local branch, so they keep the checkout's base.
  const experimentDefaultBase = trackingWorktreeBase ?? props.gitBranch;
  const selectedWorktreeBase = branchSelection?.baseBranch ?? branchSelection?.branch;
  const worktreeBase = selectedWorktreeBase ?? defaultWorktreeBase;
  // The worktree dropdown's "+ changes" choice is offered unless the user picked
  // an explicit non-checkout base: choosing it re-forks from the dirty checkout,
  // so it stays available while the base is still the implicit default. This is
  // independent of whether worktree mode is already on, since selecting it also
  // turns worktree mode on.
  const canBringChanges =
    hasUncommittedChanges &&
    (selectedWorktreeBase === undefined ||
      selectedWorktreeBase === implicitWorktreeBase ||
      selectedWorktreeBase === props.gitBranch ||
      selectedWorktreeBase === trackingWorktreeBase);
  // Transferring is only meaningful once worktree mode is actually on.
  const canTransferUncommitted = props.worktreeMode && canBringChanges;
  const shouldTransferUncommitted =
    canTransferUncommitted && branchSelection?.transferUncommitted === true;

  const worktreeSelected = branchSelection?.isWorktree ?? props.worktreeMode;
  const worktreeMode: WorktreeMode = !worktreeSelected
    ? "none"
    : shouldTransferUncommitted
      ? "new-with-changes"
      : "new";

  // A project with several repositories gets its own control in place of the
  // branch picker. An existing worktree already has its repositories.
  const repositories = useDraftRepositories(props.project, {
    enabled: !isHomeScope && !props.hideWorkspaceControls && !branchSelection?.worktreePath,
    mode: worktreeSelected ? "worktree" : "branch",
    bringChanges: branchSelection?.transferUncommitted === true,
  });
  const existingWorktree = useWorktreeControl(
    branchSelection?.worktreePath ? props.project.id : undefined,
    branchSelection?.worktreePath,
  );
  const [repositoryMenuOpen, setRepositoryMenuOpen] = useState(false);
  const repositoryFailure = useRepositorySelectionStore(
    (s) => repositoryDraft(s.drafts, props.project.id).failure?.message,
  );
  const usesRepositories = repositories.kind !== "none" && !experimentMode;
  const repositoryMode =
    repositories.worktreeOnly || (repositories.kind === "choose" && worktreeSelected)
      ? ("worktree" as const)
      : ("branch" as const);
  const repositoriesBlockSend =
    usesRepositories && repositoryMode === "worktree" && repositories.isBlocked;

  function handleRepositoryModeChange(mode: WorktreeMode) {
    if (mode === "none") {
      props.onWorktreeModeChange(false);
      setBranchSelection(null);
      return;
    }
    props.onWorktreeModeChange(true);
    const branch = props.gitBranch ?? "";
    setBranchSelection({
      branch,
      isWorktree: true,
      transferUncommitted: mode === "new-with-changes",
    });
  }

  function chooseRepositoryBase(repositoryIds: readonly string[], branch: string) {
    // Uncommitted changes only fit the branch they were made on.
    if (branchSelection?.transferUncommitted) handleRepositoryModeChange("new");
    repositories.actions.onChooseBase(repositoryIds, branch);
  }

  function resolveOriginBase(branchName: string): string {
    return resolveWorktreeOriginRef(branchName, projectBranches, projectStatus?.tracking);
  }

  function selectNewWorktree(overrides?: Partial<BranchSelection>) {
    const base = overrides?.baseBranch ?? worktreeBase ?? props.gitBranch ?? "";
    setBranchSelection({ branch: base, baseBranch: base, isWorktree: true, ...overrides });
  }

  function handleWorktreeModeChange(mode: WorktreeMode) {
    if (mode === "none") {
      props.onWorktreeModeChange(false);
      setBranchSelection(null);
      return;
    }
    props.onWorktreeModeChange(true);
    // Keep an existing worktree selection (e.g. a worktreePath from "New thread
    // in worktree") intact rather than rebuilding it into a brand-new branch.
    if (branchSelection?.worktreePath) return;
    // Worktree + changes must fork from the local checkout so uncommitted
    // files can be copied. Plain worktree uses the origin ref.
    const localBase = props.gitBranch;
    const originBase = defaultWorktreeBase ? resolveOriginBase(defaultWorktreeBase) : localBase;
    const baseBranch = mode === "new-with-changes" ? localBase : originBase;
    selectNewWorktree({
      ...(baseBranch ? { baseBranch } : {}),
      transferUncommitted: mode === "new-with-changes",
    });
  }

  // Setting a default also makes it this draft's base; clearing it keeps the
  // current selection.
  function handleDefaultWorktreeBranchChange(branch: string | undefined) {
    updateProjectWorktreeBaseBranch(props.project.id, branch);
    if (branch) handleBranchSelect({ branch, baseBranch: branch, isWorktree: true });
  }

  function handleBranchSelect(selection: BranchSelection) {
    if (selection.worktreePath || !selection.isWorktree) {
      setBranchSelection(selection);
      return;
    }
    const selected = selection.baseBranch ?? selection.branch;
    const keepChanges =
      (shouldTransferUncommitted || selection.transferUncommitted === true) &&
      isCurrentCheckoutRef(selected, props.gitBranch, projectStatus?.tracking);
    if (keepChanges) {
      const localName = localBranchNameFromRef(selected, projectBranches);
      setBranchSelection({
        ...selection,
        branch: localName,
        baseBranch: localName,
        transferUncommitted: true,
      });
      return;
    }
    const originBase = resolveOriginBase(selected);
    setBranchSelection({
      ...selection,
      branch: originBase,
      baseBranch: originBase,
    });
  }

  const computerUseScope =
    disabledBuiltInMcpServers[COMPUTER_USE_MCP_ID] === true
      ? "none"
      : getComputerUseScope(
          props.selectedAgent.capabilities,
          props.presentationMode,
          props.project.location,
        );
  const computerUseEnabled = props.config.computerUse === true;
  const providerComputerUseEnabled =
    providerOwnsMcpForComposer &&
    disabledBuiltInMcpServers[COMPUTER_USE_MCP_ID] !== true &&
    props.project.location.kind !== "wsl" &&
    providerMcpSettingEnabled(props.selectedAgent.capabilities, providerMcpSettings, "computerUse");
  const computerUsePersistent = persistentMcpServers[COMPUTER_USE_MCP_ID] === true;
  // Same chip rule as the registry servers: a chip only for a per-thread mention,
  // never for the persistent standing default.
  const showComputerUseChip =
    (providerOwnsMcp ? providerOwnsMcpForComposer : computerUseScope !== "none") &&
    computerUseEnabled &&
    !computerUsePersistent;
  const onConfigChange = props.onConfigChange;
  // `@`-mention affordances: disabled servers enable the capability for this
  // draft; already-effective servers remain available and insert a textual
  // mention that directs the agent to use them for this turn.
  const mcpMentions: McpMentionItem[] = [
    ...(disabledBuiltInMcpServers["app-controls"] !== true && !providerOwnsMcp
      ? [
          {
            id: "app-controls",
            name: t`Poracode`,
            icon: Settings2,
            enabled: true,
          },
        ]
      : []),
    ...availableComposerMcpServers
      .filter((descriptor) =>
        providerOwnsMcp
          ? providerOwnsMcpForComposer &&
            descriptor.isAvailable(props.project.location) &&
            providerMcpSettingEnabled(
              props.selectedAgent.capabilities,
              providerMcpSettings,
              descriptor.configKey,
            )
          : descriptor.getScope(
              props.selectedAgent.capabilities,
              props.presentationMode,
              props.project.location,
            ) !== "none",
      )
      .map((descriptor) => ({
        id: descriptor.id,
        name: t(descriptor.label),
        icon: descriptor.icon,
        enabled: providerOwnsMcp ? true : props.config[descriptor.configKey] === true,
      })),
    ...visibleCustomMcpServers
      .filter((server) => server.enabled)
      .map((server) => ({
        id: server.id,
        name: server.name,
        icon: Webhook,
        enabled: true,
      })),
    ...((
      providerOwnsMcp
        ? providerOwnsMcpForComposer && providerComputerUseEnabled
        : computerUseScope !== "none"
    )
      ? [
          {
            id: COMPUTER_USE_MCP_ID,
            name: t`Computer Use`,
            icon: Monitor,
            enabled: providerOwnsMcpForComposer ? true : computerUseEnabled,
          },
        ]
      : []),
  ];
  // One row per tool: a plugin that wraps a built-in server replaces that
  // server's own mention instead of sitting next to an identical row, and only
  // while this draft can offer that server at all.
  const composerPluginMentions = pluginMentionsForAvailableMcp(pluginMentions, mcpMentions);
  const composerMcpMentions = withoutPluginBackedMcpMentions(mcpMentions, composerPluginMentions);
  // The "+" menu and the enabled chips name the same capability as the mention
  // list: a server a plugin packages reads as that plugin everywhere.
  const composerPluginLabels = pluginLabelsForMcpServers(composerPluginMentions);
  const onMcpMentionSelect = (id: string) => {
    if (id === COMPUTER_USE_MCP_ID) {
      if (disabledBuiltInMcpServers[COMPUTER_USE_MCP_ID] !== true && computerUseScope !== "none") {
        onConfigChange({ computerUse: true });
      }
      return;
    }
    const descriptor = availableComposerMcpServers.find((server) => server.id === id);
    if (descriptor) onConfigChange(mcpTogglePatch(descriptor.configKey, true));
  };
  const onMcpMentionSelectRef = useRef(onMcpMentionSelect);
  onMcpMentionSelectRef.current = onMcpMentionSelect;
  const controls: ComposerControl[] = controlOpenRequest
    ? props.controls.map((control) => {
        if (controlOpenRequest.target === "model" && control.kind === "provider-model") {
          return { ...control, openSignal: controlOpenRequest.nonce };
        }
        if (controlOpenRequest.target === "effort" && control.kind === "effort-context") {
          return { ...control, openSignal: controlOpenRequest.nonce };
        }
        if (controlOpenRequest.target === "crew" && control.kind === "crew") {
          return { ...control, openSignal: controlOpenRequest.nonce };
        }
        return control;
      })
    : props.controls;
  const controlKinds = controls.map((control) => control.kind ?? "menu").join(",");
  const toolbarLayoutKey = [
    props.selectedAgent.kind,
    props.presentationMode,
    props.config.model,
    props.config.effort ?? "",
    props.config.contextSize ?? "",
    props.selectedAgent.capabilities.fastModels?.includes(props.config.model)
      ? "fast-control"
      : "no-fast-control",
    props.gitBranch ?? "",
    props.worktreeMode ? "worktree" : "branch",
    authRequired ? "auth-required" : "auth-ready",
    branchSelection?.branch ?? "",
    branchSelection?.baseBranch ?? "",
    branchSelection?.isWorktree ? "selection-worktree" : "selection-branch",
    canTransferUncommitted ? "can-transfer" : "no-transfer",
    usesRepositories ? "repositories" : "one-branch",
    experimentMode ? "experiment" : "thread",
    controlKinds,
  ].join("|");

  useEffect(() => {
    if (computerUseScope === "none" && computerUseEnabled) {
      onConfigChange({ computerUse: false });
    }
  }, [computerUseScope, computerUseEnabled, onConfigChange]);

  function resetDraftRefs() {
    latestSegmentsRef.current = [];
  }

  function setFallbackPrompt(value: string) {
    promptRef.current = value;
    setPrompt(value);
  }

  function hasQueuedDraftInput() {
    const composerInbox = useComposerInputInbox.getState().itemsByComposer;
    if ((composerInbox[inboxKey]?.length ?? 0) > 0) return true;
    if (inboxKey !== fallbackInboxKey && (composerInbox[fallbackInboxKey]?.length ?? 0) > 0) {
      return true;
    }
    if ((useBrowserAttachInbox.getState().itemsByThread[inboxKey]?.length ?? 0) > 0) return true;
    return useAppStore.getState().pendingComposerSeeds[projectId] !== undefined;
  }

  function canPrepareDraftVoice() {
    if (
      submittedRef.current ||
      draftVoice.hasPendingOperations() ||
      attachments.hasPendingUploads()
    )
      return false;
    const segments = mentionRef.current?.serializeSegments() ?? [];
    const hasMeaningfulMentionContent =
      segments.some((segment) => segment.kind !== "text") || flattenSegments(segments).length > 0;
    return (
      !hasMeaningfulMentionContent &&
      promptRef.current.trim().length === 0 &&
      draftVoice.hasPendingOperations() === false &&
      attachments.getAttachments().length === 0 &&
      !hasQueuedDraftInput()
    );
  }

  function handleFallbackPromptChange(value: string) {
    cancelDraftVoice();
    setFallbackPrompt(value);
    latestSegmentsRef.current = value ? [{ kind: "text", content: value }] : [];
    checkpointDraft();
  }

  async function submitSegments(
    typedSegments: PromptSegment[],
    fallbackPrompt = "",
    voiceThreadId?: string,
  ) {
    if (submissionInFlightRef.current) return;
    if (attachments.hasPendingUploads()) return;
    if (!voiceThreadId) cancelDraftVoice();
    if (hostUpdateRestarting) return;
    if (experimentMode) {
      void runExperiment(attachments.toSegments(typedSegments), fallbackPrompt);
      return;
    }
    const boundSegments = bindLeadingSkillUnlessLocalAction(
      typedSegments,
      availableCommands,
      slashLookupContext,
    );
    const readySegments = rebindSkillSegments(
      boundSegments,
      availableCommands,
      (name) => t`Use the ${name} skill.`,
    );
    const currentSegments = attachments.toSegments(readySegments);
    const flatPrompt = flattenSegments(currentSegments) || fallbackPrompt.trim();
    if (!hasSendablePromptContent(flatPrompt, currentSegments) && !voiceThreadId) {
      return;
    }
    // Only what was typed is a command; a canvas prompt attached to it is not its argument.
    const localAction = resolveLocalActionUnlessSkill(
      readySegments,
      flattenSegments(readySegments) || fallbackPrompt.trim(),
      slashLookupContext,
    );
    if (localAction?.kind === "set-mode") {
      props.onConfigChange({ mode: localAction.mode });
      mentionRef.current?.clear();
      setFallbackPrompt("");
      setHasContent(false);
      resetDraftRefs();
      return;
    }
    if (localAction?.kind === "open-control") {
      setControlOpenRequest((prev) => ({
        target: localAction.target,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
      mentionRef.current?.clear();
      setFallbackPrompt("");
      setHasContent(false);
      resetDraftRefs();
      return;
    }
    if (localAction?.kind === "toggle-fast") {
      if (supportsUsableFastMode(props.selectedAgent.capabilities, props.config.model)) {
        props.onConfigChange({ fast: props.config.fast !== true });
      }
      mentionRef.current?.clear();
      setFallbackPrompt("");
      setHasContent(false);
      resetDraftRefs();
      return;
    }
    if (authRequired || runtimeRequirement) {
      return;
    }
    // Draft state may hold an empty model until one is chosen, but the wire
    // contract (threadConfigSchema) rejects it, so the launch would be refused
    // and silently dropped. Admit nonempty models only, before any launch or
    // draft-clear side effect.
    if (!props.config.model) {
      return;
    }

    // Capture the exact editor segments before submit clears the draft refs.
    // The launch payload prepends attachment tokens to these segments, so it
    // cannot be used to recover the editor: the attachment bar restores those
    // separately. If the parent unmounts this composer before a failed launch
    // settles, the editor ref is already null and this snapshot is the only
    // exact copy of what the user submitted.
    const submittedDraftSegments =
      mentionRef.current?.serializeSegments() ?? latestSegmentsRef.current;
    const submittedContent = {
      segments: submittedDraftSegments,
      attachments: attachments.getDraftAttachments(),
    };
    const clientContextCapture = captureTurnClientContext(captureClientContext);
    setIsSubmitting(true);
    let useWorktree = branchSelection?.isWorktree ?? props.worktreeMode;
    let repositoryLaunch: RepositoryLaunchAttempt | undefined;
    if (
      !isHomeScope &&
      !props.hideWorkspaceControls &&
      !branchSelection?.worktreePath &&
      !launchesWithoutRepositories(props.project.id, useWorktree)
    ) {
      submissionInFlightRef.current = true;
      try {
        const plan = await planRepositoryLaunch(props.project, {
          useWorktree,
          withChanges: branchSelection?.transferUncommitted === true,
        });
        if (plan.kind === "main-checkout") useWorktree = false;
        if (plan.kind === "worktree") {
          useWorktree = true;
          repositoryLaunch = plan.attempt;
        }
        dismissRepositoryFailure(props.project.id);
      } catch (error) {
        // Nothing was sent, so the prompt is still in the composer.
        submissionInFlightRef.current = false;
        setIsSubmitting(false);
        toast.danger(friendlyError(error));
        if (voiceThreadId) throw error;
        return;
      }
    }
    if (props.supportsModePicker) {
      props.onRememberPresentationMode();
    }
    const launchInput: DraftStartInput = {
      ...(voiceThreadId ? { threadId: voiceThreadId } : {}),
      agentKind: props.selectedAgent.kind,
      config: props.config,
      prompt: flatPrompt,
      ...(currentSegments.length > 0 ? { segments: currentSegments } : {}),
      presentationMode: props.presentationMode,
      ...(useWorktree
        ? branchSelection?.worktreePath
          ? {
              existingWorktreePath: branchSelection.worktreePath,
              worktreeBranch: branchSelection.branch,
            }
          : repositoryLaunch
            ? {
                worktreeBranch: repositoryLaunch.branch,
                worktreeIsNewBranch: true,
                ...(repositoryLaunch.withChanges ? { worktreeTransferUncommitted: true } : {}),
                repositoryLaunch,
              }
            : {
                worktreeBranch: generateWorktreeBranch(),
                ...((branchSelection?.baseBranch ?? implicitWorktreeBase)
                  ? { worktreeBaseBranch: branchSelection?.baseBranch ?? implicitWorktreeBase }
                  : {}),
                worktreeIsNewBranch: true,
                ...(shouldTransferUncommitted ? { worktreeTransferUncommitted: true } : {}),
              }
        : {}),
    };
    submissionInFlightRef.current = true;
    let submission: DraftSubmission | undefined;
    let releaseActiveLaunch: (() => void) | undefined;
    try {
      if (props.isolatedDraft) {
        submittedRef.current = true;
        const outcome = await props.onStart(launchInput);
        if (outcome === "cancelled") {
          submittedRef.current = false;
          setIsSubmitting(false);
        }
        return;
      }
      if (!voiceThreadId) {
        submission = await preserveDraftSubmission({
          kind: "project",
          ownerId: props.project.id,
          target: props.project,
          content: submittedContent,
          segments: currentSegments,
          intent: "launch",
          configuration: launchInput,
          onCheckpoint: (id, checkpoint) => {
            releaseActiveLaunch = retainActiveDraftSubmission(id, checkpoint);
          },
        });
        launchInput.threadId = submission.id;
        launchInput.clientSubmissionId = submission.id;
      }
      const captured = await clientContextCapture;
      if ("error" in captured) throw captured.error;
      if (captured.context) launchInput.clientContext = captured.context;
      if (submission) {
        // Staged attachments upload inside the launch, after the new thread is
        // on screen (startThreadFromDraft keys on clientSubmissionId), so the
        // draft never waits on a slow remote upload. Without them, resolve
        // cross-host mentions here as before.
        const scope = draftSubmissionUploadScope(submission.id);
        const wireSegments = hasStagedClientDraftAsset(submission.segments)
          ? submission.segments
          : await materializeDraftSegments(
              props.project,
              submission.segments,
              scope.attachmentThreadId,
              submission.isTargetCurrent,
              scope.options,
            );
        if (wireSegments.length > 0) launchInput.segments = wireSegments;
        else delete launchInput.segments;
      }
      submittedRef.current = true;
      const launch = () => Promise.resolve(props.onStart(launchInput));
      if (submission) {
        const outcome = await dispatchDraftSubmission(submission, launch);
        const record = await readClientSubmission(submission.id);
        if (outcome === "accepted" || record?.state === "accepted") {
          if (record)
            await acceptDraftSubmission(submission, () => clearDraftContent(props.project.id));
        } else {
          preserveUnacceptedProjectDraft(submission, submittedContent);
          await retireFailedDraftSubmission(submission.id);
          setIsSubmitting(false);
        }
      } else await launch();
    } catch (error) {
      if (props.isolatedDraft) {
        submittedRef.current = false;
        setIsSubmitting(false);
        if (!wasDraftLaunchErrorNotified(error)) {
          toast.danger(friendlyError(error));
        }
        return;
      }
      if (error instanceof RemoteClientError && error.code === "client_draft_retirement_failed") {
        setIsSubmitting(false);
        toast.danger(friendlyError(error));
        return;
      }
      preserveUnacceptedProjectDraft(submission, submittedContent);
      if (submission) {
        await retireFailedDraftSubmission(submission.id);
      }
      setIsSubmitting(false);
      if (repositoryLaunch) {
        // The composer may be gone by now. The next one starts from the same choice.
        if (branchSelection?.isWorktree) {
          useAppStore.getState().setPendingDraftWorktreeSelection(props.project.id, {
            ...branchSelection,
            isWorktree: true,
          });
        }
        returnToRepositoryDraft(props.project.id);
      }
      if (!wasDraftLaunchErrorNotified(error)) {
        toast.danger(friendlyError(error));
      }
      if (voiceThreadId) throw error;
    } finally {
      releaseActiveLaunch?.();
      submissionInFlightRef.current = false;
    }
  }

  function resolveExperimentInput(allSegments: PromptSegment[], fallbackPrompt = "") {
    const boundSegments = bindLeadingSkillUnlessLocalAction(
      allSegments,
      availableCommands,
      slashLookupContext,
    );
    const segments = rebindSkillSegments(
      boundSegments,
      availableCommands,
      (name) => t`Use the ${name} skill.`,
    );
    const experimentPrompt = flattenSegments(segments) || fallbackPrompt.trim();
    return experimentPrompt ? { prompt: experimentPrompt, segments } : null;
  }

  function addExperimentCandidate() {
    if (
      authRequired ||
      runtimeRequirement ||
      agentUpdating ||
      isSubmitting ||
      experimentCandidates.length >= MAX_EXPERIMENT_CANDIDATES
    ) {
      return;
    }
    const modelLabel = resolveModelLabel(props.selectedAgent, props.config.model) ?? "";
    setExperimentCandidates((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        agentKind: props.selectedAgent.kind,
        agentLabel: props.selectedAgent.label,
        ...(props.selectedAgent.icon ? { icon: props.selectedAgent.icon } : {}),
        config: { ...props.config },
        presentationMode: props.presentationMode,
        modelLabel,
      },
    ]);
  }

  async function runExperiment(allSegments: PromptSegment[], fallbackPrompt = "") {
    const input = resolveExperimentInput(allSegments, fallbackPrompt);
    const baseBranch = experimentBaseBranch ?? experimentDefaultBase;
    if (!input || !baseBranch || experimentCandidates.length < 2 || submissionInFlightRef.current)
      return;
    const content = {
      segments: mentionRef.current?.serializeSegments() ?? latestSegmentsRef.current,
      attachments: attachments.getDraftAttachments(),
    };
    const candidates = experimentCandidates.map(
      ({ id: _id, icon: _icon, modelLabel: _label, ...candidate }) => candidate,
    );
    submissionInFlightRef.current = true;
    setIsSubmitting(true);
    let submission: DraftSubmission | undefined;
    let accepted = false;
    try {
      submission = await preserveDraftSubmission({
        kind: "project",
        ownerId: props.project.id,
        target: props.project,
        content,
        segments: input.segments,
        intent: "experiment",
        configuration: { baseBranch, candidates },
      });
      const captured = submission;
      await launchExperiment({
        projectId: props.project.id,
        baseBranch,
        prompt: input.prompt,
        segments: input.segments,
        candidates,
        prepareSegments: async () => {
          const segments = await materializeDraftSegments(
            props.project,
            captured.segments,
            `draft-${captured.id}`,
            captured.isTargetCurrent,
          );
          await claimClientSubmission(captured.id);
          submittedRef.current = true;
          return segments;
        },
        onAccepted: async () => {
          accepted = true;
          await acceptDraftSubmission(captured, () => clearDraftContent(props.project.id));
        },
      });
      if (!accepted) {
        preserveUnacceptedProjectDraft(captured, content);
        await retireFailedDraftSubmission(captured.id);
      }
    } catch (error) {
      if (!accepted) {
        preserveUnacceptedProjectDraft(submission, content);
        if (submission) await retireFailedDraftSubmission(submission.id);
      }
      toast.danger(friendlyError(error));
    } finally {
      submissionInFlightRef.current = false;
      setIsSubmitting(false);
    }
  }

  const restoreInitialProjectDraft = useEffectEvent(() => {
    const restore = (saved: DraftContent | undefined) => {
      restoringDraftRef.current = true;
      if (saved?.segments.length) {
        mentionRef.current?.restoreFromSegments(saved.segments);
        latestSegmentsRef.current = saved.segments;
      }
      if (saved?.attachments.length) attachments.restore(saved.attachments);
      restoringDraftRef.current = false;
      if (saved) checkpointDraft();
    };
    const deferred = deferredDraftRef.current;
    if (!deferred) {
      restore(initialDraft.content);
      return undefined;
    }
    restoringDraftRef.current = false;
    const resume = () => {
      if (isActiveDraftSubmission(deferred.id)) return;
      unsubscribe();
      deferredDraftRef.current = undefined;
      // Acknowledgement removes this revision. New edits have a newer revision.
      if (isCurrentDraftCheckpoint(deferred.checkpoint)) {
        restore(deferred.checkpoint.content);
      }
    };
    const unsubscribe = subscribeClientDraftSubmissions(resume);
    resume();
    return unsubscribe;
  });

  useLayoutEffect(() => restoreInitialProjectDraft(), []);

  // A pending selection from "New thread in worktree" targets an existing
  // worktree (carries worktreePath). Apply it to the branch selection and
  // clear the "New worktree" checkbox so submit reuses that worktree instead
  // of falling through to generating a fresh one. Subscribing to the store
  // (rather than relying on the mount-time lazy init above) covers the case
  // where this composer is already mounted for the project, so openDraft does
  // not remount it and the lazy init never re-runs.
  const isIsolatedDraft = props.isolatedDraft !== undefined;
  const onWorktreeModeChange = props.onWorktreeModeChange;
  const applyPendingWorktreeSelection = useEffectEvent(
    (selection: NonNullable<typeof pendingWorktreeSelection>) => {
      worktreeSelectionRestoreRef.current ??= {
        branchSelection,
        worktreeMode: props.worktreeMode,
      };
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (cancelled || worktreeSelectionRestoreRef.current === null) return;
        setBranchSelection(selection);
        onWorktreeModeChange(!selection.worktreePath);
        if (useAppStore.getState().pendingDraftWorktreeSelections[projectId] === selection) {
          useAppStore.getState().clearPendingDraftWorktreeSelection(projectId);
        }
      });
      return () => {
        cancelled = true;
      };
    },
  );
  useEffect(() => {
    if (isIsolatedDraft || !pendingWorktreeSelection) return undefined;
    return applyPendingWorktreeSelection(pendingWorktreeSelection);
  }, [isIsolatedDraft, pendingWorktreeSelection]);

  // The mobile inline composer stays mounted when it collapses. Restore the
  // selection that the context-menu worktree target temporarily replaced, so
  // reopening behaves like dismissing and reopening Electron's draft composer.
  const restoreWorktreeSelectionToken = props.restoreWorktreeSelectionToken;
  useEffect(() => {
    if (
      restoreWorktreeSelectionToken === undefined ||
      restoreWorktreeSelectionToken === previousRestoreTokenRef.current
    ) {
      return;
    }
    previousRestoreTokenRef.current = restoreWorktreeSelectionToken;
    const previousSelection = worktreeSelectionRestoreRef.current;
    if (!previousSelection) return;
    worktreeSelectionRestoreRef.current = null;
    setBranchSelection(previousSelection.branchSelection);
    onWorktreeModeChange(previousSelection.worktreeMode);
  }, [restoreWorktreeSelectionToken, onWorktreeModeChange]);

  // A composer seed (e.g. "New thread from a to-do / selected note text") inserts
  // its text into the input at the caret, preserving anything the user already
  // typed. Subscribing to the store covers both a fresh mount and an
  // already-open draft (where openDraft does not remount this component).
  useEffect(() => {
    if (isIsolatedDraft || !pendingComposerSeed) return;
    const seeds = composerSeedQueue(pendingComposerSeed);
    if (seeds.some((seed) => seed.bindLeadingSkill) && !skillCommandsResolved) return;
    const composer = mentionRef.current;
    if (!composer) return;
    for (const [index, seed] of seeds.entries()) {
      if (index > 0) composer.insertText("\n\n");
      let segments: PromptSegment[] | undefined;
      if (seed.bindLeadingSkill) {
        const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(seed.text);
        const command = seed.leadingSkillPluginId
          ? pluginMentions.find((candidate) => candidate.id === seed.leadingSkillPluginId)?.command
          : match
            ? skillCommands.find((candidate) => candidate.id === match[1])
            : undefined;
        if (command) {
          const skill = skillSegmentFromSlashCommand(command);
          if (skill) {
            segments = [
              skill,
              ...(match?.[2] ? [{ kind: "text" as const, content: ` ${match[2]}` }] : []),
            ];
          }
        }
      }
      if (segments) composer.insertSegments(segments);
      else composer.insertText(seed.text);
      seed.enableMcpServerIds?.forEach((id) => onMcpMentionSelectRef.current(id));
    }
    useAppStore.getState().clearComposerSeed(projectId);
  }, [
    isIsolatedDraft,
    pendingComposerSeed,
    projectId,
    pluginMentions,
    skillCommands,
    skillCommandsResolved,
  ]);

  useEffect(() => {
    const composer = mentionRef.current;
    if (
      isSubmitting ||
      !composer ||
      (!pendingComposerInputs?.length && !pendingFallbackComposerInputs?.length)
    ) {
      return;
    }
    drainComposerInputsInto(
      composer,
      inboxKey === fallbackInboxKey ? [inboxKey] : [fallbackInboxKey, inboxKey],
    );
  }, [
    fallbackInboxKey,
    inboxKey,
    isSubmitting,
    pendingComposerInputs,
    pendingFallbackComposerInputs,
  ]);

  function checkpointDraft() {
    // Restoring text and attachments is one operation, not two user edits.
    // Intermediate checkpoints would change the revision of an unconfirmed send.
    if (restoringDraftRef.current) return;
    const content = {
      segments: latestSegmentsRef.current,
      attachments: attachments.getDraftAttachments(),
    };
    if (props.isolatedDraft) {
      if (!submittedRef.current) props.isolatedDraft.onChange?.(content);
      return;
    }
    if (isDraftContentNonEmpty(content)) saveDraftContent(props.project.id, content);
    else if (
      !submittedRef.current &&
      !(deferredDraftRef.current && isCurrentDraftCheckpoint(deferredDraftRef.current.checkpoint))
    ) {
      clearDraftContent(props.project.id);
    }
  }

  function preserveUnacceptedProjectDraft(
    submission: DraftSubmission | undefined,
    fallbackContent: DraftContent,
  ) {
    submittedRef.current = false;
    if (mentionRef.current) {
      // Do not overwrite text entered while attachment preparation was running.
      latestSegmentsRef.current = mentionRef.current.serializeSegments();
      checkpointDraft();
      return;
    }
    const current = composerDraftStorage()?.currentIdentity("project", props.project.id);
    if (
      !current ||
      (submission &&
        current.draftId === submission.checkpoint.draftId &&
        current.revision === submission.checkpoint.revision)
    ) {
      if (isDraftContentNonEmpty(fallbackContent)) {
        saveDraftContent(props.project.id, fallbackContent);
      }
    }
  }

  useEffect(() => {
    if (isIsolatedDraft) return;
    const pid = props.project.id;
    let transferred = false;
    const unregister = registerMountedProjectDraft(pid, {
      read: () =>
        submittedRef.current
          ? null
          : {
              segments: latestSegmentsRef.current,
              attachments: mountedDraftActionsRef.current.getAttachments().map(storableAttachment),
            },
      restore: (content) => {
        mentionRef.current?.restoreFromSegments(content.segments);
        latestSegmentsRef.current = content.segments;
        mountedDraftActionsRef.current.restoreAttachments(content.attachments);
      },
      transfer: () => {
        transferred = true;
      },
    });
    return () => {
      unregister();
      if (transferred) return;
      if (submittedRef.current) return;
      if (useAppStore.getState().consumeDraftContentDiscard(pid)) return;
      // Stash path-only attachment copies: `previewUrl` object URLs belong to
      // this composer's live session and are revoked when it unmounts.
      const content = {
        segments: latestSegmentsRef.current,
        attachments: mountedDraftActionsRef.current.getAttachments(),
      };
      if (isDraftContentNonEmpty(content)) {
        mountedDraftActionsRef.current.saveDraftContent(pid, content);
      }
    };
  }, [isIsolatedDraft, props.project.id]);

  const [prevSlashQuery, setPrevSlashQuery] = useState(slashQuery);
  if (prevSlashQuery !== slashQuery) {
    setPrevSlashQuery(slashQuery);
    setSlashActiveIndex(0);
  }
  const slashScopeKey = `${props.project.id}\0${props.selectedAgent.kind}`;
  const [prevSlashScopeKey, setPrevSlashScopeKey] = useState(slashScopeKey);
  if (prevSlashScopeKey !== slashScopeKey) {
    setPrevSlashScopeKey(slashScopeKey);
    setSlashQuery(null);
    setSlashActiveIndex(0);
  }
  if (filteredCommands.length === 0) {
    if (slashActiveIndex !== 0) {
      setSlashActiveIndex(0);
    }
  } else if (slashActiveIndex >= filteredCommands.length) {
    setSlashActiveIndex(filteredCommands.length - 1);
  }

  // Everything that blocks a launch except an empty editor; dictation can
  // still fill the editor before the send runs.
  const sendBlocked =
    authRequired ||
    Boolean(runtimeRequirement) ||
    agentUpdating ||
    hostUpdateRestarting ||
    isSubmitting ||
    attachments.isUploading ||
    repositoriesBlockSend ||
    (!experimentMode && !props.config.model) ||
    (experimentMode && experimentCandidates.length < 2);

  return (
    <>
      {props.isolatedDraft ? null : (
        <DraftRecoveryNotice
          kind="project"
          ownerId={props.project.id}
          pending={isSubmitting}
          onRestore={(saved, replace) => {
            const restored = replace
              ? saved
              : mergeDraftContent(
                  {
                    segments: mentionRef.current?.serializeSegments() ?? latestSegmentsRef.current,
                    attachments: attachments.getDraftAttachments(),
                  },
                  saved,
                );
            mentionRef.current?.restoreFromSegments(restored.segments);
            latestSegmentsRef.current = restored.segments;
            attachments.restore(restored.attachments);
            saveDraftContent(props.project.id, restored);
          }}
        />
      )}
      <ThreadComposer
        attachmentDropScope={props.presentationMode === "gui" ? "panel" : "composer"}
        autoFocus={autoFocus} // eslint-disable-line jsx-a11y/no-autofocus -- caller controls whether this surface should take focus on mount
        compact={Boolean(props.compact || compactLayout)}
        variant={props.composerVariant ?? "draft"}
        controls={controls}
        toolbarLayoutKey={toolbarLayoutKey}
        fixedContent={
          <>
            {props.project.remoteServerId ? (
              <RemoteHostUpdateDock desktopId={props.project.remoteServerId} />
            ) : null}
            {/* The missing runtime's own sign-in state is meaningless until it is installed. */}
            {authRequired && !runtimeRequirement ? (
              <ThreadAuthRequiredDock agentStatus={props.selectedAgent} project={props.project} />
            ) : null}
            {runtimeRequirement ? (
              <ThreadRuntimeInstallDock
                key={`${props.project.id}:${props.selectedAgent.kind}`}
                requirement={runtimeRequirement}
                agentStatus={props.selectedAgent}
                project={props.project}
                onUpdatingChange={setAgentUpdating}
              />
            ) : null}
            {usesRepositories && repositoryFailure && !isSubmitting ? (
              <RepositoryLaunchFailure
                message={repositoryFailure}
                canRetry={!sendBlocked && (hasContent || attachments.attachments.length > 0)}
                onChange={() => {
                  dismissRepositoryFailure(props.project.id);
                  setRepositoryMenuOpen(true);
                }}
                onRetry={() =>
                  void submitSegments(
                    mentionRef.current?.serializeSegments() ?? [],
                    promptRef.current,
                  )
                }
              />
            ) : null}
            {/* Agent updates and hook plugins are installed on this machine. */}
            {hostIsLocalToClient ? (
              <>
                {!runtimeRequirement?.updateAgentBinary ? (
                  <ThreadAgentUpdateDock
                    agentStatus={props.selectedAgent}
                    project={props.project}
                    onUpdatingChange={setAgentUpdating}
                  />
                ) : null}
                <HookInstallProposal
                  project={props.project}
                  selectedAgent={props.selectedAgent}
                  presentationMode={props.presentationMode}
                />
              </>
            ) : null}
            {showCommandPanel ? (
              <ThreadCommandPanel
                commands={filteredCommands}
                query={slashQuery}
                activeIndex={slashActiveIndex}
                listId={commandListId}
                onActiveIndexChange={setSlashActiveIndex}
                onSelect={(cmd) => {
                  mentionRef.current?.insertSlashCommand(cmd);
                  setSlashQuery(null);
                }}
              />
            ) : null}
            {experimentMode && props.gitBranch ? (
              <ExperimentDraftTargets
                candidates={experimentCandidates}
                isSubmitting={isSubmitting}
                isAddDisabled={
                  authRequired ||
                  Boolean(runtimeRequirement) ||
                  agentUpdating ||
                  isSubmitting ||
                  experimentCandidates.length >= MAX_EXPERIMENT_CANDIDATES
                }
                onRemove={(id) =>
                  setExperimentCandidates((current) =>
                    current.filter((candidate) => candidate.id !== id),
                  )
                }
                onCancel={() => {
                  setExperimentMode(false);
                  setExperimentCandidates([]);
                  setExperimentBaseBranch(null);
                }}
                onAdd={addExperimentCandidate}
              />
            ) : null}
          </>
        }
        attachmentBar={
          <AttachmentBar
            attachments={attachments.attachments}
            onRemove={attachments.removeAttachment}
            onPreviewImage={(att) => {
              const imageAttachments = attachments.attachments.filter((a) => a.isImage);
              const idx = imageAttachments.findIndex((a) => a.id === att.id);
              if (idx >= 0)
                openAttachmentLightbox(
                  imageAttachments,
                  idx,
                  attachmentImageUrlForPath,
                  remoteImageReadiness,
                  inboxKey,
                );
            }}
            onPreviewPdf={(att) => openPdfPreview(att)}
            {...(attachmentImageUrlForPath ? { imageUrlForPath: attachmentImageUrlForPath } : {})}
            remoteImageReadiness={remoteImageReadiness}
            leading={
              mentionedMcpServers.length > 0 || showComputerUseChip ? (
                <>
                  {mentionedMcpServers.map((descriptor) => (
                    <McpChip
                      key={descriptor.id}
                      descriptor={descriptor}
                      {...(composerPluginLabels[descriptor.id]
                        ? { label: composerPluginLabels[descriptor.id] }
                        : {})}
                      onRemove={() =>
                        props.onConfigChange(mcpTogglePatch(descriptor.configKey, false))
                      }
                    />
                  ))}
                  {showComputerUseChip ? (
                    <ComputerUseChip
                      onRemove={() => props.onConfigChange({ computerUse: false })}
                    />
                  ) : null}
                </>
              ) : undefined
            }
          />
        }
        inputContent={
          <MentionInput
            ref={mentionRef}
            voiceInputRef={voiceInputRef}
            submitsEmpty={attachments.attachments.some((attachment) => attachment.prompt)}
            autoFocus={autoFocus} // eslint-disable-line jsx-a11y/no-autofocus -- caller controls whether this surface should take focus on mount
            compact={props.compact ?? false}
            // The PWA surfaces this draft as the home screen's compact composer
            // pill, where an invitation reads better than the generic prompt.
            placeholder={
              props.placeholder ?? (isBrowserClient ? t`Plan, ask, build…` : t`Send a message...`)
            }
            projectLocation={isHomeScope ? undefined : props.project.location}
            submitOnEnter={props.submitOnEnter ?? !compactLayout}
            {...(showCommandPanel
              ? {
                  commandListId,
                  commandActiveDescendant: `${commandListId}-option-${slashActiveIndex}`,
                }
              : {})}
            {...(!isHomeScope ? { projectId: props.project.id } : {})}
            onTextChange={(hasText) => {
              if (hasText) cancelDraftVoice();
              setHasContent(hasText);
              const segments = mentionRef.current?.serializeSegments() ?? [];
              latestSegmentsRef.current = segments;
              checkpointDraft();
            }}
            slashCommands={availableCommands}
            mcpMentions={composerMcpMentions}
            pluginMentions={composerPluginMentions}
            threadMentions={threadMentions}
            crewMentions={crewMentions}
            onMcpMentionSelect={onMcpMentionSelect}
            onPasteImage={(file) => attachImage(file)}
            onSubmit={(segments) =>
              dictation.submitAfterDictation((afterDictation) => {
                const latest = mentionRef.current?.serializeSegments() ?? segments;
                const submit = afterDictation ? submitSegmentsRef.current : submitSegments;
                void submit?.(latest);
              }, !sendBlocked)
            }
            onInterceptKey={(e) => {
              if (
                handleComposerControlShortcut(e, {
                  controls,
                  keybindings: useKeybindingStore.getState().keybindings,
                  platform: readBridge().platform,
                  onOpenModelPicker: () => {
                    setControlOpenRequest((prev) => ({
                      target: "model",
                      nonce: (prev?.nonce ?? 0) + 1,
                    }));
                  },
                  onStartDictation: () => voiceInputRef.current?.toggle() ?? false,
                })
              ) {
                return true;
              }
              if (!showCommandPanel) {
                return false;
              }
              return handleSlashCommandPanelKeyDown(e, {
                slashQuery,
                filteredCommands,
                slashActiveIndex,
                setSlashActiveIndex,
                setSlashQuery,
                mentionRef,
              });
            }}
            onSlashCommandChange={setSlashQuery}
          />
        }
        placeholder={props.placeholder ?? t`Send a message...`}
        prompt={prompt}
        submitDisabled={
          sendBlocked || !(hasContent || dictation.dictating || attachments.attachments.length > 0)
        }
        submitPending={isSubmitting || dictation.pending}
        {...(!hasContent &&
        !dictation.dictating &&
        attachments.attachments.length === 0 &&
        !experimentMode &&
        // The host reports voice-session end and error frames only to the
        // co-located desktop, so a session on another host (or in a browser)
        // could never be torn down by them.
        hostIsLocalToClient &&
        !isQuickComposer &&
        props.presentationMode === "gui" &&
        props.selectedAgent.capabilities.liveVoice
          ? {
              submitControl: (
                <LiveVoiceButton
                  scopeId={inboxKey}
                  isDisabled={
                    authRequired ||
                    Boolean(runtimeRequirement) ||
                    agentUpdating ||
                    hostUpdateRestarting ||
                    isSubmitting ||
                    pendingOperationCount > 0
                  }
                  onStart={() => {
                    const capability = props.selectedAgent.capabilities.liveVoice;
                    if (!capability) return;
                    draftVoice.start({
                      capability,
                      canPrepare: canPrepareDraftVoice,
                      prepare: async (threadId) => {
                        await submitSegments([], "", threadId);
                      },
                    });
                  }}
                />
              ),
            }
          : {})}
        submitLabel={props.submitLabel ?? (experimentMode ? t`Run experiment` : t`Launch thread`)}
        onPromptChange={handleFallbackPromptChange}
        // Dropped files are paths on this machine; only a host that runs here
        // can read them.
        {...(hostIsLocalToClient
          ? {
              onAttachFiles: (paths: string[]) => {
                cancelDraftVoice();
                attachments.addFiles(paths);
              },
            }
          : {})}
        {...(importFiles
          ? {
              onImportFiles: (files: File[]) => {
                cancelDraftVoice();
                void draftVoice
                  .trackOperation(async () => attachments.addFiles(await importFiles(files)))
                  .catch((error: unknown) => toast.danger(friendlyError(error)));
              },
            }
          : {})}
        onSubmit={() =>
          dictation.submitAfterDictation((afterDictation) => {
            const segments = mentionRef.current?.serializeSegments() ?? [];
            const submit = afterDictation ? submitSegmentsRef.current : submitSegments;
            void submit?.(
              segments,
              // A transcript that found no speech must not fall back to text
              // that is not in the editor.
              afterDictation ? "" : promptRef.current,
            );
          }, !sendBlocked)
        }
        {...(() => {
          const addMenuProps: DraftComposerAddMenuProps = {
            planControl: controls.find(isPlanModeControl),
            mcpServers,
            customMcpServers,
            pluginLabels: composerPluginLabels,
            onPickFiles: () => {
              cancelDraftVoice();
              void draftVoice
                .trackOperation(async () => {
                  const paths = await (props.pickFiles
                    ? props.pickFiles()
                    : readBridge().pickFiles({
                        attachmentThreadId: `draft:${props.project.id}`,
                      }));
                  if (paths) attachments.addFiles(paths);
                })
                .catch((error: unknown) => toast.danger(friendlyError(error)));
            },
            readOnlyMcp: providerOwnsMcpForComposer,
            ...(!props.hideWorkspaceControls &&
            !isHomeScope &&
            // Experiment worktrees live in this window's own git catalog.
            hostIsLocalToClient &&
            !isQuickComposer &&
            props.gitBranch
              ? {
                  experiment: {
                    enabled: experimentMode,
                    disabled:
                      authRequired || Boolean(runtimeRequirement) || agentUpdating || isSubmitting,
                    onToggle: (next: boolean) => {
                      setExperimentMode(next);
                      if (next) {
                        // The worktree default (pin or remote HEAD) may be a
                        // remote ref; experiments keep their checkout default.
                        const rawBase =
                          selectedWorktreeBase !== undefined &&
                          selectedWorktreeBase !== implicitWorktreeBase
                            ? selectedWorktreeBase
                            : experimentDefaultBase;
                        setExperimentBaseBranch(rawBase ? resolveOriginBase(rawBase) : null);
                      } else {
                        setExperimentCandidates([]);
                        setExperimentBaseBranch(null);
                      }
                    },
                  },
                }
              : {}),
            computerUse: {
              enabled: providerOwnsMcpForComposer
                ? providerComputerUseEnabled
                : providerOwnsMcp
                  ? false
                  : computerUsePersistent,
              visible: providerOwnsMcpForComposer
                ? providerComputerUseEnabled
                : providerOwnsMcp
                  ? false
                  : computerUseScope !== "none",
              onToggle: (next) => {
                if (!providerOwnsMcp) setMcpServerEnabled(COMPUTER_USE_MCP_ID, next);
              },
            },
          };
          const voiceProps = {
            showVoiceInputButton: showVoiceInputButton && !liveVoiceActive,
            isDisabled: authRequired || agentUpdating || isSubmitting,
            mentionRef,
            voiceInputRef,
            onDictatingChange: dictation.onDictatingChange,
          };
          return compactLayout
            ? {
                leadingControls: <DraftComposerAddMenu {...addMenuProps} />,
                // The launcher pill keeps a leading + so media can be attached
                // without expanding the composer first.
                collapsedLeadingAction: <DraftComposerAddMenu {...addMenuProps} />,
                afterControls: (
                  <ComposerVoiceInput
                    show={voiceProps.showVoiceInputButton}
                    isDisabled={voiceProps.isDisabled}
                    mentionRef={voiceProps.mentionRef}
                    voiceInputRef={voiceProps.voiceInputRef}
                    onDictatingChange={voiceProps.onDictatingChange}
                  />
                ),
              }
            : {
                afterControls: <DraftComposerAfterControls {...addMenuProps} {...voiceProps} />,
              };
        })()}
      />
      {props.hideWorkspaceControls ? null : usesRepositories ? (
        <div
          data-draft-worktree-row=""
          className="mt-1.5 flex min-w-0 items-center gap-1 px-1 *:last:min-w-0"
        >
          {repositories.worktreeOnly ? (
            <WorktreeOnlyLabel />
          ) : repositories.kind === "choose" ? (
            <div className="shrink-0">
              <WorktreeModeSelect
                mode={
                  repositoryMode === "branch"
                    ? "none"
                    : branchSelection?.transferUncommitted
                      ? "new-with-changes"
                      : "new"
                }
                canBringChanges={
                  repositories.canBringChanges || branchSelection?.transferUncommitted === true
                }
                onChange={handleRepositoryModeChange}
                compact
              />
            </div>
          ) : null}
          <DraftRepositoryControl
            repositories={{
              ...repositories,
              actions: { ...repositories.actions, onChooseBase: chooseRepositoryBase },
            }}
            mode={repositoryMode}
            isOpen={repositoryMenuOpen}
            onOpenChange={setRepositoryMenuOpen}
          />
        </div>
      ) : branchSelection?.worktreePath && !experimentMode && existingWorktree ? (
        <div data-draft-worktree-row="" className="mt-1.5 flex min-w-0 items-center gap-1 px-1">
          <WorktreeRepositoryControl
            project={props.project}
            worktreePath={branchSelection.worktreePath}
            branch={branchSelection.branch}
          />
        </div>
      ) : props.gitBranch ? (
        <div data-draft-worktree-row="" className="mt-1.5 flex flex-wrap items-center gap-1 px-1">
          <WorktreeModeSelect
            mode={experimentMode ? "new" : worktreeMode}
            canBringChanges={experimentMode ? false : canBringChanges}
            onChange={handleWorktreeModeChange}
            isDisabled={experimentMode}
            compact
          />
          <BranchSelector
            projectId={props.project.id}
            currentBranch={props.gitBranch}
            value={
              experimentMode
                ? (experimentBaseBranch ?? experimentDefaultBase ?? props.gitBranch)
                : worktreeSelected
                  ? (worktreeBase ?? props.gitBranch)
                  : props.gitBranch
            }
            isWorktree={experimentMode ? true : branchSelection?.isWorktree}
            baseBranch={
              experimentMode
                ? (experimentBaseBranch ?? experimentDefaultBase ?? props.gitBranch)
                : worktreeSelected
                  ? worktreeBase
                  : branchSelection?.baseBranch
            }
            worktreeMode={experimentMode || props.worktreeMode}
            {...(!experimentMode
              ? {
                  onWorktreeModeChange: props.onWorktreeModeChange,
                  defaultWorktreeBranch: pinnedWorktreeBranch,
                  onDefaultWorktreeBranchChange: handleDefaultWorktreeBranchChange,
                }
              : {})}
            onSelect={
              experimentMode
                ? (selection) =>
                    setExperimentBaseBranch(
                      resolveOriginBase(selection.baseBranch ?? selection.branch),
                    )
                : handleBranchSelect
            }
            onSwitchBranch={props.onSwitchBranch}
            hideWorktreeToggle
            hideTriggerIcon
            compact
            showMoveBranchAction={!experimentMode}
            {...(props.project.scripts?.worktreeCopyPatterns
              ? {
                  moveBranchCopyIgnoredPatterns: props.project.scripts.worktreeCopyPatterns,
                }
              : {})}
          />
        </div>
      ) : props.compact ? null : (
        <div aria-hidden data-draft-worktree-row="" className="mt-1.5 min-h-[1.625rem] px-1" />
      )}
    </>
  );
}
