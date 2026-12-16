import type { ContentBlock, InitializeResponse } from "@agentclientprotocol/sdk/unstable";

/**
 * Non-interrupting steering over ACP, declared by the provider. ACP allows one
 * `session/prompt` per session; an agent that opts in also accepts a marked
 * `session/prompt` while a turn runs, folds its text into that turn at the
 * next safe boundary, and answers it once the receiving turn ends. A steer the
 * agent rejects (the turn closed first) is sent again as an ordinary prompt.
 */
export interface AcpPromptSteering {
  /** Whether this agent's `initialize` result advertises steering. */
  isSupported(initialize: InitializeResponse): boolean;
  /** `_meta` that marks a `session/prompt` as steering for the running turn. */
  requestMeta: Record<string, unknown>;
  /**
   * The agent's reply to a folded steer always starts a new assistant item, so
   * the steer row is painted without closing open assistant content; the
   * in-flight message keeps streaming into its item above the row.
   */
  repliesInNewAssistantItem?: boolean;
  /**
   * Sending a new `session/prompt` while an earlier prompt is held open for
   * background work (`holdTurnForBackgroundWork` / `background-wait`)
   * immediately resolves that held prompt on the server and transfers turn
   * ownership to the new prompt, rather than queuing behind it until all
   * background tasks exit.
   */
  supersedesHeldPrompt?: boolean;
  /**
   * Concurrent steering `session/prompt` calls accept non-text content blocks
   * (such as `resource_link` or `image`) as well as text. Absent or false
   * defers non-text steers until the receiving prompt settles.
   */
  supportsNonTextPrompt?: boolean;
}

/** Steering prompts carry text only; other content waits for the next prompt. */
export function isTextOnlyPrompt(blocks: readonly ContentBlock[]): boolean {
  return blocks.length > 0 && blocks.every((block) => block.type === "text");
}
