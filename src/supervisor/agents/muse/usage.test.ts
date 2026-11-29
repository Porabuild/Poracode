import { describe, expect, it, vi } from "vitest";
import {
  collectMuseCliUsage,
  museVersionSupportsUsage,
  parseMuseUsageJson,
  type MuseUsageDeps,
  type MuseUsageRunResult,
  type MuseUsageTarget,
} from "./usage";

const NOW = 1_700_000_000_000;
const WINDOW_RESET = NOW + 86_400_000;
const WEEKLY_RESET = NOW + 2 * 86_400_000;

// Sanitized `muse usage --json` output (Muse Code 1.4.25).
const CLI_DOC = JSON.stringify({
  schemaVersion: 1,
  allowance: {
    tier: "Muse Code Power Usage",
    window: { usedPercent: 2, resetsAtMs: WINDOW_RESET },
    weekly: { usedPercent: 94, resetsAtMs: WEEKLY_RESET },
    asOfMs: NOW,
    source: "mint",
  },
  reason: null,
  hint: null,
});

const OK: MuseUsageRunResult = { ok: true, stdout: "", stderr: "" };

/** Nonsecret CLI account metadata, as `parseMuseAccountIdentity` emits it. */
const ACCOUNT_IDENTITY = JSON.stringify({
  userEmail: "me@example.com",
  mechanism: "oauth",
  storage: "keychain",
  obtainedVia: "device_code",
});

function deps(
  overrides: Partial<MuseUsageDeps> & { usageDoc?: string; native?: string | undefined } = {},
): MuseUsageDeps & { calls: string[] } {
  const calls: string[] = [];
  const usageDoc = overrides.usageDoc ?? CLI_DOC;
  return {
    calls,
    resolveNativeExecutable: async () => ("native" in overrides ? overrides.native : "/bin/muse"),
    activeWslDistros: () => [],
    resolveWslExecutable: async () => undefined,
    readCliAccountIdentity: async () => ACCOUNT_IDENTITY,
    readWslAccountIdentity: async () => ACCOUNT_IDENTITY,
    run: vi.fn<MuseUsageDeps["run"]>(async (_target: MuseUsageTarget, args: string[]) => {
      calls.push(args.join(" "));
      if (args[0] === "--version") return { ...OK, stdout: "Muse Code 1.4.25 (1.4.25-R9361.1)" };
      return { ...OK, stdout: usageDoc };
    }),
  };
}

describe("parseMuseUsageJson", () => {
  it("maps the observed v1 document to plan and ordered meter windows", () => {
    expect(parseMuseUsageJson(CLI_DOC, NOW)).toEqual({
      providerId: "muse",
      status: "ok",
      windows: [
        {
          id: "session-5h",
          label: "Session (5h)",
          usedPercent: 2,
          unit: "percent",
          resetsAt: WINDOW_RESET,
        },
        { id: "weekly", label: "Weekly", usedPercent: 94, unit: "percent", resetsAt: WEEKLY_RESET },
      ],
      fetchedAt: NOW,
      plan: "Muse Code Power Usage",
    });
  });

  it("accepts a partial allowance and keeps zero usage", () => {
    const snapshot = parseMuseUsageJson(
      JSON.stringify({ schemaVersion: 1, allowance: { tier: "Muse Code Everyday Usage" } }),
      NOW,
    );
    expect(snapshot).toMatchObject({ status: "ok", windows: [], plan: "Muse Code Everyday Usage" });
    expect(
      parseMuseUsageJson(
        JSON.stringify({
          schemaVersion: 1,
          allowance: { weekly: { usedPercent: 0, resetsAtMs: WEEKLY_RESET } },
        }),
        NOW,
      ).windows,
    ).toEqual([
      { id: "weekly", label: "Weekly", usedPercent: 0, unit: "percent", resetsAt: WEEKLY_RESET },
    ]);
  });

  it("maps a valid null allowance for an API-key-only account to absent allowance", () => {
    expect(
      parseMuseUsageJson(
        JSON.stringify({
          schemaVersion: 1,
          allowance: null,
          reason: "no subscription for API key",
          hint: null,
        }),
        NOW,
      ),
    ).toEqual({ providerId: "muse", status: "ok", windows: [], fetchedAt: NOW });
  });

  it("reports a signed-out CLI as auth-missing, not a healthy empty account", () => {
    expect(
      parseMuseUsageJson(
        JSON.stringify({ schemaVersion: 1, allowance: null, reason: "not logged in", hint: null }),
        NOW,
      ),
    ).toEqual({ providerId: "muse", status: "auth-missing", windows: [], fetchedAt: NOW });
  });

  it.each([
    "not-json",
    "[]",
    "null",
    JSON.stringify({ schemaVersion: 2, allowance: { tier: "future" } }),
    JSON.stringify({ allowance: { tier: "missing schema" } }),
    JSON.stringify({ schemaVersion: 1 }),
    JSON.stringify({ schemaVersion: 1, allowance: { window: { usedPercent: "2" } } }),
    JSON.stringify({ schemaVersion: 1, allowance: { window: { usedPercent: 101 } } }),
    JSON.stringify({ schemaVersion: 1, allowance: { weekly: { usedPercent: -1 } } }),
    JSON.stringify({ schemaVersion: 1, allowance: { tier: "" } }),
  ])("rejects malformed or unsupported documents: %s", (raw) => {
    expect(parseMuseUsageJson(raw, NOW)).toEqual({
      providerId: "muse",
      status: "error",
      windows: [],
      fetchedAt: NOW,
    });
  });

  it("drops an invalid reset without discarding a valid window", () => {
    expect(
      parseMuseUsageJson(
        JSON.stringify({
          schemaVersion: 1,
          allowance: { window: { usedPercent: 12.34, resetsAtMs: -5 } },
        }),
        NOW,
      ).windows,
    ).toEqual([{ id: "session-5h", label: "Session (5h)", usedPercent: 12.3, unit: "percent" }]);
  });
});

describe("museVersionSupportsUsage", () => {
  it.each([
    ["Muse Code 1.4.13 (1.4.13-R9000.1)", true],
    ["Muse Code 1.4.25 (1.4.25-R9361.1)", true],
    ["Muse Code 1.5.0", true],
    ["Muse Code 2.0.0", true],
    ["Muse Code 1.4.12", false],
    ["Muse Code 1.3.9", false],
    ["Muse Code 0.9.99", false],
    ["unknown", false],
  ])("%s -> %s", (raw, expected) => {
    expect(museVersionSupportsUsage(raw)).toBe(expected);
  });
});

describe("collectMuseCliUsage", () => {
  it("runs --version then usage --json with the update check disabled and no stdin", async () => {
    const run = vi.fn<MuseUsageDeps["run"]>(async (_target: MuseUsageTarget, args: string[]) =>
      args[0] === "--version"
        ? { ...OK, stdout: "Muse Code 1.4.25 (1.4.25-R9361.1)" }
        : { ...OK, stdout: CLI_DOC },
    );
    const d = deps();
    d.run = run;
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("ok");
    expect(run.mock.calls.map(([, args]) => args)).toEqual([["--version"], ["usage", "--json"]]);
  });

  it("never runs usage on an older CLI and reports unsupported", async () => {
    const d = deps();
    d.run = vi.fn<MuseUsageDeps["run"]>(async (_t: MuseUsageTarget, args: string[]) =>
      args[0] === "--version" ? { ...OK, stdout: "Muse Code 1.4.12" } : OK,
    );
    expect(await collectMuseCliUsage(NOW, d)).toEqual({
      providerId: "muse",
      status: "unsupported",
      windows: [],
      fetchedAt: NOW,
    });
    expect((d.run as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("reports unsupported when no binary exists anywhere", async () => {
    expect(await collectMuseCliUsage(NOW, deps({ native: undefined }))).toMatchObject({
      status: "unsupported",
    });
  });

  it("maps the real signed-out stderr to auth-missing even with empty stdout", async () => {
    const d = deps();
    d.run = vi.fn<MuseUsageDeps["run"]>(async (_t: MuseUsageTarget, args: string[]) =>
      args[0] === "--version"
        ? { ...OK, stdout: "Muse Code 1.4.25" }
        : { ok: false, stdout: "", stderr: "muse usage: not logged in: run `muse login` first" },
    );
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("auth-missing");
  });

  it("treats a failed --version execution as transient, not as an old CLI", async () => {
    const d = deps();
    d.run = vi.fn<MuseUsageDeps["run"]>(async () => ({
      ok: false,
      stdout: "",
      stderr: "spawn EACCES",
    }));
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("error");
    expect((d.run as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("probes live distros in a deterministic order regardless of input order", async () => {
    const probed: string[] = [];
    const d: MuseUsageDeps = {
      resolveNativeExecutable: async () => undefined,
      activeWslDistros: () => ["Zeta", "Alpha", "Zeta", "Mid"],
      resolveWslExecutable: async (distro) => `/usr/bin/muse-${distro}`,
      readCliAccountIdentity: async () => ACCOUNT_IDENTITY,
      readWslAccountIdentity: async () => ACCOUNT_IDENTITY,
      run: async (target, args) => {
        const distro = target.location.kind === "wsl" ? target.location.distro : "native";
        probed.push(`${distro}:${args[0]}`);
        return args[0] === "--version"
          ? { ...OK, stdout: "Muse Code 1.4.25" }
          : { ok: false, stdout: "", stderr: "muse usage: not logged in" };
      },
    };
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("auth-missing");
    // Deduplicated and alphabetical: Alpha, Mid, Zeta — never the input order.
    expect(probed).toEqual([
      "Alpha:--version",
      "Alpha:usage",
      "Mid:--version",
      "Mid:usage",
      "Zeta:--version",
      "Zeta:usage",
    ]);
  });

  it("keeps trying live distros after a signed-out one", async () => {
    const probed: string[] = [];
    const d: MuseUsageDeps = {
      resolveNativeExecutable: async () => undefined,
      // Input order is deliberately not alphabetical: probing must be sorted.
      activeWslDistros: () => ["Ubuntu", "Debian"],
      resolveWslExecutable: async (distro) => `/home/me/.local/bin/muse-${distro}`,
      readCliAccountIdentity: async () => ACCOUNT_IDENTITY,
      readWslAccountIdentity: async () => ACCOUNT_IDENTITY,
      run: async (target, args) => {
        const distro = target.location.kind === "wsl" ? target.location.distro : "native";
        if (args[0] === "--version") {
          probed.push(`${distro}:version`);
          return { ...OK, stdout: "Muse Code 1.4.25" };
        }
        probed.push(`${distro}:usage`);
        // The alphabetically first distro is signed out; the next one answers.
        return distro === "Debian"
          ? { ok: false, stdout: "", stderr: "muse usage: not logged in: run `muse login` first" }
          : { ...OK, stdout: CLI_DOC };
      },
    };
    // Debian probes first (alphabetical), is signed out, then Ubuntu answers.
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("ok");
    expect(probed).toEqual(["Debian:version", "Debian:usage", "Ubuntu:version", "Ubuntu:usage"]);
  });

  it("retains auth-missing when every live distro is signed out", async () => {
    const d: MuseUsageDeps = {
      resolveNativeExecutable: async () => undefined,
      activeWslDistros: () => ["Ubuntu", "Debian"],
      resolveWslExecutable: async (distro) => `/usr/bin/muse-${distro}`,
      readCliAccountIdentity: async () => ACCOUNT_IDENTITY,
      readWslAccountIdentity: async () => ACCOUNT_IDENTITY,
      run: async (_target, args) =>
        args[0] === "--version"
          ? { ...OK, stdout: "Muse Code 1.4.25" }
          : { ok: false, stdout: "", stderr: "muse usage: not logged in: run `muse login` first" },
    };
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("auth-missing");
  });

  it("drops non-integer and malformed reset epochs", async () => {
    for (const resetsAtMs of [
      NOW + 0.5,
      -1,
      0,
      "soon",
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const snapshot = parseMuseUsageJson(
        JSON.stringify({
          schemaVersion: 1,
          allowance: { window: { usedPercent: 10, resetsAtMs } },
        }),
        NOW,
      );
      expect(snapshot.windows).toEqual([
        { id: "session-5h", label: "Session (5h)", usedPercent: 10, unit: "percent" },
      ]);
    }
  });

  it("never surfaces raw stdout or stderr in the snapshot", async () => {
    const d = deps();
    d.run = vi.fn<MuseUsageDeps["run"]>(async (_t: MuseUsageTarget, args: string[]) =>
      args[0] === "--version"
        ? { ...OK, stdout: "Muse Code 1.4.25" }
        : { ok: false, stdout: "", stderr: "boom: dca:secret-token" },
    );
    const snapshot = await collectMuseCliUsage(NOW, d);
    expect(snapshot).toEqual({ providerId: "muse", status: "error", windows: [], fetchedAt: NOW });
    expect(JSON.stringify(snapshot)).not.toContain("secret");
  });

  it("keeps a transient native failure authoritative instead of falling back to WSL", async () => {
    const d = deps();
    d.run = vi.fn<MuseUsageDeps["run"]>(async () => ({ ok: false, stdout: "", stderr: "" }));
    const resolveWslExecutable = vi.fn<MuseUsageDeps["resolveWslExecutable"]>(
      async () => "/usr/bin/muse",
    );
    d.resolveWslExecutable = resolveWslExecutable;
    d.activeWslDistros = () => ["Ubuntu"];
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("error");
    expect(resolveWslExecutable).not.toHaveBeenCalled();
  });

  it("never probes WSL when no live distro is supplied", async () => {
    const resolveWslExecutable = vi.fn<MuseUsageDeps["resolveWslExecutable"]>(
      async () => "/usr/bin/muse",
    );
    const d = deps({ native: undefined });
    d.resolveWslExecutable = resolveWslExecutable;
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("unsupported");
    expect(resolveWslExecutable).not.toHaveBeenCalled();
  });

  it("reads WSL quota from /tmp with the distro's real Linux executable", async () => {
    const targets: MuseUsageTarget[] = [];
    const d: MuseUsageDeps = {
      resolveNativeExecutable: async () => undefined,
      activeWslDistros: () => ["Ubuntu"],
      resolveWslExecutable: async () => "/home/me/.local/bin/muse",
      readCliAccountIdentity: async () => ACCOUNT_IDENTITY,
      readWslAccountIdentity: async () => ACCOUNT_IDENTITY,
      run: async (target, args) => {
        targets.push(target);
        return args[0] === "--version"
          ? { ...OK, stdout: "Muse Code 1.4.25" }
          : { ...OK, stdout: CLI_DOC };
      },
    };
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("ok");
    expect(targets[0]).toEqual({
      executable: "/home/me/.local/bin/muse",
      location: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/tmp",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\",
      },
    });
  });

  it("prefers native quota and skips WSL when the native CLI answers", async () => {
    const d: MuseUsageDeps = {
      resolveNativeExecutable: async () => "/bin/muse",
      activeWslDistros: () => ["Ubuntu"],
      resolveWslExecutable: vi.fn<MuseUsageDeps["resolveWslExecutable"]>(
        async () => "/usr/bin/muse",
      ),
      readCliAccountIdentity: async () => ACCOUNT_IDENTITY,
      readWslAccountIdentity: async () => ACCOUNT_IDENTITY,
      run: async (_target, args) =>
        args[0] === "--version"
          ? { ...OK, stdout: "Muse Code 1.4.25" }
          : { ...OK, stdout: CLI_DOC },
    };
    expect((await collectMuseCliUsage(NOW, d)).status).toBe("ok");
    expect(d.resolveWslExecutable).not.toHaveBeenCalled();
  });

  it("honors an aborted service lifetime before spawning anything", async () => {
    const controller = new AbortController();
    controller.abort();
    const d = deps();
    await expect(collectMuseCliUsage(NOW, d, controller.signal)).rejects.toThrow(/abort/i);
    expect(d.run).not.toHaveBeenCalled();
  });

  it("passes the abort signal to the CLI runner", async () => {
    const controller = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const d = deps();
    d.run = vi.fn<MuseUsageDeps["run"]>(async (_t: MuseUsageTarget, args: string[], options) => {
      signals.push(options.signal);
      return args[0] === "--version"
        ? { ...OK, stdout: "Muse Code 1.4.25" }
        : { ...OK, stdout: CLI_DOC };
    });
    await collectMuseCliUsage(NOW, d, controller.signal);
    expect(signals).toEqual([controller.signal, controller.signal]);
  });
});
