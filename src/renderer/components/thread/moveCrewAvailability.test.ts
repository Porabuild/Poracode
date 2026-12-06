import { describe, expect, it } from "vitest";
import type { AgentStatus } from "@/shared/contracts";
import type { ThreadCrewBinding } from "@/shared/crew";
import { unavailableCrewRoles } from "./moveCrewAvailability";

function agent(
  kind: string,
  models: string[],
  options?: { presentation?: "gui" | "terminal"; installed?: boolean; authenticated?: boolean },
): AgentStatus {
  const presentation = options?.presentation ?? "gui";
  return {
    kind,
    label: kind,
    installed: options?.installed ?? true,
    authState: options?.authenticated === false ? "missing" : "authenticated",
    capabilities: {
      models: models.map((id) => ({ id, label: id })),
      presentationMode: presentation,
      presentationModes: [presentation],
    },
  } as unknown as AgentStatus;
}

function crew(roles: ThreadCrewBinding["roles"]): ThreadCrewBinding {
  return { version: 2, policy: "crew-first", roles };
}

describe("unavailableCrewRoles", () => {
  const agents = [agent("claude", ["opus", "sonnet"]), agent("codex", ["gpt-5"])];

  it("reports nothing when every role's selection runs on the target", () => {
    const binding = crew([
      { id: "reviewer", label: "Reviewer", selection: { agentKind: "claude", model: "opus" } },
      { id: "helper", label: "Helper", selection: { agentKind: "codex", model: "gpt-5" } },
    ]);
    expect(unavailableCrewRoles(binding, agents)).toEqual([]);
  });

  it("reports a role whose agent is missing on the target", () => {
    const binding = crew([
      { id: "reviewer", label: "Reviewer", selection: { agentKind: "claude", model: "opus" } },
      { id: "helper", label: "Helper", selection: { agentKind: "gemini", model: "pro" } },
    ]);
    expect(unavailableCrewRoles(binding, agents)).toEqual(["Helper"]);
  });

  it("reports a role whose model the target agent does not list", () => {
    const binding = crew([
      { id: "reviewer", label: "Reviewer", selection: { agentKind: "claude", model: "haiku" } },
    ]);
    expect(unavailableCrewRoles(binding, agents)).toEqual(["Reviewer"]);
  });

  it("keeps a role available when a fallback runs on the target", () => {
    const binding = crew([
      {
        id: "helper",
        label: "Helper",
        selection: { agentKind: "gemini", model: "pro" },
        fallbacks: [
          { agentKind: "claude", model: "haiku" },
          { agentKind: "codex", model: "gpt-5" },
        ],
      },
    ]);
    expect(unavailableCrewRoles(binding, agents)).toEqual([]);
  });

  it("reports a role when neither its selection nor any fallback runs", () => {
    const binding = crew([
      {
        id: "helper",
        label: "Helper",
        selection: { agentKind: "gemini", model: "pro" },
        fallbacks: [{ agentKind: "claude", model: "haiku" }],
      },
    ]);
    expect(unavailableCrewRoles(binding, agents)).toEqual(["Helper"]);
  });

  it("keeps a helper available on a provider that is installed but not a chat agent", () => {
    const binding = crew([
      { id: "helper", label: "Helper", selection: { agentKind: "gemini", model: "pro" } },
      {
        id: "scout",
        label: "Scout",
        selection: { agentKind: "grok", model: "fast" },
        fallbacks: [{ agentKind: "gemini", model: "pro" }],
      },
    ]);
    const oneShot = agent("gemini", ["pro", "flash"], { presentation: "terminal" });
    expect(unavailableCrewRoles(binding, [...agents, oneShot])).toEqual([]);
  });

  it("checks the model of a provider that is not a chat agent", () => {
    const binding = crew([
      { id: "helper", label: "Helper", selection: { agentKind: "gemini", model: "ultra" } },
    ]);
    const oneShot = agent("gemini", ["pro"], { presentation: "terminal" });
    expect(unavailableCrewRoles(binding, [...agents, oneShot])).toEqual(["Helper"]);
  });

  it("reports a helper whose provider is missing or signed out on the target", () => {
    const binding = crew([
      { id: "a", label: "A", selection: { agentKind: "gemini", model: "pro" } },
      { id: "b", label: "B", selection: { agentKind: "grok", model: "fast" } },
    ]);
    const notInstalled = agent("gemini", ["pro"], { presentation: "terminal", installed: false });
    const signedOut = agent("grok", ["fast"], { presentation: "terminal", authenticated: false });
    expect(unavailableCrewRoles(binding, [...agents, notInstalled, signedOut])).toEqual(["A", "B"]);
  });

  it("reports every role when the target has no ready agents", () => {
    const binding = crew([
      { id: "a", label: "A", selection: { agentKind: "claude", model: "opus" } },
      { id: "b", label: "B", selection: { agentKind: "codex", model: "gpt-5" } },
    ]);
    expect(unavailableCrewRoles(binding, [])).toEqual(["A", "B"]);
  });
});
