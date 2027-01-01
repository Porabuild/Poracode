import { createInterface } from "node:readline/promises";
import { isRemoteTransportFailure, RemoteClientError } from "@/shared/remote/clientErrors";

async function askRetry(message: string) {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const reply = await prompt.question(`${message}\nPress Enter to retry or q to quit. `);
    return reply.trim() === "";
  } finally {
    prompt.close();
  }
}

/** Keep noninteractive CLI callers fail-fast. Never retry a rejected grant automatically. */
export async function connectWithProgress<T>(
  connect: () => Promise<T>,
  retry = process.stdin.isTTY && process.stderr.isTTY ? askRetry : undefined,
  progress = (line: string) => process.stderr.write(line),
): Promise<T> {
  if (!retry) return connect();
  for (;;) {
    progress("Connecting to Poracode…\n");
    try {
      return await connect();
    } catch (error) {
      if (
        !(
          isRemoteTransportFailure(error) ||
          (error instanceof RemoteClientError && error.status >= 500)
        )
      )
        throw error;
      if (!(await retry(error instanceof Error ? error.message : "Could not reach Poracode.")))
        throw error;
    }
  }
}
