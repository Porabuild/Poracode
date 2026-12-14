import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

/**
 * Capability descriptor for launching a native `poracode-hostd` provider
 * transport. Non-provider generic modes live here; provider-specific
 * descriptors are declared inside their own provider folders.
 */
export interface NativeTransportCapability {
  /** `poracode-hostd` CLI mode flag (e.g., `"--acp-transport"`). */
  readonly transportFlag: string;
  /** Input protocol between host and `hostd` (`"raw"` bytes, `"json-rpc"` frames, or `"none"`). */
  readonly inputMode: "raw" | "json-rpc" | "none";
  /** Output framing mode (`"messages"` classified envelopes by default, or `"terminal"`). */
  readonly outputMode?: "messages" | "terminal";
  /** Allows 64 MiB+ framed IPC payloads between host and `hostd`. */
  readonly largeFrames?: boolean;
  /** Enables budgeted JSON-RPC call queuing and channel cancellation. */
  readonly budgetedRpc?: boolean;
  /** Optional override for `hostd`'s `start.provider` mode string when not derived from `transportFlag`. */
  readonly mode?: string;
}

export const ACP_TRANSPORT: NativeTransportCapability = {
  transportFlag: "--acp-transport",
  inputMode: "json-rpc",
  largeFrames: true,
};

export const ACP_TERMINAL_TRANSPORT: NativeTransportCapability = {
  transportFlag: "--acp-terminal",
  inputMode: "none",
  outputMode: "terminal",
};

export const ONE_SHOT_TRANSPORT: NativeTransportCapability = {
  transportFlag: "--one-shot-transport",
  inputMode: "raw",
  outputMode: "terminal",
};

export function resolveTransportMode(capability: NativeTransportCapability): string {
  return (
    capability.mode ?? capability.transportFlag.replace(/^--/u, "").replace(/-transport$/u, "")
  );
}

export function providerTransportCommand(capability: NativeTransportCapability) {
  const command = tryResolveHostdBinary();
  if (!command)
    throw new Error("Missing native provider transport. Rebuild or reinstall Poracode.");
  return {
    command,
    args: [capability.transportFlag],
  };
}
