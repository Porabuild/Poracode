import type { RefObject } from "react";
import type { AgentStatus, ProjectLocation, PromptSegment, Thread } from "@/shared/contracts";
import type { TerminalPaneHandle } from "../TerminalPane";
import type { ThreadErrorDockState } from "../threadErrorState";
import type { ThreadGoalDockState } from "../threadGoalState";
import type { ThreadTodoDockState } from "../threadTodoState";

export interface ThreadComposerSectionProps {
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
}
