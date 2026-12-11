import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { threadCrewBindingSchema, type ThreadCrewBinding } from "@/shared/crew";
import {
  crewChangedBriefText,
  crewEditingRoleIds,
  crewLeadEditNudgeText,
  crewLeadMidTurnNudgeText,
  crewMcpBriefText,
  crewPlaybookText,
  crewSetBriefText,
} from "./crewBrief";
import { flush, makeHarness, PARENT } from "./testHarness";

const crew = (models: Record<string, string>): ThreadCrewBinding => ({
  version: 1,
  policy: "crew-only",
  roles: Object.entries(models).map(([id, model]) => ({
    id,
    label: id,
    selection: { agentKind: "codex", model },
  })),
});

type RoleShape = { noEdits?: true; parallel?: number };
const shaped = (roles: Record<string, RoleShape>): ThreadCrewBinding => ({
  version: 1,
  policy: "crew-only",
  roles: Object.entries(roles).map(([id, shape]) => ({
    id,
    label: id,
    selection: { agentKind: "codex", model: "gpt-6-luna" },
    ...shape,
  })),
});
const playbookLines = (binding: ThreadCrewBinding) => crewPlaybookText(binding).split("\n");

const editingDelegation =
  "- The user attached this crew to save your tokens and context using cheaper/parallel helpers. Delegate when work spans 3+ files, has independent parallelizable modules or slices, or needs broad search/test suites—batch independent slices in one spawn_agent tasks=[...] call. Stay in-loop for small targeted edits (1–2 files, 1–2 turns) or tightly coupled work where handoff overhead outweighs doing it directly.";
const readOnlyDelegation =
  "- The user attached this crew for cheaper/parallel searching, investigation, review and verification; delegate those when they save tokens or context, and handle small lookups and all edits yourself.";
const toolBullet =
  "- Delegate through Crossagents spawn_agent (role=<id>) rather than built-in subagent tools. Divide work by the context each subtask needs rather than forcing a fixed multi-role pipeline.";
const sessionBullet =
  "- Idle role sessions may continue on follow-ups (check continued_from; use fresh_session=true for unrelated work, steer_agent for active runs). Ask helpers for concise evidence (changed files + exact check results) and verify before finishing.";
const editingJudgment =
  "- Delegate work spanning 3+ files, independent parallel slices (spawn_agent tasks=[...]), or broad search/tests to save lead tokens; stay in-loop for small 1–2 file fixes.";
const readOnlyJudgment =
  "- Delegate searches, investigation, review and verification; handle small lookups and all edits yourself.";
const askLine = "- Ask for changed files/lines and exact check results.";

it("uses the crew, calibrates briefing to each helper's model, and offers optional review", () => {
  const text = crewPlaybookText(
    crew({ builder: "gpt-6-luna", reviewer: "haiku", architect: "claude-opus-5-5" }),
  );
  expect(text).toContain("How to use the crew:");
  expect(text).not.toContain("How to work with the crew:");
  expect(text).toContain(editingDelegation);
  expect(text).toContain(toolBullet);
  expect(text).toContain(
    "- builder and reviewer run smaller models: give concrete files, interfaces, and exact acceptance checks.",
  );
  expect(text).toContain(
    "- architect runs a frontier model: give the goal, constraints, and completion criteria.",
  );
  expect(text).toContain("you may run one independent pass with reviewer");
  expect(text).toContain("fresh_session=true for unrelated work, steer_agent for active runs");
  expect(text).not.toContain("Delegate implementation and verification by default");
  expect(text).not.toContain("Before pushing, merging, opening or updating a PR");
  expect(text).not.toContain("get a new verdict");
});

it("leaves smaller-model calibration out when every helper runs a frontier model", () => {
  const text = crewPlaybookText(crew({ architect: "claude-opus-5-5" }));
  expect(text).toContain(
    "- architect runs a frontier model: give the goal, constraints, and completion criteria.",
  );
  expect(text).not.toContain("smaller model");
  expect(text).not.toContain("concrete files");
});

it("keeps small fixes in-loop in the exact playbook for a single smaller editing role", () => {
  expect(crewPlaybookText(crew({ sidekick: "gpt-6-luna" }))).toBe(
    [
      "How to use the crew:",
      editingDelegation,
      toolBullet,
      "- sidekick runs a smaller model: give concrete files, interfaces, and exact acceptance checks.",
      "- sidekick runs one task at a time; combine or queue work rather than spawning a second copy concurrently.",
      sessionBullet,
    ].join("\n"),
  );
});

it("lists the roles that may edit in role order", () => {
  expect(
    crewEditingRoleIds(
      shaped({ scout: { noEdits: true }, fixer: {}, reviewer: { noEdits: true }, builder: {} }),
    ),
  ).toEqual(["fixer", "builder"]);
  expect(crewEditingRoleIds(shaped({ reviewer: { noEdits: true } }))).toEqual([]);
});

it("points the edit nudges at the roles that may edit, threshold-aligned", () => {
  expect(crewLeadEditNudgeText(shaped({ sidekick: {} }))).toBe(
    "[crew] Last turn you edited project files directly. For remaining work spanning 3+ files or independent slices, consider handing it to spawn_agent role=sidekick to save tokens and context.",
  );
  expect(crewLeadMidTurnNudgeText(shaped({ sidekick: {} }))).toBe(
    "[crew] You edited project files directly this turn. If independent work remains, consider handing it to spawn_agent role=sidekick to save tokens and context.",
  );
  const mixed = shaped({ builder: {}, reviewer: { noEdits: true }, tester: {} });
  expect(crewLeadEditNudgeText(mixed)).toContain(
    "spawn_agent role=<id> (builder, tester) to save tokens and context.",
  );
  expect(crewLeadMidTurnNudgeText(mixed)).toContain(
    "spawn_agent role=<id> (builder, tester) to save tokens and context.",
  );
  const readOnly = shaped({ reviewer: { noEdits: true } });
  expect(crewLeadEditNudgeText(readOnly)).toBeUndefined();
  expect(crewLeadMidTurnNudgeText(readOnly)).toBeUndefined();
});

it("omits the frontier line when every helper runs a smaller model", () => {
  const text = crewPlaybookText(crew({ builder: "gpt-6-luna" }));
  expect(text).toContain("- builder runs a smaller model:");
  expect(text).not.toContain("frontier model");
});

it("names a role's context length in the crew brief", () => {
  const binding = crew({ builder: "gpt-6-luna" });
  const withContext: ThreadCrewBinding = {
    ...binding,
    roles: binding.roles.map((role) => ({
      ...role,
      selection: { ...role.selection, contextSize: "1m" },
    })),
  };
  expect(crewSetBriefText(withContext)).toContain(
    "- builder (builder): codex/gpt-6-luna, 1m context.",
  );
});

describe("worker prompt", () => {
  it("uses the single delegated-worker preamble without a crew role", async () => {
    const h = makeHarness();
    h.manager.spawn(PARENT, {
      agent: "codex",
      model: "gpt-5.5",
      prompt: "Fix the loader.",
    } as never);
    await vi.waitFor(() => expect(h.handles[0]?.startTurns).toHaveLength(1));
    expect(h.handles[0]!.startTurns[0]!.prompt).toBe(
      "You are a delegated worker. Complete only the assigned scope, do not spawn nested agents, verify once with the narrowest relevant check, and return concise evidence (changed files or file:line findings, exact check commands/results, and any blockers).\n\nFix the loader.",
    );
    h.manager.cancelAllForThread(PARENT);
    await flush();
  });

  it("tells a smaller editing helper to follow the task as written", async () => {
    const h = makeHarness();
    h.manager.spawn(PARENT, {
      agent: "codex",
      model: "gpt-5.5",
      prompt: "Ship it.",
      crewRole: { id: "builder", label: "Builder", brief: "Implement the change", parallel: 1 },
    } as never);
    await vi.waitFor(() => expect(h.handles[0]?.startTurns).toHaveLength(1));
    expect(h.handles[0]!.startTurns[0]!.prompt).toBe(
      "Delegated role: Builder. Implement the change. Do not spawn nested agents. Follow the task as written; report blockers instead of expanding scope. Verify once at the end with the narrowest relevant check. Do not commit, push, open PRs, or revert changes you did not make. Return a concise report with exact paths/lines, check commands and pass/fail results, and any blockers.\n\nShip it.",
    );
    h.manager.cancelAllForThread(PARENT);
    await flush();
  });

  it("lets a frontier editing helper flag flaws before proceeding and keeps the verify sentence", async () => {
    const h = makeHarness({ models: [{ id: "gpt-5.5-pro", label: "GPT-5.5 Pro" }] });
    h.manager.spawn(PARENT, {
      agent: "codex",
      model: "gpt-5.5-pro",
      prompt: "Ship it.",
      crewRole: { id: "builder", label: "Builder", brief: "Implement the change", parallel: 1 },
    } as never);
    await vi.waitFor(() => expect(h.handles[0]?.startTurns).toHaveLength(1));
    expect(h.handles[0]!.startTurns[0]!.prompt).toBe(
      "Delegated role: Builder. Implement the change. Do not spawn nested agents. Flag flaws in the task before proceeding. Verify once at the end with the narrowest relevant check. Do not commit, push, open PRs, or revert changes you did not make. Return a concise report with exact paths/lines, check commands and pass/fail results, and any blockers.\n\nShip it.",
    );
    h.manager.cancelAllForThread(PARENT);
    await flush();
  });

  it("lets a frontier read-only helper flag flaws and omits the verify sentence", async () => {
    const h = makeHarness({ models: [{ id: "gpt-5.5-pro", label: "GPT-5.5 Pro" }] });
    h.manager.spawn(PARENT, {
      agent: "codex",
      model: "gpt-5.5-pro",
      prompt: "Review it.",
      crewRole: {
        id: "reviewer",
        label: "Reviewer",
        brief: "Check the diff.",
        noEdits: true,
        parallel: 1,
      },
    } as never);
    await vi.waitFor(() => expect(h.handles[0]?.startTurns).toHaveLength(1));
    const prompt = h.handles[0]!.startTurns[0]!.prompt;
    expect(prompt).toBe(
      "Delegated role: Reviewer. Check the diff. Read-only: do not edit repository files (running checks is fine; write temp logs/screenshots outside the repo); report facts with file:line evidence. Do not spawn nested agents. Flag flaws in the task before proceeding. Do not commit, push, open PRs, or revert changes you did not make. Return a concise report with exact paths/lines, check commands and pass/fail results, and any blockers.\n\nReview it.",
    );
    expect(prompt).not.toContain("Crew role:");
    expect(prompt).not.toContain("Follow the task as written");
    h.manager.cancelAllForThread(PARENT);
    await flush();
  });
});

describe("compact MCP crew brief", () => {
  it("keeps delegation and the optional review line for one editing role identified by its label", () => {
    const binding = shaped({ sidekick: { parallel: 2 } });
    binding.roles[0]!.label = "Security ReViEw";
    binding.roles[0]!.brief = "Implement and review the assigned change";
    const text = crewMcpBriefText(binding);

    expect(text).toContain(
      "Crew only unless the user explicitly requests other agents/models (then omit role, user_requested=true).",
    );
    expect(text).toContain(
      "- sidekick (Security ReViEw; may edit; up to 2 at once). Implement and review the assigned change",
    );
    expect(text).toContain(editingJudgment);
    expect(text).toContain(
      "- Delegate through Crossagents spawn_agent (role=<id>) rather than built-in subagent tools.",
    );
    expect(text).toContain(
      "- Optional review with sidekick: one pass on non-trivial/risky diffs; skip trivial fixes and re-review loops.",
    );
    expect(text).toContain(
      "- Parallel: batch independent slices with disjoint scopes (tasks=[...] or background=true + wait_for_agent).",
    );
    expect(text).toContain("Idle sessions may continue (check continued_from)");
    expect(text).toContain("fresh_session=true if unrelated, steer_agent if active");
    expect(text).toContain("list_agents returns the current roles");
    expect(crewSetBriefText(binding)).toContain("you may run one independent pass with sidekick");
  });

  it("keeps role permissions, concurrency and the optional review line for a four-role crew", () => {
    const binding = shaped({
      builder: { parallel: 2 },
      "code-review": { noEdits: true },
      scout: { noEdits: true, parallel: 3 },
      tester: {},
    });
    binding.policy = "crew-first";
    binding.roles[1]!.label = "Auditor";
    binding.roles[0]!.brief = "Implement the assigned changes";
    binding.roles[1]!.brief = "Review the entire diff";
    binding.roles[2]!.brief = "Find relevant code and callers";
    binding.roles[3]!.brief = "Run the requested tests";
    const text = crewMcpBriefText(binding);

    expect(text).toContain(
      "Crew first: delegate without a role only if no role fits or is unavailable.",
    );
    expect(text).toContain("- builder (builder; may edit; up to 2 at once).");
    expect(text).toContain("- code-review (Auditor; no edits; up to 1 at once).");
    expect(text).toContain("- scout (scout; no edits; up to 3 at once).");
    expect(text).toContain("- tester (tester; may edit; up to 1 at once).");
    expect(text).toContain("Implement the assigned changes");
    expect(text).toContain("Review the entire diff");
    expect(text).toContain("Find relevant code and callers");
    expect(text).toContain("Run the requested tests");
    expect(text).toContain(editingJudgment);
    expect(text).toContain("- Optional review with code-review:");
    expect(text).toContain(
      "- Parallel: batch independent slices with disjoint scopes (tasks=[...] or background=true + wait_for_agent).",
    );
  });

  it("retains the optional review line for a read-only reviewer without editing delegation", () => {
    const text = crewMcpBriefText(shaped({ reviewer: { noEdits: true } }));
    expect(text).toContain(readOnlyJudgment);
    expect(text).toContain("- Optional review with reviewer:");
    expect(text).not.toContain(editingJudgment);
  });

  it("keeps read-only judgment and the ask line in the short tier when no role may edit", () => {
    const binding = shaped({ scout: { noEdits: true }, reviewer: { noEdits: true } });
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(80)}`;
    const full = crewMcpBriefText(binding);
    const lastBrief = binding.roles.at(-1)!.brief!;
    const rosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    const short = crewMcpBriefText(binding, rosterEnd - 1);
    expect(short).toMatch(/^\[crew\] Crew only: delegate through Crossagents/u);
    expect(short).toContain(readOnlyJudgment);
    expect(short).toContain(askLine);
    expect(short).toContain("- Optional review with reviewer:");
    expect(short).not.toContain(editingJudgment);
  });

  it("keeps editing judgment and the ask line in the short tier when a role may edit", () => {
    const binding = shaped({ builder: {}, reviewer: { noEdits: true } });
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(80)}`;
    const full = crewMcpBriefText(binding);
    const lastBrief = binding.roles.at(-1)!.brief!;
    const rosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    const short = crewMcpBriefText(binding, rosterEnd - 1);
    expect(short).toMatch(/^\[crew\] Crew only: delegate through Crossagents/u);
    expect(short).toContain(editingJudgment);
    expect(short).toContain(askLine);
    expect(short).toContain("- Optional review with reviewer:");
  });

  it("does not infer a review role from a scout or tester's brief", () => {
    const binding = shaped({ scout: { noEdits: true }, tester: { noEdits: true } });
    binding.roles[0]!.brief = "Review code and report findings";
    for (const text of [crewMcpBriefText(binding), crewSetBriefText(binding)]) {
      expect(text).not.toContain("Optional review with");
      expect(text).not.toContain("independent pass with");
    }
  });

  it("does not treat a preview role as a reviewer", () => {
    const binding = shaped({ preview: {}, builder: {} });
    binding.roles[0]!.label = "Preview";
    for (const text of [crewMcpBriefText(binding), crewSetBriefText(binding)]) {
      expect(text).not.toContain("Optional review with");
      expect(text).not.toContain("independent pass with");
    }
    const positive = shaped({ "code-review": { noEdits: true }, builder: {} });
    expect(crewMcpBriefText(positive)).toContain("- Optional review with code-review:");
    expect(crewSetBriefText(positive)).toContain(
      "you may run one independent pass with code-review",
    );
  });

  it("matches camelCase review labels but not camelCase preview labels", () => {
    for (const id of ["CodeReviewer", "codeReviewer"]) {
      const binding = shaped({ [id]: { noEdits: true }, builder: {} });
      expect(crewMcpBriefText(binding)).toContain(`- Optional review with ${id}:`);
      expect(crewSetBriefText(binding)).toContain(`you may run one independent pass with ${id}`);
    }
    for (const id of ["Previewer", "previewLead"]) {
      const binding = shaped({ [id]: { noEdits: true }, builder: {} });
      for (const text of [crewMcpBriefText(binding), crewSetBriefText(binding)]) {
        expect(text).not.toContain("Optional review with");
        expect(text).not.toContain("independent pass with");
      }
    }
  });

  it("shortens the core before omitting any complete role briefs", () => {
    const binding = shaped({ builder: {}, reviewer: { noEdits: true }, scout: {}, tester: {} });
    binding.roles[0]!.brief =
      "Implement server, API,  data and infrastructure changes; then verify them";
    binding.roles[1]!.brief =
      "If the diff affects e.g. the runtime, review it\n  and report validated findings.";
    binding.roles[2]!.brief =
      "Find relevant files, then identify callers and tests with line references.";
    binding.roles[3]!.brief =
      "Run targeted tests, then report failures and the exact commands used.";
    const full = crewMcpBriefText(binding);
    const lastFull = binding.roles[3]!.brief!;
    const fullRosterEnd = full.indexOf(lastFull) + lastFull.length;
    const compressed = crewMcpBriefText(binding, fullRosterEnd - 1);
    expect(compressed.length).toBeLessThan(fullRosterEnd);
    expect(compressed).toMatch(/^\[crew\] Crew only: delegate through Crossagents/u);
    for (const role of binding.roles) {
      expect(full).toContain(role.brief);
      expect(compressed).toContain(role.brief);
    }
    expect(compressed).not.toContain("more; call list_agents");

    const compressedRosterEnd = compressed.indexOf(lastFull) + lastFull.length;
    const partial = crewMcpBriefText(binding, compressedRosterEnd - 1);
    expect(partial.length).toBeLessThan(compressedRosterEnd);
    expect(partial).toMatch(/^- \+\d+ more; call list_agents\.$/mu);
    expect(partial).toContain("- Optional review with reviewer:");
    expect(partial).toContain(binding.roles[0]!.brief);
    // No role is listed at the minimal tier, so the optional review line is omitted
    // instead of naming a review role the brief cannot show.
    const minimal = `${compressed.split("\n")[0]}\nRoles: call list_agents.`;
    expect(crewMcpBriefText(binding, minimal.length)).toBe(minimal);
    expect(minimal).not.toContain("Optional review with");
    expect(crewMcpBriefText(binding, 0)).toBe("");
  });

  it("omits the compact optional review line when overflow drops every review role", () => {
    const binding = shaped({
      builder: {},
      scout: { noEdits: true },
      tester: {},
      reviewer: { noEdits: true },
    });
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(80)}`;
    const full = crewMcpBriefText(binding);
    const lastBrief = binding.roles.at(-1)!.brief!;
    const fullRosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    const short = crewMcpBriefText(binding, fullRosterEnd - 1);
    expect(short).toContain(lastBrief);
    const shortRosterEnd = short.indexOf(lastBrief) + lastBrief.length;
    const partial = crewMcpBriefText(binding, shortRosterEnd - 1);
    expect(partial).toContain("+1 more; call list_agents.");
    expect(partial).not.toContain("Optional review with");
  });

  it("keeps the compact optional review line while overflow keeps the review role", () => {
    const binding = shaped({
      reviewer: { noEdits: true },
      builder: {},
      scout: { noEdits: true },
      tester: {},
    });
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(80)}`;
    const full = crewMcpBriefText(binding);
    const lastBrief = binding.roles.at(-1)!.brief!;
    const fullRosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    const short = crewMcpBriefText(binding, fullRosterEnd - 1);
    expect(short).toContain(lastBrief);
    const shortRosterEnd = short.indexOf(lastBrief) + lastBrief.length;
    const partial = crewMcpBriefText(binding, shortRosterEnd - 1);
    expect(partial).toContain("+1 more; call list_agents.");
    expect(partial).toContain("- Optional review with reviewer:");
  });

  it("keeps shipped role template briefs verbatim when the core is shortened", () => {
    const source = readFileSync(
      new URL("../../renderer/components/crew/crewRoleTemplates.ts", import.meta.url),
      "utf8",
    );
    const templates = [
      ...source.matchAll(/id: "([^"]+)",\s*label: msg`[^`]+`,\s*brief: msg`([^`]+)`/gu),
    ];
    expect(templates.length).toBeGreaterThan(0);
    expect(templates).toHaveLength([...source.matchAll(/brief: msg`/gu)].length);
    const roles: ThreadCrewBinding["roles"] = templates.map(([, id, brief]) => ({
      id: id!,
      label: id!,
      brief: brief!,
      ...(id === "reviewer" ? { noEdits: true as const } : {}),
      selection: { agentKind: "codex", model: "gpt-5.5" },
    }));
    const binding: ThreadCrewBinding = { version: 3, policy: "crew-only", roles };
    const full = crewMcpBriefText(binding);
    const lastBrief = roles.at(-1)!.brief!;
    const fullRosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    expect(full).toContain(lastBrief);
    const compact = crewMcpBriefText(binding, fullRosterEnd - 1);
    expect(compact).toMatch(/^\[crew\] Crew only: delegate through Crossagents/u);
    for (const role of roles) {
      expect(role.brief).not.toBe("");
      expect(compact).toContain(role.brief);
    }
    expect(compact).not.toContain("more; call list_agents");
  });

  it("includes idle-session guidance in the full brief but not the short tier", () => {
    const binding = shaped({ builder: {}, reviewer: { noEdits: true } });
    const full = crewMcpBriefText(binding, 4096);
    expect(full).toContain(
      "- Idle sessions may continue (check continued_from); fresh_session=true if unrelated, steer_agent if active. Ask for changed files + exact checks.",
    );
    const short = crewMcpBriefText(binding, full.length - 1);
    expect(short).not.toContain("Idle sessions may continue");
    expect(short).toContain(askLine);
    expect(short.length).toBeLessThanOrEqual(full.length - 1);
  });

  it("keeps the crew_instructions directive within the first 500 characters at every compaction level", () => {
    const binding = shaped({ builder: {}, reviewer: { noEdits: true }, scout: {}, tester: {} });
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(120)}`;
    const full = crewMcpBriefText(binding);
    const lastBrief = binding.roles.at(-1)!.brief!;
    const rosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    const budgets = [4096, rosterEnd - 1, Math.floor(rosterEnd / 2), 600, 480, 400];
    const texts = budgets.map((maxChars) => crewMcpBriefText(binding, maxChars));
    expect(texts[0]).toContain(
      "The full current rules are available by calling crew_instructions.",
    );
    for (const text of texts) {
      if (!text) continue;
      expect(text.indexOf("crew_instructions")).toBeGreaterThanOrEqual(0);
      expect(text.indexOf("crew_instructions")).toBeLessThan(500);
    }
  });

  it("omits the crew_instructions directive when the tool is disabled on the connection", () => {
    const binding = shaped({ builder: {}, reviewer: { noEdits: true }, scout: {}, tester: {} });
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(120)}`;
    const enabled = crewMcpBriefText(binding);
    const disabled = crewMcpBriefText(binding, 4096, false);
    expect(enabled).toContain("crew_instructions");
    expect(disabled).not.toContain("crew_instructions");
    expect(disabled).toContain("Roles:");
    expect(disabled).toContain("- Optional review with reviewer:");
    expect(disabled.length).toBeLessThan(enabled.length);
    // Compaction never re-adds a disabled tool's pointer.
    const compacted = [600, 480, 400]
      .map((maxChars) => crewMcpBriefText(binding, maxChars, false))
      .filter((text) => text.length > 0);
    expect(compacted.length).toBeGreaterThan(0);
    for (const text of compacted) expect(text).not.toContain("crew_instructions");
  });
});

describe("swarm guidance", () => {
  const swarmPlaybook =
    "- Fan out with swarm: split independent work into parallel slices with disjoint write scopes in one spawn_agent tasks=[...] call.";
  const swarmCompact =
    "- Fan out with swarm: batch independent slices with disjoint write scopes (tasks=[...] or background=true + wait_for_agent).";
  const fanOutLine = (text: string) =>
    text.split("\n").find((line) => line.startsWith("- Fan out with")) ?? "";

  it("gives swarm fan-out in the playbook briefs and compact guidance in the MCP brief", () => {
    const binding = shaped({ builder: {}, swarm: { parallel: 24 } });
    for (const text of [
      crewPlaybookText(binding),
      crewSetBriefText(binding),
      crewChangedBriefText(binding),
    ]) {
      expect(text).toContain(swarmPlaybook);
      expect(text).toContain(
        "- Parallel capacity (swarm up to 24): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) using disjoint write scopes.",
      );
    }
    const compact = crewMcpBriefText(binding);
    expect(compact).toContain(swarmCompact);
  });

  it("gives swarm guidance when a role label contains a swarm token", () => {
    const binding = shaped({ workers: { parallel: 8 } });
    binding.roles[0]!.label = "CodeSwarm";
    expect(crewPlaybookText(binding)).toContain(
      "- Fan out with workers: split independent work into parallel slices with disjoint write scopes in one spawn_agent tasks=[...] call.",
    );
    expect(crewMcpBriefText(binding)).toContain(
      "- Fan out with workers: batch independent slices with disjoint write scopes (tasks=[...] or background=true + wait_for_agent).",
    );
    expect(fanOutLine(crewPlaybookText(binding))).not.toContain("workers's");
  });

  it("gives read-only swarm guidance for a solo read-only swarm role", () => {
    const binding = shaped({ swarm: { parallel: 24, noEdits: true } });
    const playbook = crewPlaybookText(binding);
    expect(playbook).toContain(
      "- Fan out with swarm: split independent work into parallel read-only slices in one spawn_agent tasks=[...] call.",
    );
    expect(playbook).not.toContain("disjoint write scopes");
    expect(crewMcpBriefText(binding)).toContain(
      "- Fan out with swarm: batch independent slices as read-only slices (tasks=[...] or background=true + wait_for_agent).",
    );
    expect(crewMcpBriefText(binding)).not.toContain("disjoint write scopes");
  });

  it("keeps swarm guidance read-only when an editable builder is also present", () => {
    const binding = shaped({ swarm: { parallel: 24, noEdits: true }, builder: {} });
    for (const text of [crewPlaybookText(binding), crewMcpBriefText(binding)]) {
      expect(fanOutLine(text)).toContain("read-only slices");
      expect(text).not.toContain("disjoint write scopes");
    }
    expect(crewPlaybookText(binding)).toContain(
      "Parallel capacity (swarm up to 24): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) using disjoint read-only slices.",
    );
  });

  it("omits swarm guidance when the crew has no swarm role", () => {
    const binding = shaped({ builder: {}, tester: {} });
    for (const text of [
      crewPlaybookText(binding),
      crewSetBriefText(binding),
      crewChangedBriefText(binding),
      crewMcpBriefText(binding),
    ]) {
      expect(text).not.toContain("- Fan out with");
    }
  });

  it("omits swarm guidance for a serial swarm role", () => {
    for (const binding of [shaped({ swarm: { parallel: 1 } }), shaped({ swarm: {} })]) {
      expect(crewPlaybookText(binding)).not.toContain("- Fan out with");
      expect(crewMcpBriefText(binding)).not.toContain("- Fan out with");
    }
  });

  it("names two concurrent swarm roles in fan-out and parallel capacity", () => {
    const binding = shaped({ swarm: { parallel: 8 }, "swarm-2": { parallel: 8 } });
    const playbook = crewPlaybookText(binding);
    expect(playbook).toContain("- Fan out with swarm or swarm-2:");
    expect(playbook).toContain(
      "Parallel capacity (swarm up to 8, swarm-2 up to 8): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) using disjoint write scopes.",
    );
  });

  it.each([
    {
      title: "omits the compact swarm guidance when overflow drops every swarm role",
      first: false,
    },
    { title: "keeps the compact swarm guidance while overflow keeps the swarm role", first: true },
  ])("$title", ({ first }) => {
    const binding = shaped(
      first
        ? { swarm: { parallel: 24 }, builder: {}, scout: { noEdits: true }, tester: {} }
        : { builder: {}, scout: { noEdits: true }, tester: {}, swarm: { parallel: 24 } },
    );
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(80)}`;
    const full = crewMcpBriefText(binding);
    const lastBrief = binding.roles.at(-1)!.brief!;
    const fullRosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    const short = crewMcpBriefText(binding, fullRosterEnd - 1);
    expect(short).toContain(lastBrief);
    const shortRosterEnd = short.indexOf(lastBrief) + lastBrief.length;
    const partial = crewMcpBriefText(binding, shortRosterEnd - 1);
    expect(partial).toContain("+1 more; call list_agents.");
    expect(partial.includes(swarmCompact)).toBe(first);
    expect(partial.includes("- Fan out with")).toBe(first);
  });
});

it("keeps the full playbook and adds the optional review line for a reviewer id", () => {
  const binding = shaped({ builder: {}, reviewer: { noEdits: true } });
  binding.roles[1]!.label = "Quality ReViEw";
  expect(threadCrewBindingSchema.safeParse(binding).success).toBe(true);
  const text = crewSetBriefText(binding);
  expect(text).toContain("How to use the crew:");
  expect(text).toContain(editingDelegation);
  expect(text).toContain(
    "- builder and reviewer run smaller models: give concrete files, interfaces, and exact acceptance checks.",
  );
  expect(text).toContain(
    "- For non-trivial or risky finished diffs, you may run one independent pass with reviewer before reporting done; skip review for trivial fixes and avoid repeated re-review loops after minor fix-ups when checks pass.",
  );
  expect(text).not.toContain("Before pushing, merging");
});

describe("crew composition lines", () => {
  it("uses the editing delegation bullet for a mixed read-only and editing crew", () => {
    const lines = playbookLines(
      shaped({ scout: { noEdits: true }, builder: {}, reviewer: { noEdits: true } }),
    );
    expect(lines).toContain(editingDelegation);
    expect(lines).toContain(toolBullet);
    expect(lines).toContain(
      "- scout, builder and reviewer run one task at a time; combine or queue work rather than spawning a second copy concurrently.",
    );
    expect(lines.join("\n")).not.toContain("send their findings");
    expect(lines.join("\n")).not.toContain("Use each role for the work its description names");
  });

  it("has the lead make the edits when every role is told not to edit", () => {
    const lines = playbookLines(shaped({ scout: { noEdits: true, parallel: 2 } }));
    expect(lines).toContain(readOnlyDelegation);
    expect(lines.join("\n")).toContain(
      "- Parallel capacity (scout up to 2): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) using disjoint read-only slices.",
    );
    const text = lines.join("\n");
    expect(text).not.toContain("Delegate when work spans 3+ files");
    expect(text).not.toContain("disjoint write scopes");
    expect(text).not.toContain("including implementation and its verification");
  });

  it("splits work across roles that may run several copies at once", () => {
    const lines = playbookLines(shaped({ builder: { parallel: 3 } }));
    expect(lines).toContain(
      "- Parallel capacity (builder up to 3): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) using disjoint write scopes.",
    );
    expect(lines.join("\n")).not.toContain("one task at a time");
    expect(
      playbookLines(shaped({ builder: { parallel: 3 }, scout: { noEdits: true, parallel: 2 } })),
    ).toContain(
      "- Parallel capacity (builder up to 3, scout up to 2): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) using disjoint write scopes.",
    );
  });

  it("queues work for one-at-a-time roles instead of spawning another copy", () => {
    const lines = playbookLines(
      shaped({ reviewer: { noEdits: true, parallel: 2 }, sidekick: {}, tester: { parallel: 1 } }),
    );
    expect(lines).toContain(
      "- sidekick and tester run one task at a time; combine or queue work rather than spawning a second copy concurrently.",
    );
    expect(lines).toContain(
      "- Parallel capacity (reviewer up to 2): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) using disjoint read-only slices.",
    );
  });

  it("adds no fan-out or review line for a single plain role beyond its concurrency", () => {
    const lines = playbookLines(shaped({ sidekick: {} }));
    expect(lines).toContain(
      "- sidekick runs one task at a time; combine or queue work rather than spawning a second copy concurrently.",
    );
    expect(lines.join("\n")).not.toContain("Parallel capacity");
    expect(lines.join("\n")).not.toContain("- Fan out with");
    expect(lines.join("\n")).not.toContain("independent pass with");
  });

  it("adds no review or swarm line when no role matches", () => {
    const text = crewPlaybookText(shaped({ tester: {}, builder: {} }));
    expect(text).not.toContain("- Fan out with");
    expect(text).not.toContain("independent pass with");
    expect(text).not.toContain("chain them");
  });

  it("replaces roster-specific instructions and includes the current playbook after a change", () => {
    const binding = shaped({ reviewer: { noEdits: true, parallel: 2 }, sidekick: {} });
    const added = crewChangedBriefText({ ...binding, name: "Review board" });
    expect(added).toContain('It is now "Review board" (Crew only).');
    expect(added).toContain("This supersedes earlier crew instructions.");
    expect(added).toContain(crewPlaybookText(binding));
    expect(added).toContain("you may run one independent pass with reviewer");
    expect(added).toContain("Parallel capacity (reviewer up to 2)");
    expect(added).toContain("run smaller models");
    expect(added).toContain(editingDelegation);
    expect(added.match(/Parallel capacity \(reviewer up to 2\)/gu)).toHaveLength(1);

    const removed = crewChangedBriefText(shaped({ scout: { noEdits: true, parallel: 3 } }));
    expect(removed).toContain("This supersedes earlier crew instructions.");
    expect(removed).not.toContain("independent pass with");
    expect(removed).toContain(readOnlyDelegation);
    expect(removed).toContain("Parallel capacity (scout up to 3)");
    expect(removed).not.toContain("Delegate when work spans 3+ files");
  });
});
