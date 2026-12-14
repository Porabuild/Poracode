import type {
  NativeTransportCapability,
  ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";

export const MUSE_TRANSPORT: NativeTransportCapability = {
  transportFlag: "--muse-transport",
  inputMode: "json-rpc",
};

export interface MuseMspTransportListener {
  onMessage(message: MuseMspClassifiedMessage): void;
  onClose(): void;
  onError(error: Error): void;
}

export interface MuseMspClassifiedMessage {
  readonly classification: string;
  readonly raw: unknown;
}

export type MuseMspTransportCommand =
  | {
      readonly msp: "request";
      readonly requestId: string;
      readonly method: string;
      readonly params?: Record<string, unknown>;
      readonly timeoutMs?: number;
    }
  | {
      readonly msp: "notification";
      readonly method: string;
      readonly params?: Record<string, unknown>;
    }
  | { readonly msp: "cancel"; readonly requestId: string }
  | {
      readonly msp: "respond";
      readonly id: number | string;
      readonly result: Record<string, unknown>;
    }
  | {
      readonly msp: "respond";
      readonly id: number | string;
      readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
    };

/** Minimal transport surface the MSP client speaks (seam for tests). */
export interface MuseMspTransport {
  write(message: MuseMspTransportCommand): void;
  setListener(listener: MuseMspTransportListener): void;
  dispose(): void;
}

/** Reads native-classified MSP frames while retaining the stdio write and
 * process lifecycle surface expected by the session client. Stderr remains
 * diagnostics and never enters the protocol.
 */
export class MuseMspStdioTransport implements MuseMspTransport {
  private readonly outputChunks: string[] = [];
  private outputLength = 0;
  private listener: MuseMspTransportListener | undefined;
  private disposed = false;
  private errorReported = false;

  constructor(private readonly child: ProviderTransportProcess) {
    child.stderr?.setEncoding("utf8");

    child.messages.on("data", (message: unknown) => this.handleMessage(message));
    child.stderr?.on("data", (chunk) => this.recordOutput(String(chunk)));
    child.once("error", (error) => this.reportError(error));
    child.requestMessages.on("error", (error) => this.reportError(error));
    child.once("close", () => {
      if (!this.disposed) {
        this.listener?.onClose();
      }
    });
  }

  setListener(listener: MuseMspTransportListener): void {
    this.listener = listener;
  }

  write(message: MuseMspTransportCommand): void {
    if (this.disposed) {
      throw new Error("Muse MSP stdio transport is disposed.");
    }
    if (!this.child.requestMessages.writable) {
      throw new Error("Muse MSP server stdin is not writable.");
    }
    this.child.requestMessages.write(message, (error) => {
      if (error) this.reportError(error);
    });
  }

  dispose(): void {
    this.disposed = true;
    try {
      this.child.requestMessages.end();
    } catch {
      // Ignore teardown races.
    }
  }

  getOutputChunks(): string[] {
    return [...this.outputChunks];
  }

  formatOutput(): string {
    const text = this.outputChunks.join("").trim();
    return text ? ` Output: ${text}` : "";
  }

  private handleMessage(message: unknown): void {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.recordOutput("Invalid native MSP frame classification.\n");
      return;
    }
    const envelope = message as Record<string, unknown>;
    if (typeof envelope["classification"] !== "string" || !("raw" in envelope)) {
      this.recordOutput("Invalid native MSP frame classification.\n");
      return;
    }
    this.listener?.onMessage({
      classification: envelope["classification"],
      raw: envelope["raw"],
    });
  }

  private recordOutput(text: string): void {
    const maxChars = 16 * 1024;
    const bounded = text.length > maxChars ? text.slice(-maxChars) : text;
    this.outputChunks.push(bounded);
    this.outputLength += bounded.length;
    while (this.outputLength > maxChars) {
      const excess = this.outputLength - maxChars;
      const first = this.outputChunks[0];
      if (first === undefined) {
        this.outputLength = 0;
        break;
      }
      if (first.length <= excess) {
        this.outputChunks.shift();
        this.outputLength -= first.length;
      } else {
        this.outputChunks[0] = first.slice(excess);
        this.outputLength -= excess;
      }
    }
  }

  private reportError(error: Error): void {
    if (this.disposed || this.errorReported) return;
    this.errorReported = true;
    this.listener?.onError(error);
  }
}
