import type { AcpPromptSteering } from "../acp/promptSteering";
import { asRecord } from "../base/sessionImport";

/**
 * Droid 1.30.0 advertises `agentCapabilities._meta.factory.promptWhileRunning`
 * and folds a concurrent `session/prompt` carrying
 * `_meta.factory.delivery: "steer"` into the running turn without cancelling
 * in-flight tools or subagents.
 *
 * `repliesInNewAssistantItem` stays unset (default): Poracode closes open
 * assistant content before painting the steer user row, so the steered reply
 * paints below the steer message instead of streaming into the item above it.
 */
export const FACTORY_ACP_PROMPT_STEERING: AcpPromptSteering = {
  isSupported: (initialize) =>
    asRecord(asRecord(initialize.agentCapabilities?._meta)?.["factory"])?.["promptWhileRunning"] ===
    true,
  requestMeta: { factory: { delivery: "steer" } },
};
