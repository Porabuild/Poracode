import { z } from "zod";
import { execdRecoverySessionSchema } from "@/shared/execdControl";
import { terminalSnapshotSchema, type TerminalSnapshot } from "@/shared/contracts/thread";
import type { AsyncDatabaseWrites } from "./asyncWrites";
import { MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS } from "./terminalScrollbackStore";

const maxBytes = MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS * 2;
const utf16le = z
  .string()
  .max(4 * Math.ceil(maxBytes / 3))
  .pipe(z.base64())
  .transform((encoded) => {
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > maxBytes || bytes.length % 2)
      throw new Error("Invalid persisted terminal bytes.");
    return bytes.toString("utf16le");
  });
const recovery = z.strictObject({
  session: z.record(z.string(), z.unknown()),
  utf16le,
  ledger: z
    .strictObject({
      highWaterByte: z.int().nonnegative(),
      streamGenerationId: z.string().min(1),
      rootId: z.string().min(1),
    })
    .optional(),
});

/** One Rust transaction pairs the history with its byte offset. UTF-16LE
 * preserves split surrogates at the left edge of a retained window. */
export async function readTerminalRecovery(
  writer: AsyncDatabaseWrites,
  threadId: string,
  executionGenerationId: string,
) {
  const result = await writer.executeOp("read_terminal_recovery", {
    threadId,
    executionGenerationId,
  });
  if (result === null) return undefined;
  const { session, utf16le: scrollback, ledger } = recovery.parse(result);
  if (session.threadId !== threadId) throw new Error("Invalid terminal recovery snapshot.");
  const parsed = execdRecoverySessionSchema.safeParse({ ...session, scrollback });
  if (!parsed.success) throw new Error("Invalid terminal recovery session.");
  return { session: parsed.data, ...(ledger ? { ledger } : {}) };
}

const baseline = z.strictObject({
  threadId: z.string(),
  utf16le,
  fromCursor: z.int().nonnegative(),
  toCursor: z.int().nonnegative(),
  columnChanges: terminalSnapshotSchema.shape.columnChanges,
  generationBoundaries: terminalSnapshotSchema.shape.generationBoundaries,
});

/** The native operation owns cursor clipping, widths and retention. Verify the
 * frame before publishing it as a replace-only snapshot on the public wire. */
export function decodeTerminalBaseline(threadId: string, result: unknown): TerminalSnapshot | null {
  if (result === null) return null;
  const parsed = baseline.safeParse(result);
  if (!parsed.success) throw new Error("Invalid terminal baseline payload.");
  const {
    threadId: id,
    utf16le: data,
    fromCursor,
    toCursor,
    columnChanges,
    generationBoundaries,
  } = parsed.data;
  if (id !== threadId || toCursor - fromCursor !== data.length)
    throw new Error("Invalid terminal baseline identity or cursor range.");
  for (const markers of [columnChanges, generationBoundaries]) {
    let previous = fromCursor;
    for (const marker of markers ?? []) {
      if (marker.fromCursor < previous || marker.fromCursor > toCursor)
        throw new Error("Invalid terminal baseline marker.");
      previous = marker.fromCursor;
    }
  }
  return {
    generation: null,
    processState: "exited",
    terminalSize: null,
    fromCursor,
    toCursor,
    data,
    ...(columnChanges ? { columnChanges } : {}),
    ...(generationBoundaries ? { generationBoundaries } : {}),
  };
}
