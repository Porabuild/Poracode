import { StringDecoder } from "node:string_decoder";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import { terminalScrollbackStore } from "@/host/db/terminalScrollbackStore";
import {
  buildCursorTaggedTerminalOutput,
  composeTerminalWatchReadyResult,
  sliceTerminalBaselineChunks,
} from "@/host/remote/server/terminalCursorSync";
import { TerminalScrollbackPersistence } from "@/host/remote/server/terminalScrollbackPersistence";
import { dbGetThreadTerminalScrollbackRecord } from "@/host/db";
import { SupervisorIpcSender } from "@/shared/ipc/transport/supervisorIpcSender";
import { remoteWebSocketServerMessageSchema } from "@/shared/remote";
import { decodeTerminalCursorFrameMessage } from "@/shared/remote/contract/terminalCursorMachine";
import vectors from "../../tests/fixtures/terminal-cursor/conformance.json";
import { TranscriptBuffer } from "./transcriptBuffer";

vi.mock("@/host/db", () => ({
  dbGetThread: vi.fn<() => null>(() => null),
  dbGetThreadTerminalScrollbackRecord: vi.fn<() => null>(() => null),
  dbAppendThreadTerminalOutput: vi.fn<() => void>(),
  dbMarkThreadTerminalGeneration: vi.fn<() => void>(),
  dbClearThreadTerminalScrollback: vi.fn<() => void>(),
}));

const textFromUnits = (units: readonly number[]) => String.fromCharCode(...units);
const unitsFromText = (text: string) =>
  Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));

function makeStore() {
  if (!sqliteAvailable) throw new Error("Terminal cursor fixtures require real SQLite");
  const sqlite = new Database(
    ":memory:",
    nativeBindingEnv ? { nativeBinding: nativeBindingEnv } : {},
  );
  sqlite.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY);
    INSERT INTO threads (id) VALUES ('thread');
    CREATE TABLE thread_terminal_scrollback (
      thread_id TEXT PRIMARY KEY, transcript TEXT NOT NULL, output_length INTEGER NOT NULL,
      chunked INTEGER NOT NULL, stored_chars INTEGER NOT NULL, next_seq INTEGER NOT NULL,
      column_changes TEXT, generation_boundaries TEXT
    );
    CREATE TABLE thread_terminal_scrollback_chunks (
      thread_id TEXT NOT NULL, seq INTEGER NOT NULL,
      chars INTEGER NOT NULL CHECK(chars > 0 AND chars <= 8192),
      data BLOB NOT NULL CHECK(length(data) = chars * 2),
      PRIMARY KEY(thread_id, seq)
    ) WITHOUT ROWID;
    CREATE TABLE thread_terminal_stream_ledger (
      execution_generation_id TEXT NOT NULL,
      stream_generation_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      root_id TEXT NOT NULL,
      committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
      commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
      committed_at TEXT NOT NULL,
      PRIMARY KEY (execution_generation_id, stream_generation_id)
    );
  `);
  return { sqlite, store: terminalScrollbackStore(sqlite) };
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

  it.each(vectors.stringCases)("preserves $id in the buffer and SQLite chunks", (fixture) => {
    const { sqlite, store } = makeStore();
    try {
      const transcript = new TranscriptBuffer(fixture.maxLength);
      let cursor = fixture.startCursor;
      let fullText = "";
      for (const step of fixture.steps) {
        const data = textFromUnits(step.units).repeat(step.repeat ?? 1);
        const fromCursor = cursor;
        cursor += data.length;
        expect(cursor).toBe(step.toCursor);
        transcript.append(data);
        fullText += data;
        if (data) store.append("thread", data, cursor);
        const frame = buildCursorTaggedTerminalOutput("thread", data, "watch", "gen", cursor);
        expect(frame.cursorSync?.fromCursor).toBe(fromCursor);
        expect(remoteWebSocketServerMessageSchema.safeParse(frame).success).toBe(true);
        expect(JSON.parse(JSON.stringify(frame))).toEqual(frame);
      }

      expect(unitsFromText(transcript.readTail(fixture.maxLength))).toEqual(fixture.tailUnits);
      const record = store.read("thread");
      expect(record).toEqual({ transcript: fullText, outputLength: cursor });
      vi.mocked(dbGetThreadTerminalScrollbackRecord).mockReturnValue(record);
      expect(composeTerminalWatchReadyResult(null, "thread")).toMatchObject({
        status: "ready",
        generation: null,
        fromCursor: fixture.startCursor,
        toCursor: cursor,
        data: fullText,
      });

      const rows = sqlite
        .prepare("SELECT chars, data FROM thread_terminal_scrollback_chunks ORDER BY seq")
        .all() as { chars: number; data: Buffer }[];
      expect(rows).toHaveLength(fixture.storageRows.length);
      let offset = 0;
      for (const [index, expected] of fixture.storageRows.entries()) {
        const row = rows[index]!;
        expect(row.chars).toBe(expected.chars);
        expect(row.data.length).toBe(expected.chars * 2);
        const expectedBytes = Buffer.alloc(expected.chars * 2);
        for (let unit = 0; unit < expected.chars; unit += 1) {
          expectedBytes.writeUInt16LE(fullText.charCodeAt(offset + unit), unit * 2);
        }
        expect(row.data).toEqual(expectedBytes);
        offset += expected.chars;
        const units = unitsFromText(row.data.toString("utf16le"));
        expect(units.slice(0, expected.headUnits.length)).toEqual(expected.headUnits);
        expect(units.slice(-expected.tailUnits.length)).toEqual(expected.tailUnits);
      }
    } finally {
      sqlite.close();
    }
  });

  it.each(vectors.baselineCases)("slices baseline $id", (fixture) => {
    const chunks = sliceTerminalBaselineChunks({
      data: textFromUnits(fixture.dataUnits),
      fromCursor: fixture.fromCursor,
      budgetBytes: fixture.budgetBytes,
      envelopeOverheadBytes: fixture.envelopeOverheadBytes,
    });
    expect(
      chunks.map(({ data, fromCursor, toCursor }) => ({
        fromCursor,
        toCursor,
        units: unitsFromText(data),
      })),
    ).toEqual(fixture.chunks);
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

  it("coalesces by generation and columns without changing the cursor text", () => {
    vi.useFakeTimers();
    const ipcBatches: typeof vectors.batchCase.ipcBatches = [];
    const persistedBatches: typeof vectors.batchCase.persistedBatches = [];
    const persistence = new TerminalScrollbackPersistence({
      append: (_threadId, data, outputLength) => {
        persistedBatches.push({ units: unitsFromText(data), toCursor: outputLength });
      },
    });
    const sender = new SupervisorIpcSender({
      send: (message, callback) => {
        if ("type" in message && message.type === "thread-output") {
          ipcBatches.push({
            generation: message.terminalInstanceId,
            columns: message.terminalColumns!,
            units: unitsFromText(message.data),
            toCursor: message.outputLength,
          });
          persistence.handle(message);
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
    persistence.flush();
    expect(ipcBatches).toEqual(vectors.batchCase.ipcBatches);
    expect(persistedBatches).toEqual(vectors.batchCase.persistedBatches);
  });

  it("charges a split pair using the UTF-8 bytes of the joined pending string", () => {
    const append = vi.fn<(threadId: string, data: string, outputLength: number) => void>();
    const persistence = new TerminalScrollbackPersistence({ append });
    for (const [index, unit] of [55357, 56832].entries()) {
      persistence.handle({
        type: "thread-output",
        threadId: "thread",
        data: textFromUnits([unit]),
        outputLength: index + 1,
        terminalInstanceId: "gen",
      });
      expect(persistence.getPendingBytes()).toBe(index === 0 ? 3 : 4);
    }
    persistence.flush();
    expect(append).toHaveBeenCalledWith("thread", "😀", 2);
    expect(persistence.getPendingBytes()).toBe(0);
  });
});
