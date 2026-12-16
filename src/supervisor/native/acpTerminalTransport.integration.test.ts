import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import {
  startAcpTerminalTransport,
  type ProviderTransportProcess,
} from "@/shared/native/providerTransportClient";

const hostdAvailable = Boolean(tryResolveHostdBinary());

interface TerminalOutputFrame {
  readonly kind: "terminalOutput";
  readonly stream: "stdout" | "stderr";
  readonly data: string;
}

const expectedEnv = {
  PORACODE_TERMINAL_CASE: "exact-environment",
  PORACODE_TERMINAL_VALUE: "🌊-é",
};
const unicodePayload = Buffer.from("prefix-🙂-cafe\u0301-suffix");
const stdoutLargePayload = Buffer.alloc(160 * 1024, 0x78);
const lateStdout = Buffer.from("-after-leader-exit-🌴");
const stderrPayload = Buffer.from("terminal-stderr-🌋");
const lateStderr = Buffer.from("-late-stderr-🙂");

function terminalScript(markerPath: string, waitForLeaderExit: boolean): string {
  const descendantScript = [
    "const leaderPid = Number(process.argv[1]);",
    "const startedAt = Date.now();",
    "const poll = setInterval(() => {",
    "let leaderAlive = true; try { process.kill(leaderPid, 0); } catch { leaderAlive = false; }",
    "if (!leaderAlive) {",
    "clearInterval(poll);",
    "setTimeout(() => {",
    `process.stdout.write(Buffer.from(${JSON.stringify(lateStdout.toString("utf8"))}));`,
    `process.stderr.write(Buffer.from(${JSON.stringify(lateStderr.toString("utf8"))}));`,
    "}, 25);",
    "} else if (Date.now() - startedAt > 1500) {",
    "clearInterval(poll); process.stderr.write('leader did not exit'); process.exitCode = 2;",
    "}",
    "}, 5);",
  ].join("");
  return [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "const write = (stream, bytes) => new Promise((resolve, reject) => stream.write(bytes, (error) => error ? reject(error) : resolve()));",
    "(async () => {",
    "await write(process.stdout, Buffer.from(JSON.stringify(process.env) + '\\n'));",
    `const utf8 = Buffer.from(${JSON.stringify(unicodePayload.toString("utf8"))});`,
    "await write(process.stdout, utf8.subarray(0, 8));",
    "await write(process.stdout, utf8.subarray(8, 10));",
    "await write(process.stdout, utf8.subarray(10));",
    `await write(process.stdout, Buffer.alloc(${stdoutLargePayload.length}, 0x78));`,
    `await write(process.stderr, Buffer.from(${JSON.stringify(stderrPayload.toString("utf8"))}));`,
    ...(waitForLeaderExit
      ? [
          `spawn(process.execPath, ['-e', ${JSON.stringify(descendantScript)}, String(process.pid)], { stdio: ['ignore', 'inherit', 'inherit'] }).unref();`,
        ]
      : []),
    `fs.writeFileSync(${JSON.stringify(markerPath)}, 'leader-exited');`,
    "process.exit(0);",
    "})().catch((error) => { process.stderr.write(String(error)); process.exit(1); });",
  ].join("\n");
}

async function collectTerminalFrames(
  child: ProviderTransportProcess,
): Promise<TerminalOutputFrame[]> {
  const frames: TerminalOutputFrame[] = [];
  for await (const value of child.messages) {
    if (typeof value !== "object" || value === null) continue;
    const frame = value as Partial<TerminalOutputFrame>;
    if (
      frame.kind === "terminalOutput" &&
      (frame.stream === "stdout" || frame.stream === "stderr") &&
      typeof frame.data === "string"
    ) {
      frames.push(frame as TerminalOutputFrame);
    }
  }
  return frames;
}

function bytesFor(frames: readonly TerminalOutputFrame[], stream: "stdout" | "stderr"): Buffer[] {
  return frames
    .filter((frame) => frame.stream === stream)
    .map((frame) => Buffer.from(frame.data, "base64"));
}

function decodeChunks(chunks: readonly Buffer[]): string {
  const decoder = new StringDecoder("utf8");
  return chunks.map((chunk) => decoder.write(chunk)).join("") + decoder.end();
}

describe("ACP terminal transport end-to-end", () => {
  it.skipIf(!hostdAvailable)(
    "preserves the exact environment, UTF-8 bytes, output chunks, and descendant output after leader exit",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "poracode-acp-terminal-it-"));
      const leaderMarker = join(directory, "leader-exited");
      const expectDescendantOutput = process.platform !== "win32";
      let child: ProviderTransportProcess | undefined;
      try {
        const started = startAcpTerminalTransport({
          command: process.execPath,
          args: ["-e", terminalScript(leaderMarker, expectDescendantOutput)],
          cwd: directory,
          env: expectedEnv,
        });
        child = started.child;
        const framesPromise = collectTerminalFrames(child);
        const closed = once(child, "close");
        await started.ready;
        await closed;
        const frames = await framesPromise;
        const stdoutChunks = bytesFor(frames, "stdout");
        const stderrChunks = bytesFor(frames, "stderr");
        const stdoutBytes = Buffer.concat(stdoutChunks);
        const stderrBytes = Buffer.concat(stderrChunks);
        const firstLineEnd = stdoutBytes.indexOf(0x0a);
        expect(firstLineEnd).toBeGreaterThan(0);
        const observedEnv = JSON.parse(
          stdoutBytes.subarray(0, firstLineEnd).toString("utf8"),
        ) as Record<string, string>;
        // macOS CoreFoundation injects __CF_USER_TEXT_ENCODING into child processes.
        if (process.platform === "darwin") delete observedEnv.__CF_USER_TEXT_ENCODING;
        expect(observedEnv).toEqual(expectedEnv);
        expect(stdoutBytes.subarray(firstLineEnd + 1)).toEqual(
          Buffer.concat([
            unicodePayload,
            stdoutLargePayload,
            ...(expectDescendantOutput ? [lateStdout] : []),
          ]),
        );
        expect(stderrBytes).toEqual(
          Buffer.concat([stderrPayload, ...(expectDescendantOutput ? [lateStderr] : [])]),
        );
        const decodedPayload = decodeChunks(stdoutChunks);
        const decodedFirstLineEnd = decodedPayload.indexOf("\n");
        expect(decodedFirstLineEnd).toBeGreaterThan(0);
        expect(decodedPayload.slice(decodedFirstLineEnd + 1)).toBe(
          `${unicodePayload.toString("utf8")}${stdoutLargePayload.toString("utf8")}${expectDescendantOutput ? lateStdout.toString("utf8") : ""}`,
        );
        expect(decodeChunks(stderrChunks)).toBe(
          `${stderrPayload.toString("utf8")}${expectDescendantOutput ? lateStderr.toString("utf8") : ""}`,
        );
        expect(stdoutChunks.length).toBeGreaterThan(1);
        expect(stderrChunks.length).toBeGreaterThan(expectDescendantOutput ? 1 : 0);
        expect(await readFile(leaderMarker, "utf8")).toBe("leader-exited");
        expect(child.exitCode).toBe(0);
        expect(child.signalCode).toBeNull();
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          const closed = once(child, "close");
          child.kill("SIGKILL");
          await closed;
        }
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
