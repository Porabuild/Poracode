import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { ThreadCrewBinding } from "@/shared/crew";
import { crewMcpBriefText } from "./crewBrief";
import { buildSubagentInstructions, CROSSAGENT_MCP_INSTRUCTIONS_BASE, TOOLS } from "./toolRegistry";

// Real hosts repeat initialize instructions in discovered tool descriptions.
// Budget the maintained source so detailed policies cannot silently move back there.
it("bounds repeated bootstrap and once-loaded coordination guidance", () => {
  const core = readFileSync(
    new URL(
      "../../../resources/plugins/subagent-delegation/skills/subagent-delegation/SKILL.md",
      import.meta.url,
    ),
    "utf8",
  );
  const review = readFileSync(
    new URL(
      "../../../resources/plugins/subagent-delegation/skills/parallel-review/SKILL.md",
      import.meta.url,
    ),
    "utf8",
  );
  expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE.length * 5).toBeLessThan(3250);
  expect(CROSSAGENT_MCP_INSTRUCTIONS_BASE).toContain(
    "crew_instructions returns the current roster and delegation rules",
  );
  expect(Buffer.byteLength(JSON.stringify(TOOLS), "utf8")).toBeLessThan(13_500);
  expect(core.length).toBeLessThan(5500);
  expect(review.length).toBeLessThan(1600);
  expect(core).toContain("Active steering is rare");
  expect(core).toContain("same provider session/context");
  expect(core).toContain("read-only research first");
  expect(core).toContain("Waits default to 480 seconds");
  expect(core).toContain("only for a specific missing fact");
});

it("keeps common crew rosters within a conservative initialize instruction footprint", () => {
  const roles: ThreadCrewBinding["roles"] = [
    {
      id: "builder",
      label: "Implementation lead",
      parallel: 2,
      brief: "Implement scoped changes, run checks, and report exact evidence.",
    },
    {
      id: "reviewer",
      label: "Quality reviewer",
      noEdits: true as const,
      parallel: 2,
      brief: "Review the entire diff, identify regressions, and return evidence.",
    },
    {
      id: "scout",
      label: "Codebase explorer",
      noEdits: true as const,
      brief: "Find relevant code and callers, and return file and line evidence.",
    },
    {
      id: "tester",
      label: "Test engineer",
      parallel: 3,
      brief: "Run the requested tests, and report results and artifact paths.",
    },
    {
      id: "architect",
      label: "Architecture specialist",
      noEdits: true as const,
      brief: "Inspect the design, and recommend changes with supporting evidence.",
    },
    {
      id: "fixer",
      label: "Regression specialist",
      brief: "Fix validated findings, then verify the affected behavior.",
    },
  ].map((role) => ({
    ...role,
    selection: { agentKind: "codex", model: "gpt-5.5" },
  }));

  for (const policy of ["crew-only", "crew-first"] as const) {
    for (const count of [1, 4, 6]) {
      const binding: ThreadCrewBinding = {
        version: 1,
        name: "Product engineering crew",
        policy,
        roles: roles.slice(0, count),
      };
      const base = buildSubagentInstructions(undefined, { crew: true });
      const crewText = crewMcpBriefText(binding, 4096 - base.length - 2);
      const instructions = `${base}\n\n${crewText}\n\nUse roles for their named specialties.`;
      // Leave room beneath the 4,096-character conservative ceiling.
      expect(instructions.length).toBeLessThan(3584);
      expect(crewText.indexOf("crew_instructions")).toBeLessThan(500);
      expect(instructions).toContain("list_agents returns the current roles");
      expect(instructions.includes("- Optional review with reviewer:")).toBe(count > 1);
      expect(instructions).toContain("Delegate work spanning 3+ files");
    }
  }

  const binding: ThreadCrewBinding = {
    version: 1,
    name: "Product engineering crew",
    policy: "crew-only",
    roles,
  };
  const base = buildSubagentInstructions(undefined, { crew: true });
  const instructions = `${base}\n\n${crewMcpBriefText(binding, 4096 - base.length - 2)}`;
  expect(instructions.length).toBeLessThanOrEqual(4096);
  for (const role of roles) expect(instructions).toContain(role.brief);
});
