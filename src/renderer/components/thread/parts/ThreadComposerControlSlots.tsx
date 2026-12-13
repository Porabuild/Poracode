import type { ComponentProps, Dispatch, RefObject, SetStateAction } from "react";
import { toast } from "@heroui/react";
import { readBridge } from "@/renderer/bridge";
import type {
  ProjectLocation,
  Thread,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { openMcpServersSettings } from "@/renderer/actions/panelActions";
import { trackThreadAttachmentImport } from "@/renderer/actions/threadWindowActions";
import { ComposerAddMenu } from "@/renderer/components/composer/ComposerAddMenu";
import { ComposerVoiceInput } from "@/renderer/components/composer/ComposerVoiceInput";
import { LiveVoiceSessionControls } from "@/renderer/components/composer/LiveVoiceControls";
import type { MentionInputHandle } from "@/renderer/components/composer/MentionInput";
import type { VoiceInputHandle } from "@/renderer/components/composer/VoiceInputButton";
import { isPlanModeControl } from "@/renderer/components/providers/composerControlBuilders";
import { ProviderSessionControls } from "@/renderer/components/providers/providerSessionControls";
import { ThreadContextIndicator } from "../ThreadContextIndicator";
import { ComposerAfterControls } from "../AdaptiveThreadComposerDock";
import type { ComposerControl } from "../ThreadComposer";
import { sideChatAvailable, showSideChat } from "../SideChat/sideChatActions";
import type { resolveThreadContextUsageSummary } from "../threadContextUsage";

type ComposerAddMenuProps = ComponentProps<typeof ComposerAddMenu>;

export interface ThreadComposerControlSlotsInput {
  showContextIndicator: boolean;
  contextSummary: ReturnType<typeof resolveThreadContextUsageSummary>;
  contextDockOpen: boolean;
  setContextDockOpen: Dispatch<SetStateAction<boolean>>;
  thread: Thread;
  presentationMode: ThreadPresentationMode;
  authRequired: boolean;
  isSubmitting: boolean;
  controlsWithOpenSignal: ComposerControl[];
  mcpServers: ComposerAddMenuProps["mcpServers"];
  customMcpServers: NonNullable<ComposerAddMenuProps["customMcpServers"]>;
  composerPluginLabels: NonNullable<ComposerAddMenuProps["pluginLabels"]>;
  effectiveMcpConfig: ThreadConfig | undefined;
  projectLocation: ProjectLocation;
  hostIsLocalToClient: boolean;
  pickFiles: (() => Promise<string[] | null>) | undefined;
  attachPickedFiles: (originThreadId: string, paths: string[]) => void;
  compactLayout: boolean;
  isCliThread: boolean;
  threadVoiceActive: boolean;
  hasContent: boolean;
  attachmentCount: number;
  showVoiceInputButton: boolean;
  liveVoiceActive: boolean;
  mentionRef: RefObject<MentionInputHandle | null>;
  voiceInputRef: RefObject<VoiceInputHandle | null>;
  onDictatingChange: (dictating: boolean) => void;
  showServerComposer: boolean;
  showTerminalComposer: boolean;
}

export function buildThreadComposerControlSlots(input: ThreadComposerControlSlotsInput) {
  const {
    showContextIndicator,
    contextSummary,
    contextDockOpen,
    setContextDockOpen,
    thread,
    presentationMode,
    authRequired,
    isSubmitting,
    controlsWithOpenSignal,
    mcpServers,
    customMcpServers,
    composerPluginLabels,
    effectiveMcpConfig,
    projectLocation,
    hostIsLocalToClient,
    pickFiles,
    attachPickedFiles,
    compactLayout,
    isCliThread,
    threadVoiceActive,
    hasContent,
    attachmentCount,
    showVoiceInputButton,
    liveVoiceActive,
    mentionRef,
    voiceInputRef,
    onDictatingChange,
    showServerComposer,
    showTerminalComposer,
  } = input;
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
            visible: effectiveMcpConfig?.computerUse === true && projectLocation?.kind !== "wsl",
            onToggle: () => {},
          }}
          showFileOption={hostIsLocalToClient || pickFiles !== undefined}
          onPickFiles={() => {
            const originThreadId = thread.id;
            void trackThreadAttachmentImport(
              originThreadId,
              (pickFiles
                ? pickFiles()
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
      <LiveVoiceSessionControls threadId={thread.id} hasDraft={hasContent || attachmentCount > 0} />
    ) : (
      <ComposerVoiceInput
        key={thread.id}
        show={showVoiceInputButton && !liveVoiceActive}
        isDisabled={authRequired || isSubmitting || !(showServerComposer || showTerminalComposer)}
        mentionRef={mentionRef}
        voiceInputRef={voiceInputRef}
        onDictatingChange={onDictatingChange}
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
          <ComposerAfterControls renderExtras={renderExtras} renderVoiceInput={renderVoiceInput} />
        ),
      };
}
