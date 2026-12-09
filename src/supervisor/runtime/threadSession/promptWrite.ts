import { setTimeout as sleep } from "node:timers/promises";
import type { IPty } from "../../pty/managedPty";
import type { ProjectLocation } from "@/shared/contracts";

export async function writeSubmittedPrompt(
  pty: Pick<IPty, "write">,
  chunks: readonly string[],
  _projectLocation: ProjectLocation,
  isCurrent: () => boolean = () => true,
  submitFinal?: (write: () => void) => void,
): Promise<void> {
  const lastWrite = chunks.findLastIndex((chunk) => !/^@wait:\d+$/u.test(chunk));
  for (const [index, chunk] of chunks.entries()) {
    if (!isCurrent()) throw new Error("Thread was stopped before the prompt was delivered.");
    const waitMatch = chunk.match(/^@wait:(\d+)$/);
    if (waitMatch) {
      await sleep(Number(waitMatch[1]));
      continue;
    }
    if (index === lastWrite && submitFinal) submitFinal(() => pty.write(chunk));
    else pty.write(chunk);
    // A successful final write is the submission boundary. Stop cannot undo it.
    if (index === lastWrite) return;
    await sleep(8);
  }
}
