/**
 * Live-process tests for `probeAcpCapabilities` compatibility and timing paths.
 *
 * These drive the real probe against a fake ACP agent process
 * (`fixtures/fake-acp-agent.mjs`) that injects deterministic timing faults.
 *
 * Each test asserts the correct behavior for timing and process-failure paths
 * that are difficult to exercise reliably against a live provider.
 */
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { probeAcpCapabilities, type AcpProbeResult } from "./probe";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

function probeWith(
  env: Record<string, string>,
  timeoutMs: number,
): Promise<AcpProbeResult | undefined> {
  return probeAcpCapabilities(process.execPath, [FIXTURE], process.cwd(), {
    env,
    timeoutMs,
    label: "stress",
  });
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

describe("probeAcpCapabilities live-process paths", () => {
  it("uses native ACP classification to ignore startup stdout diagnostics", async ({ expect }) => {
    const result = await probeWith({ FAKE_STDOUT_TEXT: "fixture startup diagnostic\n" }, 5_000);
    expect(result?.sessionEstablished).toBe(true);
  });

  // These two catalog orderings both require the per-model config sweep to
  // finish inside the caller's real 3000ms budget. Under full-suite load the
  // production 2s slash-command grace plus the handshake can consume that
  // budget before the sweep, returning only the current model. Run the two
  // orderings as their own concurrent group so the file's remaining probe
  // wave cannot extend their deadline; the group after this one starts only
  // after it settles.
  describe.concurrent("declared model effort orderings", () => {
    it.for(["plain,reasoning", "reasoning,plain"])(
      "preserves verified empty effort selectors for catalog %s when declared",
      async (models, { expect }) => {
        const result = await probeAcpCapabilities(process.execPath, [FIXTURE], process.cwd(), {
          env: {
            FAKE_MODELS: models,
            FAKE_REASONING_EFFORT: "1",
            FAKE_NO_EFFORT_MODELS: "plain",
          },
          timeoutMs: 3_000,
          preserveEmptyModelEfforts: true,
        });

        expect(result?.modelEfforts).toEqual({ plain: [], reasoning: ["low", "high"] });
      },
    );
  });

  // Remaining successful probe cases own independent children and marker
  // files. They only assert capability data captured at initialize or
  // session/new, before the per-model sweep, so they keep a concurrent group.
  describe("remaining capability probes", () => {
    it.concurrent("keeps absent effort selectors unspecified for undeclared probe behavior", async ({
      expect,
    }) => {
      const result = await probeWith(
        {
          FAKE_MODELS: "reasoning,plain",
          FAKE_REASONING_EFFORT: "1",
          FAKE_NO_EFFORT_MODELS: "plain",
        },
        3_000,
      );

      expect(result?.modelEfforts).toEqual({ reasoning: ["low", "high"] });
    });

    it.concurrent.for([false, true])(
      "can discover a persistent runtime without creating or authenticating a session (preserve empty efforts: %s)",
      async (preserveEmptyModelEfforts, { expect }) => {
        const root = await mkdtemp(join(tmpdir(), "poracode-acp-init-only-"));
        const initMarker = join(root, "initialize.json");
        const newMarker = join(root, "created.txt");
        try {
          const result = await probeAcpCapabilities(process.execPath, [FIXTURE], process.cwd(), {
            timeoutMs: 3_000,
            sessionProbe: "initialize-only",
            preserveEmptyModelEfforts,
            fsTextCapability: false,
            terminalCapability: false,
            env: {
              FAKE_INITIALIZE_MARKER: initMarker,
              FAKE_SESSION_NEW_MARKER: newMarker,
              FAKE_LOAD_CAPABILITY: "1",
            },
          });
          expect(result?.supportsResume).toBe(true);
          expect(result?.sessionEstablished).not.toBe(true);
          expect(result?.modelEfforts).toBeUndefined();
          expect(JSON.parse(await readFile(initMarker, "utf8"))).toMatchObject({
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          });
          await expect(access(newMarker)).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.concurrent.for([
      { env: { FAKE_SESSION_RESUME_CAPABILITY: "1" }, capability: "session/resume" },
      { env: { FAKE_LOAD_CAPABILITY: "1" }, capability: "session/load" },
    ] as const)("reports resumability from $capability", async ({ env }, { expect }) => {
      const result = await probeWith(env, 3_000);

      expect(result?.supportsResume).toBe(true);
    });

    it.concurrent("uses initialize._meta.modelState after a successful session handshake", async ({
      expect,
    }) => {
      const result = await probeWith({ FAKE_INIT_MODELS: "grok-4.5" }, 3_000);

      expect(result?.models).toEqual([{ id: "grok-4.5", label: "Grok 4.5" }]);
      expect(result?.modelMetadata).toEqual({
        "grok-4.5": { totalContextTokens: 500_000 },
      });
      expect(result?.authState).toBe("authenticated");
    });

    it.concurrent.for([
      { capability: "delete", expected: "session/delete" },
      { capability: "close", expected: "session/close" },
      { capability: "null-delete-close", expected: "session/close" },
    ] as const)(
      "cleans up its disposable session with $expected for capability $capability",
      async ({ capability, expected }, { expect }) => {
        const root = await mkdtemp(join(tmpdir(), "poracode-acp-probe-"));
        const marker = join(root, "cleanup.txt");
        try {
          const result = await probeWith(
            {
              FAKE_SESSION_CLEANUP_CAPABILITY: capability,
              FAKE_SESSION_CLEANUP_MARKER: marker,
            },
            5_000,
          );

          expect(result?.sessionEstablished).toBe(true);
          expect(await readFile(marker, "utf8")).toBe(expected);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.concurrent("does not call a null session cleanup capability", async ({ expect }) => {
      const root = await mkdtemp(join(tmpdir(), "poracode-acp-probe-"));
      const marker = join(root, "cleanup.txt");
      try {
        await probeWith(
          {
            FAKE_SESSION_CLEANUP_CAPABILITY: "null",
            FAKE_SESSION_CLEANUP_MARKER: marker,
          },
          3_000,
        );

        await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  it("reserves enough of a short probe deadline to delete the session", async ({ expect }) => {
    const root = await mkdtemp(join(tmpdir(), "poracode-acp-probe-"));
    const marker = join(root, "cleanup.txt");
    const started = Date.now();
    try {
      const result = await probeWith(
        {
          FAKE_SESSION_CLEANUP_CAPABILITY: "delete",
          FAKE_SESSION_CLEANUP_MARKER: marker,
        },
        800,
      );

      expect(result?.sessionEstablished).toBe(true);
      expect(await readFile(marker, "utf8")).toBe("session/delete");
      expect(Date.now() - started).toBeLessThan(1_300);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.for(["error", "hang"] as const)(
    "keeps the detection result when session cleanup returns %s",
    async (behavior, { expect }) => {
      const started = Date.now();
      const result = await probeWith(
        {
          FAKE_SESSION_CLEANUP_CAPABILITY: "delete",
          FAKE_SESSION_CLEANUP_BEHAVIOR: behavior,
        },
        1_200,
      );

      expect(result?.sessionEstablished).toBe(true);
      expect(Date.now() - started).toBeLessThan(1_700);
    },
  );

  it("does not expose initialize models when the session requires authentication", async ({
    expect,
  }) => {
    const result = await probeWith(
      { FAKE_INIT_MODELS: "grok-4.5", FAKE_AUTH_REQUIRED_ON_NEW: "1" },
      3_000,
    );

    expect(result?.models).toBeUndefined();
    expect(result?.authState).toBe("missing");
  });

  // The two ~2s real-deadline cases run concurrently; each probe owns its
  // child process and this suite has no shared registries.
  describe.concurrent("probe deadline paths", () => {
    it("captures slash commands delivered in a later batch within the 2s grace window", async ({
      expect,
    }) => {
      // Qoder can deliver its initial command list after newSession resolves and
      // may append skills after its built-ins have already been published.
      const result = await probeWith(
        {
          FAKE_SLASH_BATCHES: JSON.stringify([
            { delayMs: 300, commands: [{ name: "quest", description: "workflow orchestrator" }] },
            {
              delayMs: 700,
              commands: [
                { name: "quest", description: "workflow orchestrator" },
                { name: "status", description: "show status" },
              ],
            },
          ]),
        },
        5_000,
      );

      const ids = result?.slashCommands?.map((command) => command.id) ?? [];
      expect(ids).toContain("quest");
      expect(ids).toContain("status");
    });

    it("cuts off a wedged session/set_config_option instead of hanging", async ({ expect }) => {
      // The budget is deliberately large enough that per-model probing IS reached
      // (slash grace ~2s first), so the wedged config RPC actually fires. It must
      // be cut off by MODEL_THOUGHT_LEVEL_PROBE_TIMEOUT_MS (300ms) and the global
      // budget — before the fix this RPC had no timeout and hung the probe forever.
      const probePromise = probeWith(
        {
          FAKE_MODELS: "auto,ultimate",
          FAKE_HANG_SET_CONFIG: "1",
          // Safety net so the fake agent is reaped even if the probe regresses.
          FAKE_SELF_DESTRUCT_MS: "8000",
        },
        3_000,
      );

      let timer: ReturnType<typeof setTimeout>;
      const watchdog = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 4_000);
      });

      try {
        const outcome = await Promise.race([
          probePromise.then(() => "resolved" as const),
          watchdog,
        ]);
        // ~2s slash grace + one wedged model RPC cut off at ~300ms ≈ 2.3s, well
        // inside the 3s budget. A regression to the untimed RPC never resolves.
        expect(outcome).toBe("resolved");
      } finally {
        clearTimeout(timer!);
        await probePromise.catch(() => undefined);
      }
    });
  });

  it("bounds the whole probe by timeoutMs, not just the handshake", async ({ expect }) => {
    // The slash-command grace and per-model config RPCs must share the single
    // caller-supplied budget rather than extending it.
    const started = Date.now();
    await probeWith(
      {
        FAKE_MODELS: "auto,ultimate,fast",
        FAKE_REASONING_EFFORT: "1",
        FAKE_SLASH_BATCHES: JSON.stringify([
          { delayMs: 50, commands: [{ name: "quest", description: "workflow" }] },
        ]),
        FAKE_SET_CONFIG_DELAY_MS: "800",
      },
      1_000,
    );
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1_500);
  });

  it("aborts promptly when the agent crashes right after session/new", async ({ expect }) => {
    // Process exit must end the slash grace and prevent per-model retries.
    const started = Date.now();
    await probeWith(
      {
        FAKE_MODELS: "auto,m1,m2,m3",
        FAKE_REASONING_EFFORT: "1",
        FAKE_CRASH_AFTER_NEW_SESSION: "1",
      },
      5_000,
    );
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1_000);
  });

  it("aborts and reaps the probe process when its caller is cancelled", async ({ expect }) => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = probeAcpCapabilities(process.execPath, [FIXTURE], process.cwd(), {
      timeoutMs: 5_000,
      label: "cancelled",
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 100);

    await pending;

    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("cleans up a created session before reaping an aborted probe", async ({ expect }) => {
    const root = await mkdtemp(join(tmpdir(), "poracode-acp-probe-"));
    const sessionMarker = join(root, "session.txt");
    const cleanupMarker = join(root, "cleanup.txt");
    const abort = new AbortController();
    const started = Date.now();
    try {
      const pending = probeAcpCapabilities(process.execPath, [FIXTURE], process.cwd(), {
        env: {
          FAKE_SESSION_CLEANUP_CAPABILITY: "delete",
          FAKE_SESSION_CLEANUP_MARKER: cleanupMarker,
          FAKE_SESSION_NEW_MARKER: sessionMarker,
        },
        timeoutMs: 5_000,
        label: "cancelled-after-session",
        signal: abort.signal,
      });
      await waitForFile(sessionMarker);
      await new Promise((resolve) => setTimeout(resolve, 25));
      abort.abort();

      await pending;

      expect(await readFile(cleanupMarker, "utf8")).toBe("session/delete");
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports why the probe produced no result via onFailureDetail", async ({ expect }) => {
    // An agent that exits before the handshake used to fail silently; an
    // install that cleanses and retries must be able to name the failure.
    const details: string[] = [];
    const result = await probeAcpCapabilities(
      process.execPath,
      ["-e", "process.exit(3)"],
      process.cwd(),
      { timeoutMs: 5_000, label: "detail-exit", onFailureDetail: (reason) => details.push(reason) },
    );

    expect(result).toBeUndefined();
    expect(details).toHaveLength(1);
    // The SDK may report the exit as a closed connection before the probe's
    // own child-exited race fires; either way the reason must be surfaced.
    expect(details[0]).toMatch(/closed|exited/);
  });

  it("reports a refused launch under an enforced mock session via onFailureDetail", async ({
    expect,
  }) => {
    const originalMock = process.env.PORACODE_MOCK_AGENTS;
    const originalDev = process.env.PORACODE_IS_DEV;
    process.env.PORACODE_MOCK_AGENTS = "1";
    process.env.PORACODE_IS_DEV = "1";
    try {
      const details: string[] = [];
      const result = await probeAcpCapabilities(process.execPath, [FIXTURE], process.cwd(), {
        timeoutMs: 5_000,
        label: "detail-mock",
        onFailureDetail: (reason) => details.push(reason),
      });

      expect(result).toBeUndefined();
      expect(details).toHaveLength(1);
      expect(details[0]).toContain("mock QA session");
      expect(details[0]).toContain("session-probe");
    } finally {
      if (originalMock === undefined) delete process.env.PORACODE_MOCK_AGENTS;
      else process.env.PORACODE_MOCK_AGENTS = originalMock;
      if (originalDev === undefined) delete process.env.PORACODE_IS_DEV;
      else process.env.PORACODE_IS_DEV = originalDev;
    }
  });
});
