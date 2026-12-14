import type { CodexRpcClassification } from "./acpProtocol";
import type { CodexStdioTransportListener } from "./stdioTransport";

export type ClassifiedCodexTestListener = Omit<CodexStdioTransportListener, "onMessage"> & {
  onMessage(payload: unknown): void;
};

/** Test-only stand-in for the classification attached by Rust's provider transport. */
export function classifiedCodexTestListener(
  listener: CodexStdioTransportListener,
): ClassifiedCodexTestListener {
  return {
    onMessage(payload) {
      const message =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined;
      const classification: CodexRpcClassification =
        typeof message?.method === "string"
          ? "id" in message
            ? "request"
            : "notification"
          : "response";
      listener.onMessage(payload, classification);
    },
    onClose: () => listener.onClose(),
    onError: (error) => listener.onError(error),
  };
}
