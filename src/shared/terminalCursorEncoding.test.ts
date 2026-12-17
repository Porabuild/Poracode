import { StringDecoder } from "node:string_decoder";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SupervisorIpcSender } from "@/shared/ipc/transport/supervisorIpcSender";
import { remoteWebSocketServerMessageSchema, TERMINAL_CURSOR_SYNC_VERSION } from "@/shared/remote";
import { decodeTerminalCursorFrameMessage } from "@/shared/remote/contract/terminalCursorMachine";
import vectors from "../../tests/fixtures/terminal-cursor/conformance.json";
import { TranscriptBuffer } from "./transcriptBuffer";

const textFromUnits = (units: readonly number[]) => String.fromCharCode(...units);
const unitsFromText = (text: string) =>
  Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));

function buildCursorTaggedTerminalOutput(
  terminalId: string,
  data: string,
  watchId: string,
  generation: string,
  toCursor: number,
) {
  return {
    type: "terminal-output" as const,
    id: terminalId,
    data,
    cursorSync: {
      version: TERMINAL_CURSOR_SYNC_VERSION,
      watchId,
      generation,
      fromCursor: Math.max(0, toCursor - data.length),
      toCursor,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("terminal cursor encoding fixtures", () => {
  it("identifies the fixture format", () => {
    expect(vectors.formatVersion).toBe(1);
  });

  it.each(vectors.decodeCases)("decodes and counts $id", (fixture) => {
    const decoder = new StringDecoder("utf8");
    const transcript = new TranscriptBuffer(200_000);
    let cursor = fixture.startCursor;

    const accept = (data: string, expected: { units: number[]; toCursor: number }) => {
      const fromCursor = cursor;
      cursor += data.length;
      transcript.append(data);
      expect(unitsFromText(data)).toEqual(expected.units);
      expect(cursor).toBe(expected.toCursor);
      const frame = buildCursorTaggedTerminalOutput("thread", data, "watch", "gen", cursor);
      expect(frame.cursorSync?.fromCursor).toBe(fromCursor);
      expect(remoteWebSocketServerMessageSchema.safeParse(frame).success).toBe(true);
    };

    for (const chunk of fixture.chunks) {
      expect(chunk.hex).toMatch(/^(?:[0-9a-f]{2})*$/u);
      accept(decoder.write(Buffer.from(chunk.hex, "hex")), chunk);
    }
    accept(decoder.end(), fixture.end);
    expect(unitsFromText(transcript.readTail(200_000))).toEqual([
      ...fixture.chunks.flatMap((chunk) => chunk.units),
      ...fixture.end.units,
    ]);
  });

  it.each(vectors.stringCases)("preserves $id in the buffer and cursor frames", (fixture) => {
    const transcript = new TranscriptBuffer(fixture.maxLength);
    let cursor = fixture.startCursor;
    for (const step of fixture.steps) {
      const data = textFromUnits(step.units).repeat(step.repeat ?? 1);
      const fromCursor = cursor;
      cursor += data.length;
      expect(cursor).toBe(step.toCursor);
      transcript.append(data);
      const frame = buildCursorTaggedTerminalOutput("thread", data, "watch", "gen", cursor);
      expect(frame.cursorSync?.fromCursor).toBe(fromCursor);
      expect(remoteWebSocketServerMessageSchema.safeParse(frame).success).toBe(true);
      expect(JSON.parse(JSON.stringify(frame))).toEqual(frame);
    }

    expect(unitsFromText(transcript.readTail(fixture.maxLength))).toEqual(fixture.tailUnits);
  });

  it.each(vectors.rangeCases)("tags range $id", (fixture) => {
    const frame = buildCursorTaggedTerminalOutput(
      "thread",
      textFromUnits(fixture.dataUnits),
      "watch",
      "gen",
      fixture.toCursor,
    );
    expect(frame.cursorSync?.fromCursor).toBe(fixture.fromCursor);
    expect(remoteWebSocketServerMessageSchema.safeParse(frame).success).toBe(fixture.valid);
    expect(decodeTerminalCursorFrameMessage(frame) !== null).toBe(fixture.machineAccepts);
  });

  it("coalesces SupervisorIpcSender batches by generation and columns without changing the cursor text", () => {
    vi.useFakeTimers();
    const ipcBatches: typeof vectors.batchCase.ipcBatches = [];
    const sender = new SupervisorIpcSender({
      send: (message, callback) => {
        if ("type" in message && message.type === "thread-output") {
          ipcBatches.push({
            generation: message.terminalInstanceId,
            columns: message.terminalColumns!,
            units: unitsFromText(message.data),
            toCursor: message.outputLength,
          });
        }
        callback(null);
        return true;
      },
      onError: (error) => {
        throw error;
      },
    });
    for (const event of vectors.batchCase.events) {
      sender.emit({
        type: "thread-output",
        threadId: "thread",
        data: textFromUnits(event.units),
        outputLength: event.toCursor,
        terminalInstanceId: event.generation,
        terminalColumns: event.columns,
      });
    }
    sender.reply({ replyTo: "flush", ok: true, data: null });
    expect(ipcBatches).toEqual(vectors.batchCase.ipcBatches);
  });
});
