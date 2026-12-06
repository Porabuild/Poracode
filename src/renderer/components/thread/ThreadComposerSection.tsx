import {
  isClientDraftAsset,
  retainClientDraftAsset,
} from "@/renderer/state/composerDrafts/clientDraftDatabase";
import { DraftRecoveryNotice } from "@/renderer/components/composer/DraftRecoveryNotice";
import { composerRuntimeRequirement } from "../providers/composerRuntimeRequirement";
import { ThreadRuntimeInstallDock } from "./ThreadRuntimeInstallDock";
import { mergeDraftContent } from "@/renderer/state/projectReferences";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { toast } from "@heroui/react";
import { ChevronDown, Monitor, Settings2, Webhook } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { AgentStatus, ProjectLocation, PromptSegment, Thread } from "@/shared/contracts";
import { isThreadTurnActive, resolveLaunchPluginOverrides } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { sendTerminalInput } from "../terminal/terminalInputQueue";
import type { FollowUpBehavior } from "@/shared/settings";
import { useThreadFollowUpQueue } from "@/renderer/state/threadFollowUpQueueStore";
import {
  filterHiddenModels,
  hasSelectableReasoning,
  withModelVisible,
} from "@/shared/agentSelection";
import {
  canonicalProviderModelId,
  composerCapabilitiesForSession,
} from "@/renderer/components/providers/modelConfig";
import {
  changeThreadConfig,
  clearThreadPendingSteer,
} from "@/renderer/actions/threadRuntimeActions";
import { openCrewsSettings, openMcpServersSettings } from "@/renderer/actions/panelActions";
import { trackThreadAttachmentImport } from "@/renderer/actions/threadWindowActions";
import { modelVisibilityKey } from "@/renderer/components/common/ProviderModelMenu/parts/providerIdentity";
import { AttachmentBar } from "../composer/AttachmentBar";
import { ComposerAddMenu } from "../composer/ComposerAddMenu";
import { sideChatAvailable, showSideChat } from "./SideChat/sideChatActions";
import { useImplicitMcpServers } from "../composer/implicitMcpServers";
import { useTurnClientContextCapture } from "../composer/turnClientContext";
import { ComposerVoiceInput } from "../composer/ComposerVoiceInput";
import { LiveVoiceButton, LiveVoiceSessionControls } from "../composer/LiveVoiceControls";
import { liveVoice, useLiveVoice } from "@/renderer/speech/liveVoice";
import {
  composerMcpServers,
  COMPUTER_USE_MCP_ID,
  providerOwnsMcpConfig,
} from "../composer/composerMcpServers";
import { openAttachmentLightbox } from "../composer/ImageLightbox";
import {
  pluginLabelsForMcpServers,
  pluginMentionsForAvailableMcp,
  withoutPluginBackedMcpMentions,
} from "../composer/pluginBackedMcp";
import { openPdfPreview } from "../pdf/openPdfPreview";
import {
  MentionInput,
  type McpMentionItem,
  type MentionInputHandle,
} from "../composer/MentionInput";
import { useThreadMentionItems } from "../composer/useThreadMentionItems";
import { useCrewMentionItems } from "../crew/useCrewMentionItems";
import { attachmentsFromPaths, useAttachments } from "../composer/useAttachments";
import type { VoiceInputHandle } from "../composer/VoiceInputButton";
import { isCompactClientSurface, isRemoteSession, readBridge } from "@/renderer/bridge";
import { hostRunsOnThisMachine } from "@/renderer/state/hostLocality";
import { useAttachmentImageAuthority } from "@/renderer/components/thread/threadImageAuthority";
import { threadProductProperties } from "@/renderer/analytics/posthog";
import { captureProductEvent } from "@/renderer/analytics/productAnalytics";
import { useAppStore } from "@/renderer/state/appStore";
import { peekPendingThreadLaunch } from "@/renderer/state/threadLaunchIntents";
import { useThreadComposerControlStore } from "@/renderer/state/threadComposerControlStore";
import { useAgentSlashCommandCatalog } from "@/renderer/hooks/useAgentSlashCommandCatalog";
import { useBrowserAttachInboxDrain } from "./useBrowserAttachInboxDrain";
import {
  drainComposerInputsInto,
  useComposerInputInbox,
  worktreeComposerInboxKey,
} from "@/renderer/state/composerInputInbox";
import { useComposerUiStore } from "@/renderer/state/composerUiStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { isDraftContentNonEmpty } from "@/renderer/state/slices/types";
import { useThread } from "@/renderer/state/useThread";
import { ComposerBubbleRow } from "./ComposerBubbleRow";
import { SideChatBubble } from "./SideChat/SideChatBubble";
import { ThreadChangesBubble } from "./ThreadChangesBubble";
import { ThreadBackgroundTasksBubble, ThreadDockBubbles } from "./ThreadDockBubbles";
import { ThreadImagesBubble } from "./ThreadImagesBubble";
import { useThreadDocksSummary } from "./useThreadDocksSummary";
import { ThreadComposer, type ComposerControl } from "./ThreadComposer";
import { isPlanModeControl } from "../providers/composerControlBuilders";
import { ProviderSessionControls } from "../providers/providerSessionControls";
import { useThreadInterrupt } from "./useThreadInterrupt";
import { useThreadHasBackgroundActivity } from "@/renderer/hooks/uiSelectors";
import { agentWithCapabilities, supportsUsableFastMode } from "./threadDraftViewHelpers";
import { applyCrewComposerControls } from "@/renderer/components/crew/applyCrewComposerControls";
import { useCrewLibrary } from "@/renderer/state/crewLibrary";
import { useHostSetting } from "@/renderer/state/pairedHostSettings";
import { CREW_ROLE_TEMPLATE_DESCRIPTORS } from "@/renderer/components/crew/crewRoleTemplates";
import {
  crewPickerEntry,
  crewSummary,
  leadSelectionOf,
  savedCrewFor,
} from "@/renderer/components/crew/crewComposerModel";
import { useCrewHelperOptions } from "@/renderer/components/crew/crewHelperOptions";
import { useCrewSessionRelaunch } from "@/renderer/components/crew/useCrewSessionRelaunch";
import {
  canLeadCrew,
  crewBindingFromSavedCrew,
  threadCrewBinding,
  type CrewMemberSelection,
  type SavedCrew,
  type ThreadCrewBinding,
} from "@/shared/crew";
import { useContinueInProviderStore } from "@/renderer/state/continueInProviderStore";
import { ThreadContextIndicator } from "./ThreadContextIndicator";
import { getApprovalDenyOption } from "./ThreadRuntimeRequestPanel/helpers";
import { hasReportedContextUsage, resolveThreadContextUsageSummary } from "./threadContextUsage";
import { buildControls, type ActiveComposerCrewHandlers } from "./buildModelPickerControls";
import { machineKeyForLocation } from "@/shared/machines";
import { submitComposerPrompt } from "./threadComposerSubmit";
import { selectThreadResumePlan } from "./threadResumeState";
import {
  filterSlashCommands,
  handleSlashCommandPanelKeyDown,
  resolveAvailableSlashCommands,
} from "./threadSlashCommands";
import { useKeybindingStore } from "@/renderer/commands/keybindingStore";
import { handleComposerControlShortcut } from "./threadComposerShortcuts";
import { resolveThreadAuthState, type ThreadErrorDockState } from "./threadErrorState";
import type { ThreadGoalDockState } from "./threadGoalState";
import type { ThreadTodoDockState } from "./threadTodoState";
import type { TerminalPaneHandle } from "./TerminalPane";
import { ThreadComposerDocks } from "./ThreadComposerDocks";
import { selectPendingMessageReplyIds } from "./messageReplyForms";
import { ThreadResumeUnavailableDock } from "./ThreadResumeUnavailableDock";
import { ThreadHistoryNoticeDock, useVisibleThreadHistoryNotice } from "./ThreadHistoryNoticeDock";
import { ThreadHostOfflineDock } from "./ThreadHostOfflineDock";
import { resolveHostOfflineOwner } from "./ThreadHostOfflineDockModel";
import { useEntityHostOffline } from "@/renderer/hooks/useEntityHostReady";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { ThreadHistoryLoadFailureDock } from "./ThreadHistoryLoadFailureDock";
import {
  usePluginMentionItems,
  useSkillSlashCommandState,
} from "@/renderer/components/skills/useSkills";
import { useDelayedPendingSteer } from "./useDelayedPendingSteer";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { ComposerActionDocks } from "@/renderer/components/mobileComposer/ComposerActionDocks";
import { ComposerCompactSummary } from "@/renderer/components/mobileComposer/ComposerCompactSummary";
import { ComposerInfoChips } from "@/renderer/components/mobileComposer/ComposerInfoChips";
import { AdaptiveThreadComposerDock, ComposerAfterControls } from "./AdaptiveThreadComposerDock";
import { revertedPromptToDraft, useRevertedPromptStore } from "./revertedPrompt";
import { usePromptRecall } from "./usePromptRecall";

type ThreadComposerSectionProps = {
  threadId: string;
  fallbackThread: Thread;
  agentStatus: AgentStatus | undefined;
  projectLocation: ProjectLocation;
  paneCount: number;
  terminalPaneRef: RefObject<TerminalPaneHandle | null>;
  todoDockCollapsed: boolean;
  docksPlacement: "composer" | "right";
  todoDockState: ThreadTodoDockState | null;
  goalDockState: ThreadGoalDockState | null;
  errorDockStates: ThreadErrorDockState[];
  onGoalDockDismiss: () => void;
  onDismissError: (sourceItemId: string) => void;
  /** Optional override for the canonical thread-input submit action. */
  onSubmitInput?: ((prompt: string, segments?: PromptSegment[]) => Promise<void>) | undefined;
  /** Called after a send is accepted, including queued and steered sends. */
  onSubmitSuccess?: (() => void) | undefined;
  pickFiles?: (() => Promise<string[] | null>) | undefined;
  importFiles?: ((files: readonly File[]) => Promise<string[]>) | undefined;

  /** Optional surface-specific placeholder for the active-thread input. */
  composerPlaceholder?: string | undefined;
  /** Compact only: space the floating dock covers above the pane bottom. */
  onComposerInsetChange?: ((inset: number) => void) | undefined;
  /**
   * Override whether unmodified Enter submits instead of inserting a newline.
   * Defaults to submit on desktop (Electron and desktop PWA) and newline on
   * compact/mobile PWA.
   */
  submitOnEnter?: boolean | undefined;
  /**
   * Override mount autofocus for the composer. Compact layouts suppress the
   * default so opening a thread does not summon the software keyboard.
   */
  autoFocusComposer?: boolean | undefined;
  /**
   * Suppress the informational docks (subagents/crossagents/workflows, context,
   * goal, plan, errors) inside the composer. Compact hosts set this and surface
   * the same state as compact chips above the floating composer instead
   * (ComposerInfoChips). The action docks are gated separately — see
   * {@link ThreadComposerSectionProps.hideActionDocks}.
   */
  hideInfoDocks?: boolean | undefined;
  /**
   * Suppress the action docks (auth required, pending steer, runtime requests)
   * because the host renders them itself. Compact layout sets this: its
   * composer clips to a single control line, so those docks are hoisted into the
   * floating dock above the bubble (ComposerActionDocks). The slash-command
   * panel stays inline — it only appears while the user is typing, i.e. with the
   * composer already expanded. Deny-with-feedback from the input keeps working
   * either way: this gates the panels, not the open request.
   */
  hideActionDocks?: boolean | undefined;
  onOpenProjectRelativePath?: ((path: string, lineNumber?: number) => void) | undefined;
  onTodoDockCollapsedChange: (collapsed: boolean) => void;
  onTodoDockRetire?: () => void;
};

export function ThreadComposerSection(props: ThreadComposerSectionProps) {
  const thread = useThread(props.threadId) ?? props.fallbackThread;
  return <ThreadComposerSectionInner {...props} thread={thread} />;
}

function ThreadComposerSectionInner(props: ThreadComposerSectionProps & { thread: Thread }) {
  useAgentSlashCommandCatalog(props.thread.remoteServerId, props.thread.agentKind);
  const implicitMcpServers = useImplicitMcpServers();
  const captureClientContext = useTurnClientContextCapture();
  const {
    thread,
    agentStatus,
    projectLocation,
    paneCount,
    todoDockCollapsed,
    docksPlacement: requestedDocksPlacement,
    todoDockState,
    goalDockState,
    errorDockStates: suppliedErrorDockStates,
  } = props;
  const awaitingWorktree = useAppStore(
    (state) =>
      state.provisioningWorktreeThreadIds[thread.id] === true && thread.status === "launching",
  );
  const isConnecting = useAppStore((state) => state.connectingThreadIds[thread.id] !== undefined);
  const { t } = useLingui();
  const [prompt, setPrompt] = useState("");
  const [hasContent, setHasContent] = useState(false);
  const compactLayout = useCompactLayout();
  // Two independent facts. A browser client is a different kind of client: no
  // native file paths, no desktop-internal event frames, its own input
  // conventions. A thread on another host lives on a machine whose terminal,
  // filesystem and settings this one does not share. Each use below names the
  // one it depends on; `hostIsLocalToClient` is for what needs both absent.
  const isBrowserClient = isRemoteSession();
  const threadOnThisMachine = hostRunsOnThisMachine(thread);
  const hostIsLocalToClient = threadOnThisMachine && !isBrowserClient;
  const { importFiles } = props;
  // Thread windows have no right panel to host the docks.
  const docksPlacement =
    readBridge().windowKind === "thread"
      ? "composer"
      : compactLayout
        ? requestedDocksPlacement
        : "right";
  const docksInComposer = docksPlacement === "composer";
  const voiceInputEnabled = useSharedSettings((s) => s.audio.showVoiceInputButton);
  const showVoiceInputButton = voiceInputEnabled;
  const mentionRef = useRef<MentionInputHandle>(null);
  const voiceInputRef = useRef<VoiceInputHandle>(null);
  const liveVoiceActive = useLiveVoice((state) => state.phase !== "idle");
  const threadVoiceStatus = useLiveVoice((state) =>
    state.threadId !== thread.id || state.phase === "idle"
      ? null
      : state.phase === "connecting"
        ? "connecting"
        : state.muted
          ? "muted"
          : "listening",
  );
  const threadVoiceActive = threadVoiceStatus !== null;
  useEffect(() => () => liveVoice.stopThread(thread.id), [thread.id]);
  useEffect(() => {
    if (thread.status === "inactive") liveVoice.stopThread(thread.id);
  }, [thread.id, thread.status]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const attachments = useAttachments({
    onDraftChange: () => checkpointDraft(),
    source: { ...(thread.remoteServerId ? { remoteServerId: thread.remoteServerId } : {}) },
  });
  // Remote-thread attachments are stored on the paired desktop; resolve
  // previews through its image endpoint instead of the local-file protocol.
  const remoteDesktopId = thread.remoteServerId;
  const { imageUrlForPath: attachmentImageUrlForPath, readiness: remoteImageReadiness } =
    useAttachmentImageAuthority(remoteDesktopId);
  // Unsent composer content survives leaving this thread. The primary GUI pane
  // keeps this section mounted across thread switches; restore before paint
  // without exposing another thread's editor state.
  const saveThreadDraftContent = useAppStore((s) => s.saveThreadDraftContent);
  const clearThreadDraftContent = useAppStore((s) => s.clearThreadDraftContent);
  // The MentionInput owns the live editor DOM; mirror its latest serialized
  // segments here for draft checkpoints without reading a detached editor.
  // Attachment changes checkpoint directly from the hook's live reference.
  const latestSegmentsRef = useRef<PromptSegment[]>([]);
  // True only while a real submit is in flight. Terminal/CLI threads clear the
  // composer *after* the send resolves (the synchronous pre-send clear below is
  // GUI-only), so skip checkpoints while the old text awaits acknowledgement.
  // Reset every time (success or
  // failure) because this composer is reused for the next message.
  const submittedRef = useRef(false);
  const composerSessionRef = useRef({ threadId: thread.id });
  if (composerSessionRef.current.threadId !== thread.id) {
    composerSessionRef.current = { threadId: thread.id };
  }
  const composerMountedRef = useRef(false);
  useEffect(() => {
    composerMountedRef.current = true;
    return () => {
      composerMountedRef.current = false;
    };
  }, []);
  // A file pick/upload can resolve after this reused composer has moved to
  // another thread (or unmounted). Attach only while the originating thread is
  // still shown; otherwise park the files in that thread's saved draft so they
  // never leak into the thread the user switched to.
  function attachPickedFiles(originThreadId: string, paths: string[]) {
    if (composerMountedRef.current && composerSessionRef.current.threadId === originThreadId) {
      attachments.addFiles(paths);
      return;
    }
    useAppStore
      .getState()
      .appendThreadDraftAttachments(originThreadId, attachmentsFromPaths(paths));
  }
  const preparedThreadIdRef = useRef<string | null>(null);
  const restoredThreadIdRef = useRef<string | null>(null);
  useBrowserAttachInboxDrain(thread.id, attachments.addPicked);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const commandListId = useId();
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const externalControlOpenRequest = useThreadComposerControlStore(
    (state) => state.requestsByThreadId[thread.id],
  );
  const requestOpenControl = useThreadComposerControlStore((state) => state.requestOpenControl);
  const consumeControlOpenRequest = useThreadComposerControlStore(
    (state) => state.consumeOpenControlRequest,
  );
  const controlOpenRequest = externalControlOpenRequest ?? null;
  useEffect(() => {
    if (!externalControlOpenRequest) return;
    const request = externalControlOpenRequest;
    const frame = requestAnimationFrame(() => {
      consumeControlOpenRequest(thread.id, request.nonce);
    });
    return () => cancelAnimationFrame(frame);
  }, [consumeControlOpenRequest, externalControlOpenRequest, thread.id]);
  const [contextDockOpen, setContextDockOpen] = useState(false);
  const presentationMode =
    thread.presentationMode ?? agentStatus?.capabilities.presentationMode ?? "terminal";
  const runtimeRequirement = composerRuntimeRequirement(agentStatus, presentationMode);
  const errorDockStates = runtimeRequirement
    ? suppliedErrorDockStates.filter(
        (state) =>
          !state.message.startsWith(
            `Agent ${thread.agentKind} does not support ${presentationMode} presentation`,
          ),
      )
    : suppliedErrorDockStates;
  const presentationAgentStatus = agentStatus
    ? agentWithCapabilities(
        agentStatus,
        presentationMode,
        thread.config.runtimeVariant,
        thread.sessionRef,
      )
    : undefined;
  const effectiveAgentStatus =
    presentationAgentStatus && presentationMode === "gui"
      ? {
          ...presentationAgentStatus,
          capabilities: composerCapabilitiesForSession(
            thread.agentKind,
            presentationAgentStatus.capabilities,
            thread.sessionConfigOptions,
          ),
        }
      : presentationAgentStatus;
  const usesTerminalPresentation = presentationMode === "terminal";
  const appControlsAvailable =
    useSharedSettings((s) => s.disabledBuiltInMcpServers["app-controls"]) !== true;
  // Composer MCP servers are bound at session-create time for the active
  // thread, so the "+" menu shows this run's bindings read-only: the enabled
  // built-ins (from thread config), the custom servers recorded at launch,
  // and Computer Use. Users change servers in the draft composer or settings
  // before launching a new thread.
  // Bindings are display-only for an active session; toggles are no-ops.
  const providerOwnsMcp = effectiveAgentStatus
    ? providerOwnsMcpConfig(effectiveAgentStatus.capabilities)
    : false;
  const runtimeLaunchConfig = useAppStore((s) => s.runtimeLaunchConfigByThreadId[thread.id]);
  const effectiveMcpConfig = providerOwnsMcp
    ? (runtimeLaunchConfig ?? thread.config)
    : thread.config;
  const visibleComposerMcpServers = composerMcpServers.filter(
    (descriptor) => !implicitMcpServers.includes(descriptor.id),
  );
  const mcpServers = visibleComposerMcpServers.map((descriptor) => ({
    descriptor,
    enabled: effectiveMcpConfig?.[descriptor.configKey] === true,
    visible:
      descriptor.isAvailable(projectLocation) &&
      effectiveMcpConfig?.[descriptor.configKey] === true,
    onToggle: () => {},
  }));
  const launchCustomMcpNames = useAppStore(
    (s) => s.mcpLaunchCustomServerNamesByThreadId[thread.id],
  );
  // The launch snapshot behind these names was resolved from this machine's
  // settings, so it describes a provider-owned MCP set only when the thread's
  // host is this machine.
  const customMcpServers = (
    providerOwnsMcp && !threadOnThisMachine ? [] : (launchCustomMcpNames ?? [])
  ).map((name) => ({
    id: name,
    name,
    enabled: true,
  }));
  const mcpMentions: McpMentionItem[] = [
    ...(appControlsAvailable && !providerOwnsMcp
      ? [
          {
            id: "app-controls",
            name: t`Poracode`,
            icon: Settings2,
            enabled: true,
          },
        ]
      : []),
    ...visibleComposerMcpServers
      .filter(
        (descriptor) =>
          descriptor.isAvailable(projectLocation) &&
          effectiveMcpConfig?.[descriptor.configKey] === true,
      )
      .map((descriptor) => ({
        id: descriptor.id,
        name: t(descriptor.label),
        icon: descriptor.icon,
        enabled: true,
      })),
    ...customMcpServers.map((server) => ({
      id: server.id,
      name: server.name,
      icon: Webhook,
      enabled: true,
    })),
    ...(effectiveMcpConfig?.computerUse === true && projectLocation?.kind !== "wsl"
      ? [
          {
            id: COMPUTER_USE_MCP_ID,
            name: t`Computer Use`,
            icon: Monitor,
            enabled: true,
          },
        ]
      : []),
  ];
  const projectPluginOverrides = useAppStore(
    (s) => s.projects.find((candidate) => candidate.id === thread.projectId)?.pluginOverrides,
  );
  const pluginOverrides = resolveLaunchPluginOverrides(
    projectPluginOverrides,
    thread.config.pluginOverrides,
  );
  const { commands: skillCommands, resolved: skillCommandsResolved } = useSkillSlashCommandState(
    projectLocation,
    thread.agentKind,
    presentationMode,
    pluginOverrides,
  );
  const pluginMentions = usePluginMentionItems(
    projectLocation,
    thread.agentKind,
    presentationMode,
    pluginOverrides,
  );
  // One row per tool: a plugin that wraps a built-in server replaces that
  // server's own mention instead of sitting next to an identical row, and only
  // while this thread actually carries that server.
  const composerPluginMentions = pluginMentionsForAvailableMcp(pluginMentions, mcpMentions);
  const composerMcpMentions = withoutPluginBackedMcpMentions(mcpMentions, composerPluginMentions);
  // The "+" menu names the same capability as the mention list: a server a
  // plugin packages reads as that plugin everywhere in the composer.
  const composerPluginLabels = pluginLabelsForMcpServers(composerPluginMentions);
  const threadMentionToolsAvailable = useAppStore(
    (s) => s.threadMentionToolsAvailableByThreadId[thread.id],
  );
  const threadMentions = useThreadMentionItems(
    {
      kind: "project",
      projectId: thread.projectId,
      currentWorktreePath: thread.worktreePath,
    },
    thread.id,
    threadMentionToolsAvailable,
  );
  const crewMentions = useCrewMentionItems(thread.config);
  const composerModelId = canonicalProviderModelId(
    thread.agentKind,
    thread.config?.model ?? "",
    effectiveAgentStatus?.capabilities.models ?? [],
  );
  const availableCommands = resolveAvailableSlashCommands(
    thread.slashCommands,
    effectiveAgentStatus?.capabilities.slashCommands,
    {
      agentKind: thread.agentKind,
      presentationMode,
      supportsSideChat: sideChatAvailable(thread.id, presentationMode),
      runtimeLabel: effectiveAgentStatus?.capabilities.runtimeLabel,
      hasEffort: hasSelectableReasoning(effectiveAgentStatus?.capabilities, composerModelId),
      supportsFast: effectiveAgentStatus
        ? supportsUsableFastMode(effectiveAgentStatus.capabilities, composerModelId)
        : false,
      skillCommands,
      disabledSkillNames: effectiveAgentStatus?.capabilities.disabledSkillNames,
      skillCatalogAuthoritative:
        effectiveAgentStatus?.capabilities.reportsSkillCatalog === true &&
        presentationMode === "gui" &&
        thread.slashCommands !== undefined,
    },
  );
  const filteredCommands = filterSlashCommands(availableCommands, slashQuery);
  const showCommandPanel = filteredCommands.length > 0;
  const { authRequired, hasRuntimeAuthError } = resolveThreadAuthState({
    authState: effectiveAgentStatus?.authState,
    errorDockStates,
  });
  // A terminal thread this client reaches directly draws its runtime chrome in
  // its TUI; one on another host or seen from a browser has the composer show it.
  const canShowRuntimeChrome = !usesTerminalPresentation || !hostIsLocalToClient;
  const isServerControlled =
    effectiveAgentStatus?.capabilities.liveInputMode === "server" || !usesTerminalPresentation;
  const isTerminalInput = effectiveAgentStatus?.capabilities.liveInputMode === "terminal";
  const needsFocusBeforeInput =
    effectiveAgentStatus?.capabilities.requiresTerminalFocusBeforeInput === true;
  const canQueueServerInput =
    isServerControlled &&
    !usesTerminalPresentation &&
    thread.sessionRef !== undefined &&
    thread.status === "working";
  const hasPendingInitialLaunch =
    !usesTerminalPresentation &&
    thread.sessionRef === undefined &&
    peekPendingThreadLaunch(thread.id) !== undefined;
  const canRecoverGuiInput =
    !usesTerminalPresentation &&
    (thread.sessionRef !== undefined || thread.canResumeWithConfig || hasPendingInitialLaunch) &&
    (thread.status === "inactive" || thread.status === "error");
  const canSubmitServerInput =
    isServerControlled &&
    !isConnecting &&
    (canRecoverGuiInput ||
      (thread.sessionRef !== undefined &&
        (thread.status === "idle" ||
          thread.status === "needs_reply" ||
          (!usesTerminalPresentation && thread.status === "needs_approval") ||
          thread.status === "error" ||
          canQueueServerInput)));
  const canSubmitTerminalInput =
    usesTerminalPresentation &&
    isTerminalInput &&
    thread.status !== "inactive" &&
    thread.status !== "launching";
  const showServerComposer =
    isServerControlled && (thread.status !== "inactive" || canRecoverGuiInput);
  const showTerminalComposer =
    usesTerminalPresentation &&
    isTerminalInput &&
    thread.status !== "inactive" &&
    thread.status !== "launching";
  const hideInfoDocks = compactLayout || props.hideInfoDocks === true;
  const showTodoInComposer =
    !hideInfoDocks && canShowRuntimeChrome && docksInComposer && todoDockState !== null;
  const showGoalInComposer =
    !hideInfoDocks && canShowRuntimeChrome && docksInComposer && goalDockState !== null;
  const showDockBubbles = !hideInfoDocks && canShowRuntimeChrome && !docksInComposer;
  const docksSummary = useThreadDocksSummary(thread.id, goalDockState, todoDockState);
  const pendingSteer = useAppStore((s) => s.pendingSteerByThreadId[thread.id]);
  const runtimeRequests = useAppStore((s) => s.runtimeRequestsByThread[thread.id]);
  const followUpQueue = useThreadFollowUpQueue(thread.id, !usesTerminalPresentation);
  const crewHelperNote = useCrewSessionRelaunch({
    thread,
    capabilities: effectiveAgentStatus?.capabilities,
    runtimeLaunchConfig,
    pendingSteer,
    queuedFollowUp: followUpQueue,
    openRuntimeRequest: (runtimeRequests?.length ?? 0) > 0,
    activeSubAgent: docksSummary.agentCount > 0,
  });
  const showErrorInComposer =
    !hideInfoDocks &&
    (!usesTerminalPresentation || !hostIsLocalToClient) &&
    errorDockStates.length > 0 &&
    !hasRuntimeAuthError;
  const hasActiveSubAgent =
    !hideInfoDocks && canShowRuntimeChrome && docksInComposer && docksSummary.agentCount > 0;
  const hasBackgroundTasks =
    !hideInfoDocks &&
    canShowRuntimeChrome &&
    docksInComposer &&
    docksSummary.backgroundTaskCount > 0;
  const collapseTerminalComposerSetting = useSharedSettings((s) => s.collapseTerminalComposer);
  const [composerCollapsed, setComposerCollapsed] = useState(
    compactLayout || collapseTerminalComposerSetting,
  );
  const composerSectionRef = useRef<HTMLDivElement | null>(null);
  const canCollapseComposer = compactLayout || (showTerminalComposer && !isBrowserClient);
  const isComposerCollapsed = canCollapseComposer && composerCollapsed;
  const shouldAutoFocusComposer =
    paneCount === 1 && !isComposerCollapsed && (props.autoFocusComposer ?? !isBrowserClient);
  const setComposerUi = useComposerUiStore((s) => s.setComposerUi);
  const branchName = useGitStore(
    (s) =>
      thread.worktreeBranch ??
      (thread.worktreePath
        ? s.worktreeStatuses[thread.worktreePath]?.branch
        : s.statuses[thread.projectId]?.branch),
  );
  const hiddenModelsKey = modelVisibilityKey(
    thread.agentKind,
    presentationMode,
    effectiveAgentStatus?.capabilities.runtimeLabel,
  );
  const hiddenModels = useHostSetting(
    isRemoteSession() ? undefined : remoteDesktopId,
    "hiddenModels",
  );
  const hiddenModelIds = hiddenModels[hiddenModelsKey];
  const modelPreferences = useSharedSettings((s) => s.providerModelPreferences[thread.agentKind]);
  const setProviderModelPreference = useSharedSettings((s) => s.setProviderModelPreference);
  const crewMachineKey = machineKeyForLocation(projectLocation);
  const { crews: savedCrews, upsertCrew } = useCrewLibrary(crewMachineKey);
  const helperOptions = useCrewHelperOptions(crewMachineKey);
  const binding = threadCrewBinding(thread.config);
  const lead = leadSelectionOf(thread.agentKind, thread.config);
  const canLeadCurrentCrew = Boolean(
    effectiveAgentStatus && canLeadCrew(effectiveAgentStatus.capabilities, "gui"),
  );
  const roleTemplates = CREW_ROLE_TEMPLATE_DESCRIPTORS.map(({ brief, label, ...template }) => ({
    ...template,
    label: t(label),
    ...(brief ? { brief: t(brief) } : {}),
  }));
  const defaultHelper = helperOptions.defaultSelectionFor(lead);
  let crewHandlers: ActiveComposerCrewHandlers | undefined;
  const rawControls = buildControls(
    thread,
    effectiveAgentStatus,
    hiddenModelIds,
    (config) => changeThreadConfig(thread.id, config),
    modelPreferences,
    (model, preference) => setProviderModelPreference(thread.agentKind, model, preference),
    crewMachineKey,
    (handlers) => {
      crewHandlers = handlers;
    },
  );
  function selectActiveCrew(choice: { crewId: string } | { newCrew: true }) {
    if (!binding || "newCrew" in choice) return;
    if (!canLeadCurrentCrew) {
      const label =
        effectiveAgentStatus?.capabilities.models.find(
          (candidate) => candidate.id === thread.config.model,
        )?.label ?? thread.config.model;
      toast.danger(t`${label} can't lead a crew. Pick another model first.`);
      return;
    }
    const saved = savedCrews.find((candidate) => candidate.id === choice.crewId);
    if (!saved || saved.lead.agentKind !== lead.agentKind) return;
    const savedBinding = crewBindingFromSavedCrew(saved);
    crewHandlers?.changeLead(
      {
        agentKind: saved.lead.agentKind,
        model: saved.lead.model,
        selectionIntent: "exact",
      },
      {
        crew: savedBinding,
        effort: saved.lead.effort ?? "",
        fast: saved.lead.fast ?? false,
        ...(saved.lead.contextSize ? { contextSize: saved.lead.contextSize } : {}),
      },
    );
  }
  const crewSection =
    presentationMode === "gui" && binding
      ? {
          onlyCrews: true,
          entries: savedCrews
            .filter((crew) => crew.lead.agentKind === lead.agentKind)
            .map((crew) =>
              crewPickerEntry(crew, helperOptions.modelLabelOf, {
                lead: t`Lead`,
                readOnly: t`Read-only`,
              }),
            ),
          ...(binding?.crewId ? { currentCrewId: binding.crewId } : {}),
          ...(binding ? { current: { name: binding.name ?? t`Crew` } } : {}),
          canCreate: false,
          onSelect: selectActiveCrew,
        }
      : undefined;
  const activeSavedCrew = savedCrewFor(binding, savedCrews);
  const activeCrewModel =
    binding && presentationMode === "gui" && effectiveAgentStatus
      ? {
          binding,
          lead,
          ...(activeSavedCrew ? { savedCrew: activeSavedCrew } : {}),
          helperOptions,
          roleTemplates,
          leadProviders: [
            {
              kind: thread.agentKind,
              label: effectiveAgentStatus.label,
              ...(effectiveAgentStatus.icon ? { icon: effectiveAgentStatus.icon } : {}),
              capabilities: withModelVisible(
                filterHiddenModels(effectiveAgentStatus.capabilities, hiddenModelIds),
                effectiveAgentStatus.capabilities,
                lead.model,
              ),
              presentationMode: "gui" as const,
            },
          ],
          ...(defaultHelper ? { defaultHelper } : {}),
          summary: crewSummary(
            helperOptions.modelLabelOf(lead),
            binding.roles,
            helperOptions.modelLabelOf,
          ),
          isDraft: false,
          isDisabled:
            rawControls.find((control) => control.kind === "provider-model")?.isDisabled ?? false,
          ...(crewHelperNote ? { helperNote: crewHelperNote } : {}),
          onBindingChange: (next: ThreadCrewBinding) =>
            changeThreadConfig(thread.id, { ...thread.config, crew: next }),
          onEditInSettings: () => openCrewsSettings(binding.crewId, crewMachineKey),
          onLeadChange: (next: CrewMemberSelection) => {
            if (next.agentKind !== lead.agentKind) {
              useContinueInProviderStore.getState().request(thread.id);
              return;
            }
            if (next.model !== lead.model) {
              crewHandlers?.changeLead(
                { agentKind: next.agentKind, model: next.model, selectionIntent: "exact" },
                {
                  crew: binding,
                  effort: next.effort ?? "",
                  fast: next.fast ?? false,
                  ...(next.contextSize ? { contextSize: next.contextSize } : {}),
                },
              );
              return;
            }
            crewHandlers?.patch(
              {
                effort: next.effort ?? "",
                fast: next.fast ?? false,
                ...(next.contextSize ? { contextSize: next.contextSize } : {}),
              },
              binding,
            );
          },
          onSaveToCrew: (saved: SavedCrew, next: ThreadCrewBinding) => {
            upsertCrew(saved);
            changeThreadConfig(thread.id, { ...thread.config, crew: next });
          },
          onSaveAsNewCrew: (saved: SavedCrew, next: ThreadCrewBinding) => {
            upsertCrew(saved);
            changeThreadConfig(thread.id, { ...thread.config, crew: next });
          },
          onHandOff: () => useContinueInProviderStore.getState().request(thread.id),
        }
      : undefined;
  const controls =
    crewSection && presentationMode === "gui"
      ? applyCrewComposerControls(rawControls, {
          crewSection,
          ...(activeCrewModel ? { roster: activeCrewModel } : {}),
        })
      : rawControls;
  const controlsWithOpenSignal = controls.map((control): ComposerControl => {
    if (controlOpenRequest?.target === "model" && control.kind === "provider-model") {
      return { ...control, openSignal: controlOpenRequest.nonce };
    }
    if (controlOpenRequest?.target === "effort" && control.kind === "effort-context") {
      return { ...control, openSignal: controlOpenRequest.nonce };
    }
    if (controlOpenRequest?.target === "crew" && control.kind === "crew") {
      return { ...control, openSignal: controlOpenRequest.nonce };
    }
    return control;
  });
  const isCliThread = usesTerminalPresentation;
  const canSubmit =
    (canSubmitServerInput || canSubmitTerminalInput) &&
    !runtimeRequirement &&
    !isSubmitting &&
    !authRequired &&
    !attachments.isUploading;
  // A settled foreground can still own live work: delegated agents stay in the
  // transcript and providers report background tasks. Stop is the only composer
  // affordance that ends that work, so keep it in the empty send slot; a typed
  // prompt still gets the normal send. The activity tracker ignores lingering
  // completed workflow rows and counts only proven-live work. Terminal threads
  // own their chrome; inactive/error rows keep resume/retry semantics.
  const hasLiveBackgroundActivity = useThreadHasBackgroundActivity(thread.id);
  const hasLiveBackgroundTasks = useAppStore(
    (state) => (state.runtimeBackgroundTasksByThread[thread.id]?.length ?? 0) > 0,
  );
  const hasSettledForegroundTurn = thread.status === "idle" || thread.status === "finished";
  const canInterruptStructuredTurn =
    canShowRuntimeChrome &&
    (thread.status === "working" ||
      (!usesTerminalPresentation &&
        hasSettledForegroundTurn &&
        (hasLiveBackgroundActivity || hasLiveBackgroundTasks)));
  // A turn cut off by an error or a restart is picked back up from an empty
  // composer, so nobody has to type "continue".
  const resumePlan = useAppStore((s) =>
    (thread.interruptedTurn || (thread.status === "error" && hasPendingInitialLaunch)) &&
    !usesTerminalPresentation
      ? selectThreadResumePlan(s, thread.id)
      : null,
  );
  const canResume =
    resumePlan !== null &&
    canSubmit &&
    !isThreadTurnActive(thread.status) &&
    !hasContent &&
    attachments.attachments.length === 0 &&
    !threadVoiceActive;
  const followUpBehavior = useSharedSettings((s) => s.followUpBehavior);
  const visiblePendingSteer = useDelayedPendingSteer(pendingSteer);
  const usesPendingSteerPath =
    !isConnecting && !usesTerminalPresentation && thread.status === "working";
  const activeRuntimeRequest = canShowRuntimeChrome ? runtimeRequests?.[0] : undefined;
  const approvalDenyOption = activeRuntimeRequest
    ? getApprovalDenyOption(activeRuntimeRequest)
    : undefined;
  const resumeUnavailableNoticeId = useId();
  const resumeUnavailableMessage =
    !usesTerminalPresentation &&
    thread.status === "inactive" &&
    !canRecoverGuiInput &&
    !authRequired &&
    !approvalDenyOption
      ? t`This thread cannot be resumed. Start a new thread to continue.`
      : undefined;
  const resumeUnavailableNotice = resumeUnavailableMessage ? (
    <ThreadResumeUnavailableDock
      noticeId={resumeUnavailableNoticeId}
      message={resumeUnavailableMessage}
    />
  ) : null;
  const historyNotice = useVisibleThreadHistoryNotice(thread.id);
  const historyLoadFailed = useAppStore(
    (state) => !usesTerminalPresentation && state.runtimeHydrationStatus[thread.id] === "failed",
  );
  const historyNoticeDock =
    historyNotice && !usesTerminalPresentation ? (
      <ThreadHistoryNoticeDock threadId={thread.id} entry={historyNotice} />
    ) : null;
  // Every chat warning lives in the composer's notice stack, including a lost
  // connection to the thread's host, whichever host that is. Derive the owner
  // from the current thread so the notice and its retry refer to the same leg.
  // While a paired host is "connecting" the offline flag is false, but the
  // notice stays visible to show a truthful pending state instead of vanishing
  // and inviting repeated retries.
  const hostOffline = useEntityHostOffline(thread);
  const hostOfflineOwner = resolveHostOfflineOwner(thread);
  const hostOfflineConnectionKey =
    hostOfflineOwner.kind === "paired" ? hostOfflineOwner.connectionKey : undefined;
  const hostReconnecting = useRemoteServersStore(
    (state) =>
      hostOfflineConnectionKey !== undefined &&
      state.runtime[hostOfflineConnectionKey]?.status === "connecting",
  );
  const showHostOfflineWarning = (hostOffline || hostReconnecting) && !usesTerminalPresentation;
  const project = useAppStore((state) =>
    state.projects.find((candidate) => candidate.id === thread.projectId),
  );
  const runtimeInstallNotice =
    runtimeRequirement && agentStatus && project ? (
      <ThreadRuntimeInstallDock
        key={`${thread.id}:${agentStatus.kind}`}
        requirement={runtimeRequirement}
        agentStatus={agentStatus}
        project={project}
      />
    ) : null;
  const composerNotices =
    runtimeInstallNotice ||
    historyNoticeDock ||
    historyLoadFailed ||
    showHostOfflineWarning ||
    resumeUnavailableNotice ? (
      <>
        {runtimeInstallNotice}
        {historyNoticeDock}
        {historyLoadFailed ? <ThreadHistoryLoadFailureDock threadId={thread.id} /> : null}
        {showHostOfflineWarning ? <ThreadHostOfflineDock owner={hostOfflineOwner} /> : null}
        {resumeUnavailableNotice}
      </>
    ) : null;
  const composerDockNotice = compactLayout ? null : composerNotices;
  // Gate the inline docks only. `activeRuntimeRequest` still drives the
  // composer's deny-with-feedback submit path, and `authRequired` still disables
  // submit/voice, when a host renders these docks itself.
  const hideActionDocks = compactLayout || props.hideActionDocks === true;
  const hasMessageReplyForm = useAppStore(
    (state) =>
      canShowRuntimeChrome &&
      !hideActionDocks &&
      !activeRuntimeRequest &&
      selectPendingMessageReplyIds(state, thread.id).length > 0,
  );
  const composerRuntimeRequest = hideActionDocks ? undefined : activeRuntimeRequest;
  const composerPendingSteer = hideActionDocks ? undefined : visiblePendingSteer;
  const composerFollowUpQueue = hideActionDocks ? undefined : followUpQueue;
  // The missing runtime's own sign-in state is meaningless until it is installed.
  const showAuthInComposer =
    (authRequired || hasRuntimeAuthError) && !hideActionDocks && !runtimeRequirement;
  const reportedContextUsage = useAppStore((s) =>
    canShowRuntimeChrome ? s.runtimeContextByThread[thread.id] : undefined,
  );
  const contextSummary = resolveThreadContextUsageSummary({
    thread,
    agentStatus: effectiveAgentStatus,
    reportedUsage: reportedContextUsage,
  });
  const hasContextUsage =
    canShowRuntimeChrome &&
    hasReportedContextUsage(reportedContextUsage) &&
    contextSummary.maxTokens !== undefined;
  const showContextIndicator = !hideInfoDocks && hasContextUsage;
  const showContextInComposer = showContextIndicator && contextDockOpen;
  const agentFallbackLabel = t`the agent`;

  useEffect(() => {
    if (!showContextIndicator && contextDockOpen) {
      setContextDockOpen(false);
    }
  }, [contextDockOpen, showContextIndicator]);

  const { isInterrupting, handleInterrupt } = useThreadInterrupt({
    threadId: thread.id,
    status: thread.status,
    interrupt: () => readBridge().interruptThread({ threadId: thread.id }),
    onSuccess: () => {
      captureProductEvent("thread.interrupted", threadProductProperties(thread));
    },
    onError: (error) => {
      console.error("[thread] failed to interrupt turn", error);
      toast.danger(friendlyError(error));
    },
  });

  function sendTerminalShortcut(data: string): void {
    if (!sendTerminalInput(thread.id, data)) {
      toast.danger(
        t`Terminal input failed. Some input may not have reached the shell. Reopen the terminal before typing again.`,
      );
    }
  }

  function restoreComposerFocus() {
    setComposerCollapsed(false);
    useAppStore.getState().requestComposerFocus(thread.id);
  }

  function submitPrompt(
    segments: PromptSegment[],
    behavior: FollowUpBehavior = followUpBehavior,
    resumesInterruptedTurn = false,
  ) {
    if (attachments.hasPendingUploads()) return;
    const composerSession = composerSessionRef.current;
    void submitComposerPrompt(segments, {
      thread,
      resumesInterruptedTurn,
      agentStatus: effectiveAgentStatus,
      presentationMode,
      usesTerminalPresentation,
      canSubmit,
      usesPendingSteerPath:
        usesPendingSteerPath ||
        (!usesTerminalPresentation && behavior === "queue" && activeRuntimeRequest !== undefined),
      followUpBehavior: behavior,
      needsFocusBeforeInput,
      activeRuntimeRequest,
      approvalDenyOption,
      availableCommands,
      attachments,
      mentionRef,
      terminalPaneRef: props.terminalPaneRef,
      latestSegmentsRef,
      submittedRef,
      isCurrentSession: () => composerSessionRef.current === composerSession,
      setPrompt,
      setHasContent,
      setIsSubmitting,
      requestOpenControl: (target) => requestOpenControl(thread.id, target),
      onSubmitInput: props.onSubmitInput,
      captureClientContext,
      focusAfterClear: !compactLayout,
      onSubmitClear: () => {
        if (!compactLayout) return;
        setComposerCollapsed(true);
      },
      onSubmitSuccess: () => {
        props.onSubmitSuccess?.();
        if (!compactLayout) return;
        setComposerCollapsed(true);
        const active = document.activeElement;
        if (
          active instanceof HTMLElement &&
          (active.closest(".m-thread-compose-dock") ||
            active.hasAttribute("data-composer-keyboard-primer"))
        ) {
          active.blur();
        }
      },
    });
  }

  function resumeInterruptedTurn() {
    if (!resumePlan) return;
    const content =
      resumePlan.kind === "resend" ? resumePlan.prompt : t`Continue from where you left off.`;
    submitPrompt([{ kind: "text", content }], followUpBehavior, true);
  }

  const handlePromptRecallKey = usePromptRecall({
    threadId: thread.id,
    mentionRef,
    attachments,
    availableCommands,
    skillCommandsResolved,
  });

  useEffect(() => {
    setSlashActiveIndex(0);
  }, [slashQuery]);

  useEffect(() => {
    if (filteredCommands.length === 0) {
      if (slashActiveIndex !== 0) {
        setSlashActiveIndex(0);
      }
      return;
    }
    if (slashActiveIndex >= filteredCommands.length) {
      setSlashActiveIndex(filteredCommands.length - 1);
    }
  }, [filteredCommands.length, slashActiveIndex]);

  // Restore an unsent draft saved the last time this thread's composer was
  // active. useLayoutEffect runs before paint so the previous thread's editor
  // content is cleared before the new thread is visible. The checkpoint stays
  // available until the user clears or submits the draft.
  //
  // A terminal thread that is still `launching` hides the whole composer (so the
  // MentionInput — and `mentionRef` — does not exist yet). Restoring into a null
  // editor would silently drop the text while still consuming the stored draft,
  // so defer until the editor mounts; the effect re-runs when `editorMounted`
  // flips, at which point `mentionRef` is attached.
  const editorMounted = !usesTerminalPresentation || thread.status !== "launching";
  const revertedContent = useRevertedPromptStore((state) => state.byThread[thread.id]);
  const restoreRevertedPrompt = useEffectEvent(() => {
    const composer = mentionRef.current;
    if (!composer || !revertedContent) return;
    const draft = revertedPromptToDraft(revertedContent, availableCommands);
    const previousAttachments = attachments.getDraftAttachments();
    const historyAssets = [
      ...new Set(
        [...previousAttachments, ...draft.attachments]
          .map((attachment) => attachment.path)
          .filter(isClientDraftAsset),
      ),
    ];
    const historyLeases = historyAssets.map(retainClientDraftAsset);
    // Undoable, so Ctrl+Z brings back whatever the user had typed and attached
    // before the revert.
    composer.restoreFromSegments(draft.segments, {
      undoable: {
        undo: () => attachments.swap(draft.attachments, previousAttachments),
        redo: () => attachments.swap(previousAttachments, draft.attachments),
        dispose: () => {
          for (const release of historyLeases.splice(0)) release();
        },
      },
    });
    latestSegmentsRef.current = draft.segments;
    attachments.restore(draft.attachments);
    useRevertedPromptStore.getState().consume(thread.id);
    useAppStore.getState().requestComposerFocus(thread.id);
  });
  const pendingComposerInputs = useComposerInputInbox((s) => s.itemsByComposer[thread.id]);
  const fallbackComposerInboxKey = thread.worktreePath
    ? worktreeComposerInboxKey(thread.projectId, thread.worktreePath)
    : `draft:${thread.projectId}`;
  const pendingFallbackComposerInputs = useComposerInputInbox(
    (s) => s.itemsByComposer[fallbackComposerInboxKey],
  );
  useLayoutEffect(() => {
    if (preparedThreadIdRef.current !== thread.id) {
      preparedThreadIdRef.current = thread.id;
      mentionRef.current?.clear();
      latestSegmentsRef.current = [];
      attachments.clearAll();
      submittedRef.current = false;
      setPrompt("");
      setHasContent(false);
      setIsSubmitting(false);
      setSlashQuery(null);
      setSlashActiveIndex(0);
      setContextDockOpen(false);
      setComposerCollapsed(compactLayout || collapseTerminalComposerSetting);
    }
    if (restoredThreadIdRef.current === thread.id || !editorMounted) return;
    // Restoring text synchronously calls onTextChange. Keep checkpoints
    // disarmed until both text and attachments have been restored.
    const saved = useAppStore.getState().threadDraftContents[thread.id];
    if (saved && saved.segments.length > 0) {
      mentionRef.current?.restoreFromSegments(saved.segments);
      latestSegmentsRef.current = saved.segments;
    }
    if (saved && saved.attachments.length > 0) {
      attachments.restore(saved.attachments);
    }
    restoredThreadIdRef.current = thread.id;
    checkpointDraft();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset/restore is keyed to the active thread and editor mount; attachment/editor methods are read from this render
  }, [editorMounted, thread.id]);

  useEffect(() => {
    const composer = mentionRef.current;
    if (
      isSubmitting ||
      !editorMounted ||
      !composer ||
      (!pendingComposerInputs?.length && !pendingFallbackComposerInputs?.length)
    ) {
      return;
    }
    drainComposerInputsInto(composer, [fallbackComposerInboxKey, thread.id]);
  }, [
    editorMounted,
    fallbackComposerInboxKey,
    isSubmitting,
    pendingComposerInputs,
    pendingFallbackComposerInputs,
    thread.id,
  ]);

  useEffect(() => {
    if (isSubmitting || !editorMounted || !revertedContent) return;
    if (!skillCommandsResolved && revertedContent.some((block) => block.kind === "skill")) return;
    restoreRevertedPrompt();
  }, [editorMounted, isSubmitting, revertedContent, skillCommandsResolved]);

  useEffect(() => {
    setComposerCollapsed(compactLayout || collapseTerminalComposerSetting);
  }, [compactLayout, collapseTerminalComposerSetting]);

  function checkpointDraft() {
    if (restoredThreadIdRef.current !== thread.id) return;
    const content = {
      segments: latestSegmentsRef.current,
      attachments: attachments.getDraftAttachments(),
    };
    if (isDraftContentNonEmpty(content)) saveThreadDraftContent(thread.id, content);
    else if (!submittedRef.current) clearThreadDraftContent(thread.id);
  }

  useEffect(() => {
    if (isComposerCollapsed) {
      setSlashQuery(null);
    }
  }, [isComposerCollapsed]);

  useEffect(() => {
    function handlePasteToComposer(e: Event) {
      const text = (e as CustomEvent<string>).detail;
      if (text) setPrompt((prev) => prev + text);
    }
    window.addEventListener("poracode:paste-to-composer", handlePasteToComposer);
    return () => window.removeEventListener("poracode:paste-to-composer", handlePasteToComposer);
  }, []);

  // Publish the rendered presentation + collapsed state so the browser element
  // picker can decide whether a pick should go to the terminal or the composer.
  useEffect(() => {
    setComposerUi(thread.id, { presentation: presentationMode, collapsed: isComposerCollapsed });
  }, [thread.id, presentationMode, isComposerCollapsed, setComposerUi]);
  useEffect(() => {
    return () => useComposerUiStore.getState().clearComposerUi(thread.id);
  }, [thread.id]);

  const pendingComposerFocusThreadId = useAppStore((s) => s.pendingComposerFocusThreadId);
  useEffect(() => {
    if (pendingComposerFocusThreadId !== thread.id) return;
    // Compact touch surfaces own composer focus through the guarded tap
    // choreography (useComposerKeyboard): the dock mounts collapsed, so this
    // desktop focus handoff would stay pending until the first expand and then
    // land a raw focus() mid keyboard-rise — iOS pans the page to reveal the
    // editable and the scroll lock snaps it back, a visible jump. Drop the
    // request instead of deferring it.
    if (isCompactClientSurface()) {
      useAppStore.getState().clearComposerFocusRequest(thread.id);
      return;
    }
    if (isComposerCollapsed) return;
    const raf = requestAnimationFrame(() => {
      mentionRef.current?.focus();
      useAppStore.getState().clearComposerFocusRequest(thread.id);
    });
    return () => cancelAnimationFrame(raf);
  }, [isComposerCollapsed, pendingComposerFocusThreadId, thread.id]);

  return (
    <>
      {thread.status !== "launching" || !usesTerminalPresentation ? (
        <div
          ref={composerSectionRef}
          className="poracode-thread-composer-section relative"
          data-compact-collapsed={(compactLayout && isComposerCollapsed) || undefined}
        >
          {!compactLayout ? (
            /* Position an out-of-flow wrapper, not the tooltip triggers. HeroUI then
               measures the real buttons without adding a line box above the composer. */
            <ComposerBubbleRow threadId={thread.id}>
              <SideChatBubble threadId={thread.id} />
              {showDockBubbles ? (
                <ThreadDockBubbles summary={docksSummary} threadId={thread.id} />
              ) : null}
              {!hideInfoDocks && canShowRuntimeChrome && docksInComposer ? (
                <>
                  {/* A hidden composer task dock keeps only its recovery bubble. */}
                  <ThreadBackgroundTasksBubble threadId={thread.id} placement="composer" />
                  <ThreadImagesBubble threadId={thread.id} />
                </>
              ) : null}
              {awaitingWorktree ? null : (
                <ThreadChangesBubble
                  projectId={thread.projectId}
                  {...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {})}
                  {...(thread.worktreePath && branchName ? { worktreeName: branchName } : {})}
                />
              )}
            </ComposerBubbleRow>
          ) : null}
          <AdaptiveThreadComposerDock
            compact={compactLayout}
            collapsed={isComposerCollapsed}
            keyboardKey={thread.id}
            scrimLabel={t`Collapse composer`}
            collapsedTapLabel={resumeUnavailableMessage ?? t`Send a message...`}
            // The collapsed pill pins its send slot for typed prompts and
            // attachments picked from its leading +, and the resume button
            // needs the same pinned slot on an empty composer.
            inputHasContent={hasContent || canResume || attachments.attachments.length > 0}
            working={canInterruptStructuredTurn}
            expansionLocked={activeRuntimeRequest !== undefined}
            onDockHeightChange={(height, dock) => {
              const pane = composerSectionRef.current?.closest("[data-poracode-thread-pane]");
              if (!(pane instanceof HTMLElement)) return;
              pane.style.setProperty("--m-thread-bubble-height", `${height}px`);
              // Measure rendered geometry: the safe-area offset sits on an
              // ancestor and the keyboard lift is a transform.
              const viewport = pane.querySelector("[data-poracode-chat-scroller]") ?? pane;
              props.onComposerInsetChange?.(
                Math.max(
                  0,
                  Math.ceil(
                    viewport.getBoundingClientRect().bottom - dock.getBoundingClientRect().top,
                  ),
                ),
              );
            }}
            aboveBubble={
              compactLayout ? (
                <>
                  <ComposerActionDocks
                    thread={thread}
                    agentStatus={agentStatus}
                    notice={composerNotices}
                    onRestoreComposerFocus={restoreComposerFocus}
                    onSubmitInput={props.onSubmitInput}
                    {...(props.onOpenProjectRelativePath
                      ? {
                          onOpenPlanFile: (path: string) => props.onOpenProjectRelativePath?.(path),
                        }
                      : {})}
                  />
                  <ComposerInfoChips
                    threadId={thread.id}
                    agentStatus={effectiveAgentStatus}
                    project={project}
                    projectLocation={projectLocation}
                    contextSummary={hasContextUsage ? contextSummary : null}
                    todoDockState={todoDockState}
                    goalDockState={goalDockState}
                    errorDockStates={errorDockStates}
                    onGoalDockDismiss={props.onGoalDockDismiss}
                    onDismissError={props.onDismissError}
                    {...(props.onTodoDockRetire
                      ? { onTodoDockRetire: props.onTodoDockRetire }
                      : {})}
                    hidden={false}
                    leading={
                      awaitingWorktree ? null : (
                        <ThreadChangesBubble
                          compact
                          projectId={thread.projectId}
                          {...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {})}
                          {...(branchName ? { worktreeName: branchName } : {})}
                        />
                      )
                    }
                    usageThread={thread}
                  />
                </>
              ) : null
            }
            summary={
              compactLayout ? (
                <ComposerCompactSummary thread={thread} agentStatus={agentStatus} />
              ) : null
            }
            onExpandedChange={(expanded) => setComposerCollapsed(!expanded)}
          >
            <div
              className={`grid transition-[grid-template-rows] ease-[cubic-bezier(0.16,1,0.3,1)] ${isComposerCollapsed ? "duration-300" : "duration-200"}`}
              style={{
                gridTemplateRows: !compactLayout && isComposerCollapsed ? "0fr" : "1fr",
              }}
            >
              {/* Bottom-anchor the shell inside the clip so collapsing slides it
                down like a drawer instead of chopping off its bottom border. */}
              <div className="flex min-h-0 flex-col justify-end overflow-hidden">
                <div
                  className={`relative ${!compactLayout && isComposerCollapsed ? "pointer-events-none" : ""}`}
                  aria-hidden={(!compactLayout && isComposerCollapsed) || undefined}
                  inert={!compactLayout && isComposerCollapsed ? true : undefined}
                  style={{
                    opacity: !compactLayout && isComposerCollapsed ? 0 : 1,
                    // Fade over the same window as the height transition so the
                    // collapse reads as one motion, not height-then-border steps.
                    transition:
                      !compactLayout && isComposerCollapsed
                        ? "opacity 300ms cubic-bezier(0.16,1,0.3,1)"
                        : "opacity 200ms cubic-bezier(0.16,1,0.3,1)",
                  }}
                >
                  <DraftRecoveryNotice
                    kind="thread"
                    ownerId={thread.id}
                    pending={isSubmitting}
                    onRestore={(saved, replace) => {
                      const restored = replace
                        ? saved
                        : mergeDraftContent(
                            {
                              segments:
                                mentionRef.current?.serializeSegments() ??
                                latestSegmentsRef.current,
                              attachments: attachments.getDraftAttachments(),
                            },
                            saved,
                          );
                      mentionRef.current?.restoreFromSegments(restored.segments);
                      latestSegmentsRef.current = restored.segments;
                      attachments.restore(restored.attachments);
                      saveThreadDraftContent(thread.id, restored);
                    }}
                  />
                  <ThreadComposer
                    attachmentDropScope={usesTerminalPresentation ? "composer" : "panel"}
                    autoFocus={shouldAutoFocusComposer} // eslint-disable-line jsx-a11y/no-autofocus -- Electron is always desktop; the PWA enables this only for desktop-like input
                    compact
                    toolbarLayoutKey={[
                      isCliThread ? "cli" : "chat",
                      showContextIndicator ? "ctx" : "no-ctx",
                      authRequired ? "auth-required" : "auth-ready",
                      threadVoiceActive ? "voice" : "no-voice",
                    ].join("|")}
                    fixedContent={
                      composerDockNotice !== null ||
                      hasActiveSubAgent ||
                      hasBackgroundTasks ||
                      showContextInComposer ||
                      showErrorInComposer ||
                      showGoalInComposer ||
                      showTodoInComposer ||
                      showAuthInComposer ||
                      composerPendingSteer ||
                      composerRuntimeRequest ||
                      hasMessageReplyForm ||
                      composerFollowUpQueue ||
                      showCommandPanel ? (
                        <ThreadComposerDocks
                          notice={composerDockNotice}
                          hasActiveSubAgent={hasActiveSubAgent}
                          hasBackgroundTasks={hasBackgroundTasks}
                          showContextInComposer={showContextInComposer}
                          showErrorInComposer={showErrorInComposer}
                          showGoalInComposer={showGoalInComposer}
                          showTodoInComposer={showTodoInComposer}
                          authRequired={showAuthInComposer}
                          showCommandPanel={showCommandPanel}
                          showMessageReplies={hasMessageReplyForm}
                          threadId={thread.id}
                          projectLocation={projectLocation}
                          threadConfig={thread.config}
                          worktreePath={thread.worktreePath}
                          branchName={branchName}
                          agentStatus={effectiveAgentStatus}
                          project={project}
                          contextSummary={contextSummary}
                          errorDockStates={errorDockStates}
                          goalDockState={goalDockState}
                          todoDockState={todoDockState}
                          todoDockCollapsed={todoDockCollapsed}
                          followUpQueue={composerFollowUpQueue}
                          onRestoreComposerFocus={restoreComposerFocus}
                          pendingSteer={composerPendingSteer}
                          activeRuntimeRequest={composerRuntimeRequest}
                          filteredCommands={filteredCommands}
                          slashQuery={slashQuery}
                          slashActiveIndex={slashActiveIndex}
                          commandListId={commandListId}
                          onCloseContextDock={() => setContextDockOpen(false)}
                          onDismissError={props.onDismissError}
                          onGoalDockDismiss={props.onGoalDockDismiss}
                          onTodoDockCollapsedChange={props.onTodoDockCollapsedChange}
                          {...(props.onTodoDockRetire
                            ? { onTodoDockRetire: props.onTodoDockRetire }
                            : {})}
                          onCancelPendingSteer={() => clearThreadPendingSteer(thread.id)}
                          onSubmitInput={props.onSubmitInput}
                          {...(props.onOpenProjectRelativePath
                            ? { onOpenProjectRelativePath: props.onOpenProjectRelativePath }
                            : {})}
                          onSlashActiveIndexChange={setSlashActiveIndex}
                          onSelectCommand={(cmd) => {
                            mentionRef.current?.insertSlashCommand(cmd);
                            setSlashQuery(null);
                          }}
                        />
                      ) : null
                    }
                    attachmentBar={
                      <AttachmentBar
                        attachments={attachments.attachments}
                        onRemove={attachments.removeAttachment}
                        onPreviewImage={(att) => {
                          const imageAttachments = attachments.attachments.filter((a) => a.isImage);
                          const idx = imageAttachments.findIndex((a) => a.id === att.id);
                          if (idx >= 0) {
                            openAttachmentLightbox(
                              imageAttachments,
                              idx,
                              attachmentImageUrlForPath,
                              remoteImageReadiness,
                            );
                          }
                        }}
                        onPreviewPdf={(att) => openPdfPreview(att)}
                        {...(attachmentImageUrlForPath
                          ? { imageUrlForPath: attachmentImageUrlForPath }
                          : {})}
                        remoteImageReadiness={remoteImageReadiness}
                      />
                    }
                    inputContent={
                      <MentionInput
                        ref={mentionRef}
                        voiceInputRef={voiceInputRef}
                        autoFocus={shouldAutoFocusComposer} // eslint-disable-line jsx-a11y/no-autofocus -- Electron is always desktop; the PWA enables this only for desktop-like input
                        compact
                        disabled={!(showServerComposer || showTerminalComposer)}
                        {...(resumeUnavailableMessage
                          ? { ariaDescribedBy: resumeUnavailableNoticeId }
                          : {})}
                        placeholder={
                          approvalDenyOption
                            ? t`Deny and tell the agent what to do differently…`
                            : resumeUnavailableMessage
                              ? ""
                              : thread.status === "inactive" && canRecoverGuiInput && !isConnecting
                                ? t`Disconnected — send a message to reconnect`
                                : threadVoiceStatus === "connecting"
                                  ? t`Connecting voice…`
                                  : threadVoiceStatus === "muted"
                                    ? t`Microphone muted — type a message`
                                    : threadVoiceStatus === "listening"
                                      ? t`Listening — speak or type a message`
                                      : isServerControlled
                                        ? (props.composerPlaceholder ??
                                          t`Ask ${effectiveAgentStatus?.label ?? agentFallbackLabel} anything about this workspace`)
                                        : t`Send a message...`
                        }
                        projectLocation={projectLocation}
                        submitOnEnter={props.submitOnEnter ?? !compactLayout}
                        {...(showCommandPanel
                          ? {
                              commandListId,
                              commandActiveDescendant: `${commandListId}-option-${slashActiveIndex}`,
                            }
                          : {})}
                        projectId={thread.projectId}
                        slashCommands={availableCommands}
                        mcpMentions={composerMcpMentions}
                        pluginMentions={composerPluginMentions}
                        threadMentions={threadMentions}
                        crewMentions={crewMentions}
                        onTextChange={(hasText) => {
                          setHasContent(hasText);
                          latestSegmentsRef.current = mentionRef.current?.serializeSegments() ?? [];
                          checkpointDraft();
                        }}
                        onSubmit={submitPrompt}
                        onPasteImage={(file: File) => {
                          void attachments
                            .addClipboardImage(file)
                            .catch((error: unknown) => toast.danger(friendlyError(error)));
                        }}
                        onInterceptKey={(e) => {
                          if (!usesTerminalPresentation && e.key === "Enter") {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return true;
                            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
                              e.preventDefault();
                              submitPrompt(
                                mentionRef.current?.serializeSegments() ?? [],
                                followUpBehavior === "queue" ? "steer" : "queue",
                              );
                              return true;
                            }
                          }

                          if (
                            !usesTerminalPresentation &&
                            handleComposerControlShortcut(e, {
                              controls: controlsWithOpenSignal,
                              keybindings: useKeybindingStore.getState().keybindings,
                              platform: readBridge().platform,
                              onOpenModelPicker: () => {
                                requestOpenControl(thread.id, "model");
                              },
                              onStartDictation: () => voiceInputRef.current?.toggle() ?? false,
                            })
                          ) {
                            return true;
                          }

                          if (
                            showCommandPanel &&
                            handleSlashCommandPanelKeyDown(e, {
                              slashQuery,
                              filteredCommands,
                              slashActiveIndex,
                              setSlashActiveIndex,
                              setSlashQuery,
                              mentionRef,
                            })
                          ) {
                            return true;
                          }

                          if (!usesTerminalPresentation && handlePromptRecallKey(e)) return true;

                          if (showTerminalComposer) {
                            if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.metaKey) {
                              e.preventDefault();
                              sendTerminalShortcut("\x1b[Z");
                              return true;
                            }
                            if (
                              (e.ctrlKey || e.metaKey) &&
                              !e.shiftKey &&
                              !e.altKey &&
                              e.key.toLowerCase() === "t"
                            ) {
                              e.preventDefault();
                              sendTerminalShortcut("\x14");
                              return true;
                            }
                          }
                          return false;
                        }}
                        onSlashCommandChange={setSlashQuery}
                      />
                    }
                    controls={controlsWithOpenSignal}
                    placeholder={t`Send a message...`}
                    prompt={prompt}
                    promptDisabled={!(showServerComposer || showTerminalComposer)}
                    stopPending={isInterrupting}
                    submitDisabled={
                      !(hasContent || attachments.attachments.length > 0) || !canSubmit
                    }
                    submitLabel={
                      usesPendingSteerPath ||
                      (!usesTerminalPresentation && activeRuntimeRequest !== undefined)
                        ? followUpBehavior === "queue"
                          ? t`Queue message`
                          : t`Steer current turn`
                        : t`Send message`
                    }
                    hideSubmitButton={
                      threadVoiceActive &&
                      !hasContent &&
                      attachments.attachments.length === 0 &&
                      !canInterruptStructuredTurn
                    }
                    {...(!threadVoiceActive &&
                    !hasContent &&
                    attachments.attachments.length === 0 &&
                    // The host reports voice-session end and error frames only to
                    // the co-located desktop, so a session on another host (or in a
                    // browser) could never be torn down by them.
                    hostIsLocalToClient &&
                    !usesTerminalPresentation &&
                    showServerComposer &&
                    effectiveAgentStatus?.capabilities.liveVoice
                      ? {
                          submitControl: (
                            <LiveVoiceButton
                              scopeId={thread.id}
                              isDisabled={!canSubmit || thread.status !== "idle"}
                              onStart={() => {
                                const capability = effectiveAgentStatus.capabilities.liveVoice;
                                if (capability)
                                  void liveVoice.start({ threadId: thread.id, capability });
                              }}
                            />
                          ),
                        }
                      : {})}
                    resume={
                      canResume
                        ? {
                            label:
                              resumePlan.kind === "resend"
                                ? t`Resend last message`
                                : t`Resume response`,
                            onPress: resumeInterruptedTurn,
                          }
                        : undefined
                    }
                    onStop={canInterruptStructuredTurn ? handleInterrupt : undefined}
                    {...(() => {
                      const contextIndicator = showContextIndicator ? (
                        <ThreadContextIndicator
                          summary={contextSummary}
                          isOpen={contextDockOpen}
                          onToggle={() => setContextDockOpen((open) => !open)}
                        />
                      ) : null;
                      const addMenu = (
                        <ProviderSessionControls
                          thread={thread}
                          presentationMode={presentationMode}
                          isDisabled={authRequired || isSubmitting}
                        >
                          {(sessionActions) => (
                            <ComposerAddMenu
                              planControl={controlsWithOpenSignal.find(isPlanModeControl)}
                              {...(sideChatAvailable(thread.id, presentationMode)
                                ? {
                                    onOpenSideChat: () => {
                                      void showSideChat(thread.id).catch((error: unknown) =>
                                        toast.danger(friendlyError(error)),
                                      );
                                    },
                                  }
                                : {})}
                              sessionActions={sessionActions}
                              mcpServers={mcpServers}
                              customMcpServers={customMcpServers}
                              onManageMcpServers={openMcpServersSettings}
                              pluginLabels={composerPluginLabels}
                              readOnly
                              {...(thread.id ? { threadId: thread.id } : {})}
                              computerUse={{
                                enabled: effectiveMcpConfig?.computerUse === true,
                                visible:
                                  effectiveMcpConfig?.computerUse === true &&
                                  projectLocation?.kind !== "wsl",
                                onToggle: () => {},
                              }}
                              showFileOption={hostIsLocalToClient || props.pickFiles !== undefined}
                              onPickFiles={() => {
                                const originThreadId = thread.id;
                                void trackThreadAttachmentImport(
                                  originThreadId,
                                  (props.pickFiles
                                    ? props.pickFiles()
                                    : readBridge().pickFiles({ attachmentThreadId: thread.id })
                                  ).then((paths) => {
                                    if (paths) attachPickedFiles(originThreadId, paths);
                                  }),
                                ).catch((error: unknown) => toast.danger(friendlyError(error)));
                              }}
                            />
                          )}
                        </ProviderSessionControls>
                      );
                      const renderExtras = () => (
                        <>
                          {compactLayout ? addMenu : contextIndicator}
                          {compactLayout ? contextIndicator : addMenu}
                        </>
                      );
                      const renderVoiceInput = () =>
                        threadVoiceActive ? (
                          <LiveVoiceSessionControls
                            threadId={thread.id}
                            hasDraft={hasContent || attachments.attachments.length > 0}
                          />
                        ) : (
                          <ComposerVoiceInput
                            key={thread.id}
                            show={showVoiceInputButton && !liveVoiceActive}
                            isDisabled={
                              authRequired ||
                              isSubmitting ||
                              !(showServerComposer || showTerminalComposer)
                            }
                            mentionRef={mentionRef}
                            voiceInputRef={voiceInputRef}
                          />
                        );
                      return isCliThread || compactLayout
                        ? {
                            leadingControls: renderExtras,
                            // Phone launcher: keep the + on the collapsed pill
                            // so media can be attached without expanding first.
                            ...(compactLayout ? { collapsedLeadingAction: addMenu } : {}),
                            afterControls: renderVoiceInput,
                          }
                        : {
                            afterControls: (
                              <ComposerAfterControls
                                renderExtras={renderExtras}
                                renderVoiceInput={renderVoiceInput}
                              />
                            ),
                          };
                    })()}
                    onPromptChange={setPrompt}
                    // Dropped files are paths on this machine; only a host that runs
                    // here can read them.
                    {...(hostIsLocalToClient ? { onAttachFiles: attachments.addFiles } : {})}
                    {...(importFiles
                      ? {
                          onImportFiles: (files: File[]) => {
                            const originThreadId = thread.id;
                            void trackThreadAttachmentImport(
                              originThreadId,
                              importFiles(files).then((paths) =>
                                attachPickedFiles(originThreadId, paths),
                              ),
                            ).catch((error: unknown) => toast.danger(friendlyError(error)));
                          },
                        }
                      : {})}
                    onSubmit={() => {
                      const segments = mentionRef.current?.serializeSegments();
                      submitPrompt(
                        segments && segments.length > 0
                          ? segments
                          : [{ kind: "text", content: prompt.trim() }],
                      );
                    }}
                  />
                </div>
              </div>
            </div>
          </AdaptiveThreadComposerDock>
          {canCollapseComposer && !compactLayout ? (
            <div className="poracode-thread-composer-toggle-host relative z-10 flex h-0 justify-center">
              <button
                type="button"
                aria-label={isComposerCollapsed ? t`Show composer` : t`Collapse composer`}
                className="absolute -top-[9px] flex items-center rounded-full border border-[var(--border)] bg-[var(--background)] px-2 py-0 text-muted transition-colors hover:text-foreground"
                onClick={() => setComposerCollapsed(!composerCollapsed)}
              >
                <ChevronDown
                  className={`size-3.5 transition-transform duration-150 ${isComposerCollapsed ? "rotate-180" : ""}`}
                />
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
