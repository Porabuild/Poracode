// @vitest-environment node

import { describe, expect, it } from "vitest";
import { selectionBindingMatches } from "@/shared/selectionBinding";
import { buildProjectDraftConfig } from "./draftConfig";

describe("buildProjectDraftConfig", () => {
  it("retains a launched crew and explicit removal for the next thread", () => {
    const crew = {
      version: 1 as const,
      crewId: "ship",
      name: "Ship crew",
      policy: "crew-only" as const,
      roles: [
        { id: "builder", label: "Builder", selection: { agentKind: "example", model: "helper" } },
      ],
    };
    for (const binding of [crew, null]) {
      expect(
        buildProjectDraftConfig({
          agentKind: "example",
          config: { model: "lead", crew: binding },
          worktreeMode: false,
        }).crew,
      ).toEqual(binding);
    }
    // Pre-crew project drafts remain valid and do not gain a synthetic crew.
    expect(
      buildProjectDraftConfig({
        agentKind: "example",
        config: { model: "lead" },
        worktreeMode: false,
      }),
    ).not.toHaveProperty("crew");
  });

  it("keeps Plan on the launched thread and remembers normal mode for the next draft", () => {
    const config = { model: "test", mode: "plan" as const, effort: "high" };
    expect(
      buildProjectDraftConfig({ agentKind: "test", config, worktreeMode: false }),
    ).toMatchObject({
      model: "test",
      mode: "agent",
      effort: "high",
    });
    expect(config.mode).toBe("plan");
  });

  it("preserves explicit empty permission fields so 'Default permissions' survives reload", () => {
    const built = buildProjectDraftConfig({
      agentKind: "codex",
      config: {
        model: "gpt-5.5",
        approvalPolicy: "",
        approvalsReviewer: "",
        sandboxMode: "",
      },
      worktreeMode: false,
    });
    expect(built.approvalPolicy).toBe("");
    expect(built.approvalsReviewer).toBe("");
    expect(built.sandboxMode).toBe("");
  });

  it("preserves thread creation config fields used by later drafts", () => {
    expect(
      buildProjectDraftConfig({
        agentKind: "cursor",
        config: {
          model: "gpt-5.5",
          effort: "high",
          contextSize: "1m",
          fast: true,
          thinking: true,
          mode: "agent",
          approvalPolicy: "default",
          approvalsReviewer: "auto_review",
          sandboxMode: "danger-full-access",
        },
        worktreeMode: true,
      }),
    ).toEqual({
      agentKind: "cursor",
      model: "gpt-5.5",
      effort: "high",
      contextSize: "1m",
      fast: true,
      thinking: true,
      mode: "agent",
      approvalPolicy: "default",
      approvalsReviewer: "auto_review",
      sandboxMode: "danger-full-access",
      worktreeMode: true,
    });
  });

  it("preserves an explicit Fast off selection for the next draft", () => {
    expect(
      buildProjectDraftConfig({
        agentKind: "codex",
        config: { model: "gpt-5.6-sol", fast: false },
        worktreeMode: false,
      }).fast,
    ).toBe(false);
  });

  it("preserves runtimeVariant, selectionBinding, explicit false thinking, and family-bound empty contextSize", () => {
    const selectionBinding = {
      version: 1 as const,
      kind: "family-member" as const,
      owner: { agentKind: "cursor", presentationMode: "gui" as const },
      model: "gpt-5.5",
      inertValues: { contextSize: "", thinking: false },
    };

    const familyDraft = buildProjectDraftConfig({
      agentKind: "cursor",
      config: {
        model: "gpt-5.5",
        runtimeVariant: "sdk",
        contextSize: "",
        thinking: false,
        selectionBinding,
      },
      worktreeMode: false,
    });
    expect(familyDraft.runtimeVariant).toBe("sdk");
    expect(familyDraft.selectionBinding).toEqual(selectionBinding);
    expect(familyDraft.contextSize).toBe("");
    expect(familyDraft.thinking).toBe(false);
    expect(
      selectionBindingMatches(familyDraft.selectionBinding, {
        owner: selectionBinding.owner,
        selection: familyDraft,
      }),
    ).toBe(true);

    const nonFamilyDraft = buildProjectDraftConfig({
      agentKind: "cursor",
      config: {
        model: "gpt-5.5",
        runtimeVariant: "acp",
        contextSize: "",
      },
      worktreeMode: false,
    });
    expect(nonFamilyDraft.runtimeVariant).toBe("acp");
    expect(nonFamilyDraft).not.toHaveProperty("contextSize");
  });
});
