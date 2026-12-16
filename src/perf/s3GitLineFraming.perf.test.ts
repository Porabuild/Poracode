/**
 * S3 — git exec helper stdout line framing.
 *
 * The production clients now keep a chunk list and search only the newly
 * arrived chunk for newlines, joining a line exactly once when it is complete.
 * The legacy harness below is the previous `buffer += chunk` + full-buffer
 * `indexOf` implementation, kept only as the before measurement.
 *
 * Baseline (RESULTS.md): 2 MiB line = 3.90 ms, 20 MiB = 450 ms.
 * Candidate: 2 MiB ~1.8 ms, 20 MiB ~19.5 ms.
 */
import { describe, expect, it } from "vitest";
import { measure, perfReps, report, sized } from "./benchUtil";

const MAX_STDOUT_LINE_BYTES = 64 * 1024 * 1024;
const RESPONSE_PAYLOAD_COPIES = 2;
const JSON_ESCAPE_EXPANSION = 2;
const RESPONSE_LINE_ENVELOPE_BYTES = 64 * 1024;

function gitExecResponseLineCap(maxBuffer: number, requestLineBytes = 0): number {
  const escapedPayload =
    maxBuffer * RESPONSE_PAYLOAD_COPIES * JSON_ESCAPE_EXPANSION +
    requestLineBytes * JSON_ESCAPE_EXPANSION;
  return Math.max(MAX_STDOUT_LINE_BYTES, escapedPayload) + RESPONSE_LINE_ENVELOPE_BYTES;
}

type GitExecWorkerResponse = {
  id: number;
  ok: boolean;
  stdout: string;
  stderr: string;
};

interface PendingGitExec {
  resolve: (value: { stdout: string; stderr: string }) => void;
  reject: (error: Error) => void;
  maxBuffer: number;
  requestLineBytes: number;
}

class LegacyFramingHarness {
  child: { kill(): void } | null = { kill() {} };
  stdoutBuffer = "";
  readonly pending = new Map<number, PendingGitExec>();

  handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    const cap = this.stdoutLineCap();
    if (this.stdoutBuffer.length > cap && this.stdoutBuffer.indexOf("\n") === -1) {
      throw new Error(`Git execution helper stdout line exceeded ${cap} bytes; restarting helper.`);
    }
    for (;;) {
      const newlineIdx = this.stdoutBuffer.indexOf("\n");
      if (newlineIdx === -1) break;
      const rawLine = this.stdoutBuffer.slice(0, newlineIdx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      if (!rawLine) continue;
      let response: GitExecWorkerResponse;
      try {
        response = JSON.parse(rawLine) as GitExecWorkerResponse;
      } catch {
        continue;
      }
      const entry = this.pending.get(response.id);
      if (!entry) continue;
      this.pending.delete(response.id);
      entry.resolve({ stdout: response.stdout, stderr: response.stderr });
    }
  }

  private stdoutLineCap(): number {
    let cap = MAX_STDOUT_LINE_BYTES;
    for (const entry of this.pending.values()) {
      cap = Math.max(cap, gitExecResponseLineCap(entry.maxBuffer, entry.requestLineBytes));
    }
    return cap;
  }
}

/** Copy of the production chunk-list path, minus child/abort bookkeeping. */
class ChunkedFramingHarness {
  child: { kill(): void } | null = { kill() {} };
  readonly stdoutChunks: string[] = [];
  stdoutChunkChars = 0;
  readonly pending = new Map<number, PendingGitExec>();

  handleStdoutChunk(chunk: string): void {
    if (chunk.indexOf("\n") === -1) {
      const cap = this.stdoutLineCap();
      if (this.stdoutChunkChars + chunk.length > cap) {
        throw new Error(
          `Git execution helper stdout line exceeded ${cap} bytes; restarting helper.`,
        );
      }
      this.stdoutChunks.push(chunk);
      this.stdoutChunkChars += chunk.length;
      return;
    }
    let start = 0;
    for (;;) {
      const newlineIdx = chunk.indexOf("\n", start);
      if (newlineIdx === -1) break;
      const fragment = chunk.slice(start, newlineIdx);
      const rawLine = (
        this.stdoutChunks.length ? this.stdoutChunks.join("") + fragment : fragment
      ).trim();
      this.stdoutChunks.length = 0;
      this.stdoutChunkChars = 0;
      start = newlineIdx + 1;
      if (!rawLine) continue;
      this.handleResponseLine(rawLine);
    }
    const remainder = chunk.slice(start);
    if (remainder.length > 0) {
      this.stdoutChunks.push(remainder);
      this.stdoutChunkChars += remainder.length;
    }
  }

  private handleResponseLine(rawLine: string): void {
    let response: GitExecWorkerResponse;
    try {
      response = JSON.parse(rawLine) as GitExecWorkerResponse;
    } catch {
      return;
    }
    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.pending.delete(response.id);
    entry.resolve({ stdout: response.stdout, stderr: response.stderr });
  }

  private stdoutLineCap(): number {
    let cap = MAX_STDOUT_LINE_BYTES;
    for (const entry of this.pending.values()) {
      cap = Math.max(cap, gitExecResponseLineCap(entry.maxBuffer, entry.requestLineBytes));
    }
    return cap;
  }
}

function makeResponseLine(totalBytes: number): string {
  const diffLine = '+    const value = await execGit(projectLocation, ["show", ref]); // \\t\n';
  const target = Math.max(0, totalBytes - 64);
  const stdout = diffLine.repeat(Math.ceil(target / diffLine.length)).slice(0, target);
  return `${JSON.stringify({ id: 1, ok: true, stdout, stderr: "" })}\n`;
}

function chunked(line: string, chunkBytes: number): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < line.length; offset += chunkBytes) {
    chunks.push(line.slice(offset, offset + chunkBytes));
  }
  return chunks;
}

function frame(
  harness: LegacyFramingHarness | ChunkedFramingHarness,
  chunks: readonly string[],
): number {
  let delivered = 0;
  harness.pending.set(1, {
    resolve: (value) => {
      delivered = value.stdout.length;
    },
    reject: (error) => {
      throw error;
    },
    maxBuffer: 50 * 1024 * 1024,
    requestLineBytes: 256,
  });
  for (const chunk of chunks) harness.handleStdoutChunk(chunk);
  if (delivered === 0) throw new Error("response not delivered");
  return delivered;
}

describe("S3 git helper line framing", () => {
  it("frames a large line faster with a chunk list than with one growing buffer", () => {
    const lineSizes = sized(
      [2 * 1024 * 1024, 8 * 1024 * 1024],
      [2 * 1024 * 1024, 20 * 1024 * 1024],
    );
    const runs = perfReps();
    const output: Record<string, unknown> = {};

    for (const size of lineSizes) {
      const line = makeResponseLine(size);
      const chunks = chunked(line, 64 * 1024);
      const expected = (JSON.parse(line) as { stdout: string }).stdout.length;
      const legacy = measure(() => {
        expect(frame(new LegacyFramingHarness(), chunks)).toBe(expected);
      }, runs);
      const chunkList = measure(() => {
        expect(frame(new ChunkedFramingHarness(), chunks)).toBe(expected);
      }, runs);
      output[`${(size / (1024 * 1024)).toFixed(0)}MB`] = {
        inputs: {
          lineUtf16Units: line.length,
          chunkUnits: 64 * 1024,
          chunkCount: chunks.length,
          runs,
        },
        legacyMs: legacy,
        chunkListMs: chunkList,
      };
      // The chunk list is linear; the full-buffer scan is quadratic. The gap is
      // largest for the longest line, so require the strict win there.
      expect(chunkList.median).toBeLessThan(legacy.median);
    }

    report("s3-git-line-framing", { runs, sizes: output });
  });
});
