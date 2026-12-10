import { createHash } from "node:crypto";
import type { ExecutionClaim, RetirementProof } from "./journalTypes";

export function leaseAdvanced(
  histories: Map<string, string[]>,
  generation: string,
  previous: string,
  current: string,
): boolean {
  if (previous === current) return true;
  const history = histories.get(generation);
  if (!history) return false;
  const before = history.indexOf(previous);
  return before >= 0 && history.indexOf(current) > before;
}

export function uuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value))
    throw new Error("Expected a UUID");
  return value.toLowerCase();
}

export function epoch(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid executor epoch");
  return value;
}

export function validProcessIdentity(pid: number, creationTicks: string, jobName: string): boolean {
  return (
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    pid <= 0xffff_ffff &&
    typeof creationTicks === "string" &&
    /^[1-9][0-9]{0,19}$/u.test(creationTicks) &&
    typeof jobName === "string" &&
    jobName.length > 0 &&
    jobName.length <= 512 &&
    !jobName.includes("\0")
  );
}

export function couldBeSameProcess(
  left: Pick<ExecutionClaim, "pid" | "creationTicks">,
  right: Pick<ExecutionClaim, "pid" | "creationTicks">,
): boolean {
  // Missing ticks leave a PID collision unresolved.
  return (
    left.pid !== null &&
    left.pid === right.pid &&
    (left.creationTicks === null ||
      right.creationTicks === null ||
      left.creationTicks === right.creationTicks)
  );
}

export function expectedJobName(rootId: string, executionGenerationId: string): string {
  return `Local\\poracode-execd-${rootId}-${executionGenerationId}`;
}

/**
 * POSIX custody names the session-leader process group that owns the PTY
 * child: `pgid:<pid>` once the pid is bound, and `pgid:0:<generation>` for a
 * launch refused before any pid existed (see native/execd store). Windows
 * keeps the named-job form above. Both forms are accepted interchangeably so
 * a POSIX executor inventory reconciles cleanly alongside Windows evidence;
 * when a pid is known the pgid form must name exactly that process.
 */
export function jobNameMatchesExpected(
  rootId: string,
  executionGenerationId: string,
  jobName: string | null,
  pid?: number | null,
): boolean {
  if (jobName === null) return false;
  if (jobName === expectedJobName(rootId, executionGenerationId)) return true;
  if (jobName === `pgid:0:${executionGenerationId.toLowerCase()}`) return true;
  if (!/^pgid:[1-9][0-9]*$/u.test(jobName)) return false;
  return pid === null || pid === undefined || jobName === `pgid:${pid}`;
}

/**
 * Executor provisioning endpoints: the Windows named pipe, or the bounded
 * POSIX Unix-socket path the supervisor generates beside the custody store
 * (mirrors the `execdProvisioningSchema` endpoint refine).
 */
export function validExecutorEndpoint(endpoint: string, expectedWindowsEndpoint: string): boolean {
  if (endpoint === expectedWindowsEndpoint) return true;
  return (
    endpoint.startsWith("/") &&
    endpoint.endsWith(".sock") &&
    Buffer.byteLength(endpoint, "utf8") <= 100 &&
    !endpoint.includes("\0")
  );
}

export function hasRetirementProof(proof: RetirementProof | null): boolean {
  return (
    proof?.executorConfirmed === true &&
    proof.kernelEmpty === true &&
    proof.resourcesJoined === true &&
    proof.launchEffectsFenced === true
  );
}

function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== "object") throw new Error("Launch must contain JSON values");
  if (ancestors.has(value)) throw new Error("Launch must not contain cycles");
  ancestors.add(value);
  try {
    if (Array.isArray(value))
      return `[${Array.from(value, (item) => (item === undefined ? "null" : canonicalJson(item, ancestors))).join(",")}]`;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error("Launch must contain plain JSON objects");
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .filter((key) => object[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors)}`)
      .join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Hash the complete validated launch, including environment values, without persisting it. */
export function controlledLaunchDigest(launch: object): string {
  return createHash("sha256").update(canonicalJson(launch)).digest("hex");
}

/** Stable UUID for the retire operation belonging to one execution operation. */
export function retirementOperationId(executionOperationId: string): string {
  const bytes = createHash("sha256")
    .update(`execution-custody:v1:retire:${uuid(executionOperationId)}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
