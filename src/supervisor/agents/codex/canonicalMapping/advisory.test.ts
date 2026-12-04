import { describe, expect, it } from "vitest";
import { msg } from "@/shared/messages";
import { createCodexMapperState, mapCodexNotification } from "../canonicalMapping";
import { setupCodexStructuredSession } from "../structuredSessionTestHarness";

function map(method: string, params: Record<string, unknown>) {
  return mapCodexNotification(method, params, createCodexMapperState("local-thread"));
}

describe("Codex advisory notifications", () => {
  it("maps warning advisories to a canonical warning without notice presentation", () => {
    expect(map("warning", { threadId: null, message: "Skills were shortened." })).toEqual([
      { type: "warning", threadId: "local-thread", message: "Skills were shortened." },
    ]);
  });

  it("maps configWarning advisories to a noticed canonical warning", () => {
    expect(
      map("configWarning", {
        summary: "Unknown key `foo`",
        details: "Remove it from config.toml.",
        path: "/home/me/.codex/config.toml",
      }),
    ).toEqual([
      {
        type: "warning",
        threadId: "local-thread",
        message: "Unknown key `foo`\n\nRemove it from config.toml.\n\n/home/me/.codex/config.toml",
        presentation: "notice",
      },
    ]);
  });

  it("maps deprecationNotice advisories to a noticed canonical warning", () => {
    expect(map("deprecationNotice", { summary: "Old flag", details: null })).toEqual([
      { type: "warning", threadId: "local-thread", message: "Old flag", presentation: "notice" },
    ]);
  });

  it("maps guardianWarning advisories to a noticed canonical warning", () => {
    expect(map("guardianWarning", { threadId: "provider-thread", message: "Risky." })).toEqual([
      { type: "warning", threadId: "local-thread", message: "Risky.", presentation: "notice" },
    ]);
  });

  it("maps model/rerouted advisories to a noticed canonical warning with the localized message", () => {
    expect(
      map("model/rerouted", {
        threadId: "provider-thread",
        turnId: "turn-1",
        fromModel: "gpt-5.6-sol",
        toModel: "gpt-5.6-terra",
        reason: "highRiskCyberActivity",
      }),
    ).toEqual([
      {
        type: "warning",
        threadId: "local-thread",
        message: msg("codex.modelRerouted", { fromModel: "gpt-5.6-sol", toModel: "gpt-5.6-terra" }),
        presentation: "notice",
      },
    ]);
  });

  it("drops a warning advisory whose message is blank", () => {
    expect(map("warning", { threadId: null, message: "  " })).toEqual([]);
  });

  it("drops a configWarning advisory that has no summary", () => {
    expect(map("configWarning", { details: "no summary" })).toEqual([]);
  });

  it("drops a model/rerouted advisory without a target model", () => {
    expect(map("model/rerouted", { threadId: "provider-thread", fromModel: "a" })).toEqual([]);
  });

  it("keeps an approved automatic review out of the notice dock", () => {
    expect(
      map("guardianWarning", {
        threadId: "provider-thread",
        message:
          "Automatic approval review approved (risk low, authorization high): Read-only inspection.",
      }),
    ).toEqual([
      {
        type: "warning",
        threadId: "local-thread",
        message:
          "Automatic approval review approved (risk low, authorization high): Read-only inspection.",
      },
    ]);
  });

  it("surfaces a rejected automatic review as a noticed warning", () => {
    expect(
      map("guardianWarning", {
        threadId: "provider-thread",
        message: "Automatic approval review rejected (risk high): Action denied.",
      }),
    ).toEqual([
      {
        type: "warning",
        threadId: "local-thread",
        message: "Automatic approval review rejected (risk high): Action denied.",
        presentation: "notice",
      },
    ]);
  });

  it("surfaces a repeated advisory once per session", () => {
    const state = createCodexMapperState("local-thread");
    const params = { threadId: null, message: "Skills were shortened." };
    expect(mapCodexNotification("warning", params, state)).toEqual([
      { type: "warning", threadId: "local-thread", message: "Skills were shortened." },
    ]);
    expect(mapCodexNotification("warning", params, state)).toEqual([]);
    expect(
      mapCodexNotification("warning", { threadId: null, message: "Something else." }, state),
    ).toEqual([{ type: "warning", threadId: "local-thread", message: "Something else." }]);
  });
});

describe("Codex advisory routing", () => {
  it("surfaces main-thread and thread-less advisories on the local thread", () => {
    const h = setupCodexStructuredSession();
    h.notify("guardianWarning", { threadId: "provider-thread", message: "Risky." });
    h.notify("configWarning", { summary: "Bad config", details: null });

    expect(h.events).toEqual([
      { type: "warning", threadId: "local-thread", message: "Risky.", presentation: "notice" },
      { type: "warning", threadId: "local-thread", message: "Bad config", presentation: "notice" },
    ]);
  });

  it("keeps a subagent child thread's advisories out of the main timeline", () => {
    const h = setupCodexStructuredSession();
    h.notify("item/started", {
      threadId: "provider-thread",
      item: {
        id: "spawn-call",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["child-thread"],
        agentsStates: { "child-thread": { status: "running" } },
      },
    });
    const before = h.events.length;
    h.notify("guardianWarning", { threadId: "child-thread", message: "Child risk." });
    h.notify("warning", { threadId: "child-thread", message: "Child warning." });

    expect(h.events.slice(before)).toEqual([]);
  });

  it("keeps other threads' advisories out of the main timeline", () => {
    const h = setupCodexStructuredSession();
    h.notify("warning", { threadId: "unrelated-thread", message: "Not ours." });
    h.notify("model/rerouted", {
      threadId: "unrelated-thread",
      turnId: "turn-x",
      fromModel: "a",
      toModel: "b",
      reason: "highRiskCyberActivity",
    });

    expect(h.events).toEqual([]);
  });
});
