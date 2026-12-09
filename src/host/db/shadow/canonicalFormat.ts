/**
 * Canonical shadow projection, `shadowProjectionVersion = 1`.
 *
 * This is the TypeScript half of the byte-level contract documented in
 * `native/hostdb-shadow/README.md`. The Rust reader and this oracle must emit
 * identical bytes for every accepted snapshot; every byte below is therefore
 * pinned by tests, not inferred from the production read path.
 *
 * Any change that can alter an output byte requires a new projection version.
 */

export const SHADOW_PROJECTION_VERSION = 1;
export const PROJECTION_MAGIC = "hostdb-shadow/v1";

/** SQLite's largest exactly-representable JavaScript integer (2^53 - 1). */
export const MAX_SAFE_SQLITE_INTEGER = 9_007_199_254_740_991n;

export interface ShadowLedgerRow {
  /** Exact stored TEXT bytes, never decoded through a lossy string round-trip. */
  readonly executionGenerationId: Buffer;
  readonly streamGenerationId: Buffer;
  readonly scopeKey: Buffer;
  readonly rootId: Buffer;
  readonly committedHighWaterByte: bigint;
  readonly commitSeq: bigint;
  readonly committedAt: Buffer;
}

export interface ShadowLatestRow {
  readonly executionGenerationId: Buffer;
  readonly streamGenerationId: Buffer;
  readonly committedHighWaterByte: bigint;
}

export type ShadowLedgerProjection =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      /** Every ledger row, sorted by the composite primary key. */
      readonly rows: readonly ShadowLedgerRow[];
      /** The greatest-rowid row per execution generation, sorted by execution id. */
      readonly latest: readonly ShadowLatestRow[];
    };

export interface ShadowProjection {
  readonly schemaVersion: number;
  readonly ledger: ShadowLedgerProjection;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const HEX_DIGITS_UPPER = "0123456789ABCDEF";

function hexEscape(byte: number): string {
  return `\\x${HEX_DIGITS_UPPER[(byte >> 4) & 0x0f]}${HEX_DIGITS_UPPER[byte & 0x0f]}`;
}

/**
 * Length of a strictly valid UTF-8 scalar sequence at `index`, or `undefined`.
 *
 * Rejects overlong encodings, UTF-8-encoded surrogate code points, truncated
 * sequences, and values above U+10FFFF. This mirrors `utf8_scalar_len` in
 * `native/hostdb-shadow/src/format.rs`.
 */
export function utf8ScalarLength(bytes: Uint8Array, index: number): number | undefined {
  if (index < 0 || index >= bytes.length) return undefined;
  const first = bytes[index]!;
  let length: number;
  let secondMin: number;
  let secondMax: number;
  switch (true) {
    case first >= 0xc2 && first <= 0xdf:
      [length, secondMin, secondMax] = [2, 0x80, 0xbf];
      break;
    case first === 0xe0:
      [length, secondMin, secondMax] = [3, 0xa0, 0xbf];
      break;
    case first >= 0xe1 && first <= 0xec:
      [length, secondMin, secondMax] = [3, 0x80, 0xbf];
      break;
    case first === 0xed:
      [length, secondMin, secondMax] = [3, 0x80, 0x9f];
      break;
    case first >= 0xee && first <= 0xef:
      [length, secondMin, secondMax] = [3, 0x80, 0xbf];
      break;
    case first === 0xf0:
      [length, secondMin, secondMax] = [4, 0x90, 0xbf];
      break;
    case first >= 0xf1 && first <= 0xf3:
      [length, secondMin, secondMax] = [4, 0x80, 0xbf];
      break;
    case first === 0xf4:
      [length, secondMin, secondMax] = [4, 0x80, 0x8f];
      break;
    default:
      return undefined;
  }
  if (index + length > bytes.length) return undefined;
  const second = bytes[index + 1]!;
  if (second < secondMin || second > secondMax) return undefined;
  for (let offset = 2; offset < length; offset += 1) {
    const continuation = bytes[index + offset]!;
    if (continuation < 0x80 || continuation > 0xbf) return undefined;
  }
  return length;
}

/**
 * Encode raw stored TEXT bytes as the quoted, escaped `TEXT` payload.
 *
 * Byte rules (README "Text encoding"): `"` and `\` are backslash-escaped,
 * other C0 bytes and 0x7F become uppercase `\xNN`, printable ASCII is
 * literal, valid UTF-8 scalar sequences are emitted unchanged, and every byte
 * of an invalid sequence is escaped individually.
 */
export function encodeText(bytes: Uint8Array): Buffer {
  const chunks: Buffer[] = [Buffer.from([QUOTE])];
  let literalStart = 0;
  let index = 0;
  const flushLiteral = (end: number): void => {
    if (end > literalStart) chunks.push(Buffer.from(bytes.subarray(literalStart, end)));
  };
  while (index < bytes.length) {
    const byte = bytes[index]!;
    if (byte < 0x80) {
      if (byte === QUOTE) {
        flushLiteral(index);
        chunks.push(Buffer.from('\\"', "latin1"));
        literalStart = index + 1;
      } else if (byte === BACKSLASH) {
        flushLiteral(index);
        chunks.push(Buffer.from("\\\\", "latin1"));
        literalStart = index + 1;
      } else if (byte <= 0x1f || byte === 0x7f) {
        flushLiteral(index);
        chunks.push(Buffer.from(hexEscape(byte), "latin1"));
        literalStart = index + 1;
      }
      index += 1;
      continue;
    }
    const length = utf8ScalarLength(bytes, index);
    if (length === undefined) {
      flushLiteral(index);
      chunks.push(Buffer.from(hexEscape(byte), "latin1"));
      literalStart = index + 1;
      index += 1;
    } else {
      index += length;
    }
  }
  flushLiteral(bytes.length);
  chunks.push(Buffer.from([QUOTE]));
  return Buffer.concat(chunks);
}

/** `INT:<decimal>` for an exact signed 64-bit SQLite integer. */
export function encodeInteger(value: bigint): string {
  return `INT:${value.toString()}`;
}

/** `BLOB:<lowercase hex>`; an empty blob is `BLOB:`. Unused by slice 1. */
export function encodeBlob(bytes: Uint8Array): string {
  return `BLOB:${lowerHex(bytes)}`;
}

export function lowerHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function pushField(parts: Buffer[], name: string, encodedValue: string): void {
  parts.push(Buffer.from(`\t${name}=`, "latin1"), Buffer.from(encodedValue, "latin1"));
}

function textFieldBuffer(bytes: Buffer): Buffer {
  // Escape output is ASCII, so latin1 yields exactly those ASCII bytes. Valid
  // UTF-8 scalar sequences inside `encodeText` are emitted as raw bytes and
  // survive this round-trip unchanged.
  return encodeText(bytes);
}

function pushTextField(parts: Buffer[], name: string, value: Buffer): void {
  parts.push(Buffer.from(`\t${name}=TEXT:`, "latin1"), textFieldBuffer(value));
}

/**
 * Render the complete canonical projection. The result is UTF-8, uses LF
 * only, and always ends with LF.
 */
export function canonicalProjectionBytes(projection: ShadowProjection): Buffer {
  const parts: Buffer[] = [];
  const pushLine = (...line: Array<string | Buffer>): void => {
    for (const part of line)
      parts.push(typeof part === "string" ? Buffer.from(part, "latin1") : part);
    parts.push(Buffer.from([0x0a]));
  };
  pushLine(PROJECTION_MAGIC);
  pushLine(`shadowProjectionVersion\t${SHADOW_PROJECTION_VERSION}`);
  pushLine(`schemaVersion\t${projection.schemaVersion}`);
  if (projection.ledger.kind === "absent") {
    pushLine("ledger\tABSENT");
    pushLine("rows\t0");
    pushLine("latest\t0");
    return Buffer.concat(parts);
  }
  const { rows, latest } = projection.ledger;
  pushLine("ledger\tPRESENT");
  pushLine(`rows\t${rows.length}`);
  pushLine(`latest\t${latest.length}`);
  for (const row of rows) {
    const line: Buffer[] = [Buffer.from("row", "latin1")];
    pushTextField(line, "execution_generation_id", row.executionGenerationId);
    pushTextField(line, "stream_generation_id", row.streamGenerationId);
    pushTextField(line, "scope_key", row.scopeKey);
    pushTextField(line, "root_id", row.rootId);
    pushField(line, "committed_high_water_byte", encodeInteger(row.committedHighWaterByte));
    pushField(line, "commit_seq", encodeInteger(row.commitSeq));
    pushTextField(line, "committed_at", row.committedAt);
    pushLine(...line);
  }
  for (const row of latest) {
    const line: Buffer[] = [Buffer.from("latest", "latin1")];
    pushTextField(line, "execution_generation_id", row.executionGenerationId);
    pushTextField(line, "stream_generation_id", row.streamGenerationId);
    pushField(line, "committed_high_water_byte", encodeInteger(row.committedHighWaterByte));
    pushLine(...line);
  }
  return Buffer.concat(parts);
}

/** Raw-byte lexicographic comparison, matching Rust `Vec<u8>` ordering. */
export function compareRawBytes(left: Uint8Array, right: Uint8Array): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

/** Sort rows by the composite primary key: field-by-field, second field on tie. */
export function sortLedgerRows(rows: readonly ShadowLedgerRow[]): ShadowLedgerRow[] {
  return [...rows].sort(
    (left, right) =>
      compareRawBytes(left.executionGenerationId, right.executionGenerationId) ||
      compareRawBytes(left.streamGenerationId, right.streamGenerationId),
  );
}

export function sortLatestRows(rows: readonly ShadowLatestRow[]): ShadowLatestRow[] {
  return [...rows].sort((left, right) =>
    compareRawBytes(left.executionGenerationId, right.executionGenerationId),
  );
}
