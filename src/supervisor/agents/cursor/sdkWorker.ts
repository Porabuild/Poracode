#!/usr/bin/env node

/**
 * Isolated runtime for a user-installed `@cursor/sdk`.
 *
 * This entry is built as a self-contained ESM helper and can run either next
 * to the native supervisor or after being staged into WSL. The SDK itself is
 * never bundled: discovery and dynamic import happen in this process, where
 * platform-specific optional packages and the target login-shell environment
 * are valid.
 */
import { createInterface } from "node:readline";
import type {
  CursorSdkInteractionUpdate,
  CursorSdkMessage,
  CursorSdkRunResult,
} from "./sdkProtocol";
import {
  CURSOR_SDK_WORKER_PROTOCOL_VERSION,
  type CursorSdkWorkerAgentMessage,
  type CursorSdkWorkerEvent,
  type CursorSdkWorkerInitializeParams,
  type CursorSdkWorkerInitializeResult,
  type CursorSdkWorkerModelsListParams,
  type CursorSdkWorkerModelSelection,
  type CursorSdkWorkerProbeResult,
  type CursorSdkWorkerRequest,
  type CursorSdkWorkerSendOptions,
  type CursorSdkWorkerStartInput,
  type CursorSdkWorkerStartResult,
  type CursorSdkWorkerSteerResult,
  type CursorSdkWorkerWireMessage,
} from "./sdkWorkerProtocol";
import {
  asWorkerRecord,
  CursorSdkWorkerDiagnostics,
  WorkerDiagnosticError,
} from "./sdkWorkerDiagnostics";
import {
  CursorSdkWorkerRuntime,
  disposeCursorSdkAgent,
  openCursorSdkAgent,
  type RuntimeAgent,
  type RuntimeRun,
} from "./sdkWorkerRuntime";
import { readCursorSdkEnvironmentKey } from "./sdkLoaderSupport";
import { probeCursorSdkAccountEmail } from "./sdkAccount";
import { cursorSdkGuiCapabilities } from "./sdkModels";
import {
  forgetCursorSdkInstallPin,
  readCursorSdkInstallPin,
  recordCursorSdkInstallPin,
  shouldRecordCursorSdkInstall,
} from "./sdkInstallPin";
import { installCursorSdkCancellationHandler } from "./sdkCancellation";

installCursorSdkCancellationHandler();

// stdout is a protocol channel, while provider-native console output can carry
// credentials or arbitrary non-JSON text. SDK failures are returned through
// sanitized RPC errors, so suppress console output before importing the
// external package.
for (const method of ["log", "info", "debug", "warn", "error"] as const) {
  console[method] = () => undefined;
}

interface ActiveRun {
  requestId: string;
  run: RuntimeRun;
}

const sdkRuntime = new CursorSdkWorkerRuntime();
const diagnostics = new CursorSdkWorkerDiagnostics();
let agent: RuntimeAgent | undefined;
let agentCwd: string | undefined;
let agentApiKey: string | undefined;
let agentModel: CursorSdkWorkerModelSelection | undefined;
let activeRun: ActiveRun | undefined;
let startInFlight = false;
let disposed = false;
const workerMethods = new Set([
  "initialize",
  "start",
  "summarize",
  "steer",
  "cancel",
  "reload",
  "messages.list",
  "models.list",
  "dispose",
]);

const readline = createInterface({
  input: process.stdin,
  crlfDelay: Number.POSITIVE_INFINITY,
});

emit({
  type: "ready",
  protocolVersion: CURSOR_SDK_WORKER_PROTOCOL_VERSION,
});

readline.on("line", (line) => {
  if (!line.trim()) return;
  void handleLine(line);
});

readline.on("close", () => {
  void disposeRuntime();
});

async function handleLine(line: string): Promise<void> {
  let request: CursorSdkWorkerRequest;
  try {
    request = parseRequest(line);
  } catch {
    // A malformed line has no trustworthy request id, so it cannot receive a
    // correlated response. Keep the worker alive for subsequent valid input.
    return;
  }

  try {
    const result = await dispatch(request);
    respondOk(request.id, result);
  } catch (error) {
    respondError(request.id, error);
  }
}

async function dispatch(request: CursorSdkWorkerRequest): Promise<unknown> {
  if (disposed && request.method !== "dispose") {
    throw new WorkerDiagnosticError("worker_disposed", "The Grok Build SDK worker is disposed.");
  }

  switch (request.method) {
    case "initialize":
      return initialize(request.params);
    case "start":
      return startRun(request.id, request.params);
    case "summarize":
      return summarizeRun(request.id);
    case "steer":
      return steerRun(request.params.runId, request.params.text);
    case "cancel":
      return cancelRun(request.params.runId);
    case "reload":
      await requireAgent().reload();
      return {};
    case "messages.list":
      return listMessages(request.params);
    case "models.list":
      return request.params.nativeDiscovery
        ? discoverNativeModels(request.params)
        : listModels(request.params);
    case "dispose":
      await disposeRuntime();
      return {};
  }
}

async function initialize(
  params: CursorSdkWorkerInitializeParams,
): Promise<CursorSdkWorkerInitializeResult> {
  if (agent) {
    throw new WorkerDiagnosticError(
      "already_initialized",
      "The Grok Build SDK worker already owns an agent.",
    );
  }
  const apiKey = params.apiKey?.trim() || readCursorSdkEnvironmentKey(process.env);
  diagnostics.rememberSecret(apiKey);
  diagnostics.rememberMcpSecrets(params.createOptions.mcpServers);
  const cwd = firstCwd(params.createOptions.local.cwd);
  const loaded = await sdkRuntime.load(params.sdk, cwd, apiKey);
  if (!params.resumeAgentId) {
    await sdkRuntime.prepareModelSelection(params.createOptions.model, apiKey);
  }
  await sdkRuntime.prepareLocalStore(cwd);
  const options = {
    ...params.createOptions,
    // Max Mode travels on the public selection field; without a live catalog
    // (resumed threads) qualification no-ops here and the first send
    // re-qualifies once the catalog answers.
    ...(params.createOptions.model
      ? { model: sdkRuntime.qualifyModelSelection(params.createOptions.model) }
      : {}),
    ...(apiKey ? { apiKey } : {}),
  };
  let opened: Awaited<ReturnType<typeof openCursorSdkAgent>>;
  try {
    opened = await openCursorSdkAgent(loaded, options, params.resumeAgentId);
    if (!opened.agent || typeof opened.agent.agentId !== "string" || !opened.agent.agentId) {
      throw new WorkerDiagnosticError(
        "module_api_incompatible",
        "The installed Grok Build SDK returned an invalid agent handle.",
      );
    }
  } catch (error) {
    await sdkRuntime.disposeLocalStore();
    throw error;
  }
  agent = opened.agent;
  agentCwd = cwd;
  agentApiKey = apiKey;
  agentModel = agent.model ?? params.createOptions.model;
  const loadedVersion = sdkRuntime.metadata.sdkVersion;
  return {
    agentId: agent.agentId,
    ...(agent.model ? { model: agent.model } : {}),
    ...(typeof loaded.getDefaultSdkStateRoot === "function"
      ? { stateRoot: loaded.getDefaultSdkStateRoot(cwd) }
      : {}),
    ...(opened.recoveredExisting ? { recoveredExisting: true } : {}),
    ...(typeof agent.summarize === "function" ? { supportsSummarize: true } : {}),
    ...(loadedVersion && loadedVersion !== "unknown" ? { sdkVersion: loadedVersion } : {}),
  };
}

/**
 * Shared run launch for `start` and `summarize`: one busy guard, one
 * `activeRun`, one `pumpRun` loop. `launch` performs the SDK call that
 * produces the run handle; `onAccepted` runs once the run id is known (used
 * to flush deltas that arrived before `send` resolved).
 */
async function launchRun(
  requestId: string,
  launch: () => Promise<RuntimeRun>,
  onAccepted?: (runId: string) => void,
): Promise<CursorSdkWorkerStartResult> {
  if (activeRun || startInFlight) {
    throw new WorkerDiagnosticError(
      "agent_busy",
      "The Grok Build SDK agent already has an active run.",
    );
  }
  startInFlight = true;
  try {
    const run = await launch();
    if (!run || typeof run.id !== "string" || !run.id) {
      throw new WorkerDiagnosticError(
        "module_api_incompatible",
        "The installed Grok Build SDK returned an invalid run handle.",
      );
    }
    const runId = run.id;
    activeRun = { requestId, run };
    onAccepted?.(runId);
    void pumpRun(activeRun);
    return { runId };
  } finally {
    startInFlight = false;
  }
}

async function startRun(
  requestId: string,
  input: CursorSdkWorkerStartInput,
): Promise<CursorSdkWorkerStartResult> {
  const currentAgent = requireAgent();
  diagnostics.rememberMcpSecrets(input.options?.mcpServers);
  const bufferedDeltas: unknown[] = [];
  let runId: string | undefined;
  return launchRun(
    requestId,
    async () => {
      const model = input.options?.model ?? currentAgent.model ?? agentModel;
      await sdkRuntime.prepareModelSelection(model, agentApiKey);
      const options: CursorSdkWorkerSendOptions & {
        onDelta: (args: { update: unknown }) => void;
      } = {
        ...(input.options ?? {}),
        // The resolved selection is always sent qualified so a send without a
        // per-send override still qualifies a model resumed before the catalog
        // was available.
        ...(model ? { model: sdkRuntime.qualifyModelSelection(model) } : {}),
        onDelta: ({ update }) => {
          const transportUpdate = sanitizeInteractionUpdate(update);
          if (runId) {
            emitRunEvent({
              type: "delta",
              requestId,
              runId,
              update: transportUpdate,
            });
          } else {
            bufferedDeltas.push(transportUpdate);
          }
        },
      };
      const run = await currentAgent.send(input.message, options);
      runId = run?.id;
      agentModel = model;
      return run;
    },
    (acceptedRunId) => {
      for (const update of bufferedDeltas) {
        emitRunEvent({
          type: "delta",
          requestId,
          runId: acceptedRunId,
          update: update as CursorSdkInteractionUpdate,
        });
      }
    },
  );
}

/**
 * `agent.summarize()` (1.2.0) issues no `onDelta` stream, so there is nothing
 * to buffer: the normalized `summary`/`task` lifecycle arrives through
 * `run.stream()` like any other run.
 */
async function summarizeRun(requestId: string): Promise<CursorSdkWorkerStartResult> {
  const currentAgent = requireAgent();
  if (typeof currentAgent.summarize !== "function") {
    throw new WorkerDiagnosticError(
      "summarize_unsupported",
      "Summarizing a Grok Build SDK conversation requires @cursor/sdk 1.2.0 or later.",
    );
  }
  return launchRun(requestId, () => currentAgent.summarize!());
}

/**
 * The SDK redundantly echoes prompt images in `user-message-appended`. The
 * host only consumes the echoed text, and forwarding base64 attachments can
 * needlessly exceed the bounded JSON-lines transport after SDK acceptance.
 */
function sanitizeInteractionUpdate(update: unknown): CursorSdkInteractionUpdate {
  const candidate = update as CursorSdkInteractionUpdate;
  if (candidate?.type !== "user-message-appended") return candidate;
  return {
    type: "user-message-appended",
    userMessage: {
      type: "user_message",
      session_id: candidate.userMessage.session_id,
      text: candidate.userMessage.text,
    },
  };
}

async function pumpRun(active: ActiveRun): Promise<void> {
  const { requestId, run } = active;
  try {
    for await (const message of run.stream()) {
      emitRunEvent({
        type: "message",
        requestId,
        runId: run.id,
        message: message as CursorSdkMessage,
      });
    }
    const result = await run.wait();
    emitRunEvent({
      type: "result",
      requestId,
      runId: run.id,
      result: diagnostics.sanitizeRunResult(result as CursorSdkRunResult),
    });
  } catch (error) {
    emitRunEvent({
      type: "run-error",
      requestId,
      runId: run.id,
      error: diagnostics.serializeError(error),
    });
  } finally {
    if (activeRun?.run === run) activeRun = undefined;
  }
}

async function steerRun(runId: string, text: string): Promise<CursorSdkWorkerSteerResult> {
  const run = activeRun?.run;
  if (!run || run.id !== runId || typeof run.steer !== "function") return "revert_to_followup";
  // 1.4.0 widened `SteerAckOutcome` with `{ outcome: "queued", run? }` for cloud
  // runs; local `LocalRun.steer` only resolves `"complete_delivered"` or
  // `"revert_to_followup"`, so reject unexpected object shapes rather than
  // silently resending a server-queued turn.
  const result = await run.steer(text);
  if (result !== "complete_delivered" && result !== "revert_to_followup") {
    throw new WorkerDiagnosticError(
      "module_api_incompatible",
      "The Grok Build SDK returned an invalid steering acknowledgement.",
    );
  }
  return result;
}

async function cancelRun(requestedRunId?: string): Promise<{ cancelled: boolean }> {
  const active = activeRun;
  if (!active) return { cancelled: false };
  if (requestedRunId && requestedRunId !== active.run.id) {
    throw new WorkerDiagnosticError(
      "run_not_active",
      `Run ${requestedRunId} is not the active Grok Build SDK run.`,
    );
  }
  await active.run.cancel();
  return { cancelled: true };
}

async function listMessages(input: {
  limit?: number;
  offset?: number;
}): Promise<CursorSdkWorkerAgentMessage[]> {
  const currentAgent = requireAgent();
  const cwd = currentAgentCwd();
  return sdkRuntime.module!.Agent.messages.list(currentAgent.agentId, {
    runtime: "local",
    cwd,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
  });
}

async function discoverNativeModels(
  input: CursorSdkWorkerModelsListParams,
): Promise<CursorSdkWorkerProbeResult> {
  const pinnedRoot = readCursorSdkInstallPin();
  try {
    const result = await listModels({
      ...input,
      sdk: { ...input.sdk, ...(pinnedRoot ? { pinnedRoot, pinFallbackOnly: true } : {}) },
    });
    return { ...result, capabilities: cursorSdkGuiCapabilities(result.models) };
  } catch (error) {
    if (error instanceof WorkerDiagnosticError && error.code === "package_missing") {
      forgetCursorSdkInstallPin();
    }
    throw error;
  } finally {
    const { packageRoot, source, sdkVersion } = sdkRuntime.metadata;
    if (packageRoot && shouldRecordCursorSdkInstall(source)) {
      recordCursorSdkInstallPin({ packageRoot, source, version: sdkVersion });
    }
  }
}

async function listModels(
  input: CursorSdkWorkerModelsListParams,
): Promise<CursorSdkWorkerProbeResult> {
  if (input.installOnly) {
    // The host gives package detection a dedicated worker. Strip keys before
    // importing the module, including keys supplied by a WSL login shell.
    for (const name of Object.keys(process.env)) {
      if (/^(?:CURSOR|GROK_BUILD)_API_KEY$/i.test(name)) delete process.env[name];
    }
    await sdkRuntime.load(input.sdk, input.projectCwd);
    return { models: [], ...sdkRuntime.metadata };
  }
  const apiKey = input.apiKey?.trim() || readCursorSdkEnvironmentKey(process.env);
  diagnostics.rememberSecret(apiKey);
  const loaded = sdkRuntime.module ?? (await sdkRuntime.load(input.sdk, input.projectCwd, apiKey));
  const models = await loaded.Cursor.models.list(apiKey ? { apiKey } : undefined);
  sdkRuntime.setModelCatalog(models);
  const authenticatedAs = await probeCursorSdkAccountEmail(loaded.Cursor, apiKey);
  return {
    models,
    ...sdkRuntime.metadata,
    ...(authenticatedAs ? { authenticatedAs } : {}),
  };
}

async function disposeRuntime(): Promise<void> {
  if (disposed) return;
  disposed = true;
  const run = activeRun?.run;
  activeRun = undefined;
  if (run) {
    try {
      await run.cancel();
    } catch {
      // Best effort: close the agent even if the already-terminal run rejects.
    }
  }
  const currentAgent = agent;
  agent = undefined;
  agentCwd = undefined;
  agentApiKey = undefined;
  agentModel = undefined;
  if (currentAgent) {
    await disposeCursorSdkAgent(currentAgent);
  }
  await sdkRuntime.disposeLocalStore();
}

function requireAgent(): RuntimeAgent {
  if (!agent) {
    throw new WorkerDiagnosticError(
      "not_initialized",
      "Initialize the Grok Build SDK worker before using an agent operation.",
    );
  }
  return agent;
}

function currentAgentCwd(): string {
  return agentCwd ?? process.cwd();
}

function firstCwd(cwd: string | string[]): string {
  return Array.isArray(cwd) ? (cwd[0] ?? process.cwd()) : cwd;
}

function parseRequest(line: string): CursorSdkWorkerRequest {
  const parsed: unknown = JSON.parse(line);
  const record = asWorkerRecord(parsed);
  if (
    record?.type !== "request" ||
    typeof record.id !== "string" ||
    typeof record.method !== "string" ||
    !workerMethods.has(record.method) ||
    !asWorkerRecord(record.params)
  ) {
    throw new WorkerDiagnosticError("protocol_error", "Invalid Grok Build SDK worker request.");
  }
  return parsed as CursorSdkWorkerRequest;
}

function respondOk(id: string, result: unknown): void {
  emit({ type: "response", id, ok: true, result: diagnostics.sanitizePayload(result) });
}

function respondError(id: string, error: unknown): void {
  emit({
    type: "response",
    id,
    ok: false,
    error: diagnostics.serializeError(error, sdkRuntime.resolvedMetadata),
  });
}

function emitRunEvent(event: CursorSdkWorkerEvent): void {
  emit({ type: "event", event: diagnostics.sanitizePayload(event) });
}

function emit(message: CursorSdkWorkerWireMessage): void {
  process.stdout.write(`${safeStringify(message)}\n`);
}

function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, candidate: unknown) => {
    if (typeof candidate === "bigint") return candidate.toString();
    if (candidate && typeof candidate === "object") {
      if (seen.has(candidate)) return "[Circular]";
      seen.add(candidate);
    }
    return candidate;
  });
}
