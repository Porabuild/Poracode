/**
 * Phase-5 rehearsal writer-handoff journal, format 1.
 *
 * The journal is a compatibility boundary: a future Rust or TypeScript writer
 * reads it after a crash to decide whether it may open the database. It is
 * deliberately independent of the SQLite content so it can be written before
 * the old writer closes and after the target has validated a copy.
 *
 * Phase order:
 *
 *   prepared -> quiesced -> validated -> completed
 *        \          \            \
 *         +----------+------------+--> aborted
 *
 * `prepared` and `quiesced` mean the TypeScript source still owns (or may
 * reclaim) the database. `validated` means a target opened and validated a
 * copy but did not record completion: ownership is ambiguous and recovery
 * must refuse. `completed` means the target owns; the source must not open.
 * `aborted` returns ownership to the source.
 *
 * This journal records intent and evidence only. It never grants writer
 * custody; the live `HostDataFence` and owner lease remain authoritative.
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "@/shared/atomicFile";

export const WRITER_HANDOFF_JOURNAL_VERSION = 1 as const;
export const WRITER_HANDOFF_JOURNAL_FILE = "writer-handoff.json";
export const WRITER_HANDOFF_MAX_BYTES = 32 * 1024;
export const WRITER_HANDOFF_MAX_TRANSITIONS = 8;
const MAX_STRING_CHARS = 512;
const SHA256_HEX = /^[a-f0-9]{64}$/u;

export type WriterHandoffPhase = "prepared" | "quiesced" | "validated" | "completed" | "aborted";

export interface WriterHandoffRoot {
  readonly dataRoot: string;
  readonly profileNamespace: string;
}

export interface WriterHandoffSource {
  readonly implementation: "typescript";
  readonly ownerGeneration: string;
  readonly schemaVersion: number;
  readonly registryDigest: string;
}

export interface WriterHandoffTarget {
  readonly implementation: "rust";
  /** Probe binary version reported by `--version`, when known. */
  readonly probeVersion: string | null;
  readonly registryDigest: string;
}

export interface WriterHandoffEvidence {
  readonly checkpointed: boolean;
  readonly writersClosed: boolean;
  readonly readersClosed: boolean;
  readonly runtimeQueueEmpty: boolean;
  readonly controlQueueEmpty: boolean;
  readonly sidecarsAbsent: boolean;
}

export interface WriterHandoffRecord {
  readonly formatVersion: typeof WRITER_HANDOFF_JOURNAL_VERSION;
  readonly transitionId: string;
  readonly phase: WriterHandoffPhase;
  readonly source: WriterHandoffSource;
  readonly target?: WriterHandoffTarget;
  /** Phase-dependent evidence, accumulated by later phases. */
  readonly evidence?: WriterHandoffEvidence;
  readonly note?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WriterHandoffJournalFile {
  readonly formatVersion: typeof WRITER_HANDOFF_JOURNAL_VERSION;
  readonly profileNamespace: string;
  readonly dataRoot: string;
  readonly transitions: readonly WriterHandoffRecord[];
}

export class WriterHandoffJournalError extends Error {
  readonly code = "WRITER_HANDOFF_JOURNAL_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "WriterHandoffJournalError";
  }
}

export class WriterHandoffRefusedError extends Error {
  readonly code = "WRITER_HANDOFF_REFUSED";
  constructor(message: string) {
    super(message);
    this.name = "WriterHandoffRefusedError";
  }
}

function journalPath(root: WriterHandoffRoot): string {
  return join(root.dataRoot, WRITER_HANDOFF_JOURNAL_FILE);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_STRING_CHARS;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validSchemaVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function parseRecord(value: unknown): WriterHandoffRecord {
  if (!isPlainObject(value)) throw new WriterHandoffJournalError("Invalid writer-handoff record.");
  if (
    value.formatVersion !== WRITER_HANDOFF_JOURNAL_VERSION ||
    !validString(value.transitionId) ||
    !["prepared", "quiesced", "validated", "completed", "aborted"].includes(String(value.phase)) ||
    !validTimestamp(value.createdAt) ||
    !validTimestamp(value.updatedAt) ||
    (value.note !== undefined && typeof value.note !== "string")
  ) {
    throw new WriterHandoffJournalError("Invalid writer-handoff record evidence.");
  }
  const source = value.source;
  if (
    !isPlainObject(source) ||
    source.implementation !== "typescript" ||
    !validString(source.ownerGeneration) ||
    !validSchemaVersion(source.schemaVersion) ||
    !validDigest(source.registryDigest)
  ) {
    throw new WriterHandoffJournalError("Invalid writer-handoff source evidence.");
  }
  let target: WriterHandoffTarget | undefined;
  if (value.target !== undefined) {
    if (
      !isPlainObject(value.target) ||
      value.target.implementation !== "rust" ||
      !validDigest(value.target.registryDigest) ||
      (value.target.probeVersion !== null && !validString(value.target.probeVersion))
    ) {
      throw new WriterHandoffJournalError("Invalid writer-handoff target evidence.");
    }
    target = {
      implementation: "rust",
      probeVersion: value.target.probeVersion as string | null,
      registryDigest: value.target.registryDigest,
    };
  }
  let evidence: WriterHandoffEvidence | undefined;
  if (value.evidence !== undefined) {
    if (!isPlainObject(value.evidence)) {
      throw new WriterHandoffJournalError("Invalid writer-handoff quiesce evidence.");
    }
    const flags = [
      "checkpointed",
      "writersClosed",
      "readersClosed",
      "runtimeQueueEmpty",
      "controlQueueEmpty",
      "sidecarsAbsent",
    ] as const;
    for (const flag of flags) {
      if (typeof value.evidence[flag] !== "boolean") {
        throw new WriterHandoffJournalError(`Invalid writer-handoff evidence flag ${flag}.`);
      }
    }
    evidence = {
      checkpointed: value.evidence.checkpointed as boolean,
      writersClosed: value.evidence.writersClosed as boolean,
      readersClosed: value.evidence.readersClosed as boolean,
      runtimeQueueEmpty: value.evidence.runtimeQueueEmpty as boolean,
      controlQueueEmpty: value.evidence.controlQueueEmpty as boolean,
      sidecarsAbsent: value.evidence.sidecarsAbsent as boolean,
    };
  }
  return {
    formatVersion: WRITER_HANDOFF_JOURNAL_VERSION,
    transitionId: value.transitionId,
    phase: value.phase as WriterHandoffPhase,
    source: {
      implementation: "typescript",
      ownerGeneration: source.ownerGeneration as string,
      schemaVersion: source.schemaVersion as number,
      registryDigest: source.registryDigest as string,
    },
    ...(target !== undefined ? { target } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(value.note !== undefined ? { note: value.note as string } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

/**
 * Validating, lease-free reader. Missing means no transition was recorded.
 * Malformed, foreign, oversized or future-version journals are refused loudly
 * and never rewritten.
 */
export function readWriterHandoffJournal(
  root: WriterHandoffRoot,
): WriterHandoffJournalFile | undefined {
  const path = journalPath(root);
  let serialized: string;
  try {
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.size > WRITER_HANDOFF_MAX_BYTES) {
      throw new WriterHandoffJournalError("Invalid writer-handoff journal file.");
    }
    serialized = readFileSync(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new WriterHandoffJournalError("Writer-handoff journal is not valid JSON.");
  }
  if (!isPlainObject(value)) {
    throw new WriterHandoffJournalError("Invalid writer-handoff journal format.");
  }
  if (value.formatVersion !== WRITER_HANDOFF_JOURNAL_VERSION) {
    throw new WriterHandoffJournalError(
      "Unsupported writer-handoff journal version; the file was left unchanged.",
    );
  }
  if (
    value.profileNamespace !== root.profileNamespace ||
    value.dataRoot !== root.dataRoot ||
    !Array.isArray(value.transitions) ||
    value.transitions.length === 0 ||
    value.transitions.length > WRITER_HANDOFF_MAX_TRANSITIONS
  ) {
    throw new WriterHandoffJournalError(
      "The writer-handoff journal does not match this profile namespace.",
    );
  }
  return {
    formatVersion: WRITER_HANDOFF_JOURNAL_VERSION,
    profileNamespace: root.profileNamespace,
    dataRoot: root.dataRoot,
    transitions: value.transitions.map(parseRecord),
  };
}

function writeJournal(root: WriterHandoffRoot, transitions: readonly WriterHandoffRecord[]): void {
  if (transitions.length === 0 || transitions.length > WRITER_HANDOFF_MAX_TRANSITIONS) {
    throw new WriterHandoffJournalError("Invalid writer-handoff transition count.");
  }
  const journal: WriterHandoffJournalFile = {
    formatVersion: WRITER_HANDOFF_JOURNAL_VERSION,
    profileNamespace: root.profileNamespace,
    dataRoot: root.dataRoot,
    transitions,
  };
  const serialized = `${JSON.stringify(journal, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > WRITER_HANDOFF_MAX_BYTES) {
    throw new WriterHandoffJournalError("The writer-handoff journal is at capacity.");
  }
  writeFileAtomic(journalPath(root), serialized, { encoding: "utf8", mode: 0o600 });
}

function latestRecord(
  journal: WriterHandoffJournalFile | undefined,
): WriterHandoffRecord | undefined {
  return journal?.transitions.at(-1);
}

function isTerminal(phase: WriterHandoffPhase): boolean {
  return phase === "completed" || phase === "aborted";
}

/**
 * Claim a new transition before the source stops accepting work. Refuses while
 * a previous transition is non-terminal; terminal records may be followed by a
 * new transition after the operator/source has recovered.
 */
export function prepareWriterHandoff(
  root: WriterHandoffRoot,
  input: {
    readonly transitionId: string;
    readonly source: WriterHandoffSource;
    readonly note?: string;
    readonly now?: Date;
  },
): WriterHandoffRecord {
  if (!validString(input.transitionId)) {
    throw new WriterHandoffJournalError("Invalid writer-handoff transition id.");
  }
  const existing = readWriterHandoffJournal(root);
  const latest = latestRecord(existing);
  if (latest && !isTerminal(latest.phase)) {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${latest.transitionId}" is still ${latest.phase}; ` +
        "recover or abort it before preparing another.",
    );
  }
  if (existing?.transitions.some((entry) => entry.transitionId === input.transitionId)) {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${input.transitionId}" already exists.`,
    );
  }
  const now = (input.now ?? new Date()).toISOString();
  const record: WriterHandoffRecord = {
    formatVersion: WRITER_HANDOFF_JOURNAL_VERSION,
    transitionId: input.transitionId,
    phase: "prepared",
    source: input.source,
    ...(input.note !== undefined ? { note: input.note } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const transitions = [...(existing?.transitions ?? [])];
  while (
    transitions.length >= WRITER_HANDOFF_MAX_TRANSITIONS &&
    isTerminal(transitions[0]!.phase)
  ) {
    transitions.shift();
  }
  transitions.push(record);
  if (transitions.length > WRITER_HANDOFF_MAX_TRANSITIONS) {
    throw new WriterHandoffRefusedError("The writer-handoff journal is at capacity.");
  }
  writeJournal(root, transitions);
  return record;
}

const ALLOWED_NEXT: Readonly<Record<WriterHandoffPhase, readonly WriterHandoffPhase[]>> = {
  prepared: ["quiesced", "aborted"],
  quiesced: ["validated", "aborted"],
  validated: ["completed", "aborted"],
  completed: [],
  aborted: [],
};

/**
 * Advance the latest transition. Phase writes happen before the matching side
 * effect settles, so a crash leaves the journal describing what a later open
 * must prove rather than assume.
 */
export function advanceWriterHandoff(
  root: WriterHandoffRoot,
  input: {
    readonly transitionId: string;
    readonly phase: Exclude<WriterHandoffPhase, "prepared">;
    readonly target?: WriterHandoffTarget;
    readonly evidence?: WriterHandoffEvidence;
    readonly note?: string;
    readonly now?: Date;
  },
): WriterHandoffRecord {
  const journal = readWriterHandoffJournal(root);
  const latest = latestRecord(journal);
  if (!latest || latest.transitionId !== input.transitionId) {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${input.transitionId}" is not the current transition.`,
    );
  }
  if (!ALLOWED_NEXT[latest.phase].includes(input.phase)) {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${input.transitionId}" cannot move from ${latest.phase} ` +
        `to ${input.phase}.`,
    );
  }
  if ((input.phase === "validated" || input.phase === "completed") && !input.target) {
    throw new WriterHandoffJournalError(
      `Writer-handoff phase ${input.phase} requires target evidence.`,
    );
  }
  const next: WriterHandoffRecord = {
    ...latest,
    phase: input.phase,
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    updatedAt: (input.now ?? new Date()).toISOString(),
  };
  const transitions = [...(journal?.transitions.slice(0, -1) ?? []), next];
  writeJournal(root, transitions);
  return next;
}

export type WriterHandoffRecovery =
  | { readonly kind: "clear" }
  | { readonly kind: "source-may-open"; readonly record: WriterHandoffRecord }
  | { readonly kind: "refuse"; readonly record: WriterHandoffRecord; readonly reason: string }
  | { readonly kind: "target-owns"; readonly record: WriterHandoffRecord };

/**
 * The only legal recovery decision from journal state alone. A `validated`
 * record is ambiguous: the target may have opened the copy, and no later write
 * proves whether it still holds custody. Refuse instead of guessing.
 */
export function recoverWriterHandoff(root: WriterHandoffRoot): WriterHandoffRecovery {
  const record = latestRecord(readWriterHandoffJournal(root));
  if (!record) return { kind: "clear" };
  switch (record.phase) {
    case "prepared":
    case "quiesced":
    case "aborted":
      return { kind: "source-may-open", record };
    case "validated":
      return {
        kind: "refuse",
        record,
        reason:
          "the target recorded validation but not completion; ownership is ambiguous until " +
          "the target's fence retirement is proven",
      };
    case "completed":
      return { kind: "target-owns", record };
  }
}

/** Throws before any source open that the journal says is unsafe. */
export function assertWriterHandoffAllowsSourceOpen(root: WriterHandoffRoot): void {
  const recovery = recoverWriterHandoff(root);
  if (recovery.kind === "refuse") {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${recovery.record.transitionId}" refuses a source open: ` +
        recovery.reason,
    );
  }
  if (recovery.kind === "target-owns") {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${recovery.record.transitionId}" completed; the target owns ` +
        "the writer and the source must not open it.",
    );
  }
}

/** The target may open for validation only after the source recorded quiesce. */
export function assertWriterHandoffAllowsTargetOpen(
  root: WriterHandoffRoot,
  transitionId: string,
): WriterHandoffRecord {
  const record = latestRecord(readWriterHandoffJournal(root));
  if (!record || record.transitionId !== transitionId) {
    throw new WriterHandoffRefusedError(
      `Writer-handoff transition "${transitionId}" is not the current transition.`,
    );
  }
  if (record.phase !== "quiesced" && record.phase !== "validated") {
    throw new WriterHandoffRefusedError(
      `Writer-handoff target may open only after quiesce; current phase is ${record.phase}.`,
    );
  }
  return record;
}
