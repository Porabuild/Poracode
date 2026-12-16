import { readDatabaseAsync } from "@/host/db/asyncReads";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { bindNativeStorage } from "@/host/db/nativeStorage";
import { z } from "zod";
import { readMemoryRepoKey } from "./repoKeyReader";
import { projectSchema } from "@/shared/contracts/project";
import { isValidSkillName } from "@/shared/contracts/skill";
import { HOME_PROJECT_ID, isHomeProjectId } from "@/shared/homeScope";
import {
  memoryCommandPayloadSchema,
  memoryEntrySchema,
  memorySettleMs,
  type MemoryCommandPayload,
  type MemoryEntry,
  type MemoryStatus,
  type MemorySkillSuggestion,
  memoryStatusSchema,
  memorySkillSuggestionSchema,
} from "@/shared/memory";
import {
  MEMORY_DREAM_PROMPT,
  MEMORY_EXTRACT_PROMPT,
  redactSecrets,
  sanitizeMemorySummary,
  type MemoryObservation,
} from "./logic";
import { readMemorySettings } from "./settingsReader";
import {
  exportMemorySyncState,
  mergeMemorySyncState,
  dreamMemories,
  readDreamContext,
  listMemory,
  sanitizedObservations,
} from "./sync";

export interface MemoryModelCaller {
  complete(input: {
    projectId: string | null;
    purpose: "capture" | "dream";
    prompt: string;
  }): Promise<string>;
}

const memoryAnalysisSchema = z.object({
  valid: z.boolean(),
  shouldCallModel: z.boolean().optional(),
  observations: z.array(
    z.object({
      scope: z.enum(["global", "project"]),
      projectId: z.string().nullable().optional(),
      repoKey: z.string().nullable().optional(),
      category: z.enum(["user", "feedback", "project", "reference"]),
      statement: z.string(),
      quote: z.string().nullable(),
      polarity: z.enum(["positive", "negative", "fact"]),
      explicit: z.boolean(),
    }),
  ),
  retireIds: z.string().array(),
});

async function analyzeMemoryObservations(
  store: ReturnType<typeof bindNativeStorage>,
  kind: "user" | "model",
  text: string,
) {
  return memoryAnalysisSchema.parse(
    await store.request("analyze_memory_observations", { kind, text }),
  );
}

let modelCaller: MemoryModelCaller | undefined;
interface Flights {
  dream?: ReturnType<typeof runDream>;
  capture?: ReturnType<typeof captureOnce>;
  undo: Map<string, Promise<{ ok: boolean }>>;
}
const byOwner = new WeakMap<object, Flights>();
function flights() {
  const owner = bindNativeStorage().assertOwner();
  let current = byOwner.get(owner);
  if (!current) {
    current = { undo: new Map() };
    byOwner.set(owner, current);
  }
  return current;
}

export function setMemoryModelCaller(caller: MemoryModelCaller | undefined): void {
  modelCaller = caller;
}

export function getMemoryModelCaller(): MemoryModelCaller | undefined {
  return modelCaller;
}

export async function prepareLaunchMemory(
  threadId: string | undefined,
  savedProjectId: string | undefined,
  location?: import("@/shared/contracts").ProjectLocation,
) {
  const settings = readMemorySettings();
  if (!settings.enabled) return undefined;
  const projectId =
    savedProjectId ??
    (location ? (await readDatabaseAsync("projectByLocation", [location]))?.id : undefined);
  const rendered = z
    .object({ prompt: z.string(), entryIds: z.string().array() })
    .nullable()
    .parse(
      await bindNativeStorage().request("read_launch_memory", {
        threadId,
        projectId,
        repoKey: projectId && !isHomeProjectId(projectId) ? readMemoryRepoKey(projectId) : null,
        sessionTokenBudget: settings.sessionTokenBudget,
        suppressNative: settings.suppressNative,
        nowMs: Date.now(),
      }),
    );
  if (!readMemorySettings().enabled) return undefined;
  return rendered ? { instructions: rendered.prompt, entryIds: rendered.entryIds } : undefined;
}

export async function recordMemoryUsage(entryIds: readonly string[]): Promise<void> {
  if (!entryIds.length) return;
  const at = new Date().toISOString();
  await bindNativeStorage().write("touch_memory_entries", { ids: entryIds, at });
}

export function prepareUserMemory(
  entry: Extract<MemoryCommandPayload, { action: "save" }>["entry"],
  now: string,
) {
  const summary = sanitizeMemorySummary(entry.summary);
  if (!summary) throw new Error("Memory text is empty.");
  return {
    ...entry,
    summary,
    body: sanitizeMemorySummary(entry.body),
    repoKey:
      entry.scope === "project" ? (entry.repoKey ?? readMemoryRepoKey(entry.projectId)) : null,
    now,
  };
}

export async function handleMemoryCommand(payload: MemoryCommandPayload): Promise<unknown> {
  const command = memoryCommandPayloadSchema.parse(payload);
  const now = new Date().toISOString();
  switch (command.action) {
    case "status":
      return memoryStatus(command.threadId, command.projectId);
    case "list":
      return listMemory(command.projectId);
    case "save": {
      return memoryEntrySchema.parse(
        await bindNativeStorage().request(
          "save_user_memory",
          prepareUserMemory(command.entry, now),
        ),
      );
    }
    case "delete": {
      const input = { id: command.id, deletedAt: now, recordTombstone: true };
      await bindNativeStorage().write("delete_memory_entry", input);
      return { ok: true };
    }
    case "thread-mode": {
      const input = {
        threadId: command.threadId,
        mode: command.mode,
        updatedAt: now,
      };
      await bindNativeStorage().write("set_memory_thread_state", input);
      return { mode: command.mode };
    }
    case "dream":
      return startDream(now, true);
    case "undo":
      if (flights().dream)
        throw new Error("Wait for the current Dream run to finish before undoing.");
      return undoDream(command.runId);
    case "suggestions":
      return readMemorySuggestions(command.projectId);
    case "suggestion":
      return decideSuggestion(command, now);
    case "sync-export": {
      const settings = readMemorySettings();
      if (!settings.enabled || !settings.syncEnabled) return { entries: [], tombstones: [] };
      return exportMemorySyncState(command.projectRepoKeys);
    }
    case "sync-merge": {
      const settings = readMemorySettings();
      if (!settings.enabled || !settings.syncEnabled) {
        return {
          synced: false,
          changed: false,
          state: { entries: [], tombstones: [] },
        };
      }
      const merged = await mergeMemorySyncState(command.state, command.projectRepoKeys);
      return { synced: true, ...merged };
    }
  }
}

function parseDreamCounts(report: string | null): MemoryStatus["lastDreamCounts"] {
  if (!report) return null;
  const promotedMatch = /\bPromoted\s+(\d+)/i.exec(report);
  const suggestedMatch = /\bSuggested\s+(\d+)/i.exec(report);
  const retiredMatch = /\bRetired\s+(\d+)/i.exec(report);
  if (!promotedMatch && !suggestedMatch && !retiredMatch) return null;
  return {
    promoted: Number(promotedMatch?.[1] ?? 0),
    suggested: Number(suggestedMatch?.[1] ?? 0),
    retired: Number(retiredMatch?.[1] ?? 0),
  };
}

export async function memoryStatus(threadId?: string, projectId?: string): Promise<MemoryStatus> {
  const settings = readMemorySettings();
  const result = await bindNativeStorage().request("read_memory_status", {
    threadId,
    projectId,
    repoKey: readMemoryRepoKey(projectId),
  });
  const status = memoryStatusSchema.parse({
    ...settings,
    ...z.record(z.string(), z.unknown()).parse(result),
  });
  return { ...status, lastDreamCounts: parseDreamCounts(status.lastDreamSummary) };
}

export async function readMemorySuggestions(projectId?: string, id?: string) {
  return memorySkillSuggestionSchema
    .array()
    .parse(await bindNativeStorage().request("read_memory_suggestions", { projectId, id }));
}

const DREAM_PROMPT_BUDGET_CHARS = 18_000;

function fitJsonItems<T>(items: readonly T[], maxChars: number): T[] {
  const result: T[] = [];
  let used = 2;
  for (const item of items) {
    const encoded = JSON.stringify(item);
    const added = encoded.length + (result.length > 0 ? 1 : 0);
    if (used + added > maxChars && result.length > 0) break;
    result.push(item);
    used += added;
  }
  return result;
}

export async function runScheduledMemoryDream(
  now = new Date().toISOString(),
): Promise<{ report: string; runId: string }> {
  return startDream(now, false);
}

function startDream(now: string, manual: boolean) {
  const current = flights();
  return (current.dream ??= runDream(now, manual).finally(() => {
    delete current.dream;
  }));
}

async function runDream(now: string, manual = false): Promise<{ report: string; runId: string }> {
  const settings = readMemorySettings();
  let consolidated: MemoryObservation[] = [];
  let retireIds: string[] = [];
  let reviewedCandidateIds: string[] = [];
  const store = bindNativeStorage();
  const caller = modelCaller;
  const context = caller ? await readDreamContext(store) : undefined;
  if (caller && context && (context.pending.length || (manual && context.existing.length >= 2))) {
    const { pending, existing: existingEntries } = context;
    const pendingItems = pending.map((item) => ({
      id: item.id,
      payload: {
        scope: item.scope,
        projectId: item.projectId,
        category: item.category,
        statement: redactSecrets(item.statement).slice(0, 220),
        polarity: item.polarity,
        confidence: item.confidence,
        explicit: item.explicit,
      },
    }));
    const existingItems = existingEntries.map((entry) => ({
      id: entry.id,
      scope: entry.scope,
      projectId: entry.projectId,
      repoKey: entry.repoKey ?? null,
      category: entry.category,
      summary: redactSecrets(entry.summary).slice(0, 220),
      polarity: entry.polarity,
      lockedByUser: entry.lockedByUser,
      pinned: entry.pinned,
    }));
    const overhead = MEMORY_DREAM_PROMPT.length + 32;
    const available = Math.max(4_000, DREAM_PROMPT_BUDGET_CHARS - overhead);
    const pendingBudget = Math.floor(available * 0.45);
    const fittedPending = fitJsonItems(pendingItems, pendingBudget);
    const candidatesJson = JSON.stringify(fittedPending.map((item) => item.payload));
    const existingBudget = Math.max(2_000, available - candidatesJson.length);
    const existing = fitJsonItems(existingItems, existingBudget);
    const candidates = [
      ...new Set(
        [...pending, ...existingEntries]
          .map((row) => row.projectId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    let candidateProjectId: string | null = null;
    for (let offset = 0; offset < candidates.length; offset += 200) {
      const result = await store.request("read_catalog_membership", {
        projectIds: candidates.slice(offset, offset + 200),
      });
      candidateProjectId =
        z.object({ existingProjectIds: z.string().array() }).parse(result).existingProjectIds[0] ??
        null;
      if (candidateProjectId) break;
    }
    const raw = await caller.complete({
      projectId: candidateProjectId,
      purpose: "dream",
      prompt: `${MEMORY_DREAM_PROMPT}\n\nExisting:\n${JSON.stringify(existing)}\n\nPending:\n${candidatesJson}`,
    });
    const parsed = await analyzeMemoryObservations(store, "model", raw);
    if (!parsed.valid) {
      throw new Error("Dream model returned an invalid response.");
    }
    consolidated = parsed.observations;
    retireIds = parsed.retireIds.filter((id) => existing.some((entry) => entry.id === id));
    reviewedCandidateIds = fittedPending.map((item) => item.id);
  }
  store.assertOwner();
  if (settings.enabled && !readMemorySettings().enabled)
    throw new Error("Memory disabled during Dream.");
  const { report, runId } = await dreamMemories(
    settings,
    now,
    consolidated,
    retireIds,
    reviewedCandidateIds,
    store,
    context?.revision,
  );
  return { report, runId };
}

function undoDream(runId: string): Promise<{ ok: boolean }> {
  const undo = flights().undo;
  const pending = undo.get(runId);
  if (pending) return pending;
  const receipt = bindNativeStorage()
    .request("undo_memory_dream", { id: runId, now: new Date().toISOString() })
    .then((result) => z.object({ ok: z.boolean() }).parse(result))
    .finally(() => undo.delete(runId));
  undo.set(runId, receipt);
  return receipt;
}

async function decideSuggestion(
  command: Extract<MemoryCommandPayload, { action: "suggestion" }>,
  now: string,
): Promise<{ ok: boolean; path?: string }> {
  const [suggestion] = await readMemorySuggestions(undefined, command.id);
  if (!suggestion) return { ok: false };
  if (command.decision === "dismiss") {
    const dismissed: MemorySkillSuggestion = {
      ...suggestion,
      status: "dismissed",
      updatedAt: now,
    };
    await bindNativeStorage().write("upsert_memory_suggestion", {
      suggestion: dismissed,
    });
    return { ok: true };
  }
  const name = command.name ?? suggestion.name;
  if (!isValidSkillName(name))
    throw new Error("Skill name must use lowercase letters, numbers, and hyphens.");
  const scope = command.scope ?? suggestion.scope;
  const availability = command.availability ?? suggestion.availability;
  const projectId = command.projectId === undefined ? suggestion.projectId : command.projectId;
  const body = command.body ?? suggestion.body;
  const description = command.description ?? suggestion.description;
  const store = bindNativeStorage();
  const project =
    scope === "project" && projectId
      ? projectSchema.nullable().parse(await store.request("read_project", { id: projectId }))
      : null;
  const path = writeSkillFile({ name, body, scope, availability, projectId }, project);
  const approved: MemorySkillSuggestion = {
    ...suggestion,
    name,
    description,
    body,
    scope,
    availability,
    projectId,
    status: "approved",
    updatedAt: now,
  };
  await store.write("upsert_memory_suggestion", {
    suggestion: approved,
  });
  return { ok: true, path };
}

function writeSkillFile(
  input: {
    name: string;
    body: string;
    scope: "global" | "project";
    availability: "shared" | "poracode";
    projectId: string | null;
  },
  project: import("@/shared/contracts").Project | null,
): string {
  const folder = input.availability === "shared" ? ".agents" : ".poracode";
  let root = join(homedir(), folder, "skills", input.name);
  if (input.scope === "project") {
    if (!input.projectId || isHomeProjectId(input.projectId)) {
      throw new Error("Pick a project for a project skill.");
    }
    if (!project) throw new Error("Project not found.");
    const base = project.location.kind === "wsl" ? project.location.uncPath : project.location.path;
    root = join(base, folder, "skills", input.name);
  }
  mkdirSync(root, { recursive: true });
  const file = join(root, "SKILL.md");
  if (existsSync(file)) throw new Error("A skill with this name already exists.");
  const body = alignSkillFrontmatter(input.body, input.name);
  writeFileSync(file, body.endsWith("\n") ? body : `${body}\n`, "utf8");
  return file;
}

function alignSkillFrontmatter(body: string, name: string): string {
  return body.replace(/^(---\r?\n)([\s\S]*?)(\r?\n---)/, (_match, open, matter, close) => {
    const next = /^name:.*$/m.test(matter)
      ? matter.replace(/^name:.*$/m, `name: ${name}`)
      : `name: ${name}\n${matter}`;
    return `${open}${next}${close}`;
  });
}

const spoolRows = z
  .object({
    id: z.string(),
    threadId: z.string(),
    projectId: z.string().nullable(),
    text: z.string(),
  })
  .array()
  .max(25);

const captureSlice = z
  .object({
    threadId: z.string().min(1),
    projectId: z.string(),
    expectedCursor: z.number().int(),
    cursor: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    rows: z.number().int().positive().max(500),
    text: z.string().max(16000),
  })
  .nullable();

export async function runMemoryCapturePass(
  nowMs = Date.now(),
): Promise<{ captured: number; spooled: number }> {
  const settings = readMemorySettings();
  if (!settings.enabled || !settings.learning) return { captured: 0, spooled: 0 };
  const current = flights();
  return (current.capture ??= captureOnce(nowMs).finally(() => {
    delete current.capture;
  }));
}

async function captureOnce(nowMs: number): Promise<{ captured: number; spooled: number }> {
  const settings = readMemorySettings();
  if (!settings.enabled || !settings.learning) return { captured: 0, spooled: 0 };
  const store = bindNativeStorage();
  let captured = 0;
  let spooled = 0;
  const pending = spoolRows.parse(await store.request("read_memory_spool", {}));
  for (const spool of pending) {
    const current = readMemorySettings();
    if (!current.enabled || !current.learning) return { captured, spooled };
    if (current.deletePolicy === "spool") {
      if (
        await ingestText(store, {
          ...spool,
          origin: "spool",
          spoolId: spool.id,
          nowMs,
          allowModelFailureFallback: true,
        })
      )
        spooled += 1;
    } else await store.write("delete_memory_spool", { id: spool.id });
  }
  const maxBatch = modelCaller ? 5 : 25;
  let remainingRows = 500;
  let remainingBytes = 2 * 1024 * 1024;
  let after = "";
  while (captured < maxBatch && remainingRows > 0 && remainingBytes > 0) {
    const slice = captureSlice.parse(
      await store.request("read_memory_capture_slice", {
        nowMs,
        settleMs: memorySettleMs(settings),
        remainingRows,
        remainingBytes,
        after,
      }),
    );
    if (!slice) break;
    const current = readMemorySettings();
    if (!current.enabled || !current.learning) break;
    const { threadId, expectedCursor, cursor, projectId } = slice;
    remainingRows -= slice.rows;
    remainingBytes -= slice.bytes;
    after = threadId;
    const { text } = slice;
    const updatedAt = new Date(nowMs).toISOString();
    if (text.length < 8) {
      await store.write("set_memory_thread_state", { threadId, cursor, expectedCursor, updatedAt });
      continue;
    }
    try {
      if (
        await ingestText(store, {
          origin: "thread",
          expectedCursor,
          cursor,
          text,
          threadId,
          projectId,
          nowMs,
        })
      )
        captured += 1;
    } catch (error) {
      console.error("[memory] capture failed:", error);
      await store.write("set_memory_thread_state", {
        threadId,
        expectedCursor,
        updatedAt,
        nextAttemptAt: new Date(nowMs + 10 * 60_000).toISOString(),
      });
    }
  }
  return { captured, spooled };
}

async function ingestText(
  store: ReturnType<typeof bindNativeStorage>,
  input: {
    origin: "thread" | "spool";
    spoolId?: string;
    expectedCursor?: number;
    cursor?: number;
    text: string;
    threadId: string | null;
    projectId: string | null;
    nowMs: number;
    allowModelFailureFallback?: boolean;
  },
): Promise<boolean> {
  const settings = readMemorySettings();
  if (
    !settings.enabled ||
    !settings.learning ||
    (input.origin === "spool" && settings.deletePolicy !== "spool")
  )
    return false;
  const analyzed = await analyzeMemoryObservations(store, "user", input.text);
  if (!analyzed.valid || analyzed.shouldCallModel === undefined)
    throw new Error("Native memory analysis returned an invalid response.");
  let observations = analyzed.observations;
  if (modelCaller !== undefined && analyzed.shouldCallModel) {
    const current = readMemorySettings();
    if (
      !current.enabled ||
      !current.learning ||
      (input.origin === "spool" && current.deletePolicy !== "spool")
    )
      return false;
    try {
      const raw = await modelCaller.complete({
        projectId: input.projectId,
        purpose: "capture",
        prompt: `${MEMORY_EXTRACT_PROMPT}\n\n${input.text}`,
      });
      const parsed = await analyzeMemoryObservations(store, "model", raw);
      if (parsed.valid) {
        observations = parsed.observations;
      } else {
        console.warn("[memory] capture model returned invalid JSON; falling back to rules");
      }
    } catch (error) {
      if (!input.allowModelFailureFallback) throw error;
      console.error("[memory] model capture skipped:", error);
    }
  }
  store.assertOwner();
  const currentSettings = readMemorySettings();
  if (
    !currentSettings.enabled ||
    !currentSettings.learning ||
    (input.origin === "spool" && currentSettings.deletePolicy !== "spool")
  )
    return false;
  return z.boolean().parse(
    await store.request("capture_memory", {
      origin: input.origin,
      spoolId: input.spoolId,
      expectedCursor: input.expectedCursor,
      cursor: input.cursor,
      observations: sanitizedObservations(observations),
      threadId: input.threadId,
      projectId: input.projectId,
      repoKey: readMemoryRepoKey(input.projectId),
      now: new Date(input.nowMs).toISOString(),
    }),
  );
}

export async function memorySearch(query: string, projectId?: string): Promise<MemoryEntry[]> {
  if (!readMemorySettings().enabled) return [];
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const rows = await listMemory(projectId ?? HOME_PROJECT_ID);
  const matches = rows.filter((entry) =>
    `${entry.summary}\n${entry.body}\n${entry.quote ?? ""}`.toLowerCase().includes(needle),
  );
  const top = matches.slice(0, 8);
  await recordMemoryUsage(top.map((entry) => entry.id));
  return top;
}
