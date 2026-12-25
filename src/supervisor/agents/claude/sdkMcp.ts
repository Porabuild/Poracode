import { isDeepStrictEqual } from "node:util";
import type { Query, resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ProjectLocation, ThreadConfig } from "@/shared/contracts";
import type { CreateStructuredSessionInput } from "../base";
import { buildClaudeMcpServers } from "../userMcp";

type McpServers = ReturnType<typeof buildClaudeMcpServers>;

const STALE_WAIT_POLL_MS = 250;
/** Longer than the 30 s the CLI gives a server to connect, so its own answer arrives first. */
const CONTROL_TIMEOUT_MS = 60_000;

/**
 * Waits for `promise` to settle, but gives up once `isCurrent` turns false, so
 * a superseded update never holds the queue behind it.
 */
async function settledWhileCurrent(
  promise: Promise<unknown> | undefined,
  isCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (!promise) return;
  if (signal) {
    await untilAborted(
      promise.catch(() => {}),
      signal,
    );
    return;
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    await Promise.race([
      promise.then(
        () => {},
        () => {},
      ),
      new Promise<void>((resolve) => {
        timer = setInterval(() => {
          if (!isCurrent()) resolve();
        }, STALE_WAIT_POLL_MS);
      }),
    ]);
  } finally {
    clearInterval(timer);
  }
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return undefined;
  }
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        abort = () => resolve(undefined);
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

/**
 * Whether spawn-time MCP servers may connect after the first turn starts
 * (`CLAUDE_CODE_MCP_STARTUP_WAIT_MS=0`). The model then finds their tools
 * through native ToolSearch, so it must be available and unrestricted.
 */
export async function canConnectClaudeMcpInBackground(
  location: ProjectLocation,
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  readSettings: typeof resolveSettings,
): Promise<boolean> {
  // The SDK settings reader runs on the host, not in WSL or a profile's home.
  if (location.kind === "wsl" || env.CLAUDE_CONFIG_DIR) return false;
  if (
    !/^(?:(?:haiku|sonnet|opus|fable)(?:\[[^\]]+\])?|claude-(?:haiku|sonnet|opus|fable)-(?:[4-9]|\d{2,})(?:[-.].*)?)$/i.test(
      model,
    )
  )
    return false;
  const supportsSearch = (values: Readonly<Record<string, string | undefined>>) =>
    !values.CLAUDE_CONFIG_DIR &&
    (values.ENABLE_TOOL_SEARCH === undefined ||
      ["", "auto", "true"].includes(values.ENABLE_TOOL_SEARCH.toLowerCase())) &&
    !Object.entries(values).some(
      ([key, value]) =>
        value &&
        (key === "ANTHROPIC_BASE_URL" ||
          key === "ANTHROPIC_MODEL" ||
          /^ANTHROPIC_DEFAULT_.*_MODEL$/.test(key) ||
          /^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY|MANTLE|ANTHROPIC_AWS)$/.test(key)),
    );
  if (!supportsSearch(env)) return false;
  try {
    const { effective } = await readSettings({
      cwd: location.path,
      settingSources: ["user", "project", "local"],
    });
    // policyHelper is resolved by the CLI itself, outside this SDK reader.
    if (effective.policyHelper || !supportsSearch(effective.env ?? {})) return false;
    return ![...(effective.permissions?.deny ?? []), ...(effective.permissions?.ask ?? [])].some(
      (rule) => rule === "*" || /^ToolSearch(?:\(|$)/.test(rule),
    );
  } catch {
    return false;
  }
}

/** Native MCP state of one SDK query: what its spawn delivered and what turns changed since. */
interface McpQueryState {
  /**
   * Servers the CLI received at spawn (`--mcp-config` file or inline option)
   * that no `setMcpServers` call has taken over yet; empty once one has.
   */
  spawned: McpServers;
  /** The set last sent to `setMcpServers`; undefined while the native set may differ from it. */
  dynamic: McpServers | undefined;
  /** The desired set this query is known to run; undefined after a failed or partial update. */
  applied: McpServers | undefined;
  failedDynamic: string[];
  pending: Promise<void>;
  recovering: Promise<void> | undefined;
  unsafe: boolean;
}

function createMcpQueryState(spawned: McpServers, applied: McpServers | undefined): McpQueryState {
  return {
    spawned,
    dynamic: {},
    applied,
    failedDynamic: [],
    pending: Promise.resolve(),
    recovering: undefined,
    unsafe: false,
  };
}

/**
 * Keep MCP servers ordered and scoped to the SDK query that owns them. A query
 * spawns with its servers. `setMcpServers` cannot remove or replace a
 * spawn-time server until a same-name entry takes it over, and an identical
 * entry takes it over without reconnecting, so the first change sends every
 * spawned server along with the desired set, then sends the desired set alone
 * to drop the ones no longer wanted. Never use `toggleMcpServer`: the CLI
 * persists it to `disabledMcpServers` in the user's `~/.claude.json` project
 * entry, switching the server off for every Claude session in that directory.
 */
export class ClaudeSdkMcpServers {
  private readonly states = new WeakMap<Query, McpQueryState>();
  private latest: McpServers | undefined;

  constructor(
    private readonly resolve: CreateStructuredSessionInput["resolveMcpServersForTurn"],
    private readonly sanitizeErrors = false,
  ) {}

  initialize(query: Query, servers: McpServers): void {
    this.states.set(query, createMcpQueryState(servers, servers));
  }

  isUnsafe(query: Query): boolean {
    return this.states.get(query)?.unsafe ?? false;
  }

  private async control<T>(
    query: Query,
    state: McpQueryState,
    operation: () => Promise<T>,
    signal?: AbortSignal,
    mutating = true,
  ): Promise<T> {
    if (state.unsafe || signal?.aborted) throw new Error("Claude MCP synchronization stopped.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const stop = (): void => {
      if (mutating) {
        state.unsafe = true;
        // A restart must resolve authorization again before spawning servers.
        this.latest = {};
        try {
          query.close();
        } catch {
          // The query will be retired before another turn.
        }
      }
    };
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          const fail = (): void => {
            stop();
            reject(new Error("Claude MCP synchronization stopped."));
          };
          abort = fail;
          signal?.addEventListener("abort", abort, { once: true });
          timer = setTimeout(fail, CONTROL_TIMEOUT_MS);
          if (signal?.aborted) fail();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
    }
  }

  /**
   * The servers a query started now should spawn with: the last set a turn
   * resolved, so a restart (rollback, context resize) does not fall back to the
   * launch snapshot and re-send servers added since.
   */
  spawnSet(initial: McpServers): McpServers {
    return this.latest ?? initial;
  }

  sync(
    query: Query,
    config: ThreadConfig,
    isCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const resolve = this.resolve;
    if (!resolve) {
      // Without a resolver the set never changes, but a spawned server that
      // failed to connect still deserves a background redial.
      const known = this.states.get(query);
      if (known) this.recover(query, known, isCurrent, signal);
      return Promise.resolve();
    }
    const state = this.stateOf(query);
    if (state.unsafe) return Promise.reject(new Error("Claude MCP query must be restarted."));
    const update = state.pending
      .catch(() => {})
      .then(async () => {
        if (!isCurrent()) return;
        const desired = buildClaudeMcpServers(await resolve(config, isCurrent));
        if (!isCurrent()) return;
        this.latest = desired;
        if (isDeepStrictEqual(state.applied, desired)) {
          // Never held up an unchanged turn: a failed server redials in the background.
          this.recover(query, state, isCurrent, signal);
          return;
        }
        // A background redial must not restore servers this turn removes.
        await settledWhileCurrent(state.recovering, isCurrent, signal);
        if (!isCurrent()) return;
        // A failed control request can still partially change the native set.
        // Never treat the previous snapshot as authoritative after sending it.
        state.applied = undefined;
        await this.apply(query, state, desired, isCurrent, signal);
        if (isCurrent()) state.applied = desired;
      });
    const pending = signal ? untilAborted(update, signal).then(() => {}) : update;
    state.pending = pending;
    return this.sanitizeErrors
      ? pending.catch(() => {
          throw new Error("Claude MCP synchronization failed.");
        })
      : pending;
  }

  private stateOf(query: Query): McpQueryState {
    let state = this.states.get(query);
    if (!state) {
      // Not initialized at spawn: nothing is known about the native set.
      state = createMcpQueryState({}, undefined);
      this.states.set(query, state);
    }
    return state;
  }

  private async apply(
    query: Query,
    state: McpQueryState,
    desired: McpServers,
    isCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    // Failures carried over until a call confirms the server reconnected or left.
    const failed = new Set(state.failedDynamic);
    const failedNow = new Set<string>();
    const send = async (servers: McpServers): Promise<void> => {
      const native = state.dynamic && { ...state.spawned, ...state.dynamic };
      state.dynamic = undefined;
      const result = await this.control(query, state, () => query.setMcpServers(servers), signal);
      if (!isCurrent()) return;
      state.dynamic = servers;
      for (const name of failed) if (!Object.hasOwn(servers, name)) failed.delete(name);
      for (const [name, config] of Object.entries(servers)) {
        if (Object.hasOwn(result.errors, name)) {
          failed.add(name);
          failedNow.add(name);
        } else if (native && !isDeepStrictEqual(native[name], config)) {
          // A new or changed entry connected afresh.
          failed.delete(name);
        }
      }
    };
    try {
      if (Object.keys(state.spawned).length > 0) {
        if (!isCurrent()) return;
        // Take every spawned server over; identical entries keep their connections.
        await send({ ...state.spawned, ...desired });
        state.spawned = {};
      }
      if (!isDeepStrictEqual(desired, state.dynamic)) {
        if (!isCurrent()) return;
        await send(desired);
      }
      // The CLI retains an unchanged, failed connection without retrying it
      // on setMcpServers. Redial failures still requested by this turn.
      for (const name of [...failed]) {
        if (!Object.hasOwn(desired, name) || failedNow.has(name)) continue;
        if (!isCurrent()) return;
        try {
          await this.control(query, state, () => query.reconnectMcpServer(name), signal);
          if (!isCurrent()) return;
          failed.delete(name);
        } catch {
          // Still failing; reported below.
        }
      }
    } finally {
      state.failedDynamic = [...failed];
    }
    const failing = [...failed].filter((name) => Object.hasOwn(desired, name));
    if (failing.length > 0) {
      throw new Error(`Could not connect MCP servers: ${failing.join(", ")}`);
    }
  }

  /** Redial failed servers this query still runs; single-flight, never rejects. */
  private recover(
    query: Query,
    state: McpQueryState,
    isCurrent: () => boolean,
    signal?: AbortSignal,
  ): void {
    if (state.recovering || state.unsafe || !isCurrent()) return;
    const recovering: Promise<void> = this.redialFailed(query, state, isCurrent, signal).finally(
      () => {
        if (state.recovering === recovering) state.recovering = undefined;
      },
    );
    state.recovering = recovering;
  }

  private async redialFailed(
    query: Query,
    state: McpQueryState,
    isCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const statuses = await this.control(
        query,
        state,
        () => query.mcpServerStatus(),
        signal,
        false,
      );
      for (const { name, status } of statuses) {
        // Only servers this query was last told to run; user-configured and
        // claude.ai servers belong to the user and are never redialed here.
        if (status !== "failed" || !state.applied || !Object.hasOwn(state.applied, name)) continue;
        if (!isCurrent()) return;
        try {
          await this.control(query, state, () => query.reconnectMcpServer(name), signal);
          if (!isCurrent()) return;
          state.failedDynamic = state.failedDynamic.filter((failed) => failed !== name);
        } catch {
          // Still failing; the next unchanged turn tries again.
        }
      }
    } catch {
      // Optional servers must not fail an unrelated chat turn.
    }
  }
}
