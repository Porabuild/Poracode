/**
 * S2 — terminal output copies and framing overhead.
 *
 * Legacy executor frames are JSON lines whose `data` field is base64. For
 * every frame the supervisor decodes UTF-8 JSON, scans it for duplicate keys,
 * decodes the base64 payload for the consumer, and (for comparisons/batching)
 * re-encodes and re-serializes. Phase 4 adds an opt-in binary frame
 * (`poracode-framing`) whose PTY payload is raw bytes, so decoding is a header
 * check and a view over the socket buffer.
 *
 * This benchmark compares both wire decoders over a burst of realistic 64 KiB
 * PTY chunks and asserts the binary frame is meaningfully faster. Delivery
 * then feeds each payload through the same `StringDecoder` the supervisor pty
 * uses: the binary path hands over its raw view with no base64 hop, while the
 * legacy path must parse JSON and decode base64 first.
 */
import { StringDecoder } from "node:string_decoder";
import { describe, expect, it } from "vitest";
import {
  EXECD_SERVICE_PROTOCOL_VERSION,
  decodeExecdBinaryFrame,
  encodeExecdBinaryPtyOutputFrame,
  parseExecdServiceReply,
  type ExecdServiceReply,
} from "@/shared/contracts/execd";
import { measure, perfReps, report, sized } from "./benchUtil";

const textEncoder = new TextEncoder();
const executionGenerationId = "33333333-3333-4333-8333-333333333333";

type OutputReply = Extract<ExecdServiceReply, { type: "output" }>;

function outputFrame(index: number, payloadBytes: number): { frame: OutputReply; raw: Buffer } {
  const raw = Buffer.alloc(payloadBytes);
  const line = `\x1b[32m[build]\x1b[0m compiled module chunk ${index} in ${index % 97}ms\n`;
  for (let offset = 0; offset < raw.length; offset += line.length) {
    raw.write(line.slice(0, Math.min(line.length, raw.length - offset)), offset);
  }
  const data = raw.toString("base64");
  const fromByte = index * payloadBytes;
  const frame = {
    v: EXECD_SERVICE_PROTOCOL_VERSION,
    rootId: "11111111-1111-4111-8111-111111111111",
    operationId: "22222222-2222-4222-8222-222222222222",
    operationSeq: 1,
    executionGenerationId,
    leaseId: "44444444-4444-4444-8444-444444444444",
    streamGenerationId: "55555555-5555-4555-8555-555555555555",
    type: "output",
    fromByte,
    toByte: fromByte + raw.length,
    data,
  } as OutputReply;
  return { frame, raw };
}

describe("S2 terminal output copies", () => {
  it("keeps execd output framing inside the per-frame budget", () => {
    const frameCount = sized(20, 80);
    const payloadBytes = 64 * 1024;
    const runs = perfReps();
    const frames = Array.from({ length: frameCount }, (_, index) =>
      outputFrame(index, payloadBytes),
    );
    const encoded = frames.map(({ frame }) => textEncoder.encode(JSON.stringify(frame)));
    const binary = frames.map(({ raw }, index) =>
      encodeExecdBinaryPtyOutputFrame(
        executionGenerationId,
        index * payloadBytes,
        (index + 1) * payloadBytes,
        raw,
      ),
    );
    let sink = 0;

    const wireEncode = measure(
      () => {
        for (const { frame } of frames) sink += textEncoder.encode(JSON.stringify(frame)).length;
      },
      runs,
      { collectBeforeEachRun: true },
    );
    const parse = measure(
      () => {
        for (const bytes of encoded) sink += parseExecdServiceReply(bytes).type.length;
      },
      runs,
      { collectBeforeEachRun: true },
    );
    const base64 = measure(
      () => {
        for (const { frame } of frames) {
          const decoded = Buffer.from(frame.data, "base64");
          sink += Buffer.from(decoded.toString("base64"), "base64").length;
        }
      },
      runs,
      { collectBeforeEachRun: true },
    );
    const combined = measure(
      () => {
        for (const { frame } of frames) {
          const bytes = textEncoder.encode(JSON.stringify(frame));
          const reply = parseExecdServiceReply(bytes);
          if (reply.type === "output") {
            const decoded = Buffer.from(reply.data, "base64");
            sink += Buffer.from(decoded.toString("base64"), "base64").length;
          }
        }
      },
      runs,
      { collectBeforeEachRun: true },
    );
    // Binary wire decode: length prefix, kind, then views into the socket
    // buffer. No UTF-8 decode, JSON parse, duplicate-key scan, or base64.
    const binaryDecode = measure(
      () => {
        for (const bytes of binary) {
          const frame = decodeExecdBinaryFrame(bytes);
          if (frame.kind === "pty-output") {
            sink += frame.data.byteLength;
            sink += frame.toByte - frame.fromByte;
          }
        }
      },
      runs,
      { collectBeforeEachRun: true },
    );
    // Delivery through the pty interface: binary payload views go straight to
    // the stream decoder, while legacy frames parse JSON and decode base64
    // before the same decoder sees them.
    const binaryDelivery = measure(
      () => {
        const decoder = new StringDecoder("utf8");
        for (const bytes of binary) {
          const frame = decodeExecdBinaryFrame(bytes);
          if (frame.kind === "pty-output") {
            sink += decoder.write(frame.data).length;
          }
        }
        sink += decoder.end().length;
      },
      runs,
      { collectBeforeEachRun: true },
    );
    const legacyDelivery = measure(
      () => {
        const decoder = new StringDecoder("utf8");
        for (const bytes of encoded) {
          const reply = parseExecdServiceReply(bytes);
          if (reply.type === "output") {
            sink += decoder.write(Buffer.from(reply.data, "base64")).length;
          }
        }
        sink += decoder.end().length;
      },
      runs,
      { collectBeforeEachRun: true },
    );

    const perFrame = (value: number) => (value * 1000) / frameCount;
    const speedup = parse.median / binaryDecode.median;
    const deliverySpeedup = legacyDelivery.median / binaryDelivery.median;
    report("s2-terminal-output-copies", {
      inputs: { frameCount, payloadBytes, runs },
      wireEncodeUsPerFrame: perFrame(wireEncode.median),
      parseUsPerFrame: perFrame(parse.median),
      binaryDecodeUsPerFrame: perFrame(binaryDecode.median),
      decodeSpeedup: speedup,
      base64RoundTripUsPerFrame: perFrame(base64.median),
      combinedUsPerFrame: perFrame(combined.median),
      legacyDeliveryUsPerFrame: perFrame(legacyDelivery.median),
      binaryDeliveryUsPerFrame: perFrame(binaryDelivery.median),
      deliverySpeedup,
      throughputMiBPerSecond: (payloadBytes * frameCount) / (combined.median * 1024),
      sink,
    });
    expect(parse.median).toBeLessThan(1200);
    expect(combined.median).toBeLessThan(1500);
    // The binary frame decoder must beat JSON+base64 parsing by a wide margin.
    expect(binaryDecode.median * 4).toBeLessThan(parse.median);
    expect(binaryDecode.median).toBeLessThan(combined.median);
    // Zero-base64 delivery must stay well ahead of the legacy JSON+base64
    // delivery path through the same decoder.
    expect(binaryDelivery.median * 2).toBeLessThan(legacyDelivery.median);
  });
});
