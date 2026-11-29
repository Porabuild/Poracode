import type { RuntimeEvent } from "@/shared/contracts";
import { museStandardBaseModelId } from "./contributorMode";

/**
 * Provider-local Standard fallback for a Contributor attempt the host rejects.
 *
 * Muse fixes contributor mode per process, and a model that lacks it fails the
 * whole turn with a `modelError` that arrives after the ACK, as its own
 * terminal. The GUI runtime can retry that request once in Standard — but only
 * for the exact verdict, and only while the attempt provably did nothing.
 */

/**
 * Meta's model-access sentence, as observed on Muse 1.4.25:
 *
 *   model `muse-ember-1.0` does not exist or you lack access [request_id=<uuid>]
 *
 * Backticks and the request-id suffix are optional so older spellings keep
 * matching, and the id must be the selected base or its own `-contributor`
 * alias — never a different model named inside some other failure.
 */
export function isMuseContributorRejectionMessage(message: string, selectedModel: string): boolean {
  const base = museStandardBaseModelId(selectedModel);
  const names = [...new Set([base, `${base}-contributor`, selectedModel])]
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return new RegExp(
    "^model [`\"']?(?:" +
      names +
      ")[`\"']? does not exist or you lack access(?:\\s*\\[request_id=[^\\]]*\\])?\\.?$",
    "i",
  ).test(message.trim());
}

/** The provider verdict that may be retried in Standard. */
export interface MuseContributorRejection {
  readonly kind: string;
  readonly message: string;
  readonly retryable: boolean;
}

/** Whether this exact verdict is the retryable model-access rejection. */
export function isMuseContributorRejection(
  rejection: MuseContributorRejection | undefined,
  selectedModel: string,
): boolean {
  if (!rejection) return false;
  if (rejection.kind !== "modelError") return false;
  if (rejection.retryable !== false) return false;
  return isMuseContributorRejectionMessage(rejection.message, selectedModel);
}

/** What the losing attempt is allowed to carry before the retry decision. */
export interface MuseContributorAttemptEvidence {
  /** Canonical runtime events this handle emitted for the attempt. */
  readonly events: readonly RuntimeEvent[];
  /** A steer or interrupt touched the attempt. */
  readonly touched: boolean;
  /**
   * The canonical user item id the caller submitted with. The mapper suppresses
   * `item.started` for a known optimistic row and emits only `item.completed`,
   * so this id — not a preceding start — is what makes that echo benign.
   */
  readonly userMessageItemId?: string | undefined;
}

/**
 * Events that only describe lifecycle: the submission was admitted, its
 * terminal landed, or the failure itself was reported. They prove no work.
 */
const MUSE_BENIGN_ATTEMPT_EVENTS: ReadonlySet<string> = new Set([
  "session.started",
  "turn.started",
  "context.updated",
  "error",
]);

/**
 * Whether the losing attempt is clean enough for exactly one Standard retry.
 *
 * Called from the typed pre-terminal hook, so the rejected terminal itself is
 * the caller's proof and is deliberately NOT in `events` — a terminal here
 * means some *other* turn already settled and the attempt is not clean.
 *
 * Strict on purpose. It tolerates the attempt's own prompt echo — exactly one
 * `user_message` item, started and (optionally) completed under the same id —
 * and benign lifecycle events. Anything else disarms: assistant/reasoning/tool
 * activity, deltas, steer or Stop, usage, requests, sessions exiting, or a
 * second user row.
 */
export function isMuseContributorRetryEligible(evidence: MuseContributorAttemptEvidence): boolean {
  if (evidence.touched) return false;
  const userRowIds = new Set<string>();
  if (evidence.userMessageItemId) userRowIds.add(evidence.userMessageItemId);
  for (const event of evidence.events) {
    if (MUSE_BENIGN_ATTEMPT_EVENTS.has(event.type)) continue;
    switch (event.type) {
      case "turn.completed":
        // The typed hook already is this attempt's terminal; any terminal in
        // the recorded events belongs to another turn.
        return false;
      case "item.started":
        if (event.itemType !== "user_message") return false;
        userRowIds.add(event.itemId);
        continue;
      case "item.completed":
      case "item.updated": {
        // Only the same single prompt row may be closed under its own id; an
        // unknown item means the provider started real work.
        if (!userRowIds.has(event.itemId)) return false;
        continue;
      }
      default:
        // content/item deltas, usage, requests, background tasks, exits…
        return false;
    }
  }
  return userRowIds.size <= 1;
}

/**
 * Provider-private shape of the rejection notice handed to the wrapper: the
 * session reports it after recording the failed terminal.
 */
export interface MuseContributorRejectionNotice {
  readonly turnId: string;
  readonly modelId: string;
  readonly rejection: MuseContributorRejection;
  readonly events: readonly RuntimeEvent[];
}
