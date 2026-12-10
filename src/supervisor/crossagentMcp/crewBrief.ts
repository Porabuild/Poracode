import type { ThreadCrewBinding } from "@/shared/crew";
import { classifyModelTier } from "@/shared/modelTier";

export const CREW_REMOVED_BRIEF_TEXT =
  "[crew] The user removed this thread's crew. Delegate to other agents only if the user asks.";

/** Answer for crew_instructions when the thread has no crew to describe. */
export const CREW_INSTRUCTIONS_ABSENT_TEXT =
  "[crew] This thread has no crew. Delegate to other agents only if the user asks.";

/**
 * The initialize brief is capped and may be truncated, so point the lead at the
 * always-advertised crew_instructions tool for the complete, current rules.
 */
const CREW_INSTRUCTIONS_HINT = "The full current rules are available by calling crew_instructions.";

export const CREW_ONLY_POLICY_TEXT =
  "Crew only: use roles for automatic delegation. When the user explicitly requests other agents or models, omit role and pass user_requested=true with the requested selection; no crew change or additional confirmation is needed.";

/** Ids of the roles that may edit project files (no `noEdits`), in role order. */
export function crewEditingRoleIds(binding: ThreadCrewBinding): string[] {
  return binding.roles.filter((role) => !role.noEdits).map((role) => role.id);
}

/**
 * How the lead spends its own tokens: delegate the hands-on loop (implementing
 * and verifying, manual QA included) by default, keep judgment, settle
 * decisions before a handoff (more prescriptively for smaller helper models),
 * route work by the crew's shape, wait without polling, keep each role's
 * helper session with short follow-ups, and review the result instead of
 * redoing the work.
 */
export function crewPlaybookText(binding: ThreadCrewBinding): string {
  const crewCanEdit = crewEditingRoleIds(binding).length > 0;
  const reviewerGate = reviewerGateText(binding);
  const swarmGuidance = swarmGuidanceText(binding);
  return [
    "How to work with the crew:",
    "- Delegate only through spawn_agent, as the crew policy allows. Do not use your own built-in subagent or task tools.",
    // A crew that may not edit cannot take implementation; telling the lead to
    // delegate it would contradict the composition line that follows. Manual
    // QA edits nothing, so no-edit roles still run it.
    crewCanEdit
      ? "- Delegate the hands-on work by default, including implementation and its verification (builds, linters, type checks, tests, app smoke runs and screenshots). Do a step yourself only when you can make the edit and confirm it in one or two of your own turns, or when it is correctness-critical work whose authoring and checking you must own."
      : "- Delegate the hands-on work the crew can do by default: searching, investigation, review and verification (builds, linters, type checks, tests, app smoke runs and screenshots).",
    ...(reviewerGate ? [reviewerGate] : []),
    ...(swarmGuidance ? [swarmGuidance] : []),
    "- Have helpers run manual QA and capture screenshots, and return their paths; view only the screenshots you need for your verdict.",
    crewCanEdit
      ? "- A helper turn costs a fraction of yours: handing off implementation and verification saves most of a change's cost, and quality holds because you design the change and review the result."
      : "- A helper turn costs a fraction of yours: handing off searching, review and verification saves much of a change's cost, and quality holds because you make the edits and check each helper's evidence.",
    "- Keep planning, design decisions, talking to the user, reviewing results, and commits and pull requests yourself.",
    "- Hand broad code searches (finding files, callers, tests) to a role that fits; the helper locates code, it does not review or audit it. Read only what you need to decide, and treat a helper's hypothesis as unconfirmed until you have checked its evidence.",
    "- Settle consequential choices before you hand off: the exact interfaces, the exact tests and what done means. Point at files instead of pasting their content.",
    "- For every task, state the objective, allowed files or read-only scope, required behavior, what is out of scope, acceptance checks, and the proof to return. Exclude unrelated cleanup, refactors, and other helpers' files. Have the helper report a needed scope expansion before editing outside its assignment.",
    ...briefingLines(binding),
    ...compositionLines(binding),
    "- In a brief, name the narrowest checks that cover the change, with at most one full gate at the end.",
    "- Ask for proof of work, not just a summary: changed paths with relevant line references, exact check commands and results (including failures or checks not run), and artifact paths when applicable. For investigation or review, require file/line evidence supporting each finding. If proof is missing, ask the helper for it before accepting the work.",
    "- You do not need to load a skill to delegate; these rules cover it.",
    "- Wait with wait_for_agent instead of polling get_status.",
    "- An idle role's compatible completed session may continue: a follow-up needs only changes if continued; check continued_from. Concurrent or fresh workers need self-contained briefs. Use fresh_session=true for unrelated work or rejected/incompatible continuation; use steer_agent to correct active work.",
    "- Name every new task and follow-up with a short action + target (for example `Fix crew model labels`); summarize the actual work and leave out permission or `New task` boilerplate.",
    // A crew that may not edit leaves no diff to read and no change to send back.
    crewCanEdit
      ? "- When a helper reports edits, review the full diff in one pass against the task's scope and acceptance criteria for unrelated changes, obvious correctness mistakes, and missing verification. Check its proof and give a verdict before proceeding, then send all rework in one follow-up. Do not redo work it reported as done, and do not re-edit files it changed: send the fix back instead, unless it is a trivial one-turn fix."
      : "- When a helper reports, check its evidence and give a verdict before your next step, then send all follow-ups in one message. Do not redo work it reported as done.",
  ].join("\n");
}

/**
 * Brief detail follows the helper's model: prescriptive for smaller models
 * (down to the code itself), goal-level for frontier ones.
 */
function briefingLines(binding: ThreadCrewBinding): string[] {
  const frontier: string[] = [];
  const smaller: string[] = [];
  for (const role of binding.roles) {
    const tier = classifyModelTier(role.selection.model, "");
    (tier === "max-capability" ? frontier : smaller).push(role.id);
  }
  const oneSmaller = smaller.length === 1;
  return [
    ...(smaller.length > 0
      ? [
          `- ${joinIds(smaller)} ${oneSmaller ? "runs a smaller model" : "run smaller models"}: give prescriptive tasks (exact files, interfaces and test cases), specify the code rather than describing it, and do not leave alternatives for ${oneSmaller ? "it" : "them"} to pick. Let ${oneSmaller ? "it" : "them"} gather the code your plan needs, then settle the plan yourself.`,
        ]
      : []),
    ...(frontier.length > 0
      ? [
          `- ${joinIds(frontier)} ${frontier.length === 1 ? "runs a frontier model" : "run frontier models"}: give the goal and constraints, let it explore and fill in the details, and take its pushback seriously.`,
        ]
      : []),
  ];
}

/**
 * What the crew's shape means for routing work, derived only from role ids,
 * `noEdits` and `parallel`: where no-edit findings go, how many copies of a
 * role may run (a spawn past a role's `parallel` is refused, not queued), and
 * how to chain read-only and editing roles.
 */
function compositionLines(binding: ThreadCrewBinding): string[] {
  const readOnly = binding.roles.filter((role) => role.noEdits).map((role) => role.id);
  const editing = crewEditingRoleIds(binding);
  const concurrent = binding.roles.filter((role) => (role.parallel ?? 1) > 1);
  const serial = binding.roles.filter((role) => (role.parallel ?? 1) <= 1).map((role) => role.id);
  const lines: string[] = [];
  if (readOnly.length > 0 && editing.length > 0) {
    const one = readOnly.length === 1;
    lines.push(
      `- ${joinIds(readOnly)} ${one ? "is" : "are"} told not to edit: send ${one ? "its" : "their"} findings to ${joinIds(editing, "or")} as one rework task instead of fixing them yourself.`,
    );
  } else if (editing.length === 0) {
    lines.push(
      "- Every role is told not to edit: use the crew for searching, investigation and review, and make the edits yourself.",
    );
  }
  if (concurrent.length > 0) {
    const limits = concurrent.map(
      (role, index) => `${role.id} ${index === 0 ? "can run " : ""}up to ${role.parallel}`,
    );
    lines.push(
      `- ${joinIds(limits)} at once: split independent work into separate tasks, spawn them with background=true, then wait for each.`,
    );
  }
  if (serial.length > 0) {
    const one = serial.length === 1;
    lines.push(
      `- ${joinIds(serial)} ${one ? "runs" : "run"} one task at a time: combine or queue work for ${one ? "it" : "them"} instead of spawning another copy; a second spawn while one runs is refused.`,
    );
  }
  if (binding.roles.length > 1) {
    lines.push(
      readOnly.length > 0 && editing.length > 0
        ? "- Use each role for the work its description names, and chain them: let read-only roles search or review, and editing roles implement and fix."
        : "- Use each role for the work its description names.",
    );
  }
  return lines;
}

/**
 * One-turn reminder after the lead edited files itself. Names the roles that
 * may edit; undefined when every role is told not to, since there is no one
 * to hand the edit to.
 */
export function crewLeadEditNudgeText(binding: ThreadCrewBinding): string | undefined {
  return leadEditNudgeText(binding, "Last turn you edited files yourself");
}

/**
 * The same reminder delivered into the running turn right after the lead's
 * first direct edit; undefined under the same condition.
 */
export function crewLeadMidTurnNudgeText(binding: ThreadCrewBinding): string | undefined {
  return leadEditNudgeText(binding, "You just edited files yourself");
}

function leadEditNudgeText(binding: ThreadCrewBinding, edited: string): string | undefined {
  const role = editingRoleArgument(binding);
  return role
    ? `[crew] ${edited} instead of handing the work to your crew. Hand implementation and its verification to spawn_agent ${role}; edit directly only for one- or two-turn fixes.`
    : undefined;
}

/** `role=<id>` naming the roles that may edit; undefined when none may. */
function editingRoleArgument(binding: ThreadCrewBinding): string | undefined {
  const ids = crewEditingRoleIds(binding);
  if (ids.length === 0) return undefined;
  return ids.length === 1 ? `role=${ids[0]}` : `role=<id> (${ids.join(", ")})`;
}

function joinIds(ids: readonly string[], conjunction: "and" | "or" = "and"): string {
  return ids.length <= 1
    ? (ids[0] ?? "")
    : `${ids.slice(0, -1).join(", ")} ${conjunction} ${ids.at(-1)}`;
}

/**
 * Matches tokens starting with `prefix` (reviewer, code-review, CodeReviewer for
 * `review`; swarm, code-swarm, CodeSwarm for `swarm`) but not words that merely
 * contain it later (`preview`); a lower-to-uppercase boundary also splits camelCase.
 */
function hasRoleTokenPrefix(text: string, prefix: string): boolean {
  return text
    .split(/[^A-Za-z]+/u)
    .some((token) =>
      [token, ...token.split(/(?<=[a-z])(?=[A-Z])/u)].some((part) =>
        part.toLowerCase().startsWith(prefix),
      ),
    );
}

type CrewRoleBinding = ThreadCrewBinding["roles"][number];

/**
 * Roles matching `matches`, restricted to `visibleRoleIds` when given: the listed
 * prefix of a compacted brief, so guidance never names a role the brief drops.
 */
function matchingRoles(
  binding: ThreadCrewBinding,
  matches: (role: CrewRoleBinding) => boolean,
  visibleRoleIds?: ReadonlySet<string>,
): CrewRoleBinding[] {
  return binding.roles.filter(
    (role) => matches(role) && (visibleRoleIds === undefined || visibleRoleIds.has(role.id)),
  );
}

/** Concurrent swarm roles, in role order. */
function swarmRoles(
  binding: ThreadCrewBinding,
  visibleRoleIds?: ReadonlySet<string>,
): CrewRoleBinding[] {
  return matchingRoles(
    binding,
    (role) =>
      (role.parallel ?? 1) > 1 &&
      (hasRoleTokenPrefix(role.id, "swarm") || hasRoleTokenPrefix(role.label, "swarm")),
    visibleRoleIds,
  );
}

/** Ids of the roles whose id or label names a review role, in role order. */
function reviewRoleIds(binding: ThreadCrewBinding, visibleRoleIds?: ReadonlySet<string>): string[] {
  return matchingRoles(
    binding,
    (role) => hasRoleTokenPrefix(role.id, "review") || hasRoleTokenPrefix(role.label, "review"),
    visibleRoleIds,
  ).map((role) => role.id);
}

/**
 * The gate may only name a review role the brief actually shows: `visibleRoleIds`
 * is the listed prefix, so overflow that drops every review role omits the gate.
 */
function reviewerGateText(
  binding: ThreadCrewBinding,
  compact = false,
  visibleRoleIds?: ReadonlySet<string>,
): string | undefined {
  const reviewers = reviewRoleIds(binding, visibleRoleIds);
  if (reviewers.length === 0) return undefined;
  const rework =
    crewEditingRoleIds(binding).length > 0
      ? " Send validated findings to an editing role as one rework task."
      : "";
  const reviewer = compact ? "a review role" : joinIds(reviewers, "or");
  return `- Before pushing, merging, opening or updating a PR, or reporting implementation ready, give ${reviewer} the full diff, including merge-conflict resolutions and fix-up commits, and wait for its verdict.${rework} If the diff changes, get a new verdict.`;
}

/**
 * The fan-out guidance may only name a swarm role the brief actually shows:
 * `visibleRoleIds` is the listed prefix, so overflow that drops every swarm
 * role omits the guidance.
 */
function swarmGuidanceText(
  binding: ThreadCrewBinding,
  compact = false,
  visibleRoleIds?: ReadonlySet<string>,
): string | undefined {
  const visibleSwarm = swarmRoles(binding, visibleRoleIds);
  if (visibleSwarm.length === 0) return undefined;
  const target = joinIds(
    visibleSwarm.map((role) => role.id),
    "or",
  );
  const swarmCanEdit = visibleSwarm.some((role) => !role.noEdits);
  const limitPhrase =
    visibleSwarm.length === 1 ? "its concurrency limit" : "their concurrency limits";
  if (compact) {
    return swarmCanEdit
      ? `- Maximize parallel fan-out with ${target}: split searches, reads, checks and disjoint edits into many small independent slices and launch them together in spawn_agent tasks=[...] (up to ${limitPhrase}) with disjoint write scopes to save lead context and tokens.`
      : `- Maximize parallel fan-out with ${target}: split searches, reads and checks into many small independent read-only slices and launch them together in spawn_agent tasks=[...] (up to ${limitPhrase}) to save lead context and tokens.`;
  }
  return swarmCanEdit
    ? `- Maximize parallel fan-out with ${target}: break discovery, searches, file reads, verification runs and disjoint edits into as many small, independent, self-contained slices as fit ${limitPhrase}, and launch them together in one spawn_agent tasks=[...] batch instead of working serially or in-thread. Give each worker a narrow, disjoint write scope (or read-only scope) so parallel edits never collide, and use cheap workers liberally to save your own context and tokens.`
    : `- Maximize parallel fan-out with ${target}: break discovery, searches, file reads and verification runs into as many small, independent, self-contained read-only slices as fit ${limitPhrase}, and launch them together in one spawn_agent tasks=[...] batch instead of working serially or in-thread. Use cheap workers liberally to save your own context and tokens.`;
}

export function crewSetBriefText(binding: ThreadCrewBinding): string {
  const named = binding.name
    ? `a Poracode crew named ${JSON.stringify(collapseWhitespace(binding.name))} (${policyName(binding)}).`
    : `a Poracode crew (${policyName(binding)}).`;
  return `[crew] The user gave this thread ${named} That is their request to delegate: hand work that fits a role to it with the Crossagents spawn_agent tool and role=<id>, then review the results yourself.${policySentence(binding)}\n${roleSection(binding)}\n${crewPlaybookText(binding)}\nThe crew can change during this thread; Crossagents list_agents returns the current roles.`;
}

/** Compact crew playbook within the remaining conservative MCP initialize footprint. */
export function crewMcpBriefText(
  binding: ThreadCrewBinding,
  maxChars = 4096,
  crewInstructionsAvailable = true,
): string {
  const named = binding.name
    ? `a Poracode crew named ${JSON.stringify(collapseWhitespace(binding.name))} (${policyName(binding)}).`
    : `a Poracode crew (${policyName(binding)}).`;
  const crewCanEdit = crewEditingRoleIds(binding).length > 0;
  const reviewerGate = reviewerGateText(binding, true);
  const swarmGuidance = swarmGuidanceText(binding, true);
  const instructionsHint = crewInstructionsAvailable ? ` ${CREW_INSTRUCTIONS_HINT}` : "";
  const policy =
    binding.policy === "crew-only"
      ? " Crew only: use roles for automatic delegation. On explicit requests for other agents or models, omit role and pass user_requested=true."
      : " Crew first: if no role fits or a role is unavailable, you may delegate to other agents without a role.";
  const core = [
    `[crew] The user gave this thread ${named} Delegate fitting work with Crossagents spawn_agent and role=<id>.${instructionsHint}${policy}`,
    "- Delegate only through Crossagents spawn_agent as policy allows; do not use built-in subagent or task tools.",
    ...(reviewerGate ? [reviewerGate] : []),
    ...(swarmGuidance ? [swarmGuidance] : []),
    crewCanEdit
      ? "- Delegate implementation and verification by default; edit yourself only for one- or two-turn fixes or correctness-critical work you must own."
      : "- Delegate searching, investigation, review and verification; make edits yourself because no role may edit.",
    "The crew can change; Crossagents list_agents returns the current roles.",
    "- Give each task its objective, allowed files or read-only scope, required behavior, exclusions, acceptance checks and proof: changed paths and lines, exact commands and results, evidence for findings, and artifact paths. Report failures and checks not run.",
    "- Split independent work by role and capacity, spawn with background=true, and wait for each with wait_for_agent instead of polling get_status. Do not exceed role concurrency.",
    crewCanEdit
      ? "- Review helper diffs yourself against scope and acceptance criteria, check their evidence, and send all rework in one follow-up instead of redoing it."
      : "- Review helper evidence yourself and send all follow-ups in one message instead of redoing their work.",
  ].join("\n");
  const continuation =
    "- An idle role's compatible completed session may continue: a follow-up needs only changes if continued; check continued_from. Concurrent or fresh workers need self-contained briefs. Use fresh_session=true for unrelated work or rejected/incompatible continuation; use steer_agent to correct active work.";

  const short = [
    `[crew] ${policyName(binding)}: delegate through Crossagents spawn_agent; no built-in subagents or task tools.${instructionsHint}`,
    crewCanEdit
      ? "- Delegate implementation and verification to editing roles by default."
      : "- Delegate investigation and verification; make edits yourself.",
    "Crossagents list_agents returns the current roles.",
    "- Scope tasks and request proof: paths, lines, exact checks and results.",
    "- Use background=true for independent work and wait_for_agent instead of polling.",
    binding.policy === "crew-only"
      ? "- For explicitly requested other agents or models, omit role and set user_requested=true."
      : "- If no role fits or is available, you may delegate without a role.",
    // A crew that may not edit leaves no diff to review and no change to send back.
    crewCanEdit
      ? "- Review helper diffs and evidence yourself; send rework in one follow-up."
      : "- Review helper evidence yourself and send all follow-ups in one message instead of redoing their work.",
  ];
  const shortCore = (gate: string | undefined, swarm: string | undefined) =>
    [short[0], ...(gate ? [gate] : []), ...(swarm ? [swarm] : []), ...short.slice(1)].join("\n");
  const roles = binding.roles.map((role) => {
    const line = `- ${role.id} (${collapseWhitespace(role.label)}; ${role.noEdits ? "no edits" : "may edit"}; up to ${role.parallel ?? 1} at once).`;
    return role.brief ? `${line} ${role.brief}` : line;
  });
  const includeContinuation = (text: string) =>
    `${text}\n${continuation}`.length <= maxChars ? `${text}\n${continuation}` : text;
  const withBriefs = `${core}\nRoles:\n${roles.join("\n")}`;
  if (withBriefs.length <= maxChars) return includeContinuation(withBriefs);
  const shortWithBriefs = `${shortCore(reviewerGate, swarmGuidance)}\nRoles:\n${roles.join("\n")}`;
  if (shortWithBriefs.length <= maxChars) return includeContinuation(shortWithBriefs);
  for (let count = roles.length - 1; count > 0; count--) {
    const visibleRoleIds = new Set(binding.roles.slice(0, count).map((role) => role.id));
    const partial = `${shortCore(reviewerGateText(binding, true, visibleRoleIds), swarmGuidanceText(binding, true, visibleRoleIds))}\nRoles:\n${roles
      .slice(0, count)
      .join("\n")}\n- +${roles.length - count} more; call list_agents.`;
    if (partial.length <= maxChars) return includeContinuation(partial);
  }
  // No roles are listed at this tier, so no review gate: list_agents names the roster.
  const minimal = `${short[0]}\nRoles: call list_agents.`;
  return minimal.length <= maxChars ? includeContinuation(minimal) : "";
}

export function crewChangedBriefText(binding: ThreadCrewBinding): string {
  const currentName = binding.name
    ? `${JSON.stringify(collapseWhitespace(binding.name))} (${policyName(binding)})`
    : `an unsaved crew (${policyName(binding)})`;
  return `[crew] The user changed this thread's crew. It is now ${currentName}. This roster and playbook supersede all earlier roster-specific instructions, including any previous reviewer gate.${policySentence(binding)}\n${roleSection(binding)}\n${crewPlaybookText(binding)}`;
}

export function crewToolDescriptionNote(binding: ThreadCrewBinding): string {
  const ids = binding.roles.map((role) => role.id).join(", ");
  return binding.policy === "crew-only"
    ? `This thread has a crew: pass role=<id> (${ids}). ${CREW_ONLY_POLICY_TEXT}`
    : `This thread has a crew (Crew first): pass role=<id> (${ids}) when a role fits; you may also spawn without a role.`;
}

function policyName(binding: ThreadCrewBinding): string {
  return binding.policy === "crew-only" ? "Crew only" : "Crew first";
}

function policySentence(binding: ThreadCrewBinding): string {
  return binding.policy === "crew-only"
    ? ` ${CREW_ONLY_POLICY_TEXT}`
    : " Crew first: if no role fits or a role is unavailable, you may delegate to other agents without a role.";
}

function roleSection(binding: ThreadCrewBinding): string {
  const roleLines = binding.roles.map((role) => {
    const label = collapseWhitespace(role.label);
    const concurrency = (role.parallel ?? 1) > 1 ? `, up to ${role.parallel} at once` : "";
    const reasoning = role.selection.effort
      ? `, ${collapseWhitespace(role.selection.effort)} reasoning`
      : "";
    const fast = role.selection.fast ? ", fast" : "";
    const context = role.selection.contextSize
      ? `, ${collapseWhitespace(role.selection.contextSize)} context`
      : "";
    const brief = role.brief ? ` ${ensureTerminalPeriod(collapseWhitespace(role.brief))}` : "";
    const noEdits = role.noEdits ? " Told not to edit files." : "";
    return `- ${role.id} (${label}${concurrency}): ${role.selection.agentKind}/${role.selection.model}${reasoning}${fast}${context}.${brief}${noEdits}`;
  });
  return `Roles:\n${roleLines.join("\n")}`;
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function ensureTerminalPeriod(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}
