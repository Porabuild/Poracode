import { NativeCommandError, runNativeCommand } from "@/shared/native/runNativeCommand";
import { resolveCredStoreBinary } from "@/shared/hostOwnership/rustCredStore";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";

interface ActiveCommand {
  readonly controller: AbortController;
  readonly closed: Promise<void>;
}

const commands = new Set<ActiveCommand>();
let retiring = false;
const SECURITY_PATH = "/usr/bin/security";
const KEYCHAIN_TIMEOUT_MS = 120_000;
const CREDSTORE_MAX_OUTPUT_BYTES = 64 * 1024;

function trackedCommand<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (retiring) return Promise.reject(new Error("Keychain access is stopped."));

  const controller = new AbortController();
  const done = Promise.withResolvers<void>();
  const command: ActiveCommand = { controller, closed: done.promise };
  commands.add(command);
  void command.closed.catch(() => undefined);

  // Register custody before launch while preserving synchronous coalescing.
  // The async boundary also converts synchronous launch errors to rejections.
  const request = (async () => run(controller.signal))();
  void request.then(
    () => done.resolve(),
    (error: unknown) => {
      if (error instanceof NativeCommandError && error.code === "STOP_UNCONFIRMED") {
        done.reject(error);
      } else {
        done.resolve();
      }
    },
  );
  return request.finally(() => commands.delete(command));
}

/** Run non-secret macOS `security` queries through the native process owner. */
export function runMacKeychainCommand(
  args: string[],
  timeout: number,
): Promise<{ stdout: string; stderr: string }> {
  return trackedCommand((signal) =>
    runNativeCommand(SECURITY_PATH, args, {
      timeout,
      signal,
      requireStopConfirmation: true,
    }),
  );
}

/** Write using Security.framework so credential bytes never appear in argv. */
export function writeMacKeychainPasswordNative(
  service: string,
  account: string,
  password: string,
): Promise<void> {
  return trackedCommand(async (signal) => {
    const input = JSON.stringify({
      op: "write_generic_password",
      service,
      account,
      password,
    });
    const { stdout } = await runNativeCommand(resolveCredStoreBinary(), ["--op"], {
      timeout: KEYCHAIN_TIMEOUT_MS,
      maxBuffer: CREDSTORE_MAX_OUTPUT_BYTES,
      input: `${input}\n`,
      signal,
      requireStopConfirmation: true,
    });
    let response: unknown;
    try {
      response = JSON.parse(stdout);
    } catch {
      throw new Error("Keychain helper returned an invalid response.");
    }
    if (!response || typeof response !== "object" || (response as { ok?: unknown }).ok !== true) {
      throw new Error("Keychain write failed.");
    }
  });
}

/** Close password dialogs and join their native process owners before exit. */
export async function retireMacKeychainCommands(): Promise<void> {
  retiring = true;
  await joinRuntimeShutdown(
    [...commands].map((command) => async () => {
      command.controller.abort();
      await command.closed;
    }),
    "Keychain command shutdown was not confirmed.",
  );
}

/** Reset only after every native command has been joined. */
export function resetMacKeychainProcessStateForTests(): void {
  if (commands.size > 0) throw new Error("Keychain commands are still active.");
  retiring = false;
}
