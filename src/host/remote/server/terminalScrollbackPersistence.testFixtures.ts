import type { TerminalGenerationBoundary } from "@/shared/contracts/thread";
import type { TerminalColumnChange } from "@/shared/terminalColumnHistory";
import type { StreamCommitRef } from "@/host/db/terminalScrollbackStore";
import {
  TerminalScrollbackPersistence,
  type TerminalScrollbackAsyncWriter,
  type TerminalScrollbackPersistenceOptions,
} from "./terminalScrollbackPersistence";

interface TerminalFixture {
  append(
    threadId: string,
    data: string,
    outputLength: number,
    columnChanges?: TerminalColumnChange[],
    streamCommit?: StreamCommitRef,
  ): void;
  clear?(threadId: string): void;
  markBoundary?(threadId: string, boundary: TerminalGenerationBoundary): void;
}

/** Translate the native requests into calls to a spy or the SQLite reference.
 * Receipts still arrive asynchronously through the real persistence queue. */
export function fixtureTerminalWriter(store: TerminalFixture): TerminalScrollbackAsyncWriter {
  return {
    async executeOp<T>(op: string, params: Record<string, unknown>): Promise<T> {
      const thread = String(params.threadId);
      switch (op) {
        case "append_thread_terminal_output_v2": {
          const args: Parameters<TerminalFixture["append"]> = [
            thread,
            String(params.data),
            Number(params.outputLength),
          ];
          if ("columnChanges" in params || "streamCommit" in params)
            args.push(params.columnChanges as TerminalColumnChange[] | undefined);
          if ("streamCommit" in params) args.push(params.streamCommit as StreamCommitRef);
          store.append(...args);
          return true as T;
        }
        case "clear_thread_terminal_scrollback_v2":
          store.clear?.(thread);
          return true as T;
        case "mark_thread_terminal_generation":
          store.markBoundary?.(thread, params.boundary as TerminalGenerationBoundary);
          break;
        default:
          throw new Error("Unknown terminal fixture op " + op);
      }
      return null as T;
    },
  };
}

export function fixtureTerminalQueue(
  options: TerminalFixture & Omit<TerminalScrollbackPersistenceOptions, "writer">,
) {
  return new TerminalScrollbackPersistence({ ...options, writer: fixtureTerminalWriter(options) });
}
