import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentKind, SessionRef } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import type {
  AgentAdapter,
  StructuredSessionHandle,
  StructuredSessionListener,
} from "../agents/base";

// Lifecycle races are synchronized explicitly; the production-only process-settle
// pause adds no coverage here.
vi.mock("node:timers/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: vi.fn<(delay?: number) => Promise<void>>(async () => undefined),
  };
});

vi.mock("../agents/base", async (importActual) => {
  const actual = await importActual<typeof import("../agents/base")>();
  return {
    ...actual,
    primeProjectShellEnv: vi.fn<(cwd: string) => Promise<Record<string, string> | undefined>>(() =>
      Promise.resolve(undefined),
    ),
  };
});

vi.mock("../pty/execdPtySpawn", () => ({
  spawnExecdPty: vi.fn<() => unknown>(() => ({
    pid: 123,
    kill: vi.fn<() => void>(),
    onData: vi.fn<() => void>(),
    onExit: vi.fn<() => void>(),
    write: vi.fn<() => void>(),
  })),
}));

import { ThreadSessionManager } from "./threadSessionManager";

/**
 * A prompt the app sends on the user's behalf (a handoff with no note, the
 * resume after a machine move) must still reach the agent, but the user_message
 * the supervisor paints for it carries `automatic: true` so no client shows it.
 * The provider's own later emit for the same id is a no-op (the first
 * `item.started` wins in the renderer store and the host's INSERT OR IGNORE),
 * so the mark must be on the supervisor's first paint, as `model` is.
 */

const AGENT_KIND: AgentKind = "fixture-agent";
const THREAD_ID = "thread-automatic-prompt";
const PROJECT_LOCATION = { kind: "posix", path: "/fixture-automatic" } as const;
const OWNED_REF: SessionRef = {
  providerSessionId: "owned-resume-target",
  discoveredAt: "2026-10-08T00:00:00.000Z",
  executionIdentity: "opaque-owner-scope",
};
const INITIAL_SIZE = { cols: 80, rows: 24 } as const;
const PROMPT = "Continue where the previous provider left off.";

const managersToDispose: ThreadSessionManager[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const manager of managersToDispose.splice(0)) await manager.dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const flushRuntimeEvents = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

function createStructuredSession() {
  let listener: StructuredSessionListener | undefined;
  return {
    launchOptions: {},
    activate: vi.fn<NonNullable<StructuredSessionHandle["activate"]>>(async () => undefined),
    openThread: vi.fn<NonNullable<StructuredSessionHandle["openThread"]>>(
      async () => "opened-provider-thread",
    ),
    startTurn: vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(async () => {
      listener?.onUpdate({ status: "working", attention: "working" });
      return undefined;
    }),
    setListener: vi.fn<StructuredSessionHandle["setListener"]>((next) => {
      listener = next;
    }),
    dispose: vi.fn<StructuredSessionHandle["dispose"]>(async () => undefined),
  };
}

function createManager(
  structured: ReturnType<typeof createStructuredSession>,
  emit: (event: SupervisorEvent) => void,
): ThreadSessionManager {
  const adapter = {
    kind: AGENT_KIND,
    label: AGENT_KIND,
    binary: AGENT_KIND,
    capabilities: {
      models: [],
      efforts: [],
      modelEfforts: {},
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["gui"],
      settingDefs: [],
    },
    createStructuredSession: vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => structured as unknown as StructuredSessionHandle,
    ),
  } as unknown as AgentAdapter;
  const tempDir = mkdtempSync(join(tmpdir(), "poracode-automatic-prompt-"));
  tempDirs.push(tempDir);
  const manager = new ThreadSessionManager({
    emit,
    isDev: false,
    logsDir: join(tempDir, "logs"),
    settingsPath: join(tempDir, "settings.json"),
    readDisableCliHookPlugin: () => false,
    adapters: new Map([[AGENT_KIND, adapter]]),
    resolveWindowsShell: () => ({
      shell: "powershell.exe",
      kind: "powershell" as const,
      args: ["-NoLogo"],
    }),
  });
  managersToDispose.push(manager);
  return manager;
}

function runtimeEvents(events: SupervisorEvent[]): Array<Record<string, unknown>> {
  return events.flatMap((event) =>
    event.type === "thread-runtime-event"
      ? [event.event]
      : event.type === "thread-runtime-events"
        ? event.events
        : event.type === "thread-runtime-events-multi"
          ? event.batches.flatMap((batch) => batch.events)
          : [],
  ) as Array<Record<string, unknown>>;
}

function paintedUserMessages(events: SupervisorEvent[]) {
  return runtimeEvents(events).filter(
    (event) => event.type === "item.started" && event.itemType === "user_message",
  );
}

async function startResumed(extra: { automaticPrompt?: boolean; reopenOnly?: boolean }) {
  const structured = createStructuredSession();
  const events: SupervisorEvent[] = [];
  const manager = createManager(structured, (event) => events.push(event));
  await manager.startThread({
    threadId: THREAD_ID,
    projectLocation: PROJECT_LOCATION,
    agentKind: AGENT_KIND,
    config: { model: "fixture/model" },
    prompt: extra.reopenOnly ? "" : PROMPT,
    sessionRef: { ...OWNED_REF },
    initialSize: INITIAL_SIZE,
    presentationMode: "gui",
    ...(extra.reopenOnly ? {} : { userMessageItemId: "user-auto" }),
    ...(extra.automaticPrompt ? { automaticPrompt: true } : {}),
  });
  await flushRuntimeEvents();
  return { structured, events, manager };
}

describe("automatic prompt launch", () => {
  it("paints the first user_message as automatic and still starts the turn", async () => {
    const { structured, events } = await startResumed({ automaticPrompt: true });

    const painted = paintedUserMessages(events);
    expect(painted).toHaveLength(1);
    expect(painted[0]).toMatchObject({
      itemId: "user-auto",
      payload: { automatic: true, model: "fixture/model" },
    });
    // The agent receives the prompt on the same item id.
    expect(structured.startTurn).toHaveBeenCalledWith(
      PROMPT,
      expect.anything(),
      undefined,
      expect.objectContaining({ userMessageItemId: "user-auto" }),
    );
  });

  it("paints no field for an ordinary launch", async () => {
    const { events } = await startResumed({});

    const painted = paintedUserMessages(events);
    expect(painted).toHaveLength(1);
    expect(painted[0]?.payload).not.toHaveProperty("automatic");
  });
});

describe("automatic prompt sent to an inactive session", () => {
  async function resumeInactive(input: { automaticPrompt?: boolean }) {
    const { structured, events, manager } = await startResumed({ reopenOnly: true });
    manager.sessions.get(THREAD_ID)!.status = "inactive";
    events.length = 0;
    await manager.sendThreadInput({
      threadId: THREAD_ID,
      prompt: PROMPT,
      config: { model: "fixture/model" },
      userMessageItemId: "user-auto",
      ...(input.automaticPrompt ? { automaticPrompt: true } : {}),
    });
    await flushRuntimeEvents();
    return { structured, events };
  }

  it("makes the first durable paint itself, marked automatic, because the provider's emit carries no mark", async () => {
    const { structured, events } = await resumeInactive({ automaticPrompt: true });

    const painted = paintedUserMessages(events);
    expect(painted).toHaveLength(1);
    expect(painted[0]).toMatchObject({ itemId: "user-auto", payload: { automatic: true } });
    expect(structured.startTurn).toHaveBeenCalledWith(
      PROMPT,
      expect.anything(),
      undefined,
      expect.objectContaining({ userMessageItemId: "user-auto" }),
    );
  });

  it("leaves a typed input to the renderer's own row and the provider's emit", async () => {
    const { structured, events } = await resumeInactive({});

    expect(paintedUserMessages(events)).toEqual([]);
    expect(structured.startTurn).toHaveBeenCalledWith(
      PROMPT,
      expect.anything(),
      undefined,
      expect.objectContaining({ userMessageItemId: "user-auto" }),
    );
  });
});
