import type {
  AgentCapability,
  AgentKind,
  ProjectLocation,
  RuntimeEvent,
  SessionRef,
  ThreadConfig,
} from "@/shared/contracts";
import type {
  AgentAdapter,
  CreateStructuredSessionInput,
  StructuredSessionHandle,
  StructuredSessionListener,
} from "@/supervisor/agents/base";
import { SubagentRunManager } from "./SubagentRunManager";
import type { SubagentAttemptEnvironment } from "./SubagentAttemptRunner";
import type { SubagentRunHost } from "./types";

export const PARENT = "parent";
export const PROJECT: ProjectLocation = { kind: "posix", path: "/tmp/project" };

export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

export function makeTestAttemptEnvironment(
  resolveLocation?: SubagentAttemptEnvironment["resolveAgentProjectLocation"],
): SubagentAttemptEnvironment {
  return {
    resolveAgentProjectLocation: resolveLocation ?? (async (location) => location),
    primeProjectShellEnv: async () => undefined,
  };
}

export class FakeHandle implements StructuredSessionHandle {
  openThread?: NonNullable<StructuredSessionHandle["openThread"]>;
  steerTurn?: NonNullable<StructuredSessionHandle["steerTurn"]>;
  requiresRestartForConfig?: NonNullable<StructuredSessionHandle["requiresRestartForConfig"]>;
  launchOptions = {};
  listener: StructuredSessionListener | undefined;
  disposed = false;
  interrupted = false;
  startTurns: Array<{ prompt: string; config: ThreadConfig }> = [];
  resolvedRequests: Array<{ requestId: string | number; response: unknown }> = [];

  constructor(
    private readonly interruptError?: string,
    private readonly onTurnStarted?: () => void,
  ) {}

  setListener(listener: StructuredSessionListener): void {
    this.listener = listener;
  }
  async startTurn(prompt: string, config: ThreadConfig): Promise<void> {
    this.startTurns.push({ prompt, config });
    this.onTurnStarted?.();
  }
  async interruptTurn(): Promise<void> {
    this.interrupted = true;
    if (this.interruptError) this.listener?.onError(this.interruptError);
  }
  async resolveServerRequest(requestId: string | number, response: unknown): Promise<void> {
    this.resolvedRequests.push({ requestId, response });
  }
  async dispose(): Promise<void> {
    this.disposed = true;
  }

  emit(event: RuntimeEvent): void {
    this.listener?.onRuntimeEvent?.(event);
  }
  openRequest(requestId: string): void {
    this.emit({
      type: "request.opened",
      threadId: "child",
      requestId,
      requestType: "tool_call_approval",
      payload: { summary: "May I run this tool?" },
    });
  }
  completeTurn(state: "completed" | "failed" | "interrupted" | "cancelled"): void {
    this.emit({ type: "turn.completed", threadId: "child", turnId: "turn-1", state });
  }
  update(status: "idle" | "working"): void {
    this.listener?.onUpdate({ status, attention: "none" });
  }
}

interface Harness {
  manager: SubagentRunManager;
  handles: FakeHandle[];
  inputs: CreateStructuredSessionInput[];
  appended: Array<{ threadId: string; event: RuntimeEvent }>;
  mcpTargets: string[];
  mcpLocations: ProjectLocation[];
  releaseCreate: () => void;
  waitForTurn: (handleIndex: number, count: number) => Promise<FakeHandle>;
}

export function makeHarness(options?: {
  providerLabel?: string;
  models?: Array<{ id: string; label: string }>;
  subProviders?: Array<{ id: string; label: string }>;
  modelSubProvider?: Record<string, string>;
  statusCapabilities?: AgentCapability | null;
  createFailures?: number;
  deferCreate?: boolean;
  interruptError?: string;
  baseSpawnEnv?: Record<string, string>;
  projectLocation?: ProjectLocation;
  executionEnvironment?: ThreadConfig["executionEnvironment"];
  parentCrew?: ThreadConfig["crew"];
  /** Live host settings the run host reports for a child provider. */
  agentSettings?: Record<string, boolean | string>;
  /** Agent-setting keys the fake provider declares for structured children. */
  subagentAgentSettingKeys?: readonly string[];
  /** Extra fake providers sharing the codex adapter's capabilities and handles. */
  extraProviders?: ReadonlyArray<{ kind: string; label: string }>;
  resume?: {
    sessionId: string;
    open?: (handle: FakeHandle, sessionRef: SessionRef | undefined) => Promise<string>;
  };
  admission?: import("@/supervisor/runtime/hostResourceAdmission").HostResourceAdmission;
  environment?: SubagentAttemptEnvironment;
}): Harness {
  const handles: FakeHandle[] = [];
  const turnWaiters = new Set<() => void>();
  const waitForTurn = (handleIndex: number, count: number): Promise<FakeHandle> =>
    new Promise((resolve, reject) => {
      const check = () => {
        const handle = handles[handleIndex];
        if (!handle || handle.startTurns.length < count) return;
        clearTimeout(timeout);
        turnWaiters.delete(check);
        if (handle.startTurns.length !== count) {
          reject(
            new Error(
              `Handle ${handleIndex} has ${handle.startTurns.length} turns; expected ${count}`,
            ),
          );
        } else {
          resolve(handle);
        }
      };
      const timeout = setTimeout(() => {
        turnWaiters.delete(check);
        reject(
          new Error(
            `Timed out waiting for handle ${handleIndex} turn ${count}; recorded counts: ${handles.map((handle) => handle.startTurns.length).join(", ") || "none"}`,
          ),
        );
      }, 2_000);
      turnWaiters.add(check);
      check();
    });
  const inputs: CreateStructuredSessionInput[] = [];
  const appended: Array<{ threadId: string; event: RuntimeEvent }> = [];
  const mcpTargets: string[] = [];
  const mcpLocations: ProjectLocation[] = [];
  let createFailures = options?.createFailures ?? 0;
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });

  const adapter = {
    kind: "codex",
    label: options?.providerLabel ?? "Codex",
    ...(options?.baseSpawnEnv ? { baseSpawnEnv: options.baseSpawnEnv } : {}),
    ...(options?.subagentAgentSettingKeys
      ? { subagentAgentSettingKeys: options.subagentAgentSettingKeys }
      : {}),
    capabilities: {
      supportsResume: !!options?.resume,
      models: options?.models ?? [{ id: "gpt-5.5", label: "GPT-5.5" }],
      ...(options?.subProviders ? { subProviders: options.subProviders } : {}),
      ...(options?.modelSubProvider ? { modelSubProvider: options.modelSubProvider } : {}),
      efforts: ["low", "high"],
      fastModels: ["gpt-5.5"],
      approvalPolicies: [
        { id: "on-request", label: "On Request" },
        { id: "never", label: "Full Access" },
      ],
      sandboxModes: [
        { id: "workspace-write", label: "Workspace Write" },
        { id: "danger-full-access", label: "Full Access" },
      ],
      defaultApprovalPolicy: "on-request",
      defaultSandboxMode: "workspace-write",
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
    },
    createStructuredSession: async (input: CreateStructuredSessionInput) => {
      inputs.push(input);
      if (options?.deferCreate) await createGate;
      if (createFailures > 0) {
        createFailures -= 1;
        throw new Error("session launch failed");
      }
      const handle = new FakeHandle(options?.interruptError, () => {
        for (const check of turnWaiters) check();
      });
      if (options?.resume) {
        const resume = options.resume;
        handle.openThread = (_config, sessionRef) =>
          resume.open?.(handle, sessionRef) ?? Promise.resolve(resume.sessionId);
      }
      handles.push(handle);
      return handle;
    },
  } as unknown as AgentAdapter;

  const host: SubagentRunHost = {
    getParentContext: (threadId) =>
      threadId === PARENT
        ? {
            projectLocation: options?.projectLocation ?? PROJECT,
            config: {
              model: "parent-model",
              ...(options?.executionEnvironment
                ? { executionEnvironment: options.executionEnvironment }
                : {}),
              approvalPolicy: "never",
              sandboxMode: "workspace-write",
              browserMcp: true,
              crossagentMcp: true,
              computerUse: true,
              chromeMcp: true,
              ...(options?.parentCrew !== undefined ? { crew: options.parentCrew } : {}),
            },
          }
        : undefined,
    resolveParentMcpAccess: async (_threadId, _identity, targetAgentKind, projectLocation) => {
      mcpTargets.push(targetAgentKind);
      mcpLocations.push(projectLocation);
      return {
        mcpServers: ["browser", "computer_use", "chrome"].map((name) => ({
          id: name,
          name,
          timeoutMs: 30_000,
          transport: {
            type: "http" as const,
            url: `http://${name}/mcp`,
            headers: { Authorization: `Bearer ${name}-token` },
          },
        })),
      };
    },
    appendRuntimeEvent: (threadId, event) => appended.push({ threadId, event }),
    resolveAgentSettings: () => options?.agentSettings ?? { unrelatedKey: "must-not-leak" },
  };

  const hasStatusCapabilities = options?.statusCapabilities !== undefined;
  const statusCapabilities = options?.statusCapabilities;
  const adapters = new Map<AgentKind, AgentAdapter>([["codex", adapter]]);
  for (const provider of options?.extraProviders ?? []) {
    adapters.set(provider.kind, { ...adapter, kind: provider.kind, label: provider.label });
  }
  const manager = new SubagentRunManager({
    adapters,
    ...(hasStatusCapabilities ? { getStatusCapabilities: () => statusCapabilities } : {}),
    ...(options?.admission ? { admission: options.admission } : {}),
    environment: options?.environment ?? makeTestAttemptEnvironment(),
    host,
  });
  return {
    manager,
    handles,
    inputs,
    appended,
    mcpTargets,
    mcpLocations,
    releaseCreate,
    waitForTurn,
  };
}
