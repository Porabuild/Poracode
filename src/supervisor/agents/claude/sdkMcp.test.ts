import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  McpServerStatus,
  Query,
  ResolvedSettings,
  resolveSettings,
} from "@anthropic-ai/claude-agent-sdk";
import type { ResolvedMcpServer, ThreadConfig } from "@/shared/contracts";
import { canConnectClaudeMcpInBackground, ClaudeSdkMcpServers } from "./sdkMcp";
import { buildClaudeMcpServers } from "../userMcp";

const chrome: ResolvedMcpServer = {
  id: "chrome",
  name: "chrome",
  timeoutMs: 30_000,
  transport: { type: "http", url: "http://127.0.0.1:12345/mcp", headers: {} },
};

describe("Claude initial MCP connection policy", () => {
  const location = { kind: "posix", path: "/fixture" } as const;
  const settings = (effective: ResolvedSettings["effective"] = {}) =>
    vi.fn<typeof resolveSettings>().mockResolvedValue({ effective, provenance: {}, sources: [] });

  it("uses the SDK's effective settings before enabling background connection", async () => {
    const read = settings();
    expect(await canConnectClaudeMcpInBackground(location, "haiku", {}, read)).toBe(true);
    expect(read).toHaveBeenCalledExactlyOnceWith({
      cwd: "/fixture",
      settingSources: ["user", "project", "local"],
    });
  });

  it.each([
    { ENABLE_TOOL_SEARCH: "false" },
    { ANTHROPIC_BASE_URL: "https://example.test" },
    { ANTHROPIC_MODEL: "custom" },
    { ANTHROPIC_DEFAULT_HAIKU_MODEL: "custom" },
    { CLAUDE_CODE_USE_BEDROCK: "1" },
    { CLAUDE_CODE_USE_VERTEX: "1" },
    { CLAUDE_CODE_USE_FOUNDRY: "1" },
  ])("waits for MCP at startup for environment overrides %j", async (env) => {
    expect(await canConnectClaudeMcpInBackground(location, "haiku", env, settings())).toBe(false);
    expect(await canConnectClaudeMcpInBackground(location, "haiku", {}, settings({ env }))).toBe(
      false,
    );
  });

  it("waits for MCP at startup for custom models, profiles, and unreadable settings", async () => {
    expect(await canConnectClaudeMcpInBackground(location, "custom", {}, settings())).toBe(false);
    expect(
      await canConnectClaudeMcpInBackground(
        location,
        "haiku",
        { CLAUDE_CONFIG_DIR: "/profile" },
        settings(),
      ),
    ).toBe(false);
    const failed = vi.fn<typeof resolveSettings>().mockRejectedValue(new Error("cannot read"));
    expect(await canConnectClaudeMcpInBackground(location, "haiku", {}, failed)).toBe(false);
  });

  it("does not assume host settings describe WSL", async () => {
    const read = settings();
    expect(
      await canConnectClaudeMcpInBackground(
        {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/fixture",
          uncPath: "\\\\wsl$\\Ubuntu\\fixture",
        },
        "haiku",
        {},
        read,
      ),
    ).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["ToolSearch", "ToolSearch(*)", "*"])(
    "waits for MCP at startup when discovery needs permission: %s",
    async (rule) => {
      expect(
        await canConnectClaudeMcpInBackground(
          location,
          "haiku",
          {},
          settings({ permissions: { deny: [rule] } }),
        ),
      ).toBe(false);
    },
  );
});

const toggles: { mock: { calls: readonly unknown[] } }[] = [];

function createQuery() {
  const setMcpServers = vi.fn<Query["setMcpServers"]>().mockResolvedValue({
    added: [],
    removed: [],
    errors: {},
  });
  // The CLI persists a toggle into `disabledMcpServers` in the user's
  // ~/.claude.json project entry, so no code path may reach it.
  const toggleMcpServer = vi.fn<Query["toggleMcpServer"]>().mockImplementation(() => {
    throw new Error("toggleMcpServer must never be called");
  });
  const reconnectMcpServer = vi.fn<Query["reconnectMcpServer"]>().mockResolvedValue(undefined);
  const mcpServerStatus = vi.fn<Query["mcpServerStatus"]>().mockResolvedValue([]);
  const close = vi.fn<Query["close"]>();
  toggles.push(toggleMcpServer);
  return {
    query: {
      setMcpServers,
      toggleMcpServer,
      reconnectMcpServer,
      mcpServerStatus,
      close,
    } as unknown as Query,
    setMcpServers,
    toggleMcpServer,
    reconnectMcpServer,
    mcpServerStatus,
    close,
  };
}

afterEach(() => {
  for (const toggle of toggles.splice(0)) {
    if (toggle.mock.calls.length > 0) throw new Error("toggleMcpServer was called");
  }
});

type SetResult = Awaited<ReturnType<Query["setMcpServers"]>>;

const turn: ThreadConfig = { model: "sonnet" };
const moved: ResolvedMcpServer = {
  ...chrome,
  transport: { type: "http", url: "http://127.0.0.1:54321/mcp", headers: {} },
};
const docs: ResolvedMcpServer = {
  ...chrome,
  id: "docs",
  name: "docs",
  transport: { type: "http", url: "http://127.0.0.1:23456/mcp", headers: {} },
};
const docsMoved: ResolvedMcpServer = {
  ...docs,
  transport: { type: "http", url: "http://127.0.0.1:45678/mcp", headers: {} },
};
const notes: ResolvedMcpServer = {
  ...chrome,
  id: "notes",
  name: "notes",
  transport: { type: "http", url: "http://127.0.0.1:34567/mcp", headers: {} },
};
const noErrors: SetResult = { added: [], removed: [], errors: {} };
const failing = (...failed: string[]): SetResult => ({
  ...noErrors,
  errors: Object.fromEntries(failed.map((name) => [name, "connection refused"])),
});
const status = (name: string, state: McpServerStatus["status"]): McpServerStatus => ({
  name,
  status: state,
});
const servers = (...list: ResolvedMcpServer[]) => buildClaudeMcpServers(list);
const sent = (h: Pick<ReturnType<typeof createQuery>, "setMcpServers">) =>
  h.setMcpServers.mock.calls.map(([set]) => set);

/** Each call resolves the next set; the last one repeats. */
function resolveTurns(...sets: (readonly ResolvedMcpServer[])[]) {
  const resolve = vi.fn<() => Promise<readonly ResolvedMcpServer[]>>();
  for (const [index, set] of sets.entries()) {
    if (index === sets.length - 1) resolve.mockResolvedValue(set);
    else resolve.mockResolvedValueOnce(set);
  }
  return resolve;
}

function spawnedWith(
  spawned: readonly ResolvedMcpServer[],
  resolve: (config: ThreadConfig) => Promise<readonly ResolvedMcpServer[]>,
) {
  const h = createQuery();
  const mcp = new ClaudeSdkMcpServers(resolve);
  mcp.initialize(h.query, buildClaudeMcpServers(spawned));
  const sync = (isCurrent: () => boolean = () => true) => mcp.sync(h.query, turn, isCurrent);
  return { ...h, mcp, sync };
}

describe("Claude SDK MCP updates after spawn", () => {
  it("leaves native state alone on an unchanged turn and redials in the background", async () => {
    const h = spawnedWith([chrome], async () => [chrome]);
    const statuses = Promise.withResolvers<McpServerStatus[]>();
    h.mcpServerStatus.mockReturnValueOnce(statuses.promise);
    await h.sync();
    expect(h.mcpServerStatus).toHaveBeenCalledOnce();
    expect(h.setMcpServers).not.toHaveBeenCalled();
    statuses.resolve([status("chrome", "connected")]);
    await vi.waitFor(() => expect(h.mcpServerStatus).toHaveBeenCalledOnce());
    expect(h.reconnectMcpServer).not.toHaveBeenCalled();
  });

  it("sends no control request for unchanged turns after spawn", async () => {
    const h = spawnedWith([chrome, docs], async () => [chrome, docs]);
    await h.sync();
    await h.sync();
    await vi.waitFor(() => expect(h.mcpServerStatus).toHaveBeenCalled());
    expect(h.setMcpServers).not.toHaveBeenCalled();
    expect(h.reconnectMcpServer).not.toHaveBeenCalled();
    expect(h.toggleMcpServer).not.toHaveBeenCalled();
  });

  it("redials a failed spawned server without holding up the turn", async () => {
    const h = spawnedWith([chrome], async () => [chrome]);
    const statuses = Promise.withResolvers<McpServerStatus[]>();
    h.mcpServerStatus.mockReturnValueOnce(statuses.promise);
    await h.sync();
    statuses.resolve([status("chrome", "failed"), status("unrelated", "failed")]);
    await vi.waitFor(() => expect(h.reconnectMcpServer).toHaveBeenCalledOnce());
    expect(h.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith("chrome");
    expect(h.setMcpServers).not.toHaveBeenCalled();
  });

  it("runs one background redial at a time and swallows its failures", async () => {
    const h = spawnedWith([chrome], async () => [chrome]);
    const statuses = Promise.withResolvers<McpServerStatus[]>();
    h.mcpServerStatus.mockReturnValueOnce(statuses.promise);
    await h.sync();
    await h.sync();
    expect(h.mcpServerStatus).toHaveBeenCalledOnce();
    statuses.reject(new Error("control channel closed"));
    await vi.waitFor(async () => {
      await h.sync();
      expect(h.mcpServerStatus).toHaveBeenCalledTimes(2);
    });
  });

  it("does not redial a spawned server this query removed", async () => {
    const resolve = vi.fn<() => Promise<readonly ResolvedMcpServer[]>>().mockResolvedValue([]);
    const h = spawnedWith([chrome], resolve);
    await h.sync();
    expect(sent(h)).toEqual([servers(chrome), servers()]);
    h.mcpServerStatus.mockResolvedValue([status("chrome", "failed")]);
    await h.sync();
    await vi.waitFor(() => expect(h.mcpServerStatus).toHaveBeenCalledOnce());
    expect(h.reconnectMcpServer).not.toHaveBeenCalled();
  });

  describe("the first change after spawn", () => {
    it("adds a server with one call that keeps the spawned servers at their spawned configs", async () => {
      const h = spawnedWith([chrome, docs], async () => [chrome, docs, notes]);
      await h.sync();
      expect(sent(h)).toEqual([servers(chrome, docs, notes)]);
    });

    it("takes the spawned servers over before dropping a removed one", async () => {
      const h = spawnedWith([chrome, docs], async () => [chrome]);
      const takeover = Promise.withResolvers<SetResult>();
      h.setMcpServers.mockReturnValueOnce(takeover.promise);
      const update = h.sync();
      await vi.waitFor(() => expect(h.setMcpServers).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sent(h)).toEqual([servers(chrome, docs)]);
      takeover.resolve(noErrors);
      await update;
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome)]);
    });

    it("takes over a changed spawned config and drops a removed server in the same two calls", async () => {
      const h = spawnedWith([chrome, docs], async () => [moved]);
      await h.sync();
      expect(sent(h)).toEqual([servers(moved, docs), servers(moved)]);
    });

    it("never toggles a removed spawned server", async () => {
      const h = spawnedWith([chrome], async () => []);
      await h.sync();
      await h.sync();
      expect(h.toggleMcpServer).not.toHaveBeenCalled();
      expect(sent(h)).toEqual([servers(chrome), servers()]);
    });
  });

  describe("later changes after the takeover", () => {
    it("re-adds a removed spawned server with one call and the new config", async () => {
      const h = spawnedWith([chrome, docs], resolveTurns([chrome], [chrome, docsMoved]));
      await h.sync();
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome)]);
      await h.sync();
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome), servers(chrome, docsMoved)]);
    });

    it("sends one setMcpServers with the desired set per changed turn and no spawned entries", async () => {
      const h = spawnedWith(
        [chrome, docs],
        resolveTurns([chrome], [chrome, notes], [moved, notes], [moved, notes]),
      );
      await h.sync();
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome)]);
      await h.sync();
      await h.sync();
      await h.sync();
      expect(sent(h).slice(2)).toEqual([servers(chrome, notes), servers(moved, notes)]);
      expect(
        sent(h)
          .slice(2)
          .some((set) => "docs" in set),
      ).toBe(false);
    });
  });

  describe("failed and retired updates", () => {
    it("rejects when the takeover call rejects and resends the takeover with the next desired set", async () => {
      const h = spawnedWith([chrome, docs], resolveTurns([chrome], [moved, notes]));
      h.setMcpServers.mockRejectedValueOnce(new Error("control channel closed"));
      await expect(h.sync()).rejects.toThrow("control channel closed");
      expect(sent(h)).toEqual([servers(chrome, docs)]);
      await h.sync();
      expect(sent(h)).toEqual([
        servers(chrome, docs),
        servers(moved, docs, notes),
        servers(moved, notes),
      ]);
    });

    it("resends the takeover when the desired set did not change since the rejection", async () => {
      const h = spawnedWith([chrome, docs], async () => [chrome]);
      h.setMcpServers.mockRejectedValueOnce(new Error("control channel closed"));
      await expect(h.sync()).rejects.toThrow("control channel closed");
      await h.sync();
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome, docs), servers(chrome)]);
      await h.sync();
      expect(h.setMcpServers).toHaveBeenCalledTimes(3);
    });

    it("sends only the desired set when the takeover succeeded but the drop call rejected", async () => {
      const h = spawnedWith([chrome, docs], async () => [chrome]);
      h.setMcpServers
        .mockResolvedValueOnce(noErrors)
        .mockRejectedValueOnce(new Error("control channel closed"));
      await expect(h.sync()).rejects.toThrow("control channel closed");
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome)]);
      await h.sync();
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome), servers(chrome)]);
      await h.sync();
      expect(h.setMcpServers).toHaveBeenCalledTimes(3);
    });

    it("reports a per-server takeover error, then redials the server instead of resending", async () => {
      const h = spawnedWith([chrome], async () => [chrome, notes]);
      h.setMcpServers.mockResolvedValueOnce(failing("notes"));
      await expect(h.sync()).rejects.toThrow("Could not connect MCP servers: notes");
      expect(h.reconnectMcpServer).not.toHaveBeenCalled();
      await h.sync();
      expect(h.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith("notes");
      expect(sent(h)).toEqual([servers(chrome, notes)]);
      await h.sync();
      expect(h.reconnectMcpServer).toHaveBeenCalledOnce();
      expect(h.setMcpServers).toHaveBeenCalledOnce();
    });

    it("does not send the drop call for a turn retired during the takeover, and sends it next turn", async () => {
      const h = spawnedWith([chrome, docs], async () => [chrome]);
      let current = true;
      h.setMcpServers.mockImplementationOnce(async () => {
        current = false;
        return noErrors;
      });
      await h.sync(() => current);
      expect(sent(h)).toEqual([servers(chrome, docs)]);
      current = true;
      await h.sync(() => current);
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome)]);
      await h.sync(() => current);
      expect(h.setMcpServers).toHaveBeenCalledTimes(2);
    });

    it("applies nothing for a retired query, before or after resolving", async () => {
      const stale = spawnedWith([chrome], async () => []);
      await stale.sync(() => false);
      const resolved = Promise.withResolvers<readonly ResolvedMcpServer[]>();
      const late = spawnedWith(
        [chrome],
        vi.fn<() => Promise<readonly ResolvedMcpServer[]>>().mockReturnValue(resolved.promise),
      );
      let current = true;
      const update = late.sync(() => current);
      current = false;
      resolved.resolve([]);
      await update;
      for (const h of [stale, late]) {
        expect(h.setMcpServers).not.toHaveBeenCalled();
        expect(h.mcpServerStatus).not.toHaveBeenCalled();
      }
    });

    it("keeps a failure that still cannot reconnect until a redial succeeds", async () => {
      const resolve = vi
        .fn<() => Promise<readonly ResolvedMcpServer[]>>()
        .mockResolvedValue([docs]);
      const h = spawnedWith([], resolve);
      h.setMcpServers.mockResolvedValueOnce(failing("docs"));
      await expect(h.sync()).rejects.toThrow("Could not connect MCP servers: docs");
      h.reconnectMcpServer.mockRejectedValueOnce(new Error("still down"));
      await expect(h.sync()).rejects.toThrow("Could not connect MCP servers: docs");
      await h.sync();
      expect(h.reconnectMcpServer.mock.calls).toEqual([["docs"], ["docs"]]);
      expect(sent(h)).toEqual([servers(docs)]);
      await h.sync();
      expect(h.setMcpServers).toHaveBeenCalledOnce();
    });

    it("restores the previous set after a partially failed native replacement", async () => {
      const unavailable = { ...chrome, id: "unavailable", name: "unavailable" };
      const h = spawnedWith([chrome], resolveTurns([unavailable], [chrome]));
      h.setMcpServers.mockResolvedValueOnce(failing("unavailable"));
      await expect(h.sync()).rejects.toThrow("Could not connect MCP servers: unavailable");
      await h.sync();
      expect(sent(h)).toEqual([
        servers(chrome, unavailable),
        servers(unavailable),
        servers(chrome),
      ]);
      expect(h.reconnectMcpServer).not.toHaveBeenCalled();
    });

    it("remembers a failure across a removal whose outcome is unknown and redials the re-added server", async () => {
      const h = spawnedWith([], resolveTurns([docs], [], [docs]));
      h.setMcpServers
        .mockResolvedValueOnce(failing("docs"))
        .mockRejectedValueOnce(new Error("control channel closed"));
      await expect(h.sync()).rejects.toThrow("Could not connect MCP servers: docs");
      // The removal may or may not have reached the CLI; the old failure still stands.
      await expect(h.sync()).rejects.toThrow("control channel closed");
      expect(h.reconnectMcpServer).not.toHaveBeenCalled();
      await h.sync();
      expect(sent(h)).toEqual([servers(docs), servers(), servers(docs)]);
      expect(h.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith("docs");
    });

    it("does not reject for a takeover error on a server the turn drops", async () => {
      const h = spawnedWith([chrome, docs], resolveTurns([chrome], [chrome, docs]));
      h.setMcpServers.mockResolvedValueOnce(failing("docs")).mockResolvedValueOnce(noErrors);
      await expect(h.sync()).resolves.toBeUndefined();
      expect(sent(h)).toEqual([servers(chrome, docs), servers(chrome)]);
      expect(h.reconnectMcpServer).not.toHaveBeenCalled();
      // The dropped server's failure left with it: re-adding it dials afresh.
      await expect(h.sync()).resolves.toBeUndefined();
      expect(sent(h).at(-1)).toEqual(servers(chrome, docs));
      expect(h.reconnectMcpServer).not.toHaveBeenCalled();
    });

    it("clears a failure when the turn sends the failed server with a changed config", async () => {
      const h = spawnedWith([], resolveTurns([docs], [docsMoved]));
      h.setMcpServers.mockResolvedValueOnce(failing("docs"));
      await expect(h.sync()).rejects.toThrow("Could not connect MCP servers: docs");
      h.reconnectMcpServer.mockRejectedValue(new Error("still down"));
      await expect(h.sync()).resolves.toBeUndefined();
      expect(sent(h)).toEqual([servers(docs), servers(docsMoved)]);
      expect(h.reconnectMcpServer).not.toHaveBeenCalled();
    });
  });

  it("orders an enable followed by a disable even when resolution is delayed", async () => {
    const resolved = Promise.withResolvers<readonly ResolvedMcpServer[]>();
    const resolve = vi
      .fn<(config: ThreadConfig) => Promise<readonly ResolvedMcpServer[]>>()
      .mockReturnValueOnce(resolved.promise)
      .mockResolvedValueOnce([]);
    const h = spawnedWith([], resolve);
    const enable = h.mcp.sync(h.query, { model: "sonnet", chromeMcp: true }, () => true);
    const disable = h.mcp.sync(h.query, { model: "sonnet", chromeMcp: false }, () => true);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    expect(h.setMcpServers).not.toHaveBeenCalled();
    resolved.resolve([chrome]);
    await Promise.all([enable, disable]);
    expect(sent(h)).toEqual([servers(chrome), servers()]);
  });

  it("orders a change after a background redial", async () => {
    const resolve = vi
      .fn<() => Promise<readonly ResolvedMcpServer[]>>()
      .mockResolvedValue([chrome]);
    const h = spawnedWith([chrome], resolve);
    const statuses = Promise.withResolvers<McpServerStatus[]>();
    h.mcpServerStatus.mockReturnValueOnce(statuses.promise);
    await h.sync();
    resolve.mockResolvedValue([]);
    const removed = h.sync();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    expect(h.setMcpServers).not.toHaveBeenCalled();
    statuses.resolve([status("chrome", "failed")]);
    await removed;
    expect(h.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith("chrome");
    expect(sent(h)).toEqual([servers(chrome), servers()]);
    expect(h.reconnectMcpServer.mock.invocationCallOrder[0]!).toBeLessThan(
      h.setMcpServers.mock.invocationCallOrder[0]!,
    );
  });

  it("stops holding the queue behind a stalled redial once the waiting turn is superseded", async () => {
    vi.useFakeTimers();
    try {
      const h = spawnedWith([chrome], resolveTurns([chrome], [chrome, docs], [chrome]));
      const stalled = Promise.withResolvers<void>();
      h.mcpServerStatus.mockResolvedValue([status("chrome", "failed")]);
      h.reconnectMcpServer.mockReturnValue(stalled.promise);
      // An unchanged turn starts a background redial that never settles.
      await h.sync();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith("chrome");

      let waitingIsCurrent = true;
      const settled = { waiting: false, next: false };
      const waiting = h.sync(() => waitingIsCurrent).then(() => void (settled.waiting = true));
      const next = h.sync().then(() => void (settled.next = true));
      // A changed turn waits for the redial while it is current, and queues the next turn behind it.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toEqual({ waiting: false, next: false });
      expect(h.setMcpServers).not.toHaveBeenCalled();

      waitingIsCurrent = false;
      await vi.advanceTimersByTimeAsync(250);
      expect(settled).toEqual({ waiting: true, next: true });
      await Promise.all([waiting, next]);
      // Neither turn sent anything, and the unchanged one found the redial still in flight.
      expect(h.setMcpServers).not.toHaveBeenCalled();
      expect(h.reconnectMcpServer).toHaveBeenCalledOnce();
      expect(h.mcpServerStatus).toHaveBeenCalledOnce();

      stalled.resolve();
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a query that was never initialized as unknown and applies the full set", async () => {
    const h = createQuery();
    const mcp = new ClaudeSdkMcpServers(async () => []);
    await mcp.sync(h.query, turn, () => true);
    expect(h.setMcpServers).not.toHaveBeenCalled();
    const other = createQuery();
    const loaded = new ClaudeSdkMcpServers(async () => [chrome]);
    await loaded.sync(other.query, turn, () => true);
    expect(other.setMcpServers).toHaveBeenCalledExactlyOnceWith(buildClaudeMcpServers([chrome]));
  });

  it("scopes state to the query that owns it", async () => {
    const resolve = vi
      .fn<() => Promise<readonly ResolvedMcpServer[]>>()
      .mockResolvedValue([chrome]);
    const mcp = new ClaudeSdkMcpServers(resolve);
    const first = createQuery();
    const replacement = createQuery();
    mcp.initialize(first.query, {});
    await mcp.sync(first.query, turn, () => true);
    mcp.initialize(replacement.query, buildClaudeMcpServers([chrome]));
    await mcp.sync(replacement.query, turn, () => true);
    expect(first.setMcpServers).toHaveBeenCalledOnce();
    expect(replacement.setMcpServers).not.toHaveBeenCalled();
  });

  describe("redialing failed servers", () => {
    it("redials a dynamic server it added without holding up an unchanged turn", async () => {
      const resolve = vi
        .fn<() => Promise<readonly ResolvedMcpServer[]>>()
        .mockResolvedValue([chrome, docs]);
      const h = spawnedWith([chrome], resolve);
      await h.sync();
      expect(h.setMcpServers).toHaveBeenCalledExactlyOnceWith(servers(chrome, docs));
      const redial = Promise.withResolvers<void>();
      h.mcpServerStatus.mockResolvedValue([status("docs", "failed")]);
      h.reconnectMcpServer.mockReturnValueOnce(redial.promise);
      await h.sync();
      await vi.waitFor(() => expect(h.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith("docs"));
      expect(h.setMcpServers).toHaveBeenCalledOnce();
      redial.resolve();
    });

    it("never redials a failed server outside the desired set", async () => {
      const resolve = vi
        .fn<() => Promise<readonly ResolvedMcpServer[]>>()
        .mockResolvedValueOnce([chrome, docs])
        .mockResolvedValue([chrome]);
      const h = spawnedWith([chrome], resolve);
      await h.sync();
      h.mcpServerStatus.mockResolvedValue([
        status("chrome", "connected"),
        status("user-configured", "failed"),
        status("docs", "failed"),
      ]);
      // Each unchanged turn starts one background pass once the previous one ends.
      await vi.waitFor(async () => {
        await h.sync();
        expect(h.mcpServerStatus.mock.calls.length).toBeGreaterThanOrEqual(2);
      });
      expect(h.reconnectMcpServer).not.toHaveBeenCalled();
    });

    it("redials a failed spawned server when the query has no resolver", async () => {
      const h = createQuery();
      const mcp = new ClaudeSdkMcpServers(undefined);
      mcp.initialize(h.query, buildClaudeMcpServers([chrome]));
      h.mcpServerStatus.mockResolvedValue([status("chrome", "failed"), status("user", "failed")]);
      await mcp.sync(h.query, turn, () => true);
      await vi.waitFor(() =>
        expect(h.reconnectMcpServer).toHaveBeenCalledExactlyOnceWith("chrome"),
      );
      expect(h.setMcpServers).not.toHaveBeenCalled();
    });

    it("does nothing without a resolver for a query that was never initialized", async () => {
      const h = createQuery();
      const mcp = new ClaudeSdkMcpServers(undefined);
      h.mcpServerStatus.mockResolvedValue([status("chrome", "failed")]);
      await mcp.sync(h.query, turn, () => true);
      await Promise.resolve();
      expect(h.mcpServerStatus).not.toHaveBeenCalled();
      expect(h.reconnectMcpServer).not.toHaveBeenCalled();
    });
  });

  describe("spawn set for a restarted query", () => {
    it("returns the initial set until a turn resolves one, then the latest resolved set", async () => {
      const resolve = vi
        .fn<() => Promise<readonly ResolvedMcpServer[]>>()
        .mockResolvedValueOnce([chrome, docs])
        .mockResolvedValue([docs]);
      const h = spawnedWith([chrome], resolve);
      const initial = buildClaudeMcpServers([chrome]);
      expect(h.mcp.spawnSet(initial)).toBe(initial);
      await h.sync();
      expect(h.mcp.spawnSet(initial)).toEqual(buildClaudeMcpServers([chrome, docs]));
      await h.sync();
      expect(h.mcp.spawnSet(initial)).toEqual(buildClaudeMcpServers([docs]));
    });

    it("ignores a set resolved for a retired turn", async () => {
      const h = spawnedWith([chrome], async () => [chrome, docs]);
      const initial = buildClaudeMcpServers([chrome]);
      await h.sync(() => false);
      let current = true;
      const resolved = Promise.withResolvers<readonly ResolvedMcpServer[]>();
      const late = spawnedWith([chrome], () => resolved.promise);
      const update = late.sync(() => current);
      current = false;
      resolved.resolve([chrome, docs]);
      await update;
      expect(h.mcp.spawnSet(initial)).toBe(initial);
      expect(late.mcp.spawnSet(initial)).toBe(initial);
    });
  });

  it("retires a cancelled hung control without blocking the next query", async () => {
    const h = createQuery();
    const replacement = createQuery();
    const stalled = Promise.withResolvers<SetResult>();
    h.setMcpServers.mockReturnValueOnce(stalled.promise);
    const mcp = new ClaudeSdkMcpServers(async () => [docs]);
    const abort = new AbortController();
    mcp.initialize(h.query, buildClaudeMcpServers([chrome]));
    const syncing = mcp.sync(h.query, turn, () => !abort.signal.aborted, abort.signal);
    await vi.waitFor(() => expect(h.setMcpServers).toHaveBeenCalledOnce());
    abort.abort();
    await syncing;
    expect(h.close).toHaveBeenCalledOnce();
    expect(mcp.isUnsafe(h.query)).toBe(true);
    expect(mcp.spawnSet(buildClaudeMcpServers([chrome]))).toEqual({});
    await expect(mcp.sync(h.query, turn, () => true)).rejects.toThrow("must be restarted");
    mcp.initialize(replacement.query, {});
    await mcp.sync(replacement.query, turn, () => true);
    stalled.resolve({ added: [], removed: [], errors: {} });
    await Promise.resolve();
    expect(h.setMcpServers).toHaveBeenCalledOnce();
    expect(replacement.setMcpServers).toHaveBeenCalledExactlyOnceWith(servers(docs));
  });

  it("redacts control errors for managed MCP synchronization", async () => {
    const h = createQuery();
    h.setMcpServers.mockRejectedValueOnce(new Error("secret-value"));
    const mcp = new ClaudeSdkMcpServers(async () => [docs], true);
    mcp.initialize(h.query, {});
    await expect(mcp.sync(h.query, turn, () => true)).rejects.toThrow(
      "Claude MCP synchronization failed.",
    );
    expect(sent(h)).toEqual([servers(docs)]);
  });
});
