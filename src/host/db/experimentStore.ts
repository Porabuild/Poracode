import { z } from "zod";
import { createHash } from "node:crypto";
import { experimentSchema, type Experiment } from "@/shared/contracts";
import { bindNativeStorage } from "./nativeStorage";

export type DbExperimentStateReadOutcome =
  | {
      readonly status: "ok";
      readonly revision: string;
      readonly experiments: readonly Experiment[];
    }
  | { readonly status: "unavailable" }
  | { readonly status: "too_large" };

/** Derived store-wide revision; the absent store hashes the empty string. */
export function experimentStoreRevision(rawValue: string | null): string {
  return `xh1:${createHash("sha256")
    .update(rawValue ?? "")
    .digest("hex")}`;
}

const snapshot = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    revision: z.string().regex(/^xh1:[0-9a-f]{64}$/),
    records: z.custom<Record<string, unknown>>(
      (v) => v !== null && !Array.isArray(v) && typeof v === "object",
    ),
  }),
  z.strictObject({ status: z.enum(["too_large", "unavailable"]) }),
]);

/** Partial snapshots allow targeted recovery of oversized stores. The native
 * transaction checks the raw revision again after schema validation. */
export async function readExperimentStoreSnapshot(
  storage: ReturnType<typeof bindNativeStorage>,
  ids?: readonly string[],
) {
  return snapshot.parse(await storage.request("experiment_snapshot", ids ? { ids } : {}));
}

export function parseStoredExperimentRecord(id: string, value: unknown): Experiment | null {
  const parsed = experimentSchema.safeParse(value);
  return parsed.success && parsed.data.id === id ? parsed.data : null;
}

export async function dbReadExperimentState(): Promise<DbExperimentStateReadOutcome> {
  try {
    const store = await readExperimentStoreSnapshot(bindNativeStorage());
    if (store.status !== "ok") return store;
    const experiments: Experiment[] = [];
    for (const [id, value] of Object.entries(store.records)) {
      const record = parseStoredExperimentRecord(id, value);
      if (!record) return { status: "unavailable" };
      experiments.push(record);
    }
    return { status: "ok", revision: store.revision, experiments };
  } catch {
    return { status: "unavailable" };
  }
}
