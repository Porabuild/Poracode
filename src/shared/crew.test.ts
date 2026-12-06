import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CREW_BINDING_RUNTIME_VERSION,
  CREW_BINDING_V2_MAX_PARALLEL,
  CREW_BINDING_V2_MAX_ROLES,
  CREW_BINDING_VERSION,
  LEGACY_CREW_BINDING_VERSION,
  LEGACY_MAX_SAVED_CREWS,
  MAX_CREW_ROLES,
  MAX_CREW_ROLE_PARALLEL,
  canLeadCrew,
  crewBindingFromSavedCrew,
  crewFingerprint,
  crewRoleMatches,
  crewRolesExceedV2Limits,
  hasUnsupportedCrewBinding,
  isThreadConfigCrewEqual,
  nextCrewRoleId,
  normalizeCrewRoles,
  pinCrewRuntimeVersion,
  pinThreadConfigCrew,
  savedCrewSchema,
  savedCrewsExceedLegacyLimits,
  threadCrewBinding,
  threadCrewBindingSchema,
  threadConfigCrewSchema,
} from "./crew";
import type { CrewRole, SavedCrew, ThreadCrewBinding } from "./crew";

const builder: CrewRole = {
  id: "builder",
  label: " Builder ",
  brief: "  Implements   changes\nand runs tests ",
  selection: { agentKind: "codex", model: "gpt-5.5" },
};

const binding = {
  version: LEGACY_CREW_BINDING_VERSION,
  name: "Ship crew",
  policy: "crew-only" as const,
  roles: [builder],
};

describe("crew schemas", () => {
  it("uses closed bindings and accepts loose future bindings for preservation", () => {
    expect(threadCrewBindingSchema.safeParse(binding).success).toBe(true);
    expect(threadCrewBindingSchema.safeParse({ ...binding, unknown: true }).success).toBe(false);
    const future = { version: CREW_BINDING_VERSION + 1, futureField: { retained: true } };
    expect(threadConfigCrewSchema.parse(future)).toEqual(future);
    expect(threadConfigCrewSchema.parse(null)).toBeNull();
  });
});

describe("crew helpers", () => {
  it("reads a released v1 binding and pins a legacy profile role to its SDK", () => {
    const crew = threadConfigCrewSchema.parse({
      ...binding,
      version: 1,
      roles: [
        {
          ...builder,
          selection: { agentKind: "cursor:work", model: "shared" },
          fallbacks: [builder.selection],
        },
      ],
    });
    expect(threadCrewBinding({ crew })).toMatchObject({
      version: CREW_BINDING_RUNTIME_VERSION,
      roles: [
        {
          selection: { agentKind: "grok:work", model: "shared", runtimeVariant: "sdk" },
          fallbacks: [builder.selection],
        },
      ],
    });
  });

  it("normalizes labels, briefs, duplicate ids and labels", () => {
    const roleWithoutBrief = {
      id: builder.id,
      label: builder.label,
      selection: builder.selection,
    };
    expect(
      normalizeCrewRoles([
        builder,
        { ...builder, id: "builder-two", label: "builder" },
        { ...builder, id: "reviewer", label: "Reviewer", brief: " \n " },
      ]),
    ).toEqual([
      {
        ...builder,
        label: "Builder",
        brief: "Implements changes and runs tests",
      },
      {
        ...roleWithoutBrief,
        id: "reviewer",
        label: "Reviewer",
      },
    ]);
  });

  it("returns supported normalized bindings and ignores absent or future bindings", () => {
    expect(threadCrewBinding({ crew: binding })).toEqual({
      ...binding,
      roles: [{ ...builder, label: "Builder", brief: "Implements changes and runs tests" }],
    });
    expect(threadCrewBinding(undefined)).toBeUndefined();
    expect(threadCrewBinding({ crew: null })).toBeUndefined();
    const future = CREW_BINDING_VERSION + 1;
    expect(
      threadCrewBinding({ crew: { version: future, futureField: "preserve" } }),
    ).toBeUndefined();
    expect(hasUnsupportedCrewBinding({ crew: { version: future } })).toBe(true);
    expect(hasUnsupportedCrewBinding({ crew: { version: CREW_BINDING_VERSION } })).toBe(false);
    expect(hasUnsupportedCrewBinding({ crew: binding })).toBe(false);
  });

  it("converts a saved crew without carrying saved-role unknown fields", () => {
    const parsed = savedCrewSchema.parse({
      id: "ship",
      name: "Ship crew",
      lead: { agentKind: "claude", model: "opus-5.5" },
      policy: "crew-only",
      roles: [{ ...builder, savedOnly: true }],
    });
    const saved = {
      ...parsed,
      roles: parsed.roles.map((role) => ({ ...role, savedOnly: true })),
    } as SavedCrew;
    expect(crewBindingFromSavedCrew(saved)).toEqual({
      version: 1,
      crewId: "ship",
      name: "Ship crew",
      policy: "crew-only",
      roles: [{ ...builder, label: "Builder", brief: "Implements changes and runs tests" }],
    });
  });

  it("fingerprints name, policy and roles canonically but not binding identity", () => {
    const left = { ...binding, crewId: "one" };
    const right = {
      roles: [{ ...builder, brief: "Implements   changes\nand runs tests", label: " Builder " }],
      policy: "crew-only" as const,
      name: "Ship crew",
      version: 1 as const,
      crewId: "two",
    };
    expect(crewFingerprint(threadCrewBinding({ crew: left }))).toBe(
      crewFingerprint(threadCrewBinding({ crew: right })),
    );
    expect(crewFingerprint()).toBe("");
  });

  it("compares null and absent as equal and compares binding structure", () => {
    expect(isThreadConfigCrewEqual(null, undefined)).toBe(true);
    expect(isThreadConfigCrewEqual(binding, { ...binding, crewId: "different" })).toBe(false);
    expect(isThreadConfigCrewEqual(binding, { ...binding, roles: [builder] })).toBe(true);
  });

  describe("nextCrewRoleId", () => {
    it("[], Code Reviewer", () => {
      expect(nextCrewRoleId([], "Code Reviewer")).toBe("code-reviewer");
    });

    it('["code-reviewer"], Code Reviewer', () => {
      expect(nextCrewRoleId(["code-reviewer"], "Code Reviewer")).toBe("code-reviewer-2");
    });

    it('["role"], !!!', () => {
      expect(nextCrewRoleId(["role"], "!!!")).toBe("role-2");
    });
  });

  describe("crewRoleMatches", () => {
    it('builder, " BUILDER "', () => {
      expect(crewRoleMatches(builder, " BUILDER ")).toBe(true);
    });

    it("builder, builder", () => {
      expect(crewRoleMatches(builder, "builder")).toBe(true);
    });

    it("builder, reviewer", () => {
      expect(crewRoleMatches(builder, "reviewer")).toBe(false);
    });
  });

  describe("canLeadCrew", () => {
    // allows crews wherever the presentation has a reachable Crossagents path.
    it("a GUI thread with always-on MCP", () => {
      expect(canLeadCrew({ mcpScope: { gui: "always" } }, "gui")).toBe(true);
    });

    it("a GUI thread with MCP disabled", () => {
      expect(canLeadCrew({ mcpScope: { gui: "none" } }, "gui")).toBe(false);
    });

    it("a GUI thread routed through agent settings alone", () => {
      expect(canLeadCrew({ mcpConfigSource: "agentSettings" }, "gui")).toBe(false);
    });

    it("a GUI thread with provider-session routing", () => {
      expect(
        canLeadCrew(
          { mcpConfigSource: "agentSettings", crossagentMcpRouting: "provider-session" },
          "gui",
        ),
      ).toBe(true);
    });

    it("a terminal thread with only GUI MCP", () => {
      expect(canLeadCrew({ mcpScope: { gui: "always" } }, "terminal")).toBe(false);
    });

    it("a terminal thread with launch MCP", () => {
      expect(canLeadCrew({ mcpScope: { terminal: "launch", gui: "always" } }, "terminal")).toBe(
        true,
      );
    });

    it("a terminal thread with its MCP scope disabled", () => {
      expect(canLeadCrew({ mcpScope: { terminal: "none", gui: "launch" } }, "terminal")).toBe(
        false,
      );
    });

    it("a terminal thread with provider-session routing", () => {
      expect(
        canLeadCrew(
          {
            mcpConfigSource: "agentSettings",
            crossagentMcpRouting: "provider-session",
            mcpScope: { terminal: "none", gui: "none" },
          },
          "terminal",
        ),
      ).toBe(false);
    });
  });
});

describe("crew member context length", () => {
  it("keeps a member's context length on saved crews and bindings", () => {
    const parsed = threadCrewBindingSchema.parse({
      version: LEGACY_CREW_BINDING_VERSION,
      policy: "crew-only",
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "claude", model: "opus", contextSize: "1m" },
          fallbacks: [{ agentKind: "codex", model: "gpt", contextSize: "272k" }],
        },
      ],
    });
    expect(parsed.roles[0]?.selection.contextSize).toBe("1m");
    expect(parsed.roles[0]?.fallbacks?.[0]?.contextSize).toBe("272k");
  });
});

describe("crew binding versions", () => {
  const selection = { agentKind: "codex", model: "gpt-5.5" };
  const roleAt = (index: number, extra: Partial<CrewRole> = {}): CrewRole => ({
    id: `role-${index}`,
    label: `Role ${index}`,
    selection,
    ...extra,
  });
  const rolesOf = (count: number, extra: Partial<CrewRole> = {}) =>
    Array.from({ length: count }, (_, index) => roleAt(index, extra));
  const bindingOf = (
    version: ThreadCrewBinding["version"],
    roles: CrewRole[],
  ): ThreadCrewBinding => ({
    version,
    policy: "crew-only",
    roles,
  });
  const pinnedSelection = { ...selection, runtimeVariant: "sdk" };

  it("states the limits version-1 and version-2 readers enforce", () => {
    expect(CREW_BINDING_V2_MAX_ROLES).toBe(6);
    expect(CREW_BINDING_V2_MAX_PARALLEL).toBe(4);
    expect(CREW_BINDING_RUNTIME_VERSION).toBe(2);
    expect(CREW_BINDING_VERSION).toBe(3);
  });

  it("keeps released v1 and v2 bindings readable at their own version", () => {
    const v1 = bindingOf(
      1,
      rolesOf(CREW_BINDING_V2_MAX_ROLES, { parallel: CREW_BINDING_V2_MAX_PARALLEL }),
    );
    expect(threadCrewBindingSchema.parse(v1)).toEqual(v1);
    expect(pinCrewRuntimeVersion(v1)).toBe(v1);
    expect(threadCrewBinding({ crew: v1 })?.version).toBe(1);

    const v2 = bindingOf(2, [
      roleAt(0, { selection: pinnedSelection, parallel: CREW_BINDING_V2_MAX_PARALLEL }),
      roleAt(1, { fallbacks: [pinnedSelection] }),
    ]);
    expect(threadCrewBindingSchema.parse(v2)).toEqual(v2);
    expect(pinCrewRuntimeVersion(v2)).toBe(v2);
  });

  it("pins the lowest version the readers need", () => {
    const small = rolesOf(2);
    expect(pinCrewRuntimeVersion(bindingOf(1, small)).version).toBe(1);
    expect(pinCrewRuntimeVersion(bindingOf(3, small)).version).toBe(1);
    expect(
      pinCrewRuntimeVersion(bindingOf(1, [roleAt(0, { selection: pinnedSelection })])).version,
    ).toBe(2);
    expect(pinCrewRuntimeVersion(bindingOf(2, small)).version).toBe(2);
    expect(
      pinCrewRuntimeVersion(bindingOf(3, [roleAt(0, { fallbacks: [pinnedSelection] })])).version,
    ).toBe(2);
  });

  describe("pinThreadConfigCrew", () => {
    const configOf = (crew: unknown) => ({ model: "gpt-5.5", crew }) as never;

    it("raises a mis-versioned swarm binding and keeps the rest of the config", () => {
      const config = {
        model: "gpt-5.5",
        effort: "high",
        crew: bindingOf(1, rolesOf(CREW_BINDING_V2_MAX_ROLES + 1)),
      };
      const pinned = pinThreadConfigCrew(config);
      expect(pinned).not.toBe(config);
      expect(pinned).toEqual({ ...config, crew: { ...config.crew, version: 3 } });
      expect(config.crew.version).toBe(1);
    });

    it("lowers a binding that no longer needs version 3", () => {
      const config = { model: "gpt-5.5", crew: bindingOf(3, rolesOf(2)) };
      expect(pinThreadConfigCrew(config).crew).toMatchObject({ version: 1 });
    });

    it("returns the same object when the version is already minimal", () => {
      const config = { model: "gpt-5.5", crew: bindingOf(1, rolesOf(2)) };
      expect(pinThreadConfigCrew(config)).toBe(config);
      const swarm = {
        model: "gpt-5.5",
        crew: bindingOf(3, rolesOf(CREW_BINDING_V2_MAX_ROLES + 1)),
      };
      expect(pinThreadConfigCrew(swarm)).toBe(swarm);
    });

    it("leaves absent, null, unsupported and invalid crews untouched", () => {
      const absent: { model: string; crew?: undefined } = { model: "gpt-5.5" };
      expect(pinThreadConfigCrew(absent)).toBe(absent);
      const cleared = configOf(null);
      expect(pinThreadConfigCrew(cleared)).toBe(cleared);
      const future = configOf({ version: CREW_BINDING_VERSION + 1, roles: rolesOf(9), extra: 1 });
      expect(pinThreadConfigCrew(future)).toBe(future);
      const invalid = configOf({
        ...bindingOf(1, rolesOf(MAX_CREW_ROLES + 1)),
      });
      expect(pinThreadConfigCrew(invalid)).toBe(invalid);
    });
  });

  it("writes version 3 for more than 6 roles or a role that runs more than 4 at once", () => {
    for (const version of [1, 2, 3] as const) {
      expect(
        pinCrewRuntimeVersion(bindingOf(version, rolesOf(CREW_BINDING_V2_MAX_ROLES + 1))).version,
      ).toBe(3);
      expect(
        pinCrewRuntimeVersion(
          bindingOf(version, [roleAt(0, { parallel: CREW_BINDING_V2_MAX_PARALLEL + 1 })]),
        ).version,
      ).toBe(3);
    }
    // Runtime pinning never lowers a swarm below version 3.
    expect(
      pinCrewRuntimeVersion(
        bindingOf(2, [
          ...rolesOf(CREW_BINDING_V2_MAX_ROLES, { selection: pinnedSelection }),
          roleAt(CREW_BINDING_V2_MAX_ROLES),
        ]),
      ).version,
    ).toBe(3);
    expect(
      threadCrewBinding({
        crew: bindingOf(1, rolesOf(MAX_CREW_ROLES, { parallel: MAX_CREW_ROLE_PARALLEL })),
      })?.version,
    ).toBe(3);
  });

  it("drops a trimmed swarm back to version 2 or 1", () => {
    const swarm = pinCrewRuntimeVersion(bindingOf(1, rolesOf(7, { parallel: 5 })));
    expect(swarm.version).toBe(3);
    const trimmed = (roles: CrewRole[]) => pinCrewRuntimeVersion({ ...swarm, roles });
    expect(
      trimmed(rolesOf(CREW_BINDING_V2_MAX_ROLES, { parallel: CREW_BINDING_V2_MAX_PARALLEL }))
        .version,
    ).toBe(1);
    expect(
      trimmed(rolesOf(CREW_BINDING_V2_MAX_ROLES, { selection: pinnedSelection })).version,
    ).toBe(2);
    // One role past the old parallel limit keeps the binding at version 3.
    expect(trimmed([roleAt(0, { parallel: 5 })]).version).toBe(3);
    expect(trimmed([roleAt(0, { parallel: 4 })]).version).toBe(1);
  });

  it("accepts up to the swarm limits and refuses beyond them", () => {
    const full = bindingOf(3, rolesOf(MAX_CREW_ROLES, { parallel: MAX_CREW_ROLE_PARALLEL }));
    expect(threadCrewBindingSchema.safeParse(full).success).toBe(true);
    expect(
      threadCrewBindingSchema.safeParse(bindingOf(3, rolesOf(MAX_CREW_ROLES + 1))).success,
    ).toBe(false);
    expect(
      threadCrewBindingSchema.safeParse(
        bindingOf(3, [roleAt(0, { parallel: MAX_CREW_ROLE_PARALLEL + 1 })]),
      ).success,
    ).toBe(false);
  });

  it("derives a saved crew's binding version from its size", () => {
    const saved = (roles: CrewRole[]): SavedCrew => ({
      id: "swarm",
      name: "Swarm",
      lead: { agentKind: "claude", model: "opus-5.5" },
      policy: "crew-only",
      roles,
    });
    expect(crewBindingFromSavedCrew(saved(rolesOf(CREW_BINDING_V2_MAX_ROLES))).version).toBe(1);
    expect(crewBindingFromSavedCrew(saved(rolesOf(MAX_CREW_ROLES))).version).toBe(3);
    expect(savedCrewSchema.safeParse(saved(rolesOf(MAX_CREW_ROLES))).success).toBe(true);
    expect(savedCrewSchema.safeParse(saved(rolesOf(MAX_CREW_ROLES + 1))).success).toBe(false);
  });

  it("flags role lists and saved-crew lists beyond the pre-protocol-16 limits", () => {
    expect(LEGACY_MAX_SAVED_CREWS).toBe(24);
    expect(crewRolesExceedV2Limits(rolesOf(CREW_BINDING_V2_MAX_ROLES))).toBe(false);
    expect(
      crewRolesExceedV2Limits(
        rolesOf(CREW_BINDING_V2_MAX_ROLES, { parallel: CREW_BINDING_V2_MAX_PARALLEL }),
      ),
    ).toBe(false);
    expect(crewRolesExceedV2Limits(rolesOf(CREW_BINDING_V2_MAX_ROLES + 1))).toBe(true);
    expect(
      crewRolesExceedV2Limits([roleAt(0, { parallel: CREW_BINDING_V2_MAX_PARALLEL + 1 })]),
    ).toBe(true);
    const saved = (index: number, roles: CrewRole[]): SavedCrew => ({
      id: `crew-${index}`,
      name: `Crew ${index}`,
      lead: { agentKind: "claude", model: "opus-5.5" },
      policy: "crew-only",
      roles,
    });
    const within = Array.from({ length: LEGACY_MAX_SAVED_CREWS }, (_, index) =>
      saved(index, rolesOf(CREW_BINDING_V2_MAX_ROLES, { parallel: CREW_BINDING_V2_MAX_PARALLEL })),
    );
    expect(savedCrewsExceedLegacyLimits([])).toBe(false);
    expect(savedCrewsExceedLegacyLimits(within)).toBe(false);
    expect(savedCrewsExceedLegacyLimits([...within, saved(99, rolesOf(1))])).toBe(true);
    expect(savedCrewsExceedLegacyLimits([saved(0, rolesOf(CREW_BINDING_V2_MAX_ROLES + 1))])).toBe(
      true,
    );
    expect(
      savedCrewsExceedLegacyLimits([
        saved(0, [roleAt(0, { parallel: CREW_BINDING_V2_MAX_PARALLEL + 1 })]),
      ]),
    ).toBe(true);
  });

  // The reader shipped before the swarm limits (remote protocol 15): strict
  // versions 1 and 2 with the old maxima, and a loose object for anything newer.
  describe("a pre-swarm reader", () => {
    const oldSelection = z
      .object({
        agentKind: z.string().min(1).max(128),
        model: z.string().min(1).max(256),
        runtimeVariant: z.string().min(1).max(64).optional(),
        effort: z.string().min(1).max(64).optional(),
        fast: z.boolean().optional(),
        contextSize: z.string().min(1).max(64).optional(),
      })
      .strict();
    const oldRole = z
      .object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
        label: z.string().min(1).max(24),
        brief: z.string().max(160).optional(),
        noEdits: z.literal(true).optional(),
        selection: oldSelection,
        fallbacks: z.array(oldSelection).max(3).optional(),
        parallel: z.number().int().min(1).max(4).optional(),
      })
      .strict();
    const oldReader = z
      .union([
        z
          .object({
            version: z.literal([1, 2]),
            crewId: z.string().min(1).max(64).optional(),
            name: z.string().min(1).max(40).optional(),
            policy: z.enum(["crew-only", "crew-first"]),
            roles: z.array(oldRole).min(1).max(6),
          })
          .strict(),
        z.looseObject({ version: z.number().int().min(3) }),
      ])
      .nullable();

    it("rejects an unpinned swarm, which is why the writer must pin", () => {
      expect(oldReader.safeParse(bindingOf(2, rolesOf(7))).success).toBe(false);
      expect(oldReader.safeParse(bindingOf(1, [roleAt(0, { parallel: 5 })])).success).toBe(false);
    });

    it("accepts every binding this version writes", () => {
      const written = [
        bindingOf(1, rolesOf(1)),
        bindingOf(1, rolesOf(6, { parallel: 4 })),
        bindingOf(2, [roleAt(0, { selection: pinnedSelection, parallel: 4 }), roleAt(1)]),
        bindingOf(1, rolesOf(7)),
        bindingOf(1, rolesOf(MAX_CREW_ROLES, { parallel: MAX_CREW_ROLE_PARALLEL })),
        bindingOf(1, [roleAt(0, { parallel: 5 })]),
        bindingOf(2, [...rolesOf(7, { selection: pinnedSelection })]),
        bindingOf(3, rolesOf(3)),
      ].map(pinCrewRuntimeVersion);
      for (const crew of written) {
        const parsed = oldReader.safeParse(JSON.parse(JSON.stringify(crew)));
        expect(parsed.success, `v${crew.version} with ${crew.roles.length} roles`).toBe(true);
      }
      expect(written.map((crew) => crew.version)).toEqual([1, 1, 2, 3, 3, 3, 3, 1]);
    });

    it("keeps a swarm verbatim and inert", () => {
      const swarm = pinCrewRuntimeVersion(bindingOf(1, rolesOf(MAX_CREW_ROLES)));
      expect(oldReader.parse(JSON.parse(JSON.stringify(swarm)))).toEqual(swarm);
    });
  });
});
