import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it } from "vitest";
import type { AgentStatus } from "@/shared/contracts";
import { agentStatusForPresentation } from "@/shared/agentSelection";
import { classifyApprovalPolicy } from "@/shared/agents/permissionModes";
import { defaultAntigravityCapabilities } from "./detection";
import {
  ANTIGRAVITY_ACP_PROMPT_STEERING,
  antigravityProviderMetadataFromProbe,
  applyAntigravityAcpStatus,
  createAntigravityCliAcpInstance,
  isAntigravityDroppedSessionError,
  preferDefaultAntigravityAcpAuthMethod,
} from "./acp";
import { ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND } from "./acpGoals";

function cliStatus(installed: boolean): AgentStatus {
  return {
    kind: "antigravity",
    label: "Antigravity",
    installed,
    ...(installed ? { version: "1.2.0", executablePath: "/bin/agy" } : {}),
    authState: installed ? "authenticated" : "missing",
    loginCommand: "agy",
    preferTerminalLogin: true,
    authMethods: [{ type: "terminal", id: "agy-login", name: "Antigravity login", args: [] }],
    providerMetadata: { authenticatedAs: "terminal@example.com" },
    capabilities: defaultAntigravityCapabilities,
  };
}

it("preserves explicit terminal MCP opt-in in the selected CLI runtime", () => {
  for (const acpInstalled of [false, true]) {
    const cli = cliStatus(true);
    cli.capabilities = { ...cli.capabilities, mcpScope: { terminal: "launch" } };
    const merged = applyAntigravityAcpStatus(cli, acpStatus(acpInstalled));
    expect(agentStatusForPresentation(merged, "terminal").capabilities.mcpScope?.terminal).toBe(
      "launch",
    );
    expect(merged.runtimeVariants?.cli?.capabilities.mcpScope?.terminal).toBe("launch");
  }
});

function acpStatus(installed: boolean): AgentStatus {
  return {
    kind: "antigravity",
    label: "Antigravity",
    installed,
    ...(installed ? { version: "1.0.0", executablePath: "/bin/agy_acp_server.par" } : {}),
    authState: installed ? "authenticated" : "missing",
    authMethods: [{ type: "agent", id: "google-login", name: "Google login" }],
    providerMetadata: { authenticatedAs: "chat@example.com" },
    capabilities: {
      ...defaultAntigravityCapabilities,
      models: [{ id: "gemini-pro", label: "Gemini Pro" }],
      modes: ["agent"],
      approvalPolicies: [],
      presentationMode: "gui",
      presentationModes: ["gui"],
      liveInputMode: "server",
      supportsResume: true,
    },
  };
}

describe("built-in agy ACP runtime", () => {
  it("keeps chat data out of the interactive CLI profile and declares plain-prompt steering", () => {
    const instance = createAntigravityCliAcpInstance();
    expect(instance.config).toMatchObject({
      binary: "agy",
      args: ["acp", "--app-data-dir", "antigravity-acp"],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    });
    expect(ANTIGRAVITY_ACP_PROMPT_STEERING.requestMeta).toEqual({});
    expect(ANTIGRAVITY_ACP_PROMPT_STEERING.supersedesHeldPrompt).toBe(true);
    expect(ANTIGRAVITY_ACP_PROMPT_STEERING.supportsNonTextPrompt).toBe(true);
    expect(
      ANTIGRAVITY_ACP_PROMPT_STEERING.isSupported({
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.18" },
      } as never),
    ).toBe(true);
    expect(ANTIGRAVITY_ACP_PROMPT_STEERING.isSupported({} as never)).toBe(false);
    expect(
      ANTIGRAVITY_ACP_PROMPT_STEERING.isSupported({
        agentInfo: { name: "other", version: "1.0.0" },
      } as never),
    ).toBe(false);
  });
});

describe("antigravityProviderMetadataFromProbe", () => {
  it("translates the official ACP tier metadata into plan metadata", () => {
    expect(
      antigravityProviderMetadataFromProbe({
        acpMeta: { antigravity: { tier: { name: "Google AI Pro" } } },
      } as never),
    ).toEqual({ plan: "Google AI Pro" });
    expect(antigravityProviderMetadataFromProbe({ acpMeta: {} } as never)).toBeUndefined();
  });
});

describe("preferDefaultAntigravityAcpAuthMethod", () => {
  it("puts personal Google OAuth first when Chat advertises several methods", () => {
    expect(
      preferDefaultAntigravityAcpAuthMethod([
        { id: "oauth-business", name: "Log in with Gemini Enterprise" },
        { id: "gemini-api-key", name: "Gemini API Key" },
        { id: "oauth-personal", name: "Log in with Google" },
        { id: "agent-platform", name: "Gemini Enterprise Agent Platform" },
      ])?.map((method) => method.id),
    ).toEqual(["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);
  });
});

describe("Antigravity runtime detection", () => {
  it("reports a CLI-only install as Terminal-only", () => {
    const status = applyAntigravityAcpStatus(cliStatus(true), acpStatus(false));

    expect(status.installed).toBe(true);
    expect(status.capabilities.presentationModes).toEqual(["terminal"]);
    expect(status.runtimeVariants).toMatchObject({
      cli: { installed: true, version: "1.2.0" },
      acp: { installed: false },
    });
  });

  it("reports an ACP-only install as Chat-only without claiming the agy CLI", () => {
    const status = applyAntigravityAcpStatus(cliStatus(false), acpStatus(true));

    expect(status.installed).toBe(true);
    expect(status.executablePath).toBe("/bin/agy_acp_server.par");
    expect(status.capabilities.presentationModes).toEqual(["gui"]);
    expect(status.runtimeVariants).toMatchObject({
      cli: { installed: false },
      acp: { installed: true, version: "1.0.0" },
    });
  });

  it("keeps the root authState on the signed-in CLI when the chat artifact is unsigned", () => {
    const unsignedChat = { ...acpStatus(true), authState: "missing" as const };
    const status = applyAntigravityAcpStatus(cliStatus(true), unsignedChat);

    // Supervisor gates (crossagent roster, account resolver) read the root
    // field; the signed-in CLI must not be demoted by the chat artifact.
    expect(status.authState).toBe("authenticated");
    expect(status.presentationAuthStates).toEqual({
      terminal: "authenticated",
      gui: "missing",
    });
  });

  it("exposes both surfaces only when both independent runtimes are detected", () => {
    const status = applyAntigravityAcpStatus(cliStatus(true), acpStatus(true));

    expect(status.capabilities.presentationModes).toEqual(["terminal", "gui"]);
    expect(status.presentationAuthStates).toEqual({
      terminal: "authenticated",
      gui: "authenticated",
    });
    expect(status.capabilities.presentationCapabilities?.gui).toMatchObject({
      models: [{ id: "gemini-pro" }],
      supportsResume: true,
      approvalPolicies: [],
    });
    expect(status.capabilities.presentationCapabilities?.gui).toMatchObject({
      runtimeLabel: "ACP",
      showRuntimeLabelInPicker: false,
    });
    expect(status.runtimeVariants?.acp?.capabilities).toMatchObject({
      runtimeLabel: "ACP",
      showRuntimeLabelInPicker: false,
    });
    expect(status.loginCommand).toBeUndefined();
    expect(status.authMethods).toEqual([
      { type: "agent", id: "google-login", name: "Google login" },
    ]);
    expect(status.providerMetadata?.authenticatedAs).toBe("chat@example.com");

    expect(agentStatusForPresentation(status, "terminal")).toMatchObject({
      loginCommand: "agy",
      preferTerminalLogin: true,
      authMethods: [{ type: "terminal", id: "agy-login" }],
      providerMetadata: { authenticatedAs: "terminal@example.com" },
    });
    expect(agentStatusForPresentation(status, "gui")).toMatchObject({
      authMethods: [{ type: "agent", id: "google-login" }],
      providerMetadata: { authenticatedAs: "chat@example.com" },
    });
    expect(agentStatusForPresentation(status, "gui").loginCommand).toBeUndefined();
  });

  it("defaults Chat to the strongest mode the server advertises, not the CLI's yolo id", () => {
    const chat = acpStatus(true);
    const status = applyAntigravityAcpStatus(cliStatus(true), {
      ...chat,
      capabilities: {
        ...chat.capabilities,
        // Google's ACP modes as `mapAcpModes` normalizes them: YOLO arrives as
        // `never`, while the CLI names the same posture `yolo`.
        approvalPolicies: [
          { id: "default", label: "Default" },
          { id: "auto_edit", label: "Auto Edit" },
          { id: "never", label: "YOLO" },
        ],
      },
    });

    // The CLI's `yolo` must not survive onto a surface that never advertised
    // it — the composer would render the raw id and drafts would open with no
    // valid permission selected.
    for (const guiCapabilities of [
      status.capabilities.presentationCapabilities?.gui,
      status.runtimeVariants?.acp?.capabilities,
      agentStatusForPresentation(status, "gui").capabilities,
    ]) {
      expect(guiCapabilities?.defaultApprovalPolicy).toBe("never");
      expect(guiCapabilities?.bypassPermissions).toEqual({ approvalPolicy: "never" });
    }
    for (const fullCapabilities of [
      status.runtimeVariants?.acp?.capabilities,
      agentStatusForPresentation(status, "gui").capabilities,
    ]) {
      expect(fullCapabilities?.threadTitleCommands).toEqual([
        ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND,
      ]);
    }

    // The terminal surface keeps the CLI's own vocabulary.
    expect(agentStatusForPresentation(status, "terminal").capabilities).toMatchObject({
      defaultApprovalPolicy: "yolo",
      bypassPermissions: { approvalPolicy: "yolo" },
    });
  });

  it("appends synthetic Trusted and defaults to it when agy acp advertises only supervised/auto modes", () => {
    const chat = acpStatus(true);
    const status = applyAntigravityAcpStatus(cliStatus(true), {
      ...chat,
      capabilities: {
        ...chat.capabilities,
        // Built-in `agy acp` advertises default / accept-edits / auto (plus plan),
        // without a native yolo/never mode.
        approvalPolicies: [
          { id: "default", label: "Default" },
          { id: "accept-edits", label: "Accept edits" },
          { id: "auto", label: "Auto" },
        ],
        threadTitleCommands: [ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND],
      },
    });

    for (const guiCapabilities of [
      status.capabilities.presentationCapabilities?.gui,
      status.runtimeVariants?.acp?.capabilities,
      agentStatusForPresentation(status, "gui").capabilities,
    ]) {
      expect(guiCapabilities?.approvalPolicies).toEqual([
        { id: "default", label: "Default" },
        { id: "accept-edits", label: "Accept edits" },
        { id: "auto", label: "Auto" },
        { id: "never", label: "Trusted" },
      ]);
      expect(guiCapabilities?.defaultApprovalPolicy).toBe("never");
      expect(guiCapabilities?.bypassPermissions).toEqual({ approvalPolicy: "never" });
      // The Chat runtime variant inherits nothing from the CLI status, so it
      // must declare the Auto posture itself or pickers hide `auto`.
      expect(guiCapabilities?.autoApproval).toEqual({ approvalPolicy: "auto" });
    }
    const chatCapabilities = agentStatusForPresentation(status, "gui").capabilities;
    expect(
      chatCapabilities.approvalPolicies.map((policy) =>
        classifyApprovalPolicy(chatCapabilities, policy.id),
      ),
    ).toEqual(["restricted", "restricted", "auto", "trusted"]);
    for (const fullCapabilities of [
      status.runtimeVariants?.acp?.capabilities,
      agentStatusForPresentation(status, "gui").capabilities,
    ]) {
      expect(fullCapabilities?.threadTitleCommands).toEqual([
        ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND,
      ]);
    }
  });

  it("inherits the root permission defaults while Chat advertises no modes of its own", () => {
    const status = applyAntigravityAcpStatus(cliStatus(true), acpStatus(true));

    expect(status.capabilities.presentationCapabilities?.gui?.approvalPolicies).toEqual([]);
    expect(agentStatusForPresentation(status, "gui").capabilities).toMatchObject({
      defaultApprovalPolicy: "yolo",
    });
  });
});

describe("isAntigravityDroppedSessionError", () => {
  it("recognizes model-switch rebuild failures and vanished live sessions", () => {
    expect(
      isAntigravityDroppedSessionError(
        new RequestError(-32603, "Internal error", {
          details: "Failed to rebuild agent: received 1000 (OK); then sent 1000 (OK)",
        }),
      ),
    ).toBe(true);
    expect(
      isAntigravityDroppedSessionError(
        new Error("Failed to rebuild agent: received 1000 (OK); then sent 1000 (OK)"),
      ),
    ).toBe(true);
    expect(
      isAntigravityDroppedSessionError(
        new RequestError(-32603, "Internal error", {
          details: "Session not found: f6227a4b-f283-430c-a186-654d2bbe3fc6",
        }),
      ),
    ).toBe(true);
    expect(
      isAntigravityDroppedSessionError(
        new RequestError(-32002, "Resource not found", {
          uri: "session f6227a4b-f283-430c-a186-654d2bbe3fc6",
        }),
      ),
    ).toBe(true);
    expect(
      isAntigravityDroppedSessionError({
        code: -32603,
        message: "Internal error",
        data: { details: "Failed to rebuild agent: received 1000 (OK); then sent 1000 (OK)" },
      }),
    ).toBe(true);
    expect(
      isAntigravityDroppedSessionError({
        code: -32002,
        message: "Resource not found",
        data: { uri: "session f6227a4b-f283-430c-a186-654d2bbe3fc6" },
      }),
    ).toBe(true);
  });

  it("excludes missing-on-disk trajectories and unrelated errors", () => {
    expect(
      isAntigravityDroppedSessionError(
        new RequestError(-32002, "Session not found in the current GEMINI_HOME", {
          details: "No session with this ID exists under GEMINI_HOME ('/home/user/.gemini').",
        }),
      ),
    ).toBe(false);
    expect(
      isAntigravityDroppedSessionError(
        new RequestError(-32002, "Resource not found", { uri: "file:///tmp/missing.ts" }),
      ),
    ).toBe(false);
    expect(isAntigravityDroppedSessionError(new Error("Usage Limit Reached"))).toBe(false);
    expect(isAntigravityDroppedSessionError(RequestError.authRequired())).toBe(false);
  });
});
