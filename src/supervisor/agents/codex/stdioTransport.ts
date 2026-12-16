import type { EventEmitter } from "node:events";
import {
  cancelCodexRpcChannel,
  writeCodexRpcCall,
  type NativeTransportCapability,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";
import { decodePowerShellClixml } from "../base/powershellClixml";
import type { CodexRpcClassification } from "./acpProtocol";

export const CODEX_TRANSPORT: NativeTransportCapability = {
  transportFlag: "--codex-transport",
  inputMode: "json-rpc",
  largeFrames: true,
  budgetedRpc: true,
};

const MAX_MESSAGES_BEFORE_LISTENER = 256;
const MAX_PENDING_CALLS = 1024;

interface PendingCall {
  readonly channelId: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason?: unknown) => void;
}

export interface CodexStdioTransportListener {
  onMessage(message: unknown, classification: CodexRpcClassification): void;
  onClose(): void;
  onError(error: Error): void;
}

/**
 * Rust validates and classifies each Codex JSON-RPC line. The framed provider
 * transport exposes those parsed envelopes as object-mode messages; stderr
 * remains diagnostics only.
 */
export class CodexStdioTransport {
  private readonly outputChunks: string[] = [];
  private readonly pendingMessages: Array<{
    raw: unknown;
    classification: CodexRpcClassification;
  }> = [];
  private listener: CodexStdioTransportListener | undefined;
  private disposed = false;
  private readonly pendingCalls = new Map<string, PendingCall>();

  constructor(
    private readonly child: ProviderTransportProcess & Pick<EventEmitter, "on" | "once">,
  ) {
    child.stderr.setEncoding("utf8");

    child.messages.on("data", (payload: unknown) => {
      if (!payload || typeof payload !== "object") {
        this.recordOutput("Invalid classified JSON-RPC message from native transport.\n");
        return;
      }
      const envelope = payload as { classification?: unknown; raw?: unknown };
      if (
        envelope.classification !== "response" &&
        envelope.classification !== "request" &&
        envelope.classification !== "notification"
      ) {
        this.recordOutput("Invalid classified JSON-RPC message from native transport.\n");
        return;
      }
      this.deliverMessage(envelope.raw, envelope.classification);
    });
    child.stderr?.on("data", (chunk) => this.recordOutput(String(chunk)));
    child.once("error", (error) => {
      if (!this.disposed) {
        this.rejectPending(error);
        this.listener?.onError(error);
      }
    });
    child.once("exit", () => {
      if (!this.disposed) {
        this.rejectPending(new Error(`Codex app-server exited.${this.formatOutput()}`));
        this.listener?.onClose();
      }
    });
    child.on("rpcResult", (callId: unknown, raw: unknown) => {
      if (typeof callId !== "string") return;
      const pending = this.pendingCalls.get(callId);
      if (!pending) return;
      this.pendingCalls.delete(callId);
      pending.resolve(raw);
    });
    child.on("rpcFailure", (callId: unknown, error: unknown) => {
      if (typeof callId !== "string") return;
      const pending = this.pendingCalls.get(callId);
      if (!pending) return;
      this.pendingCalls.delete(callId);
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    });
  }

  setListener(listener: CodexStdioTransportListener): void {
    this.listener = listener;
    for (const message of this.pendingMessages.splice(0)) {
      listener.onMessage(message.raw, message.classification);
    }
  }

  private deliverMessage(raw: unknown, classification: CodexRpcClassification): void {
    if (this.listener) {
      this.listener.onMessage(raw, classification);
      return;
    }
    if (this.pendingMessages.length < MAX_MESSAGES_BEFORE_LISTENER) {
      this.pendingMessages.push({ raw, classification });
    } else {
      this.recordOutput("Dropped early provider messages before the RPC listener attached.\n");
    }
  }

  write(message: Record<string, unknown>): void {
    if (this.disposed) {
      throw new Error("Codex app-server stdio transport is disposed.");
    }
    if (!this.child.requestMessages.writable) {
      throw new Error("Codex app-server stdin is not writable.");
    }
    this.child.requestMessages.write(message, (error) => {
      // EPIPE means the app-server exited while a write was still in flight.
      if (!error || (error as NodeJS.ErrnoException).code === "EPIPE" || this.disposed) return;
      this.listener?.onError(error);
    });
  }

  request(
    channelId: string,
    message: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.disposed)
      return Promise.reject(new Error("Codex app-server stdio transport is disposed."));
    const callId = message.id;
    if (typeof callId !== "string") {
      return Promise.reject(new Error("Codex JSON-RPC request id must be a string."));
    }
    if (this.pendingCalls.size >= MAX_PENDING_CALLS || this.pendingCalls.has(callId)) {
      return Promise.reject(new Error("Codex app-server pending request limit reached."));
    }
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pendingCalls.set(callId, { channelId, resolve, reject });
    });
    void writeCodexRpcCall(this.child, channelId, message, timeoutMs).catch((error: unknown) => {
      const pending = this.pendingCalls.get(callId);
      if (!pending) return;
      this.pendingCalls.delete(callId);
      pending.reject(error);
    });
    return promise;
  }

  cancelChannel(channelId: string, error: Error): void {
    for (const [callId, pending] of this.pendingCalls) {
      if (pending.channelId !== channelId) continue;
      this.pendingCalls.delete(callId);
      pending.reject(error);
    }
    if (!this.disposed) cancelCodexRpcChannel(this.child, channelId);
  }

  dispose(error = new Error("Codex app-server stdio transport is disposed.")): void {
    this.disposed = true;
    this.rejectPending(error);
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
    // On Windows the app-server may be launched through PowerShell, whose
    // errors arrive on stderr as CLIXML; decode them so callers surface the
    // real message (e.g. "The term '…codex.cmd' is not recognized").
    const text = decodePowerShellClixml(this.outputChunks.join("")).trim();
    return text ? ` Output: ${text}` : "";
  }

  private recordOutput(text: string): void {
    this.outputChunks.push(text);
    if (this.outputChunks.length > 12) {
      this.outputChunks.shift();
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pendingCalls.values()) pending.reject(error);
    this.pendingCalls.clear();
  }
}
