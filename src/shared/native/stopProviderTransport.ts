import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";

const GRACEFUL_STOP_MS = 3_000;
const FORCE_STOP_MS = 3_000;

function alreadyExited(child: ProviderTransportProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function observeExit(child: ProviderTransportProcess): {
  readonly exited: Promise<void>;
  readonly dispose: () => void;
} {
  let resolve!: () => void;
  const exited = new Promise<void>((done) => {
    resolve = done;
  });
  const finish = (): void => {
    dispose();
    resolve();
  };
  const dispose = (): void => {
    child.off("exit", finish);
    child.off("close", finish);
  };
  child.on("exit", finish);
  child.on("close", finish);
  return { exited, dispose };
}

async function waitForExit(exited: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Stop the provider through its native owner and require confirmed termination. */
export async function stopProviderTransport(child: ProviderTransportProcess): Promise<void> {
  if (alreadyExited(child)) return;
  const observation = observeExit(child);
  try {
    child.kill("SIGTERM");
    if (await waitForExit(observation.exited, GRACEFUL_STOP_MS)) return;

    child.kill("SIGKILL");
    if (await waitForExit(observation.exited, FORCE_STOP_MS)) return;
    throw new Error("Native provider transport did not confirm exit after SIGKILL.");
  } finally {
    observation.dispose();
  }
}
