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

it("keeps delegation inside the crew and tunes brief detail to each helper's model", () => {
  const text = crewPlaybookText(
    crew({ builder: "gpt-6-luna", reviewer: "haiku", architect: "claude-opus-5-5" }),
  );
  expect(text).toContain(
    "- Delegate only through spawn_agent, as the crew policy allows. Do not use your own built-in subagent or task tools.",
  );
  expect(text).toContain(
    "- builder and reviewer run smaller models: give prescriptive tasks (exact files, interfaces and test cases), specify the code rather than describing it, and do not leave alternatives for them to pick. Let them gather the code your plan needs, then settle the plan yourself.",
  );
  expect(text).toContain(
    "- architect runs a frontier model: give the goal and constraints, let it explore and fill in the details, and take its pushback seriously.",
  );
  expect(text).toContain(
    "fresh_session=true for unrelated work or rejected/incompatible continuation",
  );
});

it("leaves code-level briefing out when every helper runs a frontier model", () => {
  const text = crewPlaybookText(crew({ architect: "claude-opus-5-5" }));
  expect(text).toContain(
    "- Settle consequential choices before you hand off: the exact interfaces, the exact tests and what done means. Point at files instead of pasting their content.",
  );
  expect(text).toContain("- architect runs a frontier model:");
  expect(text).not.toMatch(/specify the code|alternatives for/iu);
});

it("keeps small fixes local with strict task scope, proof, and one diff review", () => {
  expect(crewPlaybookText(crew({ sidekick: "gpt-6-luna" }))).toBe(
    [
      "How to work with the crew:",
      "- Delegate only through spawn_agent, as the crew policy allows. Do not use your own built-in subagent or task tools.",
      "- Delegate the hands-on work by default, including implementation and its verification (builds, linters, type checks, tests, app smoke runs and screenshots). Do a step yourself only when you can make the edit and confirm it in one or two of your own turns, or when it is correctness-critical work whose authoring and checking you must own.",
      "- Have helpers run manual QA and capture screenshots, and return their paths; view only the screenshots you need for your verdict.",
      "- A helper turn costs a fraction of yours: handing off implementation and verification saves most of a change's cost, and quality holds because you design the change and review the result.",
      "- Keep planning, design decisions, talking to the user, reviewing results, and commits and pull requests yourself.",
      "- Hand broad code searches (finding files, callers, tests) to a role that fits; the helper locates code, it does not review or audit it. Read only what you need to decide, and treat a helper's hypothesis as unconfirmed until you have checked its evidence.",
      "- Settle consequential choices before you hand off: the exact interfaces, the exact tests and what done means. Point at files instead of pasting their content.",
      "- For every task, state the objective, allowed files or read-only scope, required behavior, what is out of scope, acceptance checks, and the proof to return. Exclude unrelated cleanup, refactors, and other helpers' files. Have the helper report a needed scope expansion before editing outside its assignment.",
      "- sidekick runs a smaller model: give prescriptive tasks (exact files, interfaces and test cases), specify the code rather than describing it, and do not leave alternatives for it to pick. Let it gather the code your plan needs, then settle the plan yourself.",
      "- sidekick runs one task at a time: combine or queue work for it instead of spawning another copy; a second spawn while one runs is refused.",
      "- In a brief, name the narrowest checks that cover the change, with at most one full gate at the end.",
      "- Ask for proof of work, not just a summary: changed paths with relevant line references, exact check commands and results (including failures or checks not run), and artifact paths when applicable. For investigation or review, require file/line evidence supporting each finding. If proof is missing, ask the helper for it before accepting the work.",
      "- You do not need to load a skill to delegate; these rules cover it.",
      "- Wait with wait_for_agent instead of polling get_status.",
      "- An idle role's compatible completed session may continue: a follow-up needs only changes if continued; check continued_from. Concurrent or fresh workers need self-contained briefs. Use fresh_session=true for unrelated work or rejected/incompatible continuation; use steer_agent to correct active work.",
      "- Name every new task and follow-up with a short action + target (for example `Fix crew model labels`); summarize the actual work and leave out permission or `New task` boilerplate.",
      "- When a helper reports edits, review the full diff in one pass against the task's scope and acceptance criteria for unrelated changes, obvious correctness mistakes, and missing verification. Check its proof and give a verdict before proceeding, then send all rework in one follow-up. Do not redo work it reported as done, and do not re-edit files it changed: send the fix back instead, unless it is a trivial one-turn fix.",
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

it("points the edit nudge at the roles that may edit", () => {
  expect(crewLeadEditNudgeText(shaped({ sidekick: {} }))).toBe(
    "[crew] Last turn you edited files yourself instead of handing the work to your crew. Hand implementation and its verification to spawn_agent role=sidekick; edit directly only for one- or two-turn fixes.",
  );
  expect(crewLeadMidTurnNudgeText(shaped({ sidekick: {} }))).toBe(
    "[crew] You just edited files yourself instead of handing the work to your crew. Hand implementation and its verification to spawn_agent role=sidekick; edit directly only for one- or two-turn fixes.",
  );
  const mixed = shaped({ builder: {}, reviewer: { noEdits: true }, tester: {} });
  expect(crewLeadEditNudgeText(mixed)).toContain("spawn_agent role=<id> (builder, tester);");
  expect(crewLeadMidTurnNudgeText(mixed)).toContain("spawn_agent role=<id> (builder, tester);");
  const readOnly = shaped({ reviewer: { noEdits: true } });
  expect(crewLeadEditNudgeText(readOnly)).toBeUndefined();
  expect(crewLeadMidTurnNudgeText(readOnly)).toBeUndefined();
});

it("omits the frontier line when every helper runs a smaller model", () => {
  const text = crewPlaybookText(crew({ builder: "gpt-6-luna" }));
  expect(text).toContain("- builder runs a smaller model:");
  expect(text).not.toContain("frontier model");
});

it("lets a frontier helper push back and tells every helper to work alone", async () => {
  const h = makeHarness({ models: [{ id: "gpt-5.5-pro", label: "GPT-5.5 Pro" }] });
  h.manager.spawn(PARENT, {
    agent: "codex",
    model: "gpt-5.5-pro",
    prompt: "Design the cache",
    crewRole: { id: "architect", label: "Architect", parallel: 1 },
  });
  await vi.waitFor(() => expect(h.handles[0]?.startTurns).toHaveLength(1));
  const prompt = h.handles[0]!.startTurns[0]!.prompt;
  expect(prompt).toContain(
    "Do this work yourself: do not start subagents, including your own built-in subagent or task tools, and do not hand it to other agents.",
  );
  expect(prompt).toContain(
    "If the task looks wrong or incomplete, say so and suggest a fix before implementing.",
  );
  expect(prompt).not.toContain("Follow the task as written");
  h.manager.cancelAllForThread(PARENT);
  await flush();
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

describe("compact MCP crew brief", () => {
  it("keeps delegation and the reviewer gate for one editing role identified by its label", () => {
    const binding = shaped({ sidekick: { parallel: 2 } });
    binding.roles[0]!.label = "Security ReViEw";
    binding.roles[0]!.brief = "Implement and review the assigned change";
    const text = crewMcpBriefText(binding);

    expect(text).toContain("Crew only: use roles for automatic delegation.");
    expect(text).toContain(
      "- sidekick (Security ReViEw; may edit; up to 2 at once). Implement and review the assigned change",
    );
    expect(text).toContain("Delegate implementation and verification by default");
    expect(text).toContain("do not use built-in subagent or task tools");
    expect(text).toContain(
      "Before pushing, merging, opening or updating a PR, or reporting implementation ready, give a review role the full diff, including merge-conflict resolutions and fix-up commits, and wait for its verdict. Send validated findings to an editing role as one rework task.",
    );
    expect(text).toContain("If the diff changes, get a new verdict.");
    expect(crewSetBriefText(binding)).toContain("give sidekick the full diff");
    expect(text).toContain("allowed files or read-only scope");
    expect(text).toContain("exact commands and results");
    expect(text).toContain("background=true");
    expect(text).toContain("wait_for_agent instead of polling get_status");
    expect(text).toContain("An idle role's compatible completed session may continue");
    expect(text).toContain("check continued_from");
    expect(text).toContain("Concurrent or fresh workers need self-contained briefs");
    expect(text).toContain(
      "fresh_session=true for unrelated work or rejected/incompatible continuation",
    );
    expect(text).toContain("steer_agent to correct active work");
    expect(text).toContain("Review helper diffs yourself");
    expect(text).toContain("list_agents returns the current roles");
  });

  it("keeps role permissions, concurrency and the reviewer gate for a four-role crew", () => {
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

    expect(text).toContain("Crew first: if no role fits or a role is unavailable");
    expect(text).toContain("- builder (builder; may edit; up to 2 at once).");
    expect(text).toContain("- code-review (Auditor; no edits; up to 1 at once).");
    expect(text).toContain("- scout (scout; no edits; up to 3 at once).");
    expect(text).toContain("- tester (tester; may edit; up to 1 at once).");
    expect(text).toContain("Implement the assigned changes");
    expect(text).toContain("Review the entire diff");
    expect(text).toContain("Find relevant code and callers");
    expect(text).toContain("Run the requested tests");
    expect(text).toContain("Delegate implementation and verification by default");
    expect(text).toContain("give a review role the full diff");
    expect(text).toContain("wait for its verdict. Send validated findings to an editing role");
  });

  it("retains the reviewer gate without assigning edits to a read-only reviewer", () => {
    const text = crewMcpBriefText(shaped({ reviewer: { noEdits: true } }));
    expect(text).toContain("Delegate searching, investigation, review and verification");
    expect(text).toContain("make edits yourself because no role may edit");
    expect(text).toContain("give a review role the full diff");
    expect(text).not.toContain("Send validated findings to an editing role");
    expect(text).not.toContain("Delegate implementation and verification by default");
  });

  it("keeps evidence-only review wording in the short tier when no role may edit", () => {
    const binding = shaped({ scout: { noEdits: true }, reviewer: { noEdits: true } });
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(80)}`;
    const full = crewMcpBriefText(binding);
    const lastBrief = binding.roles.at(-1)!.brief!;
    const rosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    const short = crewMcpBriefText(binding, rosterEnd - 1);
    expect(short).toMatch(/^\[crew\] Crew only: delegate through Crossagents/u);
    expect(short).toContain(
      "- Review helper evidence yourself and send all follow-ups in one message instead of redoing their work.",
    );
    expect(short).not.toContain("Review helper diffs");
    expect(short).not.toContain("send rework");
  });

  it("keeps diff review and rework in the short tier when a role may edit", () => {
    const binding = shaped({ builder: {}, reviewer: { noEdits: true } });
    for (const role of binding.roles) role.brief = `${role.label} brief ${"x".repeat(80)}`;
    const full = crewMcpBriefText(binding);
    const lastBrief = binding.roles.at(-1)!.brief!;
    const rosterEnd = full.indexOf(lastBrief) + lastBrief.length;
    const short = crewMcpBriefText(binding, rosterEnd - 1);
    expect(short).toMatch(/^\[crew\] Crew only: delegate through Crossagents/u);
    expect(short).toContain(
      "- Review helper diffs and evidence yourself; send rework in one follow-up.",
    );
  });

  it("does not infer a review role from a scout or tester's brief", () => {
    const binding = shaped({ scout: { noEdits: true }, tester: { noEdits: true } });
    binding.roles[0]!.brief = "Review code and report findings";
    for (const text of [crewMcpBriefText(binding), crewSetBriefText(binding)]) {
      expect(text).not.toContain("Before pushing, merging");
    }
  });

  it("does not treat a preview role as a reviewer", () => {
    const binding = shaped({ preview: {}, builder: {} });
    binding.roles[0]!.label = "Preview";
    for (const text of [crewMcpBriefText(binding), crewSetBriefText(binding)]) {
      expect(text).not.toContain("Before pushing, merging");
    }
    const positive = shaped({ "code-review": { noEdits: true }, builder: {} });
    expect(crewSetBriefText(positive)).toContain("Before pushing, merging");
  });

  it("matches camelCase review labels but not camelCase preview labels", () => {
    for (const id of ["CodeReviewer", "codeReviewer"]) {
      const binding = shaped({ [id]: { noEdits: true }, builder: {} });
      for (const text of [crewMcpBriefText(binding), crewSetBriefText(binding)]) {
        expect(text).toContain("Before pushing, merging");
      }
    }
    for (const id of ["Previewer", "previewLead"]) {
      const binding = shaped({ [id]: { noEdits: true }, builder: {} });
      for (const text of [crewMcpBriefText(binding), crewSetBriefText(binding)]) {
        expect(text).not.toContain("Before pushing, merging");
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
    expect(partial).toContain("give a review role the full diff");
    expect(partial).toContain(binding.roles[0]!.brief);
    // No role is listed at the minimal tier, so the review gate is omitted
    // instead of naming a review role the brief cannot show.
    const minimal = `${compressed.split("\n")[0]}\nRoles: call list_agents.`;
    expect(crewMcpBriefText(binding, minimal.length)).toBe(minimal);
    expect(minimal).not.toContain("Before pushing, merging");
    expect(crewMcpBriefText(binding, 0)).toBe("");
  });

  it("omits the compact reviewer gate when overflow drops every review role", () => {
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
    expect(partial).not.toContain("Before pushing, merging");
  });

  it("keeps the compact reviewer gate while overflow keeps the review role", () => {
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
    expect(partial).toContain("Before pushing, merging");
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

  it("omits the optional continuation when the complete roster leaves no room", () => {
    const binding = shaped({ builder: {}, reviewer: { noEdits: true } });
    const full = crewMcpBriefText(binding);
    const continuation = "\n- An idle role's compatible completed session may continue";
    const index = full.indexOf(continuation);
    expect(index).toBeGreaterThan(0);
    const withoutContinuation = full.slice(0, index);
    expect(crewMcpBriefText(binding, withoutContinuation.length)).toBe(withoutContinuation);
    expect(crewMcpBriefText(binding, full.length)).toBe(full);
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
    expect(disabled).toContain("give a review role the full diff");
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
  const swarmFull =
    "- Maximize parallel fan-out with swarm: break discovery, searches, file reads, verification runs and disjoint edits into as many small, independent, self-contained slices as fit its concurrency limit, and launch them together in one spawn_agent tasks=[...] batch instead of working serially or in-thread. Give each worker a narrow, disjoint write scope (or read-only scope) so parallel edits never collide, and use cheap workers liberally to save your own context and tokens.";
  const swarmCompact =
    "- Maximize parallel fan-out with swarm: split searches, reads, checks and disjoint edits into many small independent slices and launch them together in spawn_agent tasks=[...] (up to its concurrency limit) with disjoint write scopes to save lead context and tokens.";
  const swarmGuidanceLine = (text: string) =>
    text.split("\n").find((line) => line.includes("Maximize parallel fan-out")) ?? "";

  it("gives full swarm guidance for a swarm role in the playbook briefs and compact guidance in the MCP brief", () => {
    const binding = shaped({ builder: {}, swarm: { parallel: 24 } });
    for (const text of [
      crewPlaybookText(binding),
      crewSetBriefText(binding),
      crewChangedBriefText(binding),
    ]) {
      expect(text).toContain(swarmFull);
      expect(swarmGuidanceLine(text)).toContain("its concurrency limit");
      expect(swarmGuidanceLine(text)).not.toContain("reviews");
    }
    const compact = crewMcpBriefText(binding);
    expect(compact).toContain(swarmCompact);
    expect(swarmGuidanceLine(compact)).toContain("its concurrency limit");
    expect(swarmGuidanceLine(compact)).not.toContain("reviews");
  });

  it("gives swarm guidance when a role label contains a swarm token", () => {
    const binding = shaped({ workers: { parallel: 8 } });
    binding.roles[0]!.label = "CodeSwarm";
    const playbook = crewPlaybookText(binding);
    expect(playbook).toContain(
      "- Maximize parallel fan-out with workers: break discovery, searches, file reads, verification runs and disjoint edits into as many small, independent, self-contained slices as fit its concurrency limit, and launch them together in one spawn_agent tasks=[...] batch instead of working serially or in-thread. Give each worker a narrow, disjoint write scope (or read-only scope) so parallel edits never collide, and use cheap workers liberally to save your own context and tokens.",
    );
    expect(swarmGuidanceLine(playbook)).not.toContain("workers's");
    expect(swarmGuidanceLine(playbook)).not.toContain("reviews");
    const compact = crewMcpBriefText(binding);
    expect(compact).toContain(
      "- Maximize parallel fan-out with workers: split searches, reads, checks and disjoint edits into many small independent slices and launch them together in spawn_agent tasks=[...] (up to its concurrency limit) with disjoint write scopes to save lead context and tokens.",
    );
    expect(swarmGuidanceLine(compact)).not.toContain("workers's");
  });

  it("gives read-only swarm guidance for a solo read-only swarm role", () => {
    const binding = shaped({ swarm: { parallel: 24, noEdits: true } });
    const playbook = crewPlaybookText(binding);
    expect(playbook).toContain(
      "- Maximize parallel fan-out with swarm: break discovery, searches, file reads and verification runs into as many small, independent, self-contained read-only slices as fit its concurrency limit, and launch them together in one spawn_agent tasks=[...] batch instead of working serially or in-thread. Use cheap workers liberally to save your own context and tokens.",
    );
    expect(playbook).not.toContain("disjoint edits");
    expect(playbook).not.toContain("disjoint write scope");
    const compact = crewMcpBriefText(binding);
    expect(compact).toContain(
      "- Maximize parallel fan-out with swarm: split searches, reads and checks into many small independent read-only slices and launch them together in spawn_agent tasks=[...] (up to its concurrency limit) to save lead context and tokens.",
    );
    expect(compact).not.toContain("disjoint edits");
    expect(compact).not.toContain("disjoint write scope");
  });

  it("keeps swarm guidance read-only when an editable builder is also present", () => {
    const binding = shaped({ swarm: { parallel: 24, noEdits: true }, builder: {} });
    for (const text of [crewPlaybookText(binding), crewMcpBriefText(binding)]) {
      expect(swarmGuidanceLine(text)).toContain("read-only slices");
      expect(swarmGuidanceLine(text)).toContain("its concurrency limit");
      expect(text).not.toContain("disjoint edits");
      expect(text).not.toContain("disjoint write scope");
    }
  });

  it("omits swarm guidance when the crew has no swarm role", () => {
    const binding = shaped({ builder: {}, tester: {} });
    for (const text of [
      crewPlaybookText(binding),
      crewSetBriefText(binding),
      crewChangedBriefText(binding),
      crewMcpBriefText(binding),
    ]) {
      expect(text).not.toContain("Maximize parallel fan-out");
    }
  });

  it("omits swarm guidance for a serial swarm role", () => {
    for (const binding of [shaped({ swarm: { parallel: 1 } }), shaped({ swarm: {} })]) {
      expect(crewPlaybookText(binding)).not.toContain("Maximize parallel fan-out");
      expect(crewMcpBriefText(binding)).not.toContain("Maximize parallel fan-out");
    }
  });

  it("uses their concurrency limits for two concurrent swarm roles", () => {
    const binding = shaped({ swarm: { parallel: 8 }, "swarm-2": { parallel: 8 } });
    const playbook = crewPlaybookText(binding);
    expect(playbook).toContain("Maximize parallel fan-out with swarm or swarm-2:");
    expect(playbook).toContain("their concurrency limits");
    expect(playbook).not.toContain("swarm or swarm-2's concurrency limit");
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
    expect(partial.includes("Maximize parallel fan-out")).toBe(first);
  });
});

it("keeps the full playbook and adds the review gate for a reviewer id", () => {
  const binding = shaped({ builder: {}, reviewer: { noEdits: true } });
  binding.roles[1]!.label = "Quality ReViEw";
  expect(threadCrewBindingSchema.safeParse(binding).success).toBe(true);
  const text = crewSetBriefText(binding);
  expect(text).toContain("How to work with the crew:");
  expect(text).toContain("A helper turn costs a fraction of yours");
  expect(text).toContain("specify the code rather than describing it");
  expect(text).toContain("When a helper reports edits, review the full diff in one pass");
  expect(text).toContain(
    "Before pushing, merging, opening or updating a PR, or reporting implementation ready, give reviewer the full diff, including merge-conflict resolutions and fix-up commits, and wait for its verdict. Send validated findings to an editing role as one rework task.",
  );
});

describe("crew composition lines", () => {
  it("routes no-edit findings to the editing roles and chains read-only and editing roles", () => {
    const lines = playbookLines(
      shaped({ scout: { noEdits: true }, builder: {}, reviewer: { noEdits: true } }),
    );
    expect(lines).toContain(
      "- scout and reviewer are told not to edit: send their findings to builder as one rework task instead of fixing them yourself.",
    );
    expect(lines).toContain(
      "- Use each role for the work its description names, and chain them: let read-only roles search or review, and editing roles implement and fix.",
    );
    expect(lines).toContain(
      "- Delegate the hands-on work by default, including implementation and its verification (builds, linters, type checks, tests, app smoke runs and screenshots). Do a step yourself only when you can make the edit and confirm it in one or two of your own turns, or when it is correctness-critical work whose authoring and checking you must own.",
    );
  });

  it("joins several editing roles with or for a single no-edit role", () => {
    expect(
      playbookLines(shaped({ reviewer: { noEdits: true }, builder: {}, fixer: {} })),
    ).toContain(
      "- reviewer is told not to edit: send its findings to builder or fixer as one rework task instead of fixing them yourself.",
    );
  });

  it("has the lead make the edits when every role is told not to edit", () => {
    const lines = playbookLines(shaped({ scout: { noEdits: true, parallel: 2 } }));
    expect(lines).toContain(
      "- Every role is told not to edit: use the crew for searching, investigation and review, and make the edits yourself.",
    );
    expect(lines).toContain(
      "- Delegate the hands-on work the crew can do by default: searching, investigation, review and verification (builds, linters, type checks, tests, app smoke runs and screenshots).",
    );
    // Manual QA edits nothing, so no-edit roles still run it.
    expect(lines).toContain(
      "- Have helpers run manual QA and capture screenshots, and return their paths; view only the screenshots you need for your verdict.",
    );
    expect(lines).toContain(
      "- A helper turn costs a fraction of yours: handing off searching, review and verification saves much of a change's cost, and quality holds because you make the edits and check each helper's evidence.",
    );
    expect(lines).toContain(
      "- When a helper reports, check its evidence and give a verdict before your next step, then send all follow-ups in one message. Do not redo work it reported as done.",
    );
    const text = lines.join("\n");
    expect(text).not.toContain("including implementation and its verification");
    expect(text).not.toContain("handing off implementation");
    expect(text).not.toContain("re-edit");
    expect(text).not.toContain("full diff");
    expect(text).not.toContain("send its findings");
  });

  it("splits work across a role that may run several copies at once", () => {
    const lines = playbookLines(shaped({ builder: { parallel: 3 } }));
    expect(lines).toContain(
      "- builder can run up to 3 at once: split independent work into separate tasks, spawn them with background=true, then wait for each.",
    );
    expect(lines.join("\n")).not.toContain("one task at a time");
    expect(
      playbookLines(shaped({ builder: { parallel: 3 }, scout: { noEdits: true, parallel: 2 } })),
    ).toContain(
      "- builder can run up to 3 and scout up to 2 at once: split independent work into separate tasks, spawn them with background=true, then wait for each.",
    );
  });

  it("queues work for one-at-a-time roles instead of spawning another copy", () => {
    const lines = playbookLines(
      shaped({ reviewer: { noEdits: true, parallel: 2 }, sidekick: {}, tester: { parallel: 1 } }),
    );
    expect(lines).toContain(
      "- sidekick and tester run one task at a time: combine or queue work for them instead of spawning another copy; a second spawn while one runs is refused.",
    );
    expect(lines).toContain(
      "- reviewer can run up to 2 at once: split independent work into separate tasks, spawn them with background=true, then wait for each.",
    );
  });

  it("adds no routing line for a single role beyond its concurrency", () => {
    const lines = playbookLines(shaped({ sidekick: {} }));
    expect(lines).toContain(
      "- sidekick runs one task at a time: combine or queue work for it instead of spawning another copy; a second spawn while one runs is refused.",
    );
    expect(lines.join("\n")).not.toMatch(/told not to edit|Use each role|at once:/u);
  });

  it("names each role's work without chaining when no role is read-only", () => {
    const lines = playbookLines(shaped({ tester: {}, builder: {} }));
    expect(lines).toContain("- Use each role for the work its description names.");
    expect(lines.join("\n")).not.toContain("chain them");
  });

  it("replaces roster-specific instructions and includes the current playbook after a change", () => {
    const binding = shaped({ reviewer: { noEdits: true, parallel: 2 }, sidekick: {} });
    const added = crewChangedBriefText({ ...binding, name: "Review board" });
    expect(added).toContain('It is now "Review board" (Crew only).');
    expect(added).toContain("supersede all earlier roster-specific instructions");
    expect(added).toContain("including any previous reviewer gate");
    expect(added).toContain(crewPlaybookText(binding));
    expect(added).toContain("give reviewer the full diff");
    expect(added).toContain("reviewer can run up to 2 at once");
    expect(added).toContain("run smaller models");
    expect(added).toContain("including implementation and its verification");
    expect(added.match(/reviewer can run up to 2 at once/gu)).toHaveLength(1);

    const removed = crewChangedBriefText(shaped({ scout: { noEdits: true, parallel: 3 } }));
    expect(removed).toContain("supersede all earlier roster-specific instructions");
    expect(removed).toContain("including any previous reviewer gate");
    expect(removed).not.toContain("Before pushing, merging");
    expect(removed).toContain("Every role is told not to edit");
    expect(removed).toContain("scout can run up to 3 at once");
    expect(removed).not.toContain("including implementation and its verification");
  });
});
