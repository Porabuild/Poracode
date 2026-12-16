import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, AgentUpdateInfo } from "@/shared/contracts";

vi.mock("../publicRegistryTransport", () => ({
  fetchPublicRegistry: async (request: {
    source: string;
    target?: string;
    url?: string;
  }): Promise<{ status: number; body: Buffer }> => {
    const target = request.target ? encodeURIComponent(request.target) : "";
    const url =
      request.source === "agent-version"
        ? request.url
        : request.source === "homebrew-cask"
          ? `https://raw.githubusercontent.com/Homebrew/homebrew-cask/HEAD/Casks/${request.target?.[0]?.toLowerCase()}/${target}.rb`
          : request.source === "homebrew-formula"
            ? `https://formulae.brew.sh/api/formula/${target}.json`
            : request.source === "npm-versions"
              ? `https://registry.npmjs.org/${target}`
              : `https://registry.npmjs.org/${target}/latest`;
    if (!url) throw new Error(`Missing URL for registry source ${request.source}`);
    const response = await fetch(url);
    const shaped = response as Response & {
      json?: () => Promise<unknown>;
      text?: () => Promise<string>;
    };
    const body =
      typeof shaped.arrayBuffer === "function"
        ? Buffer.from(await shaped.arrayBuffer())
        : typeof shaped.json === "function"
          ? Buffer.from(JSON.stringify(await shaped.json()) ?? "null")
          : Buffer.from((await shaped.text?.()) ?? "");
    return { status: response.status ?? (response.ok ? 200 : 500), body };
  },
}));
import { resolveUnrestrictedPermissionConfig } from "@/shared/agents/unrestrictedPermissions";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import {
  clearLatestVersionCache,
  getLatestVersionForAdapter,
  resolveUpdateCommand,
} from "../updateAgent";
import { createKimiAdapter } from "./index";
import {
  buildKimiProbeCapabilities,
  hasKimiCredential,
  hasKimiOAuthCredential,
  kimiDefaultCapabilities,
  kimiDetectionSpec,
  kimiTerminalAuthMethod,
  normalizeKimiProbeEfforts,
} from "./detection";

describe("hasKimiCredential", () => {
  it("detects a non-empty api_key under [providers.*]", () => {
    const toml = ["[providers.moonshot]", 'api_key = "sk-real-value"'].join("\n");
    expect(hasKimiCredential(toml)).toBe(true);
  });

  it("detects an oauth sub-table", () => {
    const toml = ["[providers.moonshot.oauth]", 'access_token = "tok-123"'].join("\n");
    expect(hasKimiCredential(toml)).toBe(true);
  });

  it("detects an inline oauth table with a value", () => {
    const toml = '[providers.moonshot]\noauth = { access_token = "tok-123" }';
    expect(hasKimiCredential(toml)).toBe(true);
  });

  it("does not treat a managed OAuth storage reference as a live credential", () => {
    const toml = [
      '[providers."managed:kimi-code"]',
      'api_key = "oauth-placeholder"',
      '[providers."managed:kimi-code".oauth]',
      'storage = "file"',
      'key = "kimi-code"',
    ].join("\n");
    expect(hasKimiCredential(toml)).toBe(false);
  });

  it("returns false for a config with no credentials", () => {
    const toml = ["[settings]", 'theme = "dark"', "", "[providers.moonshot]"].join("\n");
    expect(hasKimiCredential(toml)).toBe(false);
  });

  it("returns false for an empty api_key", () => {
    expect(hasKimiCredential('[providers.moonshot]\napi_key = ""')).toBe(false);
  });

  it("returns false for an empty string", () => {
    expect(hasKimiCredential("")).toBe(false);
  });
});

describe("hasKimiOAuthCredential", () => {
  it("detects Kimi's persisted OAuth token", () => {
    expect(hasKimiOAuthCredential('{"access_token":"tok-123"}')).toBe(true);
  });

  describe("rejects missing or malformed token data", () => {
    it('"{}"', () => {
      expect(hasKimiOAuthCredential("{}")).toBe(false);
    });

    it('"not-json"', () => {
      expect(hasKimiOAuthCredential("not-json")).toBe(false);
    });
  });
});

describe("kimiDetectionSpec", () => {
  it("builds login commands from the detected executable path", () => {
    expect(kimiDetectionSpec.kind).toBe("kimi");
    expect(kimiDetectionSpec.label).toBe("Kimi Code");
    expect(kimiDetectionSpec.binary).toBe("kimi");
    expect(typeof kimiDetectionSpec.loginCommand).toBe("function");
    if (typeof kimiDetectionSpec.loginCommand !== "function") return;
    expect(
      kimiDetectionSpec.loginCommand({
        location: { kind: "windows", path: "C:\\repo" },
        executablePath: "C:\\Users\\demo\\.kimi-code\\bin\\kimi.exe",
      }),
    ).toBe("& 'C:\\Users\\demo\\.kimi-code\\bin\\kimi.exe' acp --login");
    expect(
      kimiDetectionSpec.loginCommand({
        location: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/demo/repo",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\repo",
        },
        executablePath: "/home/demo/.kimi-code/bin/kimi",
      }),
    ).toBe("'/home/demo/.kimi-code/bin/kimi' acp --login");
  });

  it("ships a non-interactive installer update and probes the installers' channel", () => {
    // `kimi upgrade` is an interactive TUI, so there is no `builtIn` updater.
    expect(kimiDetectionSpec.update?.builtIn).toBeUndefined();
    // `npm` remains the updater for a package-manager install.
    expect(kimiDetectionSpec.update?.npm).toBe("@moonshot-ai/kimi-code");
    // The version probe reads the endpoint both installers resolve. npm leads
    // that channel, so a version advertised from npm has no binary to install.
    expect(kimiDetectionSpec.update?.latestVersionUrls).toEqual([
      "https://code.kimi.com/kimi-code/latest",
    ]);
    expect(kimiDetectionSpec.update?.installer).toEqual({
      posix: {
        binary: "sh",
        args: ["-c", "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"],
      },
      windows: {
        binary: "powershell.exe",
        args: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          expect.stringContaining("irm https://code.kimi.com/kimi-code/install.ps1 | iex"),
        ],
      },
    });
  });

  it("reports credential state through the capabilities probe", () => {
    expect(kimiDetectionSpec.authProbes).toBeUndefined();
    expect(typeof kimiDetectionSpec.capabilitiesProbe).toBe("function");
  });
});

describe("Kimi latest-version probe", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearLatestVersionCache();
  });

  /** npm ahead of the binary channel, as during every Kimi release. */
  function mockRegistries() {
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        String(input).includes("registry.npmjs.org")
          ? ({ ok: true, json: async () => ({ version: "2.7.3" }) } as Response)
          : ({ ok: true, text: async () => "2.7.2\n" } as Response),
      );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    return fetchSpy;
  }

  it("reads the installers' release channel instead of npm", async () => {
    // While npm is ahead, the installer can only reinstall the binary
    // channel's version, so advertising npm's ended a successful update in
    // "Unable to update".
    const fetchSpy = mockRegistries();

    const result = await getLatestVersionForAdapter(createKimiAdapter());

    expect(result).toEqual({ version: "2.7.2", source: "version-url" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("https://code.kimi.com/kimi-code/latest");
  });

  it.each([
    { outcome: "unreachable", response: { ok: false, status: 503 } as Response },
    {
      outcome: "a sign-in page",
      response: { ok: true, text: async () => "<html>Sign in</html>" } as Response,
    },
  ])(
    "offers no version when the channel is $outcome instead of using npm",
    async ({ response }) => {
      // An update advertised from npm may have no binary to install, so a probe
      // that cannot read the channel must advertise nothing.
      const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(response);
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      const result = await getLatestVersionForAdapter(createKimiAdapter());

      expect(result).toEqual({ source: "unknown" });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("https://code.kimi.com/kimi-code/latest");
    },
  );

  it("is unaffected by a status cached by the previous release", async () => {
    // The status cache persists `update`. An entry written before the channel
    // was declared carries the spec without `latestVersionUrls`. The probe
    // reads the live adapter, and the resolver never reads that field, so the
    // cached copy still resolves to the installer.
    const previousUpdate: AgentUpdateInfo = { ...kimiDetectionSpec.update };
    delete previousUpdate.latestVersionUrls;
    const cachedByPreviousRelease: AgentStatus = {
      kind: "kimi",
      label: "Kimi Code",
      installed: true,
      authState: "unknown",
      executablePath: "C:\\Users\\demo\\.kimi-code\\bin\\kimi.exe",
      capabilities: kimiDefaultCapabilities,
      update: previousUpdate,
    };
    mockRegistries();
    const adapter = createKimiAdapter();

    const result = await getLatestVersionForAdapter(adapter, {
      getStatus: () => cachedByPreviousRelease,
    });
    expect(result).toEqual({ version: "2.7.2", source: "version-url" });

    expect(resolveUpdateCommand(adapter, cachedByPreviousRelease, { envKind: "windows" })).toEqual({
      ...kimiDetectionSpec.update?.installer?.windows,
      strategy: "installer",
    });
  });
});

describe("kimiDefaultCapabilities", () => {
  it("uses Kimi's native permission posture for both presentations", () => {
    const terminal = capabilitiesForPresentation(kimiDefaultCapabilities, "terminal");
    const gui = capabilitiesForPresentation(kimiDefaultCapabilities, "gui");
    expect(terminal.approvalPolicies).toEqual([
      { id: "default", label: "Default" },
      { id: "yolo", label: "Ask When Needed" },
      { id: "auto", label: "Trusted" },
    ]);
    expect(gui.approvalPolicies).toEqual([
      { id: "default", label: "Default" },
      { id: "never", label: "Ask When Needed" },
      { id: "auto", label: "Trusted" },
    ]);
    expect(terminal.defaultApprovalPolicy).toBe("auto");
    expect(gui.defaultApprovalPolicy).toBe("auto");
    // Ask When Needed is the Auto posture under each surface's own id.
    expect(terminal.autoApproval).toEqual({ approvalPolicy: "yolo" });
    expect(gui.autoApproval).toEqual({ approvalPolicy: "never" });
    expect(resolveUnrestrictedPermissionConfig(terminal)).toEqual({ approvalPolicy: "auto" });
    expect(resolveUnrestrictedPermissionConfig(gui)).toEqual({ approvalPolicy: "auto" });
    expect(
      resolveUnrestrictedPermissionConfig({
        ...gui,
        approvalPolicies: gui.approvalPolicies.filter((policy) => policy.id !== "auto"),
      }),
    ).toEqual({});
    expect(
      resolveUnrestrictedPermissionConfig({
        ...gui,
        bypassPermissions: { approvalPolicy: "auto" },
      }),
    ).toEqual({ approvalPolicy: "never" });
  });

  it("supports both terminal and GUI presentation", () => {
    expect(kimiDefaultCapabilities.presentationModes).toEqual(["terminal", "gui"]);
    expect(kimiDefaultCapabilities.modes).toEqual(["agent", "plan"]);
  });
});

describe("normalizeKimiProbeEfforts", () => {
  it("returns nothing without a probe", () => {
    expect(normalizeKimiProbeEfforts(undefined)).toEqual({});
  });

  // K2.7 offers thinking as a state, not a ladder. Keeping the single `on`
  // (rather than reporting no levels) is what lets Poracode put the session back
  // into that state — Kimi otherwise keeps the previous model's tier across a
  // model switch. The composer draws no picker for a one-option list.
  it("keeps the untiered `on` as an untiered model's only level", () => {
    expect(normalizeKimiProbeEfforts({ efforts: ["on"], defaultEffort: "on" })).toEqual({
      efforts: ["on"],
      defaultEffort: "on",
    });
  });

  it("preserves the on/off thinking switch for an external model", () => {
    expect(
      normalizeKimiProbeEfforts({ modelEfforts: { "local/fixture-model": ["off", "on"] } }),
    ).toEqual({ modelEfforts: { "local/fixture-model": ["off", "on"] } });
  });

  it("keeps the K2.8 ladder when the untiered placeholder is also advertised", () => {
    expect(
      normalizeKimiProbeEfforts({
        modelEfforts: { "kimi-code/kimi-for-coding": ["low", "high", "max", "on"] },
        modelDefaultEfforts: { "kimi-code/kimi-for-coding": "on" },
      }),
    ).toEqual({
      modelEfforts: { "kimi-code/kimi-for-coding": ["low", "high", "max"] },
      modelDefaultEfforts: { "kimi-code/kimi-for-coding": "high" },
    });
  });

  it("drops the unsupported off choice from a legacy highspeed alias", () => {
    expect(
      normalizeKimiProbeEfforts({
        modelEfforts: { "kimi-code/kimi-for-coding-highspeed": ["on", "off"] },
      }),
    ).toEqual({ modelEfforts: { "kimi-code/kimi-for-coding-highspeed": ["on"] } });
  });

  it("drops a carried tier listed beside off for a legacy highspeed alias", () => {
    expect(
      normalizeKimiProbeEfforts({
        modelEfforts: { "kimi-for-coding-highspeed": ["off", "on", "max"] },
        modelDefaultEfforts: { "kimi-for-coding-highspeed": "max" },
      }),
    ).toEqual({
      modelEfforts: { "kimi-for-coding-highspeed": ["on"] },
    });
  });

  it("keeps multi-value effort tiers with their default", () => {
    expect(
      normalizeKimiProbeEfforts({
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      }),
    ).toEqual({ efforts: ["low", "medium", "high"], defaultEffort: "medium" });
  });

  it("drops the untiered `on` from a real tier ladder", () => {
    expect(
      normalizeKimiProbeEfforts({ efforts: ["low", "high", "max", "on"], defaultEffort: "on" }),
    ).toEqual({
      efforts: ["low", "high", "max"],
      // `on` is not a tier, so the probed default cannot stand — prefer `high`.
      defaultEffort: "high",
    });
  });

  it("resolves each model's default against its own levels", () => {
    expect(
      normalizeKimiProbeEfforts({
        modelEfforts: {
          "kimi-for-coding": ["on"],
          k3: ["low", "medium", "high"],
        },
        modelDefaultEfforts: { "kimi-for-coding": "on", k3: "on", orphan: "on" },
      }),
    ).toEqual({
      modelEfforts: { "kimi-for-coding": ["on"], k3: ["low", "medium", "high"] },
      // K2.7 keeps `on`; K3's untiered default becomes `high`; a model with
      // neither its own levels nor a global list gets nothing.
      modelDefaultEfforts: { "kimi-for-coding": "on", k3: "high" },
    });
  });

  it("keeps a probed model default that is valid for its levels", () => {
    expect(
      normalizeKimiProbeEfforts({
        modelEfforts: { k3: ["low", "high"] },
        modelDefaultEfforts: { k3: "low" },
      }),
    ).toEqual({
      modelEfforts: { k3: ["low", "high"] },
      modelDefaultEfforts: { k3: "low" },
    });
  });

  // Probed from kimi 0.33.0 with the CLI's persisted model on K2.7: the baseline
  // is `["on"]` and only the K3 models carry their own list.
  it("normalizes the real Kimi 0.33 payload probed from K2.7", () => {
    expect(
      normalizeKimiProbeEfforts({
        efforts: ["on"],
        defaultEffort: "on",
        modelEfforts: {
          "kimi-code/k3": ["low", "high", "max", "on"],
          "kimi-code/k3-256k": ["low", "high", "max", "on"],
        },
        modelDefaultEfforts: {
          "kimi-code/kimi-for-coding": "on",
          "kimi-code/kimi-for-coding-highspeed": "on",
          "kimi-code/k3": "on",
          "kimi-code/k3-256k": "on",
        },
      }),
    ).toEqual({
      // The K2.7 models have no list of their own and inherit this one.
      efforts: ["on"],
      defaultEffort: "on",
      modelEfforts: {
        "kimi-code/k3": ["low", "high", "max"],
        "kimi-code/k3-256k": ["low", "high", "max"],
      },
      modelDefaultEfforts: {
        "kimi-code/kimi-for-coding": "on",
        "kimi-code/kimi-for-coding-highspeed": "on",
        "kimi-code/k3": "high",
        "kimi-code/k3-256k": "high",
      },
    });
  });

  // `session/new` starts on whichever model the Kimi CLI last persisted, so the
  // baseline can just as easily be K3's ladder. K2.7 must not inherit it.
  it("normalizes the same payload probed from a K3 model", () => {
    expect(
      normalizeKimiProbeEfforts({
        efforts: ["low", "high", "max", "on"],
        defaultEffort: "on",
        modelEfforts: {
          "kimi-code/kimi-for-coding": ["on"],
          "kimi-code/kimi-for-coding-highspeed": ["on"],
        },
        modelDefaultEfforts: {
          "kimi-code/kimi-for-coding": "on",
          "kimi-code/kimi-for-coding-highspeed": "on",
          "kimi-code/k3": "on",
          "kimi-code/k3-256k": "on",
        },
      }),
    ).toEqual({
      efforts: ["low", "high", "max"],
      defaultEffort: "high",
      modelEfforts: {
        "kimi-code/kimi-for-coding": ["on"],
        "kimi-code/kimi-for-coding-highspeed": ["on"],
      },
      modelDefaultEfforts: {
        "kimi-code/kimi-for-coding": "on",
        "kimi-code/kimi-for-coding-highspeed": "on",
        "kimi-code/k3": "high",
        "kimi-code/k3-256k": "high",
      },
    });
  });
});

describe("buildKimiProbeCapabilities", () => {
  const noCredentials = { hasAnyCredential: false, hasManagedOAuthCredential: false };

  it("passes models through from the probe", () => {
    const models = [{ id: "k3", label: "Kimi for Coding" }];
    expect(buildKimiProbeCapabilities({ models }, noCredentials).models).toEqual(models);
    expect(buildKimiProbeCapabilities(undefined, noCredentials).models).toBeUndefined();
  });

  it("keeps discovered models in the GUI while ignoring incorrect ACP permission labels", () => {
    const probe = {
      models: [{ id: "model-1", label: "Model" }],
      modelEfforts: { "model-1": ["low", "high"] },
      approvalPolicies: [{ id: "never", label: "YOLO" }],
    };
    const capabilities = {
      ...kimiDefaultCapabilities,
      ...buildKimiProbeCapabilities(probe, noCredentials),
    };
    const gui = capabilitiesForPresentation(capabilities, "gui");
    expect(gui.models).toEqual(probe.models);
    expect(gui.modelEfforts).toEqual(probe.modelEfforts);
    expect(gui.approvalPolicies.find((policy) => policy.id === "never")?.label).toBe(
      "Ask When Needed",
    );
  });

  it("keeps dynamic K3.1 model metadata and its configured default effort", () => {
    const models = [{ id: "kimi-code/k3.1-pro", label: "K3.1 Pro" }];
    expect(
      buildKimiProbeCapabilities(
        {
          models,
          modelEfforts: { "kimi-code/k3.1-pro": ["low", "high", "max"] },
          modelDefaultEfforts: { "kimi-code/k3.1-pro": "high" },
          modelMetadata: { "kimi-code/k3.1-pro": { totalContextTokens: 1_048_576 } },
        },
        noCredentials,
      ),
    ).toMatchObject({
      models,
      modelEfforts: { "kimi-code/k3.1-pro": ["low", "high", "max"] },
      modelDefaultEfforts: { "kimi-code/k3.1-pro": "high" },
      contextSizes: [{ id: "1M", label: "1M" }],
      modelContextSizes: { "kimi-code/k3.1-pro": ["1M"] },
    });
  });

  it("preserves ACP thinking model capabilities", () => {
    expect(
      buildKimiProbeCapabilities({ thinkingModels: ["kimi-for-coding"] }, noCredentials)
        .thinkingModels,
    ).toEqual(["kimi-for-coding"]);
  });

  it("advertises the static terminal login method and prefers it", () => {
    const caps = buildKimiProbeCapabilities(undefined, noCredentials);
    expect(caps.authMethods).toEqual([kimiTerminalAuthMethod]);
    expect(caps.authMethods?.[0]?.id).toBe("kimi-terminal-login");
    expect(caps.preferTerminalLogin).toBe(true);
  });

  it("prefers the probe's authState over the credential fallback", () => {
    expect(
      buildKimiProbeCapabilities(
        { authState: "missing" },
        { hasAnyCredential: true, hasManagedOAuthCredential: false },
      ).authState,
    ).toBe("missing");
    expect(
      buildKimiProbeCapabilities({ authState: "authenticated" }, noCredentials).authState,
    ).toBe("authenticated");
  });

  it("falls back to credential files when the probe could not decide", () => {
    expect(
      buildKimiProbeCapabilities(undefined, {
        hasAnyCredential: true,
        hasManagedOAuthCredential: false,
      }).authState,
    ).toBe("authenticated");
    expect(buildKimiProbeCapabilities(undefined, noCredentials).authState).toBe("missing");
    expect(buildKimiProbeCapabilities({}, noCredentials).authState).toBe("missing");
  });

  it("reports logout support from the probe or a managed OAuth credential", () => {
    expect(
      buildKimiProbeCapabilities({ authLogoutSupported: true }, noCredentials).authLogoutSupported,
    ).toBe(true);
    expect(
      buildKimiProbeCapabilities(undefined, {
        hasAnyCredential: false,
        hasManagedOAuthCredential: true,
      }).authLogoutSupported,
    ).toBe(true);
    expect(
      buildKimiProbeCapabilities(undefined, noCredentials).authLogoutSupported,
    ).toBeUndefined();
  });
});
