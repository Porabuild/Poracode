// @vitest-environment node
import { setupI18n } from "@lingui/core";
import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "@/shared/locale";
import {
  CREW_NAME_MAX_LENGTH,
  CREW_ROLE_BRIEF_MAX_LENGTH,
  CREW_ROLE_LABEL_MAX_LENGTH,
  crewRoleIdSchema,
  MAX_CREW_ROLE_PARALLEL,
  MAX_CREW_ROLES,
} from "@/shared/crew";
import { CREW_ROLE_TEMPLATE_DESCRIPTORS, DEFAULT_CREW_ROLE_ID } from "./crewRoleTemplates";
import { crewRoleTone } from "./CrewRolePill";
import { CREW_TEMPLATE_DESCRIPTORS } from "./crewTemplates";

describe("crew templates", () => {
  it("only reference ready roles that fit the saved crew schema", () => {
    for (const template of CREW_TEMPLATE_DESCRIPTORS) {
      expect(template.roles.length).toBeGreaterThan(0);
      expect(template.roles.length).toBeLessThanOrEqual(MAX_CREW_ROLES);
      const ids = template.roles.map((role) => role.roleId);
      expect(new Set(ids).size).toBe(ids.length);
      for (const role of template.roles) {
        const descriptor = CREW_ROLE_TEMPLATE_DESCRIPTORS.find((entry) => entry.id === role.roleId);
        expect(descriptor, `${template.id} uses ${role.roleId}`).toBeDefined();
        expect(role.parallel ?? 1).toBeLessThanOrEqual(MAX_CREW_ROLE_PARALLEL);
      }
    }
  });

  it("keeps every ready role within the role id, label and brief limits", () => {
    for (const role of CREW_ROLE_TEMPLATE_DESCRIPTORS) {
      expect(crewRoleIdSchema.safeParse(role.id).success).toBe(true);
      expect(role.label.message?.length ?? 0).toBeLessThanOrEqual(CREW_ROLE_LABEL_MAX_LENGTH);
      expect(role.brief?.message?.length ?? 0).toBeLessThanOrEqual(CREW_ROLE_BRIEF_MAX_LENGTH);
    }
  });

  // A template's name and its roles' labels and briefs are copied into the
  // saved crew in the user's language, and the crew schema rejects any of
  // them past its limit.
  it.each(SUPPORTED_LOCALES)(
    "keeps every template name and ready role label and brief within the limits in %s",
    async (locale) => {
      const { messages } = (await import(`../../locales/${locale}/messages.po`)) as {
        messages: Record<string, string>;
      };
      const i18n = setupI18n({ locale, messages: { [locale]: messages } });
      for (const template of CREW_TEMPLATE_DESCRIPTORS) {
        const name = i18n._(template.name);
        expect(name.length, `${locale} ${template.id} name`).toBeGreaterThan(0);
        expect(name.length, `${locale} ${template.id} name`).toBeLessThanOrEqual(
          CREW_NAME_MAX_LENGTH,
        );
      }
      for (const role of CREW_ROLE_TEMPLATE_DESCRIPTORS) {
        const label = i18n._(role.label);
        expect(label.length, `${locale} ${role.id} label`).toBeGreaterThan(0);
        expect(label.length, `${locale} ${role.id} label`).toBeLessThanOrEqual(
          CREW_ROLE_LABEL_MAX_LENGTH,
        );
        if (!role.brief) continue;
        const brief = i18n._(role.brief);
        expect(brief.length, `${locale} ${role.id}`).toBeGreaterThan(0);
        expect(brief.length, `${locale} ${role.id}`).toBeLessThanOrEqual(
          CREW_ROLE_BRIEF_MAX_LENGTH,
        );
        const untranslated = locale !== "en" && brief === role.brief.message;
        expect(untranslated, `${locale} ${role.id} is untranslated`).toBe(false);
      }
    },
  );

  it("offers Designer right after Builder as an implementing role", () => {
    const ids = CREW_ROLE_TEMPLATE_DESCRIPTORS.map((role) => role.id);
    expect(ids.indexOf("designer")).toBe(ids.indexOf("builder") + 1);
    expect(CREW_ROLE_TEMPLATE_DESCRIPTORS.find((role) => role.id === "designer")).toMatchObject({
      label: { message: "Designer" },
      tone: "builder",
    });
    expect(crewRoleTone({ id: "designer" }, false)).toBe("builder");
  });

  it("offers Backend and UI after Designer as implementing roles", () => {
    const ids = CREW_ROLE_TEMPLATE_DESCRIPTORS.map((role) => role.id);
    expect(ids.indexOf("backend")).toBe(ids.indexOf("designer") + 1);
    expect(ids.indexOf("ui")).toBe(ids.indexOf("designer") + 2);
    expect(CREW_ROLE_TEMPLATE_DESCRIPTORS.find((role) => role.id === "backend")).toMatchObject({
      label: { message: "Backend" },
      tone: "builder",
    });
    expect(CREW_ROLE_TEMPLATE_DESCRIPTORS.find((role) => role.id === "ui")).toMatchObject({
      label: { message: "UI" },
      tone: "builder",
    });
    expect(crewRoleTone({ id: "backend" }, false)).toBe("builder");
    expect(crewRoleTone({ id: "ui" }, false)).toBe("builder");
  });

  it("gives every ready role a brief and pairs the read-only review board with a sidekick", () => {
    expect(CREW_ROLE_TEMPLATE_DESCRIPTORS.every((role) => role.brief)).toBe(true);
    expect(CREW_TEMPLATE_DESCRIPTORS.find((template) => template.id === "review")?.roles).toEqual([
      { roleId: "reviewer", parallel: 2 },
      { roleId: DEFAULT_CREW_ROLE_ID },
    ]);
  });

  it("offers Swarm as a many-way parallel crew of low-cost workers", () => {
    expect(CREW_TEMPLATE_DESCRIPTORS.find((template) => template.id === "swarm")).toMatchObject({
      name: { message: "Swarm" },
      policy: "crew-only",
      roles: [{ roleId: "swarm", parallel: 24 }],
    });
    const swarmRole = CREW_ROLE_TEMPLATE_DESCRIPTORS.find((role) => role.id === "swarm");
    expect(swarmRole).toMatchObject({ label: { message: "Swarm" }, tone: "builder" });
    expect(swarmRole?.noEdits).toBeUndefined();
  });

  it("starts Lead + Sidekick with the role a New crew uses", () => {
    expect(CREW_TEMPLATE_DESCRIPTORS.find((template) => template.id === "pair")).toMatchObject({
      name: { message: "Lead + Sidekick" },
      policy: "crew-only",
      roles: [{ roleId: DEFAULT_CREW_ROLE_ID, parallel: 2 }],
    });
    expect(
      CREW_ROLE_TEMPLATE_DESCRIPTORS.find((role) => role.id === DEFAULT_CREW_ROLE_ID),
    ).toMatchObject({ label: { message: "Sidekick" }, tone: "builder" });
  });

  describe("crewRoleTone", () => {
    // colors template roles like the role they resemble.
    it("fixer", () => {
      expect(crewRoleTone({ id: "fixer" }, false)).toBe("builder");
    });

    it("sidekick", () => {
      expect(crewRoleTone({ id: "sidekick" }, false)).toBe("builder");
    });

    it("swarm", () => {
      expect(crewRoleTone({ id: "swarm" }, false)).toBe("builder");
    });

    it("investigator", () => {
      expect(crewRoleTone({ id: "investigator" }, false)).toBe("scout");
    });

    it("tester", () => {
      expect(crewRoleTone({ id: "tester" }, false)).toBe("reviewer");
    });

    it("an unknown role", () => {
      expect(crewRoleTone({ id: "my-role" }, false)).toBe("custom");
    });

    it("a builder lead", () => {
      expect(crewRoleTone({ id: "builder" }, true)).toBe("lead");
    });
  });
});
