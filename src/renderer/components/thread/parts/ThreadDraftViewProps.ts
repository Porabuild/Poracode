import type { RefCallback, RefObject } from "react";
import type { AgentStatus, Project, ProjectDraftConfig, ThreadConfig } from "@/shared/contracts";
import type { DraftContent } from "@/renderer/state/slices/types";
import type { DraftStartInput, DraftStartResult } from "../ThreadDraftComposerArea";
import type { ThreadDraftDropIndicator } from "../ThreadDraftChrome";

export interface ThreadDraftViewProps {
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
  droppableRef?: RefObject<HTMLDivElement | null>;
  onClose?: (() => void) | undefined;
  dragHandleRef?: RefCallback<Element>;
  onProjectChange?: (projectId: string) => void;
  onActiveInputChange?: (active: boolean) => void;
  onStart: (input: DraftStartInput) => DraftStartResult | Promise<DraftStartResult>;
}
