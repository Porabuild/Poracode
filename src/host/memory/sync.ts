import { z } from "zod";
import { randomUUID } from "node:crypto";
import { bindNativeStorage } from "@/host/db/nativeStorage";
import {
  memoryEntrySchema,
  memorySyncStateSchema,
  type MemorySyncState,
  type MemorySettings,
} from "@/shared/memory";
import { readMemoryRepoKey } from "./repoKeyReader";
import { sanitizeMemorySummary, type MemoryObservation } from "./logic";

const modelRows = z.object({
  revision: z.string().length(64),
  existing: memoryEntrySchema
    .pick({
      id: true,
      scope: true,
      projectId: true,
      repoKey: true,
      category: true,
      summary: true,
      polarity: true,
      lockedByUser: true,
      pinned: true,
    })
    .array(),
  pending: memoryEntrySchema
    .pick({
      id: true,
      scope: true,
      projectId: true,
      category: true,
      polarity: true,
      confidence: true,
    })
    .extend({ statement: z.string(), explicit: z.boolean() })
    .array(),
});
export async function readDreamContext(store: ReturnType<typeof bindNativeStorage>) {
  return modelRows.parse(await store.request("read_memory_dream_context", {}));
}

const entries = memoryEntrySchema.array();
const merged = z.object({ changed: z.boolean(), state: memorySyncStateSchema });
const outcome = z.object({
  runId: z.string().min(1),
  report: z.string(),
  promoted: z.number().int().nonnegative(),
  suggested: z.number().int().nonnegative(),
  retired: z.number().int().nonnegative(),
});

// Repository identity comes from the active host's verified Git inventory.
// Never trust a peer's project id as a local project binding.
async function projectKeys(
  store: ReturnType<typeof bindNativeStorage>,
  provided?: Readonly<Record<string, string>>,
) {
  const ids = z
    .string()
    .array()
    .parse(await store.request("read_memory_project_ids", {}));
  const keys = new Map<string, string>();
  for (const id of ids) {
    const key =
      (provided && Object.hasOwn(provided, id) ? provided[id]?.trim() : undefined) ||
      readMemoryRepoKey(id);
    if (key) keys.set(id, key);
  }
  return Object.fromEntries(keys);
}

export async function listMemory(projectId?: string) {
  const store = bindNativeStorage();
  return entries.parse(
    await store.request(
      "read_memory_entries",
      projectId ? { projectId, repoKey: readMemoryRepoKey(projectId) } : {},
    ),
  );
}

export async function exportMemorySyncState(keys?: Readonly<Record<string, string>>) {
  const store = bindNativeStorage();
  return memorySyncStateSchema.parse(
    await store.request("sync_memory", { projectRepoKeys: await projectKeys(store, keys) }),
  );
}

export async function mergeMemorySyncState(
  state: MemorySyncState,
  keys?: Readonly<Record<string, string>>,
) {
  const store = bindNativeStorage();
  return merged.parse(
    await store.request("sync_memory", { state, projectRepoKeys: await projectKeys(store, keys) }),
  );
}

export function sanitizedObservations(notes: readonly MemoryObservation[]) {
  return notes.map((note) => ({
    ...note,
    statement: sanitizeMemorySummary(note.statement),
    quote: note.quote ? sanitizeMemorySummary(note.quote) : null,
  }));
}

export async function dreamMemories(
  settings: MemorySettings,
  now: string,
  consolidated: readonly MemoryObservation[] = [],
  retireIds: readonly string[] = [],
  reviewedCandidateIds: readonly string[] = [],
  store = bindNativeStorage(),
  revision?: string,
) {
  store.assertOwner();
  return outcome.parse(
    await store.request("consolidate_memory", {
      runId: randomUUID(),
      revision,
      now,
      consolidated: sanitizedObservations(consolidated),
      retireIds,
      reviewedCandidateIds,
      projectRepoKeys: await projectKeys(store),
      archiveUnusedDays: settings.archiveUnusedDays,
      skillThreshold: settings.skillThreshold,
      suggestSkills: settings.suggestSkills,
    }),
  );
}
