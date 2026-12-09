import { describe, expect, it } from "vitest";
import {
  canonicalProjectionBytes,
  encodeBlob,
  encodeInteger,
  encodeText,
  sortLatestRows,
  sortLedgerRows,
  SHADOW_PROJECTION_VERSION,
  type ShadowProjection,
} from "./canonicalFormat";

function escaped(bytes: Uint8Array): string {
  // Canonical escape output is valid UTF-8 by construction: raw scalar
  // sequences are preserved and every invalid byte becomes ASCII `\xNN`.
  return encodeText(bytes).toString("utf8");
}

describe("canonical shadow projection format v1", () => {
  it("pins the README text-encoding examples byte-for-byte", () => {
    expect(escaped(Buffer.from("plain", "utf8"))).toBe('"plain"');
    expect(escaped(Buffer.from('quote"slash\\', "utf8"))).toBe('"quote\\"slash\\\\"');
    expect(escaped(Buffer.from([0x74, 0x61, 0x62, 0x09, 0x0a, 0x00, 0x7f]))).toBe(
      '"tab\\x09\\x0A\\x00\\x7F"',
    );
    expect(escaped(Buffer.from("日本語", "utf8"))).toBe('"日本語"');
    expect(escaped(Buffer.from("😀", "utf8"))).toBe('"😀"');
    // UTF-8-encoded lone high surrogate (CESU-8 style) is escaped per byte.
    expect(escaped(Buffer.from([0xed, 0xa0, 0x80]))).toBe('"\\xED\\xA0\\x80"');
    // Truncated and overlong sequences are escaped byte-by-byte.
    expect(escaped(Buffer.from([0xe3, 0x81]))).toBe('"\\xE3\\x81"');
    expect(escaped(Buffer.from([0xc0, 0xaf]))).toBe('"\\xC0\\xAF"');
    // A literal backslash-x sequence survives because backslash is escaped.
    expect(escaped(Buffer.from("\\x41", "utf8"))).toBe('"\\\\x41"');
    // Above U+10FFFF and a lone continuation byte are invalid.
    expect(escaped(Buffer.from([0xf4, 0x90, 0x80, 0x80]))).toBe('"\\xF4\\x90\\x80\\x80"');
    expect(escaped(Buffer.from([0x80]))).toBe('"\\x80"');
    // A valid 4-byte scalar is preserved unchanged.
    expect(escaped(Buffer.from([0xf0, 0x9f, 0x98, 0x80]))).toBe('"😀"');
  });

  it("pins integer and blob payload spelling", () => {
    expect(encodeInteger(0n)).toBe("INT:0");
    expect(encodeInteger(-1n)).toBe("INT:-1");
    expect(encodeInteger(9_007_199_254_740_991n)).toBe("INT:9007199254740991");
    expect(encodeBlob(Buffer.alloc(0))).toBe("BLOB:");
    expect(encodeBlob(Buffer.from([0x00, 0xff, 0xab]))).toBe("BLOB:00ffab");
  });

  it("pins the exact absent-ledger bytes", () => {
    const projection: ShadowProjection = { schemaVersion: 82, ledger: { kind: "absent" } };
    expect(canonicalProjectionBytes(projection).toString("utf8")).toBe(
      "hostdb-shadow/v1\n" +
        "shadowProjectionVersion\t1\n" +
        "schemaVersion\t82\n" +
        "ledger\tABSENT\n" +
        "rows\t0\n" +
        "latest\t0\n",
    );
  });

  it("pins the exact present-ledger bytes from the README example", () => {
    const projection: ShadowProjection = {
      schemaVersion: 83,
      ledger: {
        kind: "present",
        rows: [
          {
            executionGenerationId: Buffer.from("exec-1"),
            streamGenerationId: Buffer.from("gen-a"),
            scopeKey: Buffer.from([0x73, 0x63, 0x6f, 0x70, 0x65, 0x2d, 0xed, 0xa0, 0x80]),
            rootId: Buffer.from("root-1"),
            committedHighWaterByte: 42n,
            commitSeq: 3n,
            committedAt: Buffer.from("2026-12-09T00:00:00.000Z"),
          },
        ],
        latest: [
          {
            executionGenerationId: Buffer.from("exec-1"),
            streamGenerationId: Buffer.from("gen-a"),
            committedHighWaterByte: 42n,
          },
        ],
      },
    };
    expect(canonicalProjectionBytes(projection).toString("utf8")).toBe(
      "hostdb-shadow/v1\n" +
        "shadowProjectionVersion\t1\n" +
        "schemaVersion\t83\n" +
        "ledger\tPRESENT\n" +
        "rows\t1\n" +
        "latest\t1\n" +
        'row\texecution_generation_id=TEXT:"exec-1"\tstream_generation_id=TEXT:"gen-a"\t' +
        'scope_key=TEXT:"scope-\\xED\\xA0\\x80"\troot_id=TEXT:"root-1"\t' +
        "committed_high_water_byte=INT:42\tcommit_seq=INT:3\t" +
        'committed_at=TEXT:"2026-12-09T00:00:00.000Z"\n' +
        'latest\texecution_generation_id=TEXT:"exec-1"\tstream_generation_id=TEXT:"gen-a"\t' +
        "committed_high_water_byte=INT:42\n",
    );
    expect(SHADOW_PROJECTION_VERSION).toBe(1);
  });

  it("sorts by raw bytes field-by-field with a second-field tie-break", () => {
    const row = (execution: string, stream: string) => ({
      executionGenerationId: Buffer.from(execution),
      streamGenerationId: Buffer.from(stream),
      scopeKey: Buffer.alloc(0),
      rootId: Buffer.alloc(0),
      committedHighWaterByte: 0n,
      commitSeq: 1n,
      committedAt: Buffer.alloc(0),
    });
    // Concatenated lexicographic order would put "ab" + "a" before "a" + "z",
    // which the field-by-field contract must not do.
    const sorted = sortLedgerRows([row("ab", "a"), row("a", "z"), row("a", "a")]);
    expect(
      sorted.map((entry) => [
        entry.executionGenerationId.toString(),
        entry.streamGenerationId.toString(),
      ]),
    ).toEqual([
      ["a", "a"],
      ["a", "z"],
      ["ab", "a"],
    ]);
    expect(
      sortLatestRows([
        {
          executionGenerationId: Buffer.from("b"),
          streamGenerationId: Buffer.alloc(0),
          committedHighWaterByte: 0n,
        },
        {
          executionGenerationId: Buffer.from("a"),
          streamGenerationId: Buffer.alloc(0),
          committedHighWaterByte: 0n,
        },
      ]).map((entry) => entry.executionGenerationId.toString()),
    ).toEqual(["a", "b"]);
  });
});
