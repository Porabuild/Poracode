import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tryExecuteAsyncDatabaseOp } from "@/host/db/asyncWrites";
import { dbGetProject, dbGetThread } from "@/host/db/projectsThreads";
import { setMemoryThreadDeleteHook } from "@/host/db/memoryDeleteHook";
import {
  dbCountMemoryEntries,
  dbCountOpenSuggestions,
  dbCountPendingCandidates,
  dbDeleteMemoryEntry,
  dbDeleteMemorySuggestion,
  dbDeleteMemorySpool,
  dbGetMemoryDreamRun,
  dbGetMemoryEntry,
  dbGetMemorySuggestion,
  dbSetMemoryMeta,
  dbGetMemoryThreadState,
  dbInsertMemoryDreamRun,
  dbLatestMemoryDream,
  dbListMemoryEntries,
  dbListMemorySpool,
  dbListMemorySuggestions,
  dbListPendingCandidates,
  dbListThreadsWithPendingMemoryItems,
  dbMarkMemoryDreamUndone,
  dbMemoryMeta,
  dbReadMemoryTranscript,
  dbSetCandidateStatus,
  dbSetMemoryThreadState,
  dbSpoolMemoryCapture,
  dbTouchMemoryEntries,
  dbUpsertMemoryEntry,
  dbUpsertMemorySuggestion,
} from "@/host/db/memoryStore";
import { isValidSkillName } from "@/shared/contracts/skill";
import { isHomeProjectId } from "@/shared/homeScope";
import {
  memoryCommandPayloadSchema,
  memorySettleMs,
  type MemoryCommandPayload,
  type MemoryEntry,
  type MemoryStatus,
  type MemoryThreadMode,
} from "@/shared/memory";
import {
  dreamMemories,
  listScopedMemoryEntriesForProject,
  rememberObservations,
  userMemoryEntry,
} from "./apply";
import {
  MEMORY_DREAM_PROMPT,
  MEMORY_EXTRACT_PROMPT,
  observationsFromUserLines,
  parseDreamConsolidationWithStatus,
  redactSecrets,
  renderMemoryPromptWithIds,
  transcriptFromItems,
} from "./logic";
import { readMemorySettings } from "./settingsReader";
import { exportMemorySyncState, mergeMemorySyncState } from "./sync";

export interface MemoryModelCaller {
  complete(input: {
    projectId: string | null;
    purpose: "capture" | "dream";
    prompt: string;
  }): Promise<string>;
}

let modelCaller: MemoryModelCaller | undefined;
let dreamFlight: ReturnType<typeof runDream> | null = null;
const undoFlights = new Map<string, Promise<{ ok: boolean }>>();

export function setMemoryModelCaller(caller: MemoryModelCaller | undefined): void {
  modelCaller = caller;
}

export function getMemoryModelCaller(): MemoryModelCaller | undefined {
  return modelCaller;
}

/**
 * Cluster 3 writes go through the Rust writer when a writer child owns this
 * database. `false` means no writer is active (in-memory/test databases), so
 * the caller keeps the synchronous store as fallback.
 */
async function routeMemoryWrite(op: string, params: Record<string, unknown>): Promise<boolean> {
  const routed = await tryExecuteAsyncDatabaseOp(op, params);
  return routed.routed;
}

export function spoolThreadBeforeDelete(threadId: string): void {
  const settings = readMemorySettings();
  if (!settings.enabled || !settings.learning || settings.deletePolicy !== "spool") return;
  const thread = dbGetThread(threadId);
  if (thread?.parentThreadId) return;
  const state = dbGetMemoryThreadState(threadId);
  if (state.mode === "incognito" || state.mode === "recall") return;
  const text = transcriptFromItems(dbReadMemoryTranscript(threadId, state.cursor));
  if (text.length < 8) return;
  dbSpoolMemoryCapture({
    threadId,
    projectId: thread?.projectId ?? null,
    text,
    createdAt: new Date().toISOString(),
  });
}

export function installMemoryDeleteHook(): void {
  setMemoryThreadDeleteHook(spoolThreadBeforeDelete);
}

export function prepareLaunchMemory(
  threadId: string | undefined,
  projectId: string | undefined,
): { instructions: string; entryIds: string[] } | undefined {
  const settings = readMemorySettings();
  if (!settings.enabled) return undefined;
  if (threadId) {
    const mode = dbGetMemoryThreadState(threadId).mode;
    if (mode === "incognito") return undefined;
  }
  const entries = listScopedMemoryEntriesForProject(projectId);
  const rendered = renderMemoryPromptWithIds(entries, settings, Date.now());
  return rendered ? { instructions: rendered.prompt, entryIds: rendered.entryIds } : undefined;
}

export function recordMemoryUsage(entryIds: readonly string[]): void {
  dbTouchMemoryEntries(entryIds, new Date().toISOString());
}

export async function handleMemoryCommand(payload: MemoryCommandPayload): Promise<unknown> {
  const command = memoryCommandPayloadSchema.parse(payload);
  const now = new Date().toISOString();
  switch (command.action) {
    case "status":
      return memoryStatus(command.threadId, command.projectId);
    case "list":
      return command.projectId
        ? listScopedMemoryEntriesForProject(command.projectId)
        : dbListMemoryEntries();
    case "save": {
      const entry = userMemoryEntry({
        ...(command.entry.id ? { id: command.entry.id } : {}),
        scope: command.entry.scope,
        projectId: command.entry.projectId ?? null,
        repoKey: command.entry.repoKey ?? null,
        category: command.entry.category,
        summary: command.entry.summary,
        body: command.entry.body,
        polarity: command.entry.polarity,
        pinned: command.entry.pinned,
        quote: command.entry.quote ?? null,
        now,
      });
      if (entry.summary.length === 0) throw new Error("Memory text is empty.");
      if (!(await routeMemoryWrite("upsert_memory_entry", { entry }))) {
        dbUpsertMemoryEntry(entry);
      }
      return dbGetMemoryEntry(entry.id);
    }
    case "delete": {
      const input = { id: command.id, deletedAt: now, recordTombstone: true };
      if (!(await routeMemoryWrite("delete_memory_entry", input))) {
        dbDeleteMemoryEntry(command.id, now, true);
      }
      return { ok: true };
    }
    case "thread-mode": {
      const input = {
        threadId: command.threadId,
        mode: command.mode,
        updatedAt: now,
      };
      if (!(await routeMemoryWrite("set_memory_thread_state", input))) {
        dbSetMemoryThreadState(input);
      }
      return { mode: command.mode };
    }
    case "dream":
      return (dreamFlight ??= runDream(now, true).finally(() => {
        dreamFlight = null;
      }));
    case "undo":
      if (dreamFlight) throw new Error("Wait for the current Dream run to finish before undoing.");
      return undoDream(command.runId);
    case "suggestions":
      return dbListMemorySuggestions(command.projectId);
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
      const merged = mergeMemorySyncState(command.state, command.projectRepoKeys);
      return { synced: true, ...merged };
    }
  }
}

function memoryStatus(threadId: string | undefined, projectId: string | undefined): MemoryStatus {
  const settings = readMemorySettings();
  const dream = dbLatestMemoryDream();
  const mode: MemoryThreadMode | null = threadId ? dbGetMemoryThreadState(threadId).mode : null;
  const entryCount = projectId
    ? listScopedMemoryEntriesForProject(projectId).length
    : dbCountMemoryEntries();
  return {
    enabled: settings.enabled,
    learning: settings.learning,
    syncEnabled: settings.syncEnabled,
    captureTiming: settings.captureTiming,
    pendingCandidates: dbCountPendingCandidates(),
    entryCount,
    suggestionCount: dbCountOpenSuggestions(),
    lastDreamAt: dream.finishedAt,
    lastDreamSummary: dream.report,
    lastDreamRunId: dream.id,
    lastDreamCounts: dream.counts,
    threadMode: mode,
  };
}

const MAX_DREAM_EXISTING = 100;
const MAX_DREAM_CANDIDATES = 60;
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
  return (dreamFlight ??= runDream(now, false).finally(() => {
    dreamFlight = null;
  }));
}

async function runDream(now: string, manual = false): Promise<{ report: string; runId: string }> {
  const settings = readMemorySettings();
  let consolidated: ReturnType<typeof parseDreamConsolidationWithStatus>["observations"] = [];
  let retireIds: string[] = [];
  let reviewedCandidateIds: string[] = [];
  const pending = dbListPendingCandidates();
  const existingEntries = dbListMemoryEntries();
  if (modelCaller && (pending.length > 0 || (manual && existingEntries.length >= 2))) {
    const pendingItems = pending.slice(0, MAX_DREAM_CANDIDATES).map((item) => ({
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
    const existingItems = existingEntries.slice(0, MAX_DREAM_EXISTING).map((entry) => ({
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
    const candidateProjectId =
      pending
        .map((item) => item.projectId)
        .find((id): id is string => Boolean(id && dbGetProject(id))) ??
      existingEntries
        .map((entry) => entry.projectId)
        .find((id): id is string => Boolean(id && dbGetProject(id))) ??
      null;
    const raw = await modelCaller.complete({
      projectId: candidateProjectId,
      purpose: "dream",
      prompt: `${MEMORY_DREAM_PROMPT}\n\nExisting:\n${JSON.stringify(existing)}\n\nPending:\n${candidatesJson}`,
    });
    const parsed = parseDreamConsolidationWithStatus(raw);
    if (!parsed.valid) {
      throw new Error("Dream model returned an invalid response.");
    }
    consolidated = parsed.observations;
    retireIds = parsed.retireIds.filter((id) => existing.some((entry) => entry.id === id));
    reviewedCandidateIds = fittedPending.map((item) => item.id);
  }
  const outcome = dreamMemories(settings, now, consolidated, retireIds, reviewedCandidateIds);
  const runId = randomUUID();
  const run = {
    id: runId,
    startedAt: now,
    finishedAt: now,
    report: outcome.report,
    undo: JSON.stringify({
      restore: outcome.restore,
      createdIds: outcome.createdIds,
      suggestionIds: outcome.suggestionIds,
      candidateIds: outcome.candidateIds,
    }),
    undone: false,
  };
  if (!(await routeMemoryWrite("insert_memory_dream_run", { run }))) {
    dbInsertMemoryDreamRun(run);
  }
  if (
    !(await routeMemoryWrite("set_memory_meta", {
      key: "lastDreamAt",
      value: now,
    }))
  ) {
    dbSetMemoryMeta("lastDreamAt", now);
  }
  return { report: outcome.report, runId };
}

async function undoDream(runId: string): Promise<{ ok: boolean }> {
  const inFlight = undoFlights.get(runId);
  if (inFlight) return inFlight;
  const flight = runUndoDream(runId).finally(() => {
    if (undoFlights.get(runId) === flight) undoFlights.delete(runId);
  });
  undoFlights.set(runId, flight);
  return flight;
}

async function runUndoDream(runId: string): Promise<{ ok: boolean }> {
  const run = dbGetMemoryDreamRun(runId);
  if (!run || run.undone || !run.undo) return { ok: false };
  const snapshot = JSON.parse(run.undo) as {
    restore?: MemoryEntry[];
    createdIds?: string[];
    suggestionIds?: string[];
    candidateIds?: string[];
  };
  const now = new Date().toISOString();
  const changedAfterDream = (updatedAt: string | undefined, locked: boolean | undefined) =>
    locked === true && updatedAt !== undefined && updatedAt > run.startedAt;
  for (const id of snapshot.createdIds ?? []) {
    const current = dbGetMemoryEntry(id);
    if (changedAfterDream(current?.updatedAt, current?.lockedByUser)) continue;
    if (
      !(await routeMemoryWrite("delete_memory_entry", {
        id,
        deletedAt: now,
        recordTombstone: true,
      }))
    ) {
      dbDeleteMemoryEntry(id, now, true);
    }
  }
  for (const entry of snapshot.restore ?? []) {
    const current = dbGetMemoryEntry(entry.id);
    if (changedAfterDream(current?.updatedAt, current?.lockedByUser)) continue;
    const restored = { ...entry, updatedAt: now };
    if (!(await routeMemoryWrite("upsert_memory_entry", { entry: restored }))) {
      dbUpsertMemoryEntry(restored);
    }
  }
  for (const id of snapshot.suggestionIds ?? []) {
    if (!(await routeMemoryWrite("delete_memory_suggestion", { id }))) {
      dbDeleteMemorySuggestion(id);
    }
  }
  for (const id of snapshot.candidateIds ?? []) {
    if (
      !(await routeMemoryWrite("set_memory_candidate_status", {
        id,
        status: "pending",
      }))
    ) {
      dbSetCandidateStatus(id, "pending");
    }
  }
  if (!(await routeMemoryWrite("mark_memory_dream_undone", { id: runId }))) {
    dbMarkMemoryDreamUndone(runId);
  }
  return { ok: true };
}

async function decideSuggestion(
  command: Extract<MemoryCommandPayload, { action: "suggestion" }>,
  now: string,
): Promise<{ ok: boolean; path?: string }> {
  const suggestion = dbGetMemorySuggestion(command.id);
  if (!suggestion) return { ok: false };
  if (command.decision === "dismiss") {
    const dismissed: Parameters<typeof dbUpsertMemorySuggestion>[0] = {
      ...suggestion,
      status: "dismissed",
      updatedAt: now,
    };
    if (
      !(await routeMemoryWrite("upsert_memory_suggestion", {
        suggestion: dismissed,
      }))
    ) {
      dbUpsertMemorySuggestion(dismissed);
    }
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
  const path = writeSkillFile({ name, body, scope, availability, projectId });
  const approved: Parameters<typeof dbUpsertMemorySuggestion>[0] = {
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
  if (
    !(await routeMemoryWrite("upsert_memory_suggestion", {
      suggestion: approved,
    }))
  ) {
    dbUpsertMemorySuggestion(approved);
  }
  return { ok: true, path };
}

function writeSkillFile(input: {
  name: string;
  body: string;
  scope: "global" | "project";
  availability: "shared" | "poracode";
  projectId: string | null;
}): string {
  const folder = input.availability === "shared" ? ".agents" : ".poracode";
  let root = join(homedir(), folder, "skills", input.name);
  if (input.scope === "project") {
    if (!input.projectId || isHomeProjectId(input.projectId)) {
      throw new Error("Pick a project for a project skill.");
    }
    const project = dbGetProject(input.projectId);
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

/**
 * B4: one capture pass runs synchronously between model await points. Bound how
 * much pending transcript it can drain, so enabling Memory on an existing
 * profile does not block one 20 s tick on every historical thread.
 */
const MAX_CAPTURE_PASS_ROWS = 500;
const MAX_CAPTURE_PASS_BYTES = 2 * 1024 * 1024;

interface TranscriptSlice {
  items: ReturnType<typeof dbReadMemoryTranscript>;
  bytes: number;
}

function transcriptItemBytes(item: TranscriptSlice["items"][number]): number {
  return (item.payload?.length ?? 0) + (item.streamText?.length ?? 0) + 16;
}

/** Take at most the remaining row/byte budget, never splitting the pass cap. */
function takeTranscriptSlice(
  items: ReturnType<typeof dbReadMemoryTranscript>,
  remainingRows: number,
  remainingBytes: number,
): TranscriptSlice | null {
  if (items.length === 0 || remainingRows <= 0 || remainingBytes <= 0) return null;
  const selected: TranscriptSlice["items"] = [];
  let bytes = 0;
  for (const item of items) {
    if (selected.length >= remainingRows) break;
    const size = transcriptItemBytes(item);
    if (selected.length > 0 && bytes + size > remainingBytes) break;
    selected.push(item);
    bytes += size;
  }
  return selected.length > 0 ? { items: selected, bytes } : null;
}

let captureFlight: Promise<{ captured: number; spooled: number }> | null = null;

export async function runMemoryCapturePass(
  nowMs = Date.now(),
): Promise<{ captured: number; spooled: number }> {
  if (captureFlight) return captureFlight;
  captureFlight = captureOnce(nowMs).finally(() => {
    captureFlight = null;
  });
  return captureFlight;
}

async function captureOnce(nowMs: number): Promise<{ captured: number; spooled: number }> {
  const settings = readMemorySettings();
  if (!settings.enabled || !settings.learning) return { captured: 0, spooled: 0 };
  let captured = 0;
  let spooled = 0;
  for (const spool of dbListMemorySpool()) {
    if (settings.deletePolicy === "spool") {
      await ingestText({
        text: spool.text,
        threadId: spool.threadId,
        projectId: spool.projectId,
        nowMs,
        allowModelFailureFallback: true,
      });
      spooled += 1;
    }
    if (!(await routeMemoryWrite("delete_memory_spool", { id: spool.id }))) {
      dbDeleteMemorySpool(spool.id);
    }
  }
  const settle = memorySettleMs(settings);
  const cutoffRaw = dbMemoryMeta("captureCutoffAt");
  const cutoffMs = cutoffRaw ? Date.parse(cutoffRaw) : Number.NaN;
  const maxBatch = modelCaller ? 5 : 25;
  let passRows = 0;
  let passBytes = 0;
  for (const threadId of dbListThreadsWithPendingMemoryItems()) {
    if (captured >= maxBatch) break;
    if (passRows >= MAX_CAPTURE_PASS_ROWS || passBytes >= MAX_CAPTURE_PASS_BYTES) break;
    const thread = dbGetThread(threadId);
    if (!thread || thread.parentThreadId) continue;
    const state = dbGetMemoryThreadState(thread.id);
    if (state.mode !== "learn") continue;
    if (state.nextAttemptAt && Date.parse(state.nextAttemptAt) > nowMs) continue;
    const closed =
      thread.done ||
      thread.archived ||
      thread.status === "idle" ||
      thread.status === "finished" ||
      thread.status === "inactive";
    if (!closed) continue;
    if (Number.isFinite(cutoffMs)) {
      const activityAt = Date.parse(thread.lastTurnEndedAt ?? thread.updatedAt);
      if (Number.isFinite(activityAt) && activityAt < cutoffMs) {
        const items = dbReadMemoryTranscript(thread.id, state.cursor);
        if (items.length === 0) continue;
        const slice = takeTranscriptSlice(
          items,
          MAX_CAPTURE_PASS_ROWS - passRows,
          MAX_CAPTURE_PASS_BYTES - passBytes,
        );
        if (!slice) break;
        passRows += slice.items.length;
        passBytes += slice.bytes;
        const cutoffState = {
          threadId: thread.id,
          cursor: slice.items[slice.items.length - 1]!.position,
          updatedAt: new Date(nowMs).toISOString(),
        };
        if (!(await routeMemoryWrite("set_memory_thread_state", cutoffState))) {
          dbSetMemoryThreadState(cutoffState);
        }
        continue;
      }
    }
    if (settle !== null && !thread.done && !thread.archived) {
      const ended = thread.lastTurnEndedAt ? Date.parse(thread.lastTurnEndedAt) : Number.NaN;
      if (!Number.isFinite(ended) || nowMs - ended < settle) continue;
    }
    if (settle === null && !thread.done && !thread.archived) continue;
    const items = dbReadMemoryTranscript(thread.id, state.cursor);
    if (items.length === 0) continue;
    const slice = takeTranscriptSlice(
      items,
      MAX_CAPTURE_PASS_ROWS - passRows,
      MAX_CAPTURE_PASS_BYTES - passBytes,
    );
    if (!slice) break;
    passRows += slice.items.length;
    passBytes += slice.bytes;
    const text = transcriptFromItems(slice.items);
    const cursor = slice.items[slice.items.length - 1]!.position;
    if (text.length < 8) {
      const shortState = {
        threadId: thread.id,
        cursor,
        updatedAt: new Date(nowMs).toISOString(),
      };
      if (!(await routeMemoryWrite("set_memory_thread_state", shortState))) {
        dbSetMemoryThreadState(shortState);
      }
      continue;
    }
    try {
      await ingestText({
        text,
        threadId: thread.id,
        projectId: thread.projectId,
        nowMs,
      });
      const settledState = {
        threadId: thread.id,
        cursor,
        nextAttemptAt: null,
        updatedAt: new Date(nowMs).toISOString(),
      };
      if (!(await routeMemoryWrite("set_memory_thread_state", settledState))) {
        dbSetMemoryThreadState(settledState);
      }
      captured += 1;
    } catch (error) {
      console.error("[memory] capture failed:", error);
      const retryState = {
        threadId: thread.id,
        nextAttemptAt: new Date(nowMs + 10 * 60_000).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      };
      if (!(await routeMemoryWrite("set_memory_thread_state", retryState))) {
        dbSetMemoryThreadState(retryState);
      }
    }
  }
  return { captured, spooled };
}

async function ingestText(input: {
  text: string;
  threadId: string | null;
  projectId: string | null;
  nowMs: number;
  allowModelFailureFallback?: boolean;
}): Promise<void> {
  const deterministic = observationsFromUserLines(input.text);
  const userText = input.text
    .split(/\n+/)
    .map((line) => /^user:\s*(.*)$/i.exec(line.trim())?.[1]?.trim() ?? "")
    .filter(Boolean)
    .join(" ");
  const singleCrispRule =
    deterministic.length === 1 && userText.length <= 140 && !/[.!?]\s+\S/.test(userText);
  let observations = deterministic;
  if (modelCaller !== undefined && userText.length >= 16 && !singleCrispRule) {
    try {
      const raw = await modelCaller.complete({
        projectId: input.projectId,
        purpose: "capture",
        prompt: `${MEMORY_EXTRACT_PROMPT}\n\n${input.text}`,
      });
      const parsed = parseDreamConsolidationWithStatus(raw);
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
  rememberObservations({
    observations: observations.map((observation) => ({
      ...observation,
      statement: redactSecrets(observation.statement),
      quote: observation.quote ? redactSecrets(observation.quote) : null,
    })),
    threadId: input.threadId,
    projectId: input.projectId,
    now: new Date(input.nowMs).toISOString(),
  });
}

export function memorySearch(query: string, projectId?: string): MemoryEntry[] {
  if (!readMemorySettings().enabled) return [];
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const rows = listScopedMemoryEntriesForProject(projectId);
  const matches = rows.filter((entry) =>
    `${entry.summary}\n${entry.body}\n${entry.quote ?? ""}`.toLowerCase().includes(needle),
  );
  const top = matches.slice(0, 8);
  dbTouchMemoryEntries(
    top.map((entry) => entry.id),
    new Date().toISOString(),
  );
  return top;
}
