import { z } from "zod";
import { execdRecoverySessionSchema } from "@/shared/execdControl";
import { spawnWslLineChild } from "../wslChild";

/**
 * W3b host-restart recovery for WSL wslexec-v2 executions.
 *
 * The Windows execd recovery pipeline is carried over the frozen
 * `execution-authority-v1` IPC and its Windows-shaped provisioning/identity
 * frames. The WSL daemon socket is kernel-credentialed (no HMAC, no named-pipe
 * endpoint) and its readopt identity is `executionId` + stream generation, so
 * the transport and identity evidence differ while the ordering is identical:
 * journal takeover -> attach inventory barrier -> per-claim readopt at the
 * durable ledger high-water -> adopted pty -> recovered session attach. Finals
 * are always readopt-then-collect-final, exactly as Windows orders them.
 *
 * This request is deliberately a distinct closed name with its own version.
 * The execd control/service schemas stay frozen; an older supervisor rejects
 * the unknown request before any effect, and an older host never sends it.
 */
export const WSL_EXECUTION_AUTHORITY_REQUEST = "wsl-execution-authority-v1";

export const WSL_RECOVERY_PROTOCOL_VERSION = 1;

/**
 * The daemon retires an unrecovered orphan after its lease window (native
 * `DEFAULT_LEASE_VALIDITY`, 30 s). Recovery is issued immediately at supervisor
 * start with no backoff and each request is bounded well inside this budget;
 * tests assert the deadline explicitly.
 */
export const WSL_RECOVERY_LEASE_BUDGET_MS = 30_000;

/** One recovery request must never consume the whole lease budget. */
export const WSL_RECOVERY_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Total `/proc` identity-probe budget for one inventory snapshot. The number of
 * orphans a distro may hold is unbounded, so probes run concurrently under a
 * fixed budget instead of serializing one exec per pid: the inventory reply
 * must stay well inside `WSL_RECOVERY_REQUEST_TIMEOUT_MS` even on a slow distro.
 * A pid whose evidence the budget cannot read keeps no `processStart`, and the
 * host fences that claim rather than re-adopting it on a bare pid match.
 */
export const WSL_RECOVERY_INVENTORY_PROBE_BUDGET_MS = 4_000;

/** Concurrent `/proc` probes per distro; bounded so a large inventory cannot spawn a storm. */
export const WSL_RECOVERY_INVENTORY_PROBE_CONCURRENCY = 16;

const version = z.literal(WSL_RECOVERY_PROTOCOL_VERSION);
const distro = z.string().min(1).max(256);
const executionId = z.string().min(1).max(256);
const cursor = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const pid = z.int().positive().max(0xffff_ffff);
const dimension = z.int().min(1).max(32_767);
const processStart = z.string().regex(/^[0-9]{1,20}$/u);

export const wslRecoveryInventoryItemSchema = z.strictObject({
  executionId,
  state: z.enum(["running", "exited", "retired", "unresolved"]),
  pid,
  streamGenerationId: z.string().min(1).max(256),
  retainedFrom: cursor,
  retainedTo: cursor,
  exitCode: z.int().optional(),
  signal: z.union([z.int(), z.string().max(64)]).optional(),
  retired: z.boolean().optional(),
  /** `/proc/<pid>/stat` field 22, read by the supervisor when available. */
  processStart: processStart.optional(),
});
export type WslRecoveryInventoryItem = z.infer<typeof wslRecoveryInventoryItemSchema>;

const session = execdRecoverySessionSchema.refine(
  (value) => value.projectLocation.kind === "wsl",
  "WSL recovery requires a WSL project location.",
);

const executionTarget = {
  distro,
  executionId,
  highWater: cursor,
  streamGenerationId: z.string().min(1).max(256),
};

/** Identity the supervisor needs to restore controlled-execution custody. */
const admission = {
  operationSeq: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  leaseId: z.uuid(),
  scopeKey: z.string().min(1).max(200),
};

export const wslExecutionAuthorityRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    version,
    action: z.literal("inventory"),
    distro,
  }),
  z.strictObject({
    version,
    action: z.literal("readopt"),
    ...executionTarget,
  }),
  z.strictObject({
    version,
    action: z.literal("attach"),
    ...executionTarget,
    ...admission,
    pid,
    processStart: processStart.optional(),
    cols: dimension,
    rows: dimension,
    session,
  }),
  z.strictObject({
    version,
    action: z.literal("collect-final"),
    ...executionTarget,
    ...admission,
    cols: dimension,
    rows: dimension,
    session,
  }),
]);
export type WslExecutionAuthorityRequest = z.infer<typeof wslExecutionAuthorityRequestSchema>;

const ok = { version, ok: z.literal(true) };
const failure = z.strictObject({
  version,
  ok: z.literal(false),
  code: z.enum(["EUNAVAIL", "EPROTOCOL", "ENOEXECUTION", "ERECOVERY", "EIDENTITY", "EATTACH"]),
  detail: z.string().max(2048),
});

export const wslExecutionAuthorityReplySchema = z.union([
  z.strictObject({
    ...ok,
    action: z.literal("inventory"),
    executorInstanceId: z.string().min(1).max(256),
    items: z.array(wslRecoveryInventoryItemSchema).max(4096),
  }),
  z.strictObject({
    ...ok,
    action: z.literal("readopt"),
    executorInstanceId: z.string().min(1).max(256),
    pid,
    processStart: processStart.optional(),
    verdict: z.enum(["preserved", "replaced"]),
    streamGenerationId: z.string().min(1).max(256),
    retainedFrom: cursor,
    retainedTo: cursor,
    /**
     * `final` means the daemon served this re-adoption from a final record
     * because the execution retired after the inventory snapshot. The host
     * must collect the final record instead of attaching a live pty; the
     * final-record item is carried as daemon evidence for reconciliation.
     */
    state: z.enum(["live", "final"]).optional(),
    finalItem: wslRecoveryInventoryItemSchema.optional(),
  }),
  z.strictObject({
    ...ok,
    action: z.literal("attach"),
    executorInstanceId: z.string().min(1).max(256),
  }),
  z.strictObject({
    ...ok,
    action: z.literal("collect-final"),
    executorInstanceId: z.string().min(1).max(256),
  }),
  failure,
]);
export type WslExecutionAuthorityReply = z.infer<typeof wslExecutionAuthorityReplySchema>;

export function wslRecoveryFailure(
  code: Extract<WslExecutionAuthorityReply, { ok: false }>["code"],
  detail: string,
): Extract<WslExecutionAuthorityReply, { ok: false }> {
  return { version: WSL_RECOVERY_PROTOCOL_VERSION, ok: false, code, detail };
}

/**
 * `/proc/<pid>/stat` field 22 (`starttime`) parsed after the final `)` because
 * the command field may itself contain spaces and parentheses. Mirrors the
 * shell parser used by SSH remote ownership evidence.
 */
export function parseProcStartTime(line: string): string | undefined {
  const close = line.lastIndexOf(")");
  if (close === -1) return undefined;
  const fields = line
    .slice(close + 1)
    .trim()
    .split(/\s+/u);
  // Fields after comm: state is field 3, so starttime (field 22) is index 19.
  const startTime = fields[19];
  return startTime && /^[0-9]{1,20}$/u.test(startTime) && startTime !== "0" ? startTime : undefined;
}

/**
 * Best-effort `/proc` start-time evidence for an in-distro pid. It never
 * blocks recovery beyond `timeoutMs`; a missing read simply leaves the
 * evidence unknown rather than guessing. pid identity is never fabricated.
 */
export function readWslProcessStartTime(
  distroName: string,
  processId: number,
  timeoutMs = 3_000,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawnWslLineChild> | undefined;
    let settled = false;
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.kill();
      } catch {
        // The probe already exited.
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    let found: string | undefined;
    try {
      child = spawnWslLineChild({
        distro: distroName,
        argv: ["cat", `/proc/${processId}/stat`],
        onLine: (line) => {
          found ??= parseProcStartTime(line);
          if (found) finish(found);
        },
        onError: () => finish(undefined),
      });
    } catch {
      finish(undefined);
      return;
    }
    child.on("exit", () => finish(found));
  });
}

/**
 * Read `/proc` start-time evidence for many pids under one bounded budget.
 * Probes run concurrently up to a fixed cap, and the returned promise settles
 * at `budgetMs` even when the distro stalls every probe. Missing entries are
 * "no evidence", never a reason to accept a pid on its own.
 */
export function readWslProcessStartTimes(
  distroName: string,
  processIds: readonly number[],
  budgetMs = WSL_RECOVERY_INVENTORY_PROBE_BUDGET_MS,
  probe: (
    distroName: string,
    processId: number,
    timeoutMs: number,
  ) => Promise<string | undefined> = readWslProcessStartTime,
): Promise<ReadonlyMap<number, string>> {
  const unique = [...new Set(processIds)];
  const evidence = new Map<number, string>();
  if (unique.length === 0) return Promise.resolve(evidence);
  return new Promise((resolve) => {
    let next = 0;
    let inFlight = 0;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(evidence);
    };
    const timer = setTimeout(finish, budgetMs);
    timer.unref?.();
    const launch = (): void => {
      if (settled) return;
      while (inFlight < WSL_RECOVERY_INVENTORY_PROBE_CONCURRENCY && next < unique.length) {
        const processId = unique[next++]!;
        inFlight += 1;
        void probe(distroName, processId, budgetMs)
          .then((startTime) => {
            if (startTime !== undefined) evidence.set(processId, startTime);
          })
          .catch(() => {
            // A probe failure is missing evidence, not a fabricated identity.
          })
          .finally(() => {
            inFlight -= 1;
            if (settled) return;
            launch();
            if (next >= unique.length && inFlight === 0) finish();
          });
      }
    };
    launch();
  });
}
