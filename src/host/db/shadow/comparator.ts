/**
 * Shadow comparator: run the TypeScript oracle and the Rust shadow CLI on the
 * same snapshot directory, byte-compare the canonical projections, and prove
 * the snapshot itself was not mutated by either read.
 *
 * Mismatch classes are the binding taxonomy from
 * `.agents/docs/storage-plane-plan.md` (inventory list): snapshot metadata,
 * row-set keys, values, constraints, projection equality, process-level
 * refusal asymmetry, and snapshot mutation. File size, page layout, WAL bytes,
 * and physical row order are explicitly not mismatches.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { canonicalProjectionBytes } from "./canonicalFormat";
import { ShadowRefusal, type ShadowRefusalCode } from "./errors";
import { sha256Bytes } from "./manifest";
import { projectSnapshotWithOracle } from "./oracle";
import { projectSnapshotWithRustShadow } from "./rustShadow";

export type ShadowMismatchKind =
  | "snapshot-metadata"
  | "row-set-keys"
  | "values"
  | "constraints"
  | "projection-equality"
  | "process-level-refusal-asymmetry"
  | "snapshot-mutation";

export interface ShadowMismatch {
  readonly kind: ShadowMismatchKind;
  readonly detail: string;
}

export type ShadowSideResult =
  | {
      readonly kind: "projection";
      readonly bytes: Buffer;
      readonly sha256: string;
    }
  | {
      readonly kind: "refusal";
      readonly code: ShadowRefusalCode;
      readonly detail: string;
    };

export interface ShadowDirectoryEntry {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface ShadowDirectoryDigest {
  readonly entries: readonly ShadowDirectoryEntry[];
  readonly sidecars: readonly string[];
}

export interface ShadowComparison {
  readonly ok: boolean;
  readonly mismatches: readonly ShadowMismatch[];
  readonly oracle: ShadowSideResult;
  readonly rust: ShadowSideResult;
  readonly before: ShadowDirectoryDigest;
  readonly after: ShadowDirectoryDigest;
}

export interface ShadowComparatorOptions {
  /** Injection seam for corruption/mutation tests; defaults to the real oracle. */
  readonly oracle?: (snapshotDir: string) => ShadowSideResult;
  /** Injection seam for refusal-parity tests; defaults to the Rust CLI. */
  readonly rust?: (snapshotDir: string) => ShadowSideResult;
}

const SIDECAR_NAMES = ["state.sqlite-wal", "state.sqlite-shm", "state.sqlite-journal"];

function digestDirectory(root: string): ShadowDirectoryDigest {
  const entries: ShadowDirectoryEntry[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const bytes = readFileSync(absolute);
      entries.push({
        path: relative(root, absolute).split(sep).join("/"),
        sha256: sha256Bytes(bytes),
        size: bytes.length,
      });
    }
  };
  walk(root);
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const rootNames = new Set(readdirSync(root));
  const sidecars = SIDECAR_NAMES.filter((name) => rootNames.has(name));
  return { entries, sidecars };
}

function digestDifference(
  before: ShadowDirectoryDigest,
  after: ShadowDirectoryDigest,
): { added: string[]; removed: string[]; changed: string[] } {
  const beforeMap = new Map(before.entries.map((entry) => [entry.path, entry.sha256]));
  const afterMap = new Map(after.entries.map((entry) => [entry.path, entry.sha256]));
  const added = [...afterMap.keys()].filter((path) => !beforeMap.has(path));
  const removed = [...beforeMap.keys()].filter((path) => !afterMap.has(path));
  const changed = [...beforeMap.keys()].filter(
    (path) => afterMap.has(path) && afterMap.get(path) !== beforeMap.get(path),
  );
  return { added, removed, changed };
}

function oracleRunner(snapshotDir: string): ShadowSideResult {
  try {
    const projection = projectSnapshotWithOracle(snapshotDir);
    return projectionResult(canonicalProjectionBytes(projection));
  } catch (error) {
    if (error instanceof ShadowRefusal)
      return { kind: "refusal", code: error.code, detail: error.detail };
    throw error;
  }
}

function projectionResult(bytes: Buffer): ShadowSideResult {
  return { kind: "projection", bytes, sha256: sha256Bytes(bytes) };
}

function rustRunner(snapshotDir: string): ShadowSideResult {
  const result = projectSnapshotWithRustShadow(snapshotDir);
  return result.kind === "projection" ? projectionResult(result.bytes) : result;
}

interface DecodedRecord {
  readonly kind: string;
  readonly key: string;
  readonly fields: ReadonlyArray<readonly [string, string]>;
}

interface DecodedCanonical {
  readonly header: readonly string[];
  readonly records: readonly DecodedRecord[];
}

/** Decode canonical bytes for mismatch classification only. */
function decodeCanonical(bytes: Buffer): DecodedCanonical | undefined {
  const lines = bytes.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length < 6) return undefined;
  const header = lines.slice(0, 6);
  const records: DecodedRecord[] = [];
  for (const line of lines.slice(6)) {
    const tokens = line.split("\t");
    const kind = tokens[0]!;
    const fields: Array<readonly [string, string]> = [];
    for (const token of tokens.slice(1)) {
      const separator = token.indexOf("=");
      if (separator < 0) return undefined;
      fields.push([token.slice(0, separator), token.slice(separator + 1)]);
    }
    const field = (name: string): string =>
      fields.find(([fieldName]) => fieldName === name)?.[1] ?? "";
    const key =
      kind === "latest"
        ? field("execution_generation_id")
        : `${field("execution_generation_id")}\u0000${field("stream_generation_id")}`;
    records.push({ kind, key, fields });
  }
  return { header, records };
}

function classifyProjectionDifference(oracleBytes: Buffer, rustBytes: Buffer): ShadowMismatch[] {
  const mismatches: ShadowMismatch[] = [];
  const oracle = decodeCanonical(oracleBytes);
  const rust = decodeCanonical(rustBytes);
  if (!oracle || !rust)
    return [
      {
        kind: "projection-equality",
        detail: "canonical output is not decodable by the comparator",
      },
    ];

  const headerNames = [
    "magic",
    "shadowProjectionVersion",
    "schemaVersion",
    "ledger",
    "rows",
    "latest",
  ];
  for (let index = 0; index < 6; index += 1) {
    if (oracle.header[index] === rust.header[index]) continue;
    const name = headerNames[index]!;
    const kind: ShadowMismatchKind = index <= 2 ? "snapshot-metadata" : "row-set-keys";
    mismatches.push({
      kind,
      detail:
        `${name} differs: oracle ${JSON.stringify(oracle.header[index])} ` +
        `rust ${JSON.stringify(rust.header[index])}`,
    });
  }
  if (mismatches.length > 0) return mismatches;

  const oracleLedger = oracle.header[3];
  const rustLedger = rust.header[3];
  if (oracleLedger === "ledger\tABSENT") {
    if (oracleBytes.equals(rustBytes)) return [];
    return [
      {
        kind: "projection-equality",
        detail: "absent-ledger projections differ after identical headers",
      },
    ];
  }
  if (oracleLedger !== "ledger\tPRESENT" || rustLedger !== "ledger\tPRESENT")
    return [
      {
        kind: "row-set-keys",
        detail: `ledger presence differs: oracle ${oracleLedger} rust ${rustLedger}`,
      },
    ];

  const group = (decoded: DecodedCanonical, kind: string): Map<string, DecodedRecord> => {
    const map = new Map<string, DecodedRecord>();
    for (const record of decoded.records) {
      if (record.kind === kind) map.set(record.key, record);
    }
    return map;
  };
  for (const recordKind of ["row", "latest"] as const) {
    const oracleRecords = group(oracle, recordKind);
    const rustRecords = group(rust, recordKind);
    const missing = [...oracleRecords.keys()].filter((key) => !rustRecords.has(key));
    const extra = [...rustRecords.keys()].filter((key) => !oracleRecords.has(key));
    if (missing.length > 0 || extra.length > 0) {
      mismatches.push({
        kind: "row-set-keys",
        detail:
          `${recordKind} keys differ: missing on rust ${JSON.stringify(missing)}, ` +
          `extra on rust ${JSON.stringify(extra)}`,
      });
      continue;
    }
    for (const [key, oracleRecord] of oracleRecords) {
      const rustRecord = rustRecords.get(key)!;
      const oracleFields = new Map(oracleRecord.fields);
      const rustFields = new Map(rustRecord.fields);
      for (const [field, value] of oracleFields) {
        const rustValue = rustFields.get(field);
        if (rustValue === value) continue;
        mismatches.push({
          kind: "values",
          detail:
            `${recordKind} ${JSON.stringify(key)} ${field} differs: ` +
            `oracle ${JSON.stringify(value)} rust ${JSON.stringify(rustValue)}`,
        });
      }
    }
  }
  if (mismatches.length > 0) return mismatches;
  if (!oracleBytes.equals(rustBytes)) {
    let offset = 0;
    while (
      offset < Math.min(oracleBytes.length, rustBytes.length) &&
      oracleBytes[offset] === rustBytes[offset]
    )
      offset += 1;
    mismatches.push({
      kind: "projection-equality",
      detail:
        `canonical bytes differ at offset ${offset} ` +
        `(oracle ${oracleBytes.length} bytes, rust ${rustBytes.length} bytes) ` +
        "while decoded records agree",
    });
  }
  return mismatches;
}

function classifyResults(oracle: ShadowSideResult, rust: ShadowSideResult): ShadowMismatch[] {
  if (oracle.kind === "projection" && rust.kind === "projection")
    return classifyProjectionDifference(oracle.bytes, rust.bytes);
  if (oracle.kind === "refusal" && rust.kind === "refusal") {
    if (oracle.code === rust.code) return [];
    const kind: ShadowMismatchKind =
      oracle.code === "constraint-violation" || rust.code === "constraint-violation"
        ? "constraints"
        : "process-level-refusal-asymmetry";
    return [
      {
        kind,
        detail: `refusal codes differ: oracle ${oracle.code} rust ${rust.code}`,
      },
    ];
  }
  const refusal = oracle.kind === "refusal" ? oracle : rust;
  if (refusal.kind !== "refusal") return [];
  const refusingSide = oracle.kind === "refusal" ? "oracle" : "rust";
  return [
    {
      kind:
        refusal.code === "constraint-violation" ? "constraints" : "process-level-refusal-asymmetry",
      detail:
        `${refusingSide} refused with ${refusal.code} while the other side projected: ` +
        refusal.detail,
    },
  ];
}

/** Compare both readers against one snapshot directory. */
export function compareShadowSnapshot(
  snapshotDir: string,
  options: ShadowComparatorOptions = {},
): ShadowComparison {
  const directory = lstatSync(snapshotDir);
  if (!directory.isDirectory()) throw new Error(`${snapshotDir} is not a directory`);
  const before = digestDirectory(snapshotDir);
  const oracle = (options.oracle ?? oracleRunner)(snapshotDir);
  const rust = (options.rust ?? rustRunner)(snapshotDir);
  const after = digestDirectory(snapshotDir);

  const mismatches: ShadowMismatch[] = [];
  const difference = digestDifference(before, after);
  const appearedSidecars = after.sidecars.filter((name) => !before.sidecars.includes(name));
  if (
    difference.added.length > 0 ||
    difference.removed.length > 0 ||
    difference.changed.length > 0 ||
    appearedSidecars.length > 0
  )
    mismatches.push({
      kind: "snapshot-mutation",
      detail:
        `snapshot directory changed during the reads: ` +
        `added ${JSON.stringify(difference.added)}, ` +
        `removed ${JSON.stringify(difference.removed)}, ` +
        `changed ${JSON.stringify(difference.changed)}` +
        (appearedSidecars.length > 0
          ? `, appeared sidecars ${JSON.stringify(appearedSidecars)}`
          : ""),
    });
  mismatches.push(...classifyResults(oracle, rust));
  return { ok: mismatches.length === 0, mismatches, oracle, rust, before, after };
}
