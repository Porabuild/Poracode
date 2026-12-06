// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SavedCrew, ThreadCrewBinding } from "@/shared/crew";
import {
  addRole,
  crewMenuMeta,
  crewPickerEntry,
  crewSummary,
  draftCrewFromConfig,
  isCrewEdited,
  isCrewNameValid,
  isLeadEdited,
  isRoleEdited,
  leadSelectionOf,
  newCrewBinding,
  removeRole,
  resetBinding,
  saveAsNewCrew,
  saveToCrew,
  savedCrewFor,
  setPolicy,
  updateRole,
} from "./crewComposerModel";
import {
  CREW_ROLE_TEMPLATE_DESCRIPTORS,
  crewRoleFromTemplate,
  type CrewRoleTemplate,
} from "./crewRoleTemplates";
import { CREW_TEMPLATE_DESCRIPTORS, crewRolesFromTemplate } from "./crewTemplates";

/** The ready role templates in English, as the renderer resolves them. */
const readyTemplates: CrewRoleTemplate[] = CREW_ROLE_TEMPLATE_DESCRIPTORS.map(
  ({ label, brief, ...template }) => ({
    ...template,
    label: label.message ?? template.id,
    ...(brief?.message ? { brief: brief.message } : {}),
  }),
);

const templates: CrewRoleTemplate[] = [
  { id: "builder", label: "Builder", brief: "Build", tone: "builder" },
  { id: "reviewer", label: "Reviewer", brief: "Review", tone: "reviewer" },
  { id: "scout", label: "Scout", brief: "Explore", noEdits: true, tone: "scout" },
  { id: "helper", label: "Helper", tone: "custom" },
];
const helper = { agentKind: "codex", model: "gpt-5.5", effort: "high" };
const binding: ThreadCrewBinding = {
  version: 1,
  name: "Ship crew",
  policy: "crew-only",
  roles: [
    {
      id: "builder",
      label: "Builder",
      brief: "Build",
      selection: helper,
    },
  ],
};
const saved: SavedCrew = {
  id: "ship",
  name: "Ship crew",
  lead: { agentKind: "claude", model: "opus-5.5", effort: "high" },
  roles: binding.roles,
  policy: "crew-only",
  updatedAt: 1,
};
const labelOf = (selection: { model: string }) => selection.model;

describe("crewComposerModel", () => {
  it("derives a lead selection and finds a saved crew by id", () => {
    expect(leadSelectionOf("claude", { model: "opus-5.5", effort: "", fast: false })).toEqual({
      agentKind: "claude",
      model: "opus-5.5",
      effort: "",
      fast: false,
    });
    expect(savedCrewFor({ ...binding, crewId: "ship" }, [saved])).toBe(saved);
  });

  it("refreshes a saved draft binding, retains an unsaved/deleted binding, and drops unsupported crews", () => {
    const persisted = { ...binding, crewId: "ship" };
    expect(draftCrewFromConfig(persisted, [saved])).toMatchObject({
      crewId: "ship",
      roles: saved.roles,
    });
    expect(draftCrewFromConfig({ ...binding, crewId: "deleted" }, [saved])).toMatchObject(binding);
    expect(draftCrewFromConfig({ version: 99 }, [saved])).toBeUndefined();
    expect(draftCrewFromConfig(null, [saved])).toBeUndefined();
  });

  it("marks saved members and policy edits without marking an unsaved crew", () => {
    expect(isRoleEdited(binding.roles[0]!, saved)).toBe(false);
    expect(isLeadEdited(saved.lead, saved)).toBe(false);
    expect(isCrewEdited({ ...binding, crewId: "ship" }, saved.lead, saved)).toBe(false);
    expect(isRoleEdited({ ...binding.roles[0]!, label: "Changed" }, saved)).toBe(true);
    expect(isLeadEdited({ ...saved.lead, effort: undefined }, saved)).toBe(true);
    expect(isCrewEdited({ ...binding, policy: "crew-first" }, saved.lead, saved)).toBe(true);
    expect(isCrewEdited(binding, saved.lead, undefined)).toBe(false);
    expect(isLeadEdited({ ...saved.lead, fast: false }, saved)).toBe(false);
    expect(isLeadEdited({ ...saved.lead, fast: true }, saved)).toBe(true);
    const savedFastOff = { ...saved, lead: { ...saved.lead, fast: false as const } };
    expect(isLeadEdited(saved.lead, savedFastOff)).toBe(false);
    expect(
      isRoleEdited(
        { ...binding.roles[0]!, selection: { ...binding.roles[0]!.selection, fast: false } },
        saved,
      ),
    ).toBe(false);
    expect(
      isRoleEdited(
        { ...binding.roles[0]!, selection: { ...binding.roles[0]!.selection, fast: true } },
        saved,
      ),
    ).toBe(true);
    const savedWithFallback = {
      ...saved,
      roles: [{ ...saved.roles[0]!, fallbacks: [helper] }],
    };
    expect(
      isRoleEdited(
        { ...binding.roles[0]!, fallbacks: [{ ...helper, fast: false }] },
        savedWithFallback,
      ),
    ).toBe(false);
    expect(
      isRoleEdited(
        { ...binding.roles[0]!, fallbacks: [{ ...helper, fast: true }] },
        savedWithFallback,
      ),
    ).toBe(true);
  });

  it("creates, adds, edits and removes role bindings within limits", () => {
    const fresh = newCrewBinding(helper, templates[0]!);
    expect(fresh).toMatchObject({ policy: "crew-only", roles: [{ id: "builder" }] });
    const reviewer = addRole(fresh, templates, helper);
    expect(reviewer.roleId).toBe("reviewer");
    const scout = addRole(reviewer.binding, templates, helper);
    expect(scout.roleId).toBe("scout");
    const helperRole = addRole(scout.binding, templates, helper);
    expect(helperRole.roleId).toBe("helper");
    expect(addRole(helperRole.binding, templates, helper).roleId).toBe("helper-2");
    const updated = updateRole(scout.binding, "reviewer", { parallel: 2 });
    expect(updated.roles.find((role) => role.id === "reviewer")?.parallel).toBe(2);
    expect(removeRole(fresh, "builder")).toBe(fresh);
    expect(removeRole(updated, "builder").roles).toHaveLength(2);
  });

  it("starts a new crew with the given role template", () => {
    expect(
      newCrewBinding(helper, { id: "sidekick", label: "Sidekick", brief: "Explore and build" }),
    ).toEqual({
      version: 1,
      policy: "crew-only",
      roles: [{ id: "sidekick", label: "Sidekick", brief: "Explore and build", selection: helper }],
    });
  });

  it("builds a role from a template with its brief, read-only flag and concurrency", () => {
    expect(
      crewRoleFromTemplate(
        { id: "scout", label: "Scout", brief: "Explore", noEdits: true },
        helper,
        2,
      ),
    ).toEqual({
      id: "scout",
      label: "Scout",
      brief: "Explore",
      noEdits: true,
      selection: helper,
      parallel: 2,
    });
    const single = crewRoleFromTemplate({ id: "builder", label: "Builder" }, helper, 1);
    expect(single).toEqual({ id: "builder", label: "Builder", selection: helper });
    expect(single.selection).not.toBe(helper);
  });

  it("treats implementing roles as one slot when suggesting the next role", () => {
    const fromTemplate = (templateId: string): ThreadCrewBinding => ({
      version: 1,
      policy: "crew-only",
      roles: crewRolesFromTemplate(
        CREW_TEMPLATE_DESCRIPTORS.find((template) => template.id === templateId)!,
        readyTemplates,
        () => helper,
      ),
    });
    const sidekick = readyTemplates.find((template) => template.id === "sidekick")!;
    expect(addRole(newCrewBinding(helper, sidekick), readyTemplates, helper).roleId).toBe(
      "reviewer",
    );

    const reviewBoard = fromTemplate("review");
    expect(reviewBoard.roles.map((role) => role.id)).toEqual(["reviewer", "sidekick"]);
    expect(addRole(reviewBoard, readyTemplates, helper).roleId).toBe("scout");

    const testFix = fromTemplate("test-fix");
    expect(testFix.roles.map((role) => role.id)).toEqual(["tester", "builder"]);
    const reviewer = addRole(testFix, readyTemplates, helper);
    const scout = addRole(reviewer.binding, readyTemplates, helper);
    const investigator = addRole(scout.binding, readyTemplates, helper);
    const last = addRole(investigator.binding, readyTemplates, helper);
    expect([reviewer, scout, investigator, last].map((result) => result.roleId)).toEqual([
      "reviewer",
      "scout",
      "investigator",
      "helper",
    ]);

    // Without an implementing role, Builder is still offered first.
    expect(addRole(fromTemplate("explore"), readyTemplates, helper).roleId).toBe("builder");
  });

  it("keeps the implementing slot single so Designer never duplicates Builder", () => {
    const fromTemplate = (templateId: string): ThreadCrewBinding => ({
      version: 1,
      policy: "crew-only",
      roles: crewRolesFromTemplate(
        CREW_TEMPLATE_DESCRIPTORS.find((template) => template.id === templateId)!,
        readyTemplates,
        () => helper,
      ),
    });
    // Builder is the first unused implementer; Designer shares that one slot.
    const builder = addRole(fromTemplate("explore"), readyTemplates, helper);
    expect(builder.roleId).toBe("builder");
    expect(addRole(builder.binding, readyTemplates, helper).roleId).toBe("reviewer");
    // A crew that already chose Designer also skips Builder.
    const designer = newCrewBinding(
      helper,
      readyTemplates.find((role) => role.id === "designer")!,
    );
    expect(addRole(designer, readyTemplates, helper).roleId).toBe("reviewer");
    // Backend and UI take the same single implementing slot.
    for (const roleId of ["backend", "ui"]) {
      const split = newCrewBinding(
        helper,
        readyTemplates.find((role) => role.id === roleId)!,
      );
      expect(addRole(split, readyTemplates, helper).roleId).toBe("reviewer");
    }
  });

  it("resets and saves existing or new crews with trimmed names", () => {
    expect(resetBinding(saved)).toMatchObject({ crewId: "ship", name: "Ship crew" });
    expect(saveToCrew(saved, setPolicy(binding, "crew-first"), saved.lead, 2)).toMatchObject({
      id: "ship",
      policy: "crew-first",
      updatedAt: 2,
    });
    expect(
      saveAsNewCrew("  Night shift ", binding, saved.lead, { id: "crew-0123456789" }),
    ).toMatchObject({
      id: "crew-0123456789",
      name: "Night shift",
    });
    expect(saveAsNewCrew("Crew", binding, saved.lead).id).toMatch(/^crew-[0-9a-f]{10}$/u);
    expect(isCrewNameValid("  Night shift ")).toBe(true);
    expect(isCrewNameValid(" ")).toBe(false);
    expect(isCrewNameValid("a".repeat(41))).toBe(false);
  });

  it("summarizes a single helper model or the role count", () => {
    expect(crewSummary("Opus 5.5", binding.roles, labelOf)).toBe("Opus 5.5 + gpt-5.5");
    expect(
      crewMenuMeta(
        {
          ...saved,
          roles: [...saved.roles, { ...saved.roles[0]!, id: "reviewer", parallel: 4 }],
        },
        labelOf,
      ),
    ).toBe("opus-5.5 + 2");
  });

  it.each([undefined, 1, 2, 3, 4])(
    "keeps the two-model summary for one role at concurrency %s",
    (parallel) => {
      const role = {
        ...binding.roles[0]!,
        ...(parallel === undefined ? {} : { parallel }),
      };
      expect(crewSummary("Opus 5.5", [role], labelOf)).toBe("Opus 5.5 + gpt-5.5");
    },
  );
});

describe("crewPickerEntry", () => {
  it("keeps the lead icon separate, lists helper providers once, and details every member", () => {
    const entry = crewPickerEntry(
      {
        ...saved,
        roles: [
          {
            ...saved.roles[0]!,
            parallel: 2,
            fallbacks: [{ agentKind: "gemini", model: "gemini-3-pro" }],
          },
          { ...saved.roles[0]!, id: "reviewer", label: "Reviewer" },
          {
            ...saved.roles[0]!,
            id: "scout",
            label: "Scout",
            noEdits: true,
            selection: { agentKind: "claude", model: "opus-5.5" },
          },
        ],
      },
      labelOf,
      { lead: "Lead", readOnly: "Read-only" },
    );
    expect(entry).toEqual({
      crewId: "ship",
      name: "Ship crew",
      leadLabel: "opus-5.5",
      leadKind: "claude",
      helperKinds: ["codex", "claude"],
      details: [
        "Lead: opus-5.5 · High",
        "Builder ×2: gpt-5.5 · High",
        "Reviewer: gpt-5.5 · High",
        "Scout: opus-5.5 · Read-only",
      ].join("\n"),
    });
  });
});
