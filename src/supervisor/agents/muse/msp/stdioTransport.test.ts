import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { MuseMspStdioTransport } from "./stdioTransport";

class FakeStream extends EventEmitter {
  setEncoding = vi.fn<(encoding: string) => void>();
}

class FakeStdin extends EventEmitter {
  writable = true;
  written: string[] = [];
  ended = false;

  write(text: string): void {
    this.written.push(text);
  }

  end(): void {
    this.ended = true;
  }
}

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    messages: FakeStream;
    stderr: FakeStream;
    stdin: FakeStdin;
    requestMessages: PassThrough;
  };
  child.messages = new FakeStream();
  child.stderr = new FakeStream();
  child.stdin = new FakeStdin();
  child.requestMessages = new PassThrough({ objectMode: true });
  return child;
}

describe("MuseMspStdioTransport", () => {
  it("forwards native-classified frames without reparsing raw messages", () => {
    const child = fakeChild();
    const transport = new MuseMspStdioTransport(child as never);
    const messages: unknown[] = [];
    transport.setListener({
      onMessage: (message) => messages.push(message),
      onClose: () => {},
      onError: () => {},
    });

    const raw = { jsonrpc: "2.0", id: 1, result: {} };
    child.messages.emit("data", { classification: "response", raw });
    expect(messages).toEqual([{ classification: "response", raw }]);
  });

  it("reports malformed native classifications and ignores invalid messages", () => {
    const child = fakeChild();
    const transport = new MuseMspStdioTransport(child as never);
    const messages: unknown[] = [];
    const errors: string[] = [];
    transport.setListener({
      onMessage: (message) => messages.push(message),
      onClose: () => {},
      onError: (error) => errors.push(error.message),
    });

    child.messages.emit("data", { jsonrpc: "2.0", method: "tick" });
    child.messages.emit("data", { classification: "notification" });
    expect(messages).toEqual([]);
    expect(errors).toEqual([]);
    expect(transport.formatOutput()).toContain("Invalid native MSP frame classification.");
  });

  it("records stderr diagnostics and reports close/error", () => {
    const child = fakeChild();
    const transport = new MuseMspStdioTransport(child as never);
    const events: string[] = [];
    transport.setListener({
      onMessage: () => {},
      onClose: () => events.push("close"),
      onError: (error) => events.push(error.message),
    });

    child.stderr.emit("data", "muse: warning\n");
    child.emit("error", new Error("boom"));
    child.emit("close");
    expect(events).toEqual(["boom", "close"]);
    expect(transport.formatOutput()).toContain("muse: warning");
  });

  it("delivers a final classified message before close", () => {
    const child = fakeChild();
    const transport = new MuseMspStdioTransport(child as never);
    const messages: unknown[] = [];
    const closes: string[] = [];
    transport.setListener({
      onMessage: (message) => messages.push(message),
      onClose: () => closes.push("close"),
      onError: () => {},
    });

    child.emit("exit");
    child.messages.emit("data", {
      classification: "notification",
      raw: { jsonrpc: "2.0", method: "turn/completed" },
    });
    expect(messages).toEqual([
      { classification: "notification", raw: { jsonrpc: "2.0", method: "turn/completed" } },
    ]);
    expect(closes).toEqual([]);
    child.emit("close");
    expect(closes).toEqual(["close"]);
  });

  it("reports asynchronous structured-write errors once", () => {
    const child = fakeChild();
    const transport = new MuseMspStdioTransport(child as never);
    const errors: string[] = [];
    transport.setListener({
      onMessage: () => {},
      onClose: () => {},
      onError: (error) => errors.push(error.message),
    });

    child.requestMessages.emit("error", new Error("EPIPE"));
    child.emit("error", new Error("duplicate"));
    expect(errors).toEqual(["EPIPE"]);
  });

  it("writes structured messages and enforces lifecycle", () => {
    const child = fakeChild();
    const transport = new MuseMspStdioTransport(child as never);
    transport.setListener({ onMessage: () => {}, onClose: () => {}, onError: () => {} });
    const received: unknown[] = [];
    child.requestMessages.on("data", (message) => received.push(message));

    transport.write({ msp: "notification", method: "initialized" });
    expect(received).toEqual([{ msp: "notification", method: "initialized" }]);

    child.requestMessages.end();
    expect(() => transport.write({ msp: "notification", method: "x" })).toThrow(/not writable/);

    transport.dispose();
    expect(() => transport.write({ msp: "notification", method: "x" })).toThrow(/disposed/);
  });
});
