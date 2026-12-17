import type {
  ComputerUseLockedUseBeginInput,
  ComputerUseLockedUseBeginResult,
  ComputerUseLockedUseEndInput,
  ComputerUseLockedUseEndResult,
  ComputerUseLockedUseStatus,
} from "@/shared/contracts/computerUse";
import type {
  ComputerUseDriver,
  ComputerUseDriverStatus,
  ComputerUseFindElementsResult,
  ComputerUseInteractiveResult,
  ComputerUseListAppsInput,
  ComputerUseRefusal,
  ComputerUseWindow,
} from "../mcp/types";
import { HelperUnavailableError } from "./helper";
import { NativeActionLifetime } from "./nativeActionLifetime";

function refusal(
  window: ComputerUseWindow,
  code: ComputerUseRefusal["code"],
  reason: string,
): ComputerUseInteractiveResult {
  return {
    ok: false,
    mode: "interactive",
    window,
    refused: { code, reason, hint: "Restore the bundled native helper and restart the host." },
  };
}

/**
 * Host-side `locked_use_begin` stage for "no helper can serve this": the
 * helper's own stages (`unsupported_platform`, `unsigned_build`, ...) need a
 * running helper to report them.
 */
export const LOCKED_USE_HELPER_UNAVAILABLE_STAGE = "helper_unavailable";

const UNAVAILABLE_LOCKED_USE_STATUS: ComputerUseLockedUseStatus = {
  supported: false,
  signed: false,
  paused: false,
  active: false,
  screenLocked: false,
};

export interface CompositeComputerUseDriverOptions {
  primary: ComputerUseDriver | null;
  warn?: (message: string) => void;
}

type PrimaryResult<T> = { available: true; value: T } | { available: false };

export class CompositeComputerUseDriver implements ComputerUseDriver {
  private readonly actions = new NativeActionLifetime();
  private degradedReason: string | null = null;
  private warned = false;

  constructor(private readonly options: CompositeComputerUseDriverOptions) {}

  dispose(): void {
    this.actions.interrupt();
    this.options.primary?.dispose();
  }

  close(): Promise<void> {
    return this.actions.close([() => this.options.primary?.close()]);
  }

  describeStatus(): Promise<ComputerUseDriverStatus> {
    return this.actions.run(async (signal) => {
      const primary = await this.tryPrimary((driver) => driver.describeStatus(), signal);
      if (primary.available) return primary.value;
      signal.throwIfAborted();
      return {
        backend: "unavailable",
        helper: null,
        capabilities: {
          backgroundPointer: false,
          backgroundKeyboard: false,
          backgroundChords: false,
          accessibilityTree: false,
          elementActions: false,
          occludedCapture: false,
          foregroundInput: false,
          launchApp: false,
          stableWindowIds: false,
        },
        permissions: { accessibility: "unknown", screenRecording: "unknown" },
        notes: [this.degradedNote()],
      };
    });
  }

  listApps(input?: ComputerUseListAppsInput): ReturnType<ComputerUseDriver["listApps"]> {
    return this.passive((driver) => driver.listApps(input));
  }

  listWindows(): ReturnType<ComputerUseDriver["listWindows"]> {
    return this.passive((driver) => driver.listWindows());
  }

  getWindow(
    input: Parameters<ComputerUseDriver["getWindow"]>[0],
  ): ReturnType<ComputerUseDriver["getWindow"]> {
    return this.passive((driver) => driver.getWindow(input));
  }

  getWindowState(
    input: Parameters<ComputerUseDriver["getWindowState"]>[0],
  ): ReturnType<ComputerUseDriver["getWindowState"]> {
    return this.passive((driver) => driver.getWindowState(input));
  }

  activateWindow(
    input: Parameters<ComputerUseDriver["activateWindow"]>[0],
  ): ReturnType<ComputerUseDriver["activateWindow"]> {
    return this.passive((driver) => driver.activateWindow(input));
  }

  launchApp(
    input: Parameters<ComputerUseDriver["launchApp"]>[0],
  ): ReturnType<ComputerUseDriver["launchApp"]> {
    return this.passive((driver) => driver.launchApp(input));
  }

  click(input: Parameters<ComputerUseDriver["click"]>[0]): ReturnType<ComputerUseDriver["click"]> {
    return this.input(input.window, input.mode, (driver) => driver.click(input));
  }

  pressKey(
    input: Parameters<ComputerUseDriver["pressKey"]>[0],
  ): ReturnType<ComputerUseDriver["pressKey"]> {
    return this.input(input.window, input.mode, (driver) => driver.pressKey(input));
  }

  typeText(
    input: Parameters<ComputerUseDriver["typeText"]>[0],
  ): ReturnType<ComputerUseDriver["typeText"]> {
    return this.input(input.window, input.mode, (driver) => driver.typeText(input));
  }

  scroll(
    input: Parameters<ComputerUseDriver["scroll"]>[0],
  ): ReturnType<ComputerUseDriver["scroll"]> {
    return this.input(input.window, input.mode, (driver) => driver.scroll(input));
  }

  drag(input: Parameters<ComputerUseDriver["drag"]>[0]): ReturnType<ComputerUseDriver["drag"]> {
    return this.input(input.window, input.mode, (driver) => driver.drag(input));
  }

  findElements(
    input: Parameters<ComputerUseDriver["findElements"]>[0],
  ): Promise<ComputerUseFindElementsResult | ComputerUseInteractiveResult> {
    return this.elementCall(input.window, (driver) => driver.findElements(input));
  }

  invokeElement(
    input: Parameters<ComputerUseDriver["invokeElement"]>[0],
  ): ReturnType<ComputerUseDriver["invokeElement"]> {
    return this.elementCall(input.window, (driver) => driver.invokeElement(input));
  }

  setElementValue(
    input: Parameters<ComputerUseDriver["setElementValue"]>[0],
  ): ReturnType<ComputerUseDriver["setElementValue"]> {
    return this.elementCall(input.window, (driver) => driver.setElementValue(input));
  }

  /**
   * Locked Computer Use exists only in the native helper. Without it (missing
   * binary, failed handshake, or a helper that predates the action) the
   * session is `unavailable`.
   */
  lockedUseBegin(input: ComputerUseLockedUseBeginInput): Promise<ComputerUseLockedUseBeginResult> {
    return this.actions.run(async (signal) => {
      const primary = await this.tryPrimary(
        (driver) =>
          driver.lockedUseBegin
            ? driver.lockedUseBegin(input)
            : Promise.resolve<ComputerUseLockedUseBeginResult>({
                outcome: "unavailable",
                stage: LOCKED_USE_HELPER_UNAVAILABLE_STAGE,
              }),
        signal,
      );
      return primary.available
        ? primary.value
        : { outcome: "unavailable", stage: LOCKED_USE_HELPER_UNAVAILABLE_STAGE };
    });
  }

  lockedUseEnd(input: ComputerUseLockedUseEndInput): Promise<ComputerUseLockedUseEndResult> {
    return this.actions.run(async (signal) => {
      const primary = await this.tryPrimary(
        (driver) =>
          driver.lockedUseEnd
            ? driver.lockedUseEnd(input)
            : Promise.resolve<ComputerUseLockedUseEndResult>({ outcome: "inactive" }),
        signal,
      );
      return primary.available ? primary.value : { outcome: "inactive" };
    });
  }

  lockedUseStatus(): Promise<ComputerUseLockedUseStatus> {
    return this.actions.run(async (signal) => {
      const primary = await this.tryPrimary(
        (driver) =>
          driver.lockedUseStatus
            ? driver.lockedUseStatus()
            : Promise.resolve(UNAVAILABLE_LOCKED_USE_STATUS),
        signal,
      );
      return primary.available ? primary.value : UNAVAILABLE_LOCKED_USE_STATUS;
    });
  }

  private passive<T>(call: (driver: ComputerUseDriver) => Promise<T>): Promise<T> {
    return this.actions.run(async (signal) => {
      const primary = await this.tryPrimary(call, signal);
      if (primary.available) return primary.value;
      signal.throwIfAborted();
      throw new Error(this.degradedNote());
    });
  }

  private input(
    window: ComputerUseWindow,
    mode: "background" | "foreground" | undefined,
    call: (driver: ComputerUseDriver) => Promise<ComputerUseInteractiveResult>,
  ): Promise<ComputerUseInteractiveResult> {
    return this.actions.run(async (signal) => {
      const primary = await this.tryPrimary(call, signal);
      if (primary.available) return primary.value;
      signal.throwIfAborted();
      if ((mode ?? "background") !== "foreground") {
        return refusal(
          window,
          "background_unavailable",
          "Background input is unavailable because the bundled native helper could not start.",
        );
      }
      return refusal(window, "capability_unavailable", this.degradedNote());
    });
  }

  private elementCall<T>(
    window: ComputerUseWindow,
    call: (driver: ComputerUseDriver) => Promise<T>,
  ): Promise<T | ComputerUseInteractiveResult> {
    return this.actions.run(async (signal) => {
      const primary = await this.tryPrimary(call, signal);
      signal.throwIfAborted();
      return primary.available ? primary.value : this.elementUnavailable(window);
    });
  }

  private async tryPrimary<T>(
    call: (driver: ComputerUseDriver) => Promise<T>,
    signal: AbortSignal,
  ): Promise<PrimaryResult<T>> {
    signal.throwIfAborted();
    if (!this.degradedReason && this.options.primary) {
      try {
        return { available: true, value: await call(this.options.primary) };
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof HelperUnavailableError)) throw error;
        this.degrade(error);
      }
    } else if (!this.options.primary) {
      this.degrade(new Error("The bundled computer-use helper is missing."));
    }
    return { available: false };
  }

  private elementUnavailable(window: ComputerUseWindow): ComputerUseInteractiveResult {
    return refusal(
      window,
      "capability_unavailable",
      "Accessibility element actions require the bundled native helper.",
    );
  }

  private degrade(error: unknown): void {
    const firstFailure = this.degradedReason === null;
    this.degradedReason = error instanceof Error ? error.message : String(error);
    if (firstFailure) this.options.primary?.dispose();
    if (this.warned) return;
    this.warned = true;
    this.options.warn?.("Computer Use native helper unavailable. " + this.degradedReason);
  }

  private degradedNote(): string {
    return `Computer Use native helper unavailable${this.degradedReason ? `: ${this.degradedReason}` : "."}`;
  }
}
