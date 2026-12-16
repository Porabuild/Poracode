#!/usr/bin/env node
/**
 * Minimal fake ACP agent used by `probe.stress.test.ts`.
 *
 * Speaks just enough newline-delimited JSON-RPC over stdio to drive
 * `probeAcpCapabilities` through its handshake + per-model thought-level
 * probing, with timing faults injected via environment variables so each
 * stress scenario is deterministic:
 *
 *   FAKE_AGENT_NAME             optional agentInfo.name returned by initialize
 *   FAKE_INIT_MODELS            comma-separated model ids for initialize._meta.modelState
 *   FAKE_EFFORTS                comma-separated reasoning-effort values (default "low,high")
 *   FAKE_REASONING_EFFORT       "1" → advertise a {category:"model",id:"reasoning_effort"} selector
 *   FAKE_NO_EFFORT_MODELS       comma-separated models whose config snapshot omits effort
 *   FAKE_REJECT_MODEL          reject config changes to this model (leave it unprobed)
 *   FAKE_SLASH_BATCHES          JSON array of {delayMs, commands:[{name,description}]} — each
 *                               entry schedules one available_commands_update notification
 *   FAKE_SET_CONFIG_DELAY_MS    delay before answering session/set_config_option
 *   FAKE_HANG_SET_CONFIG        "1" → never answer session/set_config_option (simulates a wedged agent)
 *   FAKE_CRASH_AFTER_NEW_SESSION "1" → exit(0) immediately after answering session/new
 *   FAKE_AUTH_REQUIRED_ON_NEW     "1" → reject session/new as unauthenticated
 *   FAKE_SESSION_CLEANUP_CAPABILITY "delete" | "close" | "null" | "null-delete-close"
 *   FAKE_SESSION_CLEANUP_MARKER    path written with the received cleanup method
 *   FAKE_SESSION_CLEANUP_BEHAVIOR  "error" | "hang" → fail or wedge cleanup
 *   FAKE_SESSION_NEW_MARKER        path written after the session/new response flushes
 *   FAKE_SESSION_RESUME_CAPABILITY "1" -> advertise and handle session/resume
 *   FAKE_LOAD_CAPABILITY           "1" -> advertise and handle session/load
 *   FAKE_SESSION_OPEN_MARKER       path written with the received load/resume method
 *   FAKE_HANG_PROMPT               "1" -> hold session/prompt until session/cancel
 *   FAKE_PROMPT_EDIT_FILES         N -> emit cumulative edit updates for N files
 *   FAKE_PROMPT_EDIT_FILE_BYTES    bytes per old/new file text in edit updates
 *   FAKE_BACKGROUND_HOLD_MS        Antigravity-style background wait: session/prompt
 *                                  announces a background command, streams a reply,
 *                                  logs STATE_WAITING_FOR_TASKS to stderr, and only
 *                                  resolves (after the terminal tool_call_update)
 *                                  N ms later
 *   FAKE_BACKGROUND_HOLD_NO_SIGNAL "1" -> same, but never log the stderr diagnostic (what recent server builds do at default verbosity)
 *   FAKE_HOLD_STEER_SUPERSEDES     "1" -> when a new session/prompt arrives while a background-held
 *                                          prompt is still open, resolve the held prompt immediately
 *                                          and answer the new prompt before background work exits
 *   FAKE_HOLD_STEER_REPLY          optional text streamed in reply to a superseding prompt
 *   FAKE_PROMPT_MARKER             path written when session/prompt arrives
 *   FAKE_CANCEL_MARKER             path written when session/cancel arrives
 *   FAKE_STDOUT_TEXT               non-protocol diagnostic text written once at startup
 *   FAKE_STDERR_TEXT               diagnostic text written once at startup
 *   FAKE_SELF_DESTRUCT_MS       exit(0) after N ms regardless (test cleanup guard)
 */
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const env = process.env;
const SESSION_ID = "fake-session-1";

const models = (env.FAKE_MODELS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const initializeModels = (env.FAKE_INIT_MODELS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const efforts = (env.FAKE_EFFORTS ?? "low,high")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const slashBatches = JSON.parse(env.FAKE_SLASH_BATCHES ?? "[]");
const setConfigDelayMs = Number(env.FAKE_SET_CONFIG_DELAY_MS ?? 0);
const hangSetConfig = env.FAKE_HANG_SET_CONFIG === "1";
const crashAfterNewSession = env.FAKE_CRASH_AFTER_NEW_SESSION === "1";
const authRequiredOnNewSession = env.FAKE_AUTH_REQUIRED_ON_NEW === "1";
const sessionCleanupCapability = env.FAKE_SESSION_CLEANUP_CAPABILITY;
const sessionCleanupMarker = env.FAKE_SESSION_CLEANUP_MARKER;
const sessionCleanupBehavior = env.FAKE_SESSION_CLEANUP_BEHAVIOR;
const sessionNewMarker = env.FAKE_SESSION_NEW_MARKER;
const sessionResumeCapability = env.FAKE_SESSION_RESUME_CAPABILITY === "1";
const loadCapability = env.FAKE_LOAD_CAPABILITY === "1";
const sessionOpenMarker = env.FAKE_SESSION_OPEN_MARKER;
const hangPrompt = env.FAKE_HANG_PROMPT === "1";
const promptEditFiles = Number(env.FAKE_PROMPT_EDIT_FILES ?? 0);
const promptEditFileBytes = Number(env.FAKE_PROMPT_EDIT_FILE_BYTES ?? 900_000);
const promptUsageUpdates = JSON.parse(env.FAKE_PROMPT_USAGE_UPDATES ?? "[]");
const promptResponseUsages = JSON.parse(env.FAKE_PROMPT_RESPONSE_USAGES ?? "[]");
const backgroundHoldMs = Number(env.FAKE_BACKGROUND_HOLD_MS ?? 0);
const holdSteerSupersedes = env.FAKE_HOLD_STEER_SUPERSEDES === "1";
const holdSteerReply = env.FAKE_HOLD_STEER_REPLY;
const promptMarker = env.FAKE_PROMPT_MARKER;
const cancelMarker = env.FAKE_CANCEL_MARKER;
const selfDestructMs = Number(env.FAKE_SELF_DESTRUCT_MS ?? 0);
const includeReasoningEffort = env.FAKE_REASONING_EFFORT === "1";
const noEffortModels = new Set((env.FAKE_NO_EFFORT_MODELS ?? "").split(","));

if (env.FAKE_STDOUT_TEXT) {
  process.stdout.write(env.FAKE_STDOUT_TEXT);
}

if (env.FAKE_STDERR_TEXT) {
  process.stderr.write(env.FAKE_STDERR_TEXT);
}

if (selfDestructMs > 0) {
  const timer = setTimeout(() => process.exit(0), selfDestructMs);
  timer.unref?.();
}

let currentModel = models[0];
let pendingPromptId;
let pendingPromptCancelled = false;
let promptTurnIndex = 0;

function send(message, callback) {
  process.stdout.write(`${JSON.stringify(message)}\n`, callback);
}

function respond(id, result, callback) {
  send({ jsonrpc: "2.0", id, result }, callback);
}

function notifySessionUpdate(update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION_ID, update } });
}

function modelConfigOption() {
  return {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: currentModel,
    options: models.map((value) => ({ value, name: value })),
  };
}

function reasoningEffortOption() {
  return {
    type: "select",
    id: "reasoning_effort",
    name: "Reasoning Effort",
    category: "model",
    currentValue: efforts[0] ?? "low",
    options: efforts.map((value) => ({ value, name: value })),
  };
}

function configOptions() {
  const options = [];
  if (models.length > 0) options.push(modelConfigOption());
  if (includeReasoningEffort && !noEffortModels.has(currentModel)) {
    options.push(reasoningEffortOption());
  }
  return options;
}

const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  const { id, method, params } = message;

  switch (method) {
    case "initialize":
      if (env.FAKE_INITIALIZE_MARKER) {
        writeFileSync(env.FAKE_INITIALIZE_MARKER, JSON.stringify(params.clientCapabilities));
      }
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: {
          ...(loadCapability ? { loadSession: true } : {}),
          promptCapabilities: {},
          sessionCapabilities: {
            ...(sessionResumeCapability ? { resume: {} } : {}),
            ...(sessionCleanupCapability === "delete"
              ? { delete: {} }
              : sessionCleanupCapability === "close"
                ? { close: {} }
                : sessionCleanupCapability === "null-delete-close"
                  ? { delete: null, close: {} }
                  : sessionCleanupCapability === "null"
                    ? { delete: null, close: null }
                    : {}),
          },
        },
        agentInfo: { name: env.FAKE_AGENT_NAME ?? "fake-acp-agent", version: "0.0.0" },
        ...(env.FAKE_AUTH_METHOD
          ? { authMethods: [{ id: env.FAKE_AUTH_METHOD, name: "Fixture approval" }] }
          : {}),
        ...(initializeModels.length > 0
          ? {
              _meta: {
                modelState: {
                  currentModelId: initializeModels[0],
                  availableModels: initializeModels.map((modelId) => ({
                    modelId,
                    name: modelId === "grok-4.5" ? "Grok 4.5" : modelId,
                    _meta: { totalContextTokens: 500_000 },
                  })),
                },
              },
            }
          : {}),
      });
      return;

    case "session/load":
    case "session/resume":
      if (sessionOpenMarker) writeFileSync(sessionOpenMarker, method);
      respond(id, {
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Default" }],
        },
        configOptions: configOptions(),
      });
      return;

    case "authenticate":
      if (env.FAKE_AUTH_MARKER) writeFileSync(env.FAKE_AUTH_MARKER, String(process.pid));
      if (env.FAKE_HANG_AUTH === "1") return;
      respond(id, {});
      return;

    case "session/new":
      if (authRequiredOnNewSession) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32_000, message: "Authentication required" },
        });
        return;
      }
      respond(
        id,
        {
          sessionId: SESSION_ID,
          modes: {
            currentModeId: "default",
            availableModes: [{ id: "default", name: "Default" }],
          },
          configOptions: configOptions(),
        },
        sessionNewMarker ? () => writeFileSync(sessionNewMarker, SESSION_ID) : undefined,
      );
      for (const batch of slashBatches) {
        setTimeout(
          () => {
            notifySessionUpdate({
              sessionUpdate: "available_commands_update",
              availableCommands: batch.commands,
            });
          },
          Number(batch.delayMs ?? 0),
        );
      }
      if (crashAfterNewSession) {
        // Give the session/new response time to flush before dying like a
        // crashed agent (process.exit() can truncate pending stdout writes).
        setTimeout(() => process.exit(0), 20);
      }
      return;

    case "session/set_config_option": {
      if (hangSetConfig) return; // wedged agent: never answer
      const value = params?.value;
      if (params?.configId === "model" && typeof value === "string") {
        if (value === env.FAKE_REJECT_MODEL) {
          send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Model unavailable" } });
          return;
        }
        currentModel = value;
      }
      const answer = () => respond(id, { configOptions: configOptions() });
      if (setConfigDelayMs > 0) setTimeout(answer, setConfigDelayMs);
      else answer();
      return;
    }

    case "session/prompt":
      if (promptMarker) writeFileSync(promptMarker, SESSION_ID);
      if (promptEditFiles > 0) {
        const context = `${"unchanged catalog entry".repeat(4)}\n`.repeat(
          Math.ceil(promptEditFileBytes / 180),
        );
        const files = Array.from({ length: promptEditFiles }, (_, index) => ({
          path: `file-${index + 1}.txt`,
          oldText: `${context}old entry\n${context}`,
          newText: `${context}new entry\n${context}`,
        }));
        notifySessionUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "fake-multi-edit",
          kind: "edit",
          status: "pending",
          title: `Patched ${promptEditFiles} files`,
        });
        for (let count = 1; count <= promptEditFiles; count += 1) {
          notifySessionUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "fake-multi-edit",
            status: "in_progress",
            content: files.slice(0, count).map((file) => ({ type: "diff", ...file })),
          });
        }
        notifySessionUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "fake-multi-edit",
          status: "completed",
          content: files.map((file) => ({ type: "diff", ...file })),
        });
        respond(id, { stopReason: "end_turn" });
        return;
      }
      if (holdSteerSupersedes && pendingPromptId !== undefined) {
        const previousId = pendingPromptId;
        pendingPromptId = undefined;
        respond(previousId, { stopReason: "end_turn" });
        if (holdSteerReply) {
          notifySessionUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: holdSteerReply },
          });
        }
        respond(id, { stopReason: "end_turn" });
        return;
      }
      if (backgroundHoldMs > 0) {
        const heldId = id;
        pendingPromptId = heldId;
        pendingPromptCancelled = false;
        notifySessionUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "fake-bg-task",
          title: "node server.js",
          kind: "execute",
          status: "in_progress",
          rawInput: { CommandLine: "node server.js", WaitMsBeforeAsync: 500 },
        });
        notifySessionUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Started the task in the background." },
        });
        // The real server logs the trajectory-state diagnostic tens of ms
        // after the final stdout frame; keep that ordering so the reply is
        // fully streamed before the wait signal lands.
        if (env.FAKE_BACKGROUND_HOLD_NO_SIGNAL !== "1") {
          setTimeout(() => {
            process.stderr.write(
              'I0831 14:08:16.659332 1 local_connection.py:521] RAW WS MSG: {"trajectoryStateUpdate":{"trajectoryId":"fake-session-1", "state":"STATE_WAITING_FOR_TASKS"}, "seqNum":"17"}\n',
            );
          }, 100);
        }
        setTimeout(() => {
          if (pendingPromptCancelled) return;
          if (pendingPromptId !== heldId && !holdSteerSupersedes) return;
          notifySessionUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "fake-bg-task",
            status: "completed",
            rawOutput: { commandLine: "node server.js", exitCode: 0, combinedOutput: "done\n" },
          });
          if (pendingPromptId === heldId) {
            respond(heldId, { stopReason: "end_turn" });
            pendingPromptId = undefined;
          }
        }, backgroundHoldMs);
        return;
      }
      if (hangPrompt) {
        pendingPromptId = id;
        return;
      }
      {
        const turnIndex = promptTurnIndex++;
        const usageUpdate = promptUsageUpdates[turnIndex];
        if (usageUpdate) {
          notifySessionUpdate({
            sessionUpdate: "usage_update",
            ...usageUpdate,
          });
        }
        const responseUsage = promptResponseUsages[turnIndex];
        respond(id, {
          stopReason: "end_turn",
          ...(responseUsage ? { usage: responseUsage } : {}),
        });
      }
      return;

    case "session/cancel":
      if (cancelMarker) writeFileSync(cancelMarker, SESSION_ID);
      pendingPromptCancelled = true;
      if (pendingPromptId !== undefined) {
        respond(pendingPromptId, { stopReason: "cancelled" });
        pendingPromptId = undefined;
      }
      return; // notification — no response

    case "session/delete":
    case "session/close":
      if (sessionCleanupMarker) writeFileSync(sessionCleanupMarker, method);
      if (sessionCleanupBehavior === "hang") return;
      if (sessionCleanupBehavior === "error") {
        send({ jsonrpc: "2.0", id, error: { code: -32603, message: "cleanup failed" } });
        return;
      }
      respond(id, {});
      return;

    default:
      if (id !== undefined) respond(id, {});
      return;
  }
});

rl.on("close", () => process.exit(0));
