import type { CheckpointRevertPayload } from "@/shared/contracts/thread";
import { bindNativeStorage } from "@/host/db/nativeStorage";
import { z } from "zod";
import type {
  RemoteCommandClaim,
  RemoteCommandReceiptIdentity,
  RemoteCommandClaimOptions,
} from "@/host/db/remoteCommandReceipts";

const claimSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("claimed") }),
  z.object({ state: z.literal("conflict") }),
  z.object({ state: z.literal("in_progress") }),
  z.object({ state: z.literal("failed") }),
  z.object({ state: z.literal("uncertain"), bound: z.boolean() }),
  z.object({ state: z.literal("completed"), response: z.unknown() }),
  z.object({
    state: z.literal("review"),
    token: z.string().regex(/^[0-9a-f]{64}$/),
    legacy: z.boolean(),
    response: z.unknown(),
  }),
]);

/** Capture the same owner for both halves of a command. A disconnect after
 * dispatch cannot redirect completion into another profile or local SQLite. */
export function remoteCommandReceipts(
  commandId: string,
  checkpointTarget?: CheckpointRevertPayload,
) {
  const owner = bindNativeStorage();
  const write = (op: string, response?: unknown) =>
    owner.write(op, {
      commandId,
      ...(op === "complete_remote_command" ? { response: response ?? null } : {}),
    });
  return {
    async claim(
      identity: RemoteCommandReceiptIdentity,
      options: RemoteCommandClaimOptions,
    ): Promise<RemoteCommandClaim> {
      if (checkpointTarget) {
        const { operationKey, threadId, checkpointItemId } = checkpointTarget;
        const result = claimSchema.parse(
          await owner.request("claim_remote_checkpoint_revert", {
            commandId,
            ...identity,
            checkpointTarget: { operationKey, threadId, checkpointItemId },
          }),
        );
        if (result.state === "review") throw new Error("Invalid checkpoint receipt.");
        return result;
      }
      const params = {
        commandId,
        ...identity,
        reviewCompleted: Boolean(
          options.isCompletedResponseRetryable || options.isLegacyCompletedResponseReplayable,
        ),
      };
      const first = claimSchema.parse(await owner.request("claim_remote_command_v2", params));
      if (first.state !== "review") return first;
      // These predicates may consult the route's independent durable journal.
      // The native writer rechecks the frozen receipt before accepting either verdict.
      const retry = options.isCompletedResponseRetryable?.(first.response) === true;
      const replay =
        !retry &&
        first.legacy &&
        options.isLegacyCompletedResponseReplayable?.(first.response) === true;
      const checked = claimSchema.parse(
        await owner.request("claim_remote_command_v2", {
          ...params,
          reviewToken: first.token,
          isCompletedResponseRetryable: retry,
          isLegacyCompletedResponseReplayable: replay,
        }),
      );
      if (checked.state === "review")
        throw new Error("Remote command receipt changed during review.");
      return checked;
    },
    complete: (response: unknown) => write("complete_remote_command", response),
    fail: () => write("fail_remote_command"),
    uncertain: () => write("mark_remote_command_uncertain"),
    reset: () => write("reset_remote_command"),
  };
}
