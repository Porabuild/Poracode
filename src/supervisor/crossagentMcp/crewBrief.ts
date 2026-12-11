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

type CrewRole = ThreadCrewBinding["roles"][number];

/** Ids of the roles that may edit project files (no `noEdits`), in role order. */
export function crewEditingRoleIds(binding: ThreadCrewBinding): string[] {
  return binding.roles.filter((role) => !role.noEdits).map((role) => role.id);
}

function crewCanEdit(binding: ThreadCrewBinding): boolean {
  return binding.roles.some((role) => !role.noEdits);
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function ensureTerminalPeriod(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

function joinIds(ids: readonly string[], conjunction: "and" | "or" = "and"): string {
  return ids.length <= 1
    ? (ids[0] ?? "")
    : `${ids.slice(0, -1).join(", ")} ${conjunction} ${ids.at(-1)}`;
}

function policyName(binding: ThreadCrewBinding): string {
  return binding.policy === "crew-only" ? "Crew only" : "Crew first";
}

function policySentence(binding: ThreadCrewBinding): string {
  return binding.policy === "crew-only"
    ? " Crew only: use roles for automatic delegation; on an explicit request for other agents or models, omit role and pass user_requested=true."
    : " Crew first: if no role fits or a role is unavailable, you may delegate to other agents without a role.";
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

function reviewRoles(roles: readonly CrewRole[]): CrewRole[] {
  return roles.filter(
    (role) => hasRoleTokenPrefix(role.id, "review") || hasRoleTokenPrefix(role.label, "review"),
  );
}

function swarmRoles(roles: readonly CrewRole[]): CrewRole[] {
  return roles.filter(
    (role) =>
      (role.parallel ?? 1) > 1 &&
      (hasRoleTokenPrefix(role.id, "swarm") || hasRoleTokenPrefix(role.label, "swarm")),
  );
}

function tierIds(roles: readonly CrewRole[]): { smaller: string[]; frontier: string[] } {
  const smaller: string[] = [];
  const frontier: string[] = [];
  for (const role of roles) {
    const tier = classifyModelTier(role.selection.model, "");
    (tier === "max-capability" ? frontier : smaller).push(role.id);
  }
  return { smaller, frontier };
}

function tierLines(roles: readonly CrewRole[]): string[] {
  const { smaller, frontier } = tierIds(roles);
  return [
    ...(smaller.length > 0
      ? [
          `- ${joinIds(smaller)} ${smaller.length === 1 ? "runs a smaller model" : "run smaller models"}: give concrete files, interfaces, and exact acceptance checks.`,
        ]
      : []),
    ...(frontier.length > 0
      ? [
          `- ${joinIds(frontier)} ${frontier.length === 1 ? "runs a frontier model" : "run frontier models"}: give the goal, constraints, and completion criteria.`,
        ]
      : []),
  ];
}

function compactTierLines(roles: readonly CrewRole[]): string[] {
  const { smaller, frontier } = tierIds(roles);
  return [
    ...(smaller.length > 0
      ? [
          `- ${joinIds(smaller)} ${smaller.length === 1 ? "runs" : "run"} ${smaller.length === 1 ? "a smaller model" : "smaller models"}: concrete files, interfaces, exact checks.`,
        ]
      : []),
    ...(frontier.length > 0
      ? [
          `- ${joinIds(frontier)} ${frontier.length === 1 ? "runs" : "run"} ${frontier.length === 1 ? "a frontier model" : "frontier models"}: goal, constraints, criteria.`,
        ]
      : []),
  ];
}

function reviewLine(roles: readonly CrewRole[]): string | undefined {
  const reviewers = reviewRoles(roles);
  if (reviewers.length === 0) return undefined;
  return `- For non-trivial or risky finished diffs, you may run one independent pass with ${joinIds(
    reviewers.map((role) => role.id),
    "or",
  )} before reporting done; skip review for trivial fixes and avoid repeated re-review loops after minor fix-ups when checks pass.`;
}

function compactReviewLine(roles: readonly CrewRole[]): string | undefined {
  const reviewers = reviewRoles(roles);
  if (reviewers.length === 0) return undefined;
  return `- Optional review with ${joinIds(
    reviewers.map((role) => role.id),
    "or",
  )}: one pass on non-trivial/risky diffs; skip trivial fixes and re-review loops.`;
}

function swarmLine(roles: readonly CrewRole[]): string | undefined {
  const swarm = swarmRoles(roles);
  if (swarm.length === 0) return undefined;
  const ids = joinIds(
    swarm.map((role) => role.id),
    "or",
  );
  return swarm.some((role) => !role.noEdits)
    ? `- Fan out with ${ids}: split independent work into parallel slices with disjoint write scopes in one spawn_agent tasks=[...] call.`
    : `- Fan out with ${ids}: split independent work into parallel read-only slices in one spawn_agent tasks=[...] call.`;
}

function parallelCapacityLine(roles: readonly CrewRole[]): string | undefined {
  const concurrent = roles.filter((role) => (role.parallel ?? 1) > 1);
  if (concurrent.length === 0) return undefined;
  const capacity = concurrent.map((role) => `${role.id} up to ${role.parallel}`).join(", ");
  const scope = concurrent.some((role) => !role.noEdits)
    ? "using disjoint write scopes"
    : "using disjoint read-only slices";
  return `- Parallel capacity (${capacity}): batch independent slices with spawn_agent tasks=[...] (or background=true + wait_for_agent) ${scope}.`;
}

function compactParallelLine(roles: readonly CrewRole[]): string | undefined {
  const swarm = swarmRoles(roles);
  if (swarm.length > 0) {
    const ids = joinIds(
      swarm.map((role) => role.id),
      "or",
    );
    return swarm.some((role) => !role.noEdits)
      ? `- Fan out with ${ids}: batch independent slices with disjoint write scopes (tasks=[...] or background=true + wait_for_agent).`
      : `- Fan out with ${ids}: batch independent slices as read-only slices (tasks=[...] or background=true + wait_for_agent).`;
  }
  if (roles.some((role) => (role.parallel ?? 1) > 1)) {
    return "- Parallel: batch independent slices with disjoint scopes (tasks=[...] or background=true + wait_for_agent).";
  }
  return undefined;
}

function serialCapacityLine(binding: ThreadCrewBinding): string | undefined {
  if (binding.roles.length === 0) return undefined;
  const serial = binding.roles.filter((role) => (role.parallel ?? 1) <= 1).map((role) => role.id);
  if (serial.length === 0) return undefined;
  return `- ${joinIds(serial)} ${serial.length === 1 ? "runs" : "run"} one task at a time; combine or queue work rather than spawning a second copy concurrently.`;
}

export function crewPlaybookText(binding: ThreadCrewBinding): string {
  const review = reviewLine(binding.roles);
  const swarm = swarmLine(binding.roles);
  const parallel = parallelCapacityLine(binding.roles);
  const serial = serialCapacityLine(binding);
  return [
    "How to use the crew:",
    crewCanEdit(binding)
      ? "- The user attached this crew to save your tokens and context using cheaper/parallel helpers. Delegate when work spans 3+ files, has independent parallelizable modules or slices, or needs broad search/test suites—batch independent slices in one spawn_agent tasks=[...] call. Stay in-loop for small targeted edits (1–2 files, 1–2 turns) or tightly coupled work where handoff overhead outweighs doing it directly."
      : "- The user attached this crew for cheaper/parallel searching, investigation, review and verification; delegate those when they save tokens or context, and handle small lookups and all edits yourself.",
    "- Delegate through Crossagents spawn_agent (role=<id>) rather than built-in subagent tools. Divide work by the context each subtask needs rather than forcing a fixed multi-role pipeline.",
    ...(review ? [review] : []),
    ...(swarm ? [swarm] : []),
    ...tierLines(binding.roles),
    ...(parallel ? [parallel] : []),
    ...(serial ? [serial] : []),
    "- Idle role sessions may continue on follow-ups (check continued_from; use fresh_session=true for unrelated work, steer_agent for active runs). Ask helpers for concise evidence (changed files + exact check results) and verify before finishing.",
  ].join("\n");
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

/** `role=<id>` naming the roles that may edit; undefined when none may. */
function editingRoleArgument(binding: ThreadCrewBinding): string | undefined {
  const ids = crewEditingRoleIds(binding);
  if (ids.length === 0) return undefined;
  return ids.length === 1 ? `role=${ids[0]}` : `role=<id> (${ids.join(", ")})`;
}

/**
 * One-turn reminder after the lead edited files itself. Names the roles that
 * may edit; undefined when every role is told not to, since there is no one
 * to hand the edit to.
 */
export function crewLeadEditNudgeText(binding: ThreadCrewBinding): string | undefined {
  const role = editingRoleArgument(binding);
  return role
    ? `[crew] Last turn you edited project files directly. For remaining work spanning 3+ files or independent slices, consider handing it to spawn_agent ${role} to save tokens and context.`
    : undefined;
}

/**
 * The same reminder delivered into the running turn right after the lead's
 * first direct edit; undefined under the same condition.
 */
export function crewLeadMidTurnNudgeText(binding: ThreadCrewBinding): string | undefined {
  const role = editingRoleArgument(binding);
  return role
    ? `[crew] You edited project files directly this turn. If independent work remains, consider handing it to spawn_agent ${role} to save tokens and context.`
    : undefined;
}

export function crewSetBriefText(binding: ThreadCrewBinding): string {
  const named = binding.name
    ? `a Poracode crew named ${JSON.stringify(collapseWhitespace(binding.name))} (${policyName(binding)}).`
    : `a Poracode crew (${policyName(binding)}).`;
  return `[crew] The user gave this thread ${named} Delegate fitting work with Crossagents spawn_agent and role=<id>, then review the results yourself.${policySentence(binding)}\n${roleSection(binding)}\n${crewPlaybookText(binding)}`;
}

function compactRoleLine(role: CrewRole): string {
  const line = `- ${role.id} (${collapseWhitespace(role.label)}; ${role.noEdits ? "no edits" : "may edit"}; up to ${role.parallel ?? 1} at once).`;
  return role.brief ? `${line} ${role.brief}` : line;
}

/** Compact crew playbook within the remaining conservative MCP initialize footprint. */
export function crewMcpBriefText(
  binding: ThreadCrewBinding,
  maxChars = 4096,
  crewInstructionsAvailable = true,
): string {
  const hint = crewInstructionsAvailable ? ` ${CREW_INSTRUCTIONS_HINT}` : "";
  const named = binding.name
    ? `a Poracode crew named ${JSON.stringify(collapseWhitespace(binding.name))} (${policyName(binding)}).`
    : `a Poracode crew (${policyName(binding)}).`;
  const policy =
    binding.policy === "crew-only"
      ? " Crew only unless the user explicitly requests other agents/models (then omit role, user_requested=true)."
      : " Crew first: delegate without a role only if no role fits or is unavailable.";
  const canEdit = crewCanEdit(binding);
  const judgment = canEdit
    ? "- Delegate work spanning 3+ files, independent parallel slices (spawn_agent tasks=[...]), or broad search/tests to save lead tokens; stay in-loop for small 1–2 file fixes."
    : "- Delegate searches, investigation, review and verification; handle small lookups and all edits yourself.";
  const review = compactReviewLine(binding.roles);
  const parallel = compactParallelLine(binding.roles);
  const core = [
    `[crew] The user gave this thread ${named} Delegate fitting work with Crossagents spawn_agent and role=<id>.${hint}${policy}`,
    judgment,
    "- Delegate through Crossagents spawn_agent (role=<id>) rather than built-in subagent tools.",
    ...compactTierLines(binding.roles),
    ...(review ? [review] : []),
    ...(parallel ? [parallel] : []),
    "- Idle sessions may continue (check continued_from); fresh_session=true if unrelated, steer_agent if active. Ask for changed files + exact checks.",
    "Crossagents list_agents returns the current roles.",
  ].join("\n");
  const roles = binding.roles.map(compactRoleLine);
  const full = `${core}\nRoles:\n${roles.join("\n")}`;
  if (full.length <= maxChars) return full;

  const shortIntro = `[crew] ${policyName(binding)}: delegate through Crossagents spawn_agent; no built-in subagents.${hint}`;
  const shortCoreFor = (visible: readonly CrewRole[]) => {
    const visibleReview = compactReviewLine(visible);
    const visibleParallel = compactParallelLine(visible);
    return [
      shortIntro,
      judgment,
      ...compactTierLines(visible),
      ...(visibleReview ? [visibleReview] : []),
      ...(visibleParallel ? [visibleParallel] : []),
      "Crossagents list_agents returns the current roles.",
      "- Ask for changed files/lines and exact check results.",
    ].join("\n");
  };
  const shortWithRoles = `${shortCoreFor(binding.roles)}\nRoles:\n${roles.join("\n")}`;
  if (shortWithRoles.length <= maxChars) return shortWithRoles;
  for (let count = roles.length - 1; count > 0; count--) {
    const visible = binding.roles.slice(0, count);
    const partial = `${shortCoreFor(visible)}\nRoles:\n${roles
      .slice(0, count)
      .join("\n")}\n- +${roles.length - count} more; call list_agents.`;
    if (partial.length <= maxChars) return partial;
  }
  const minimal = `${shortIntro}\nRoles: call list_agents.`;
  return minimal.length <= maxChars ? minimal : "";
}

export function crewChangedBriefText(binding: ThreadCrewBinding): string {
  const currentName = binding.name
    ? `${JSON.stringify(collapseWhitespace(binding.name))} (${policyName(binding)})`
    : `an unsaved crew (${policyName(binding)})`;
  return `[crew] The user changed this thread's crew. It is now ${currentName}. This supersedes earlier crew instructions.${policySentence(binding)}\n${roleSection(binding)}\n${crewPlaybookText(binding)}`;
}

export function crewToolDescriptionNote(binding: ThreadCrewBinding): string {
  const ids = binding.roles.map((role) => role.id).join(", ");
  return binding.policy === "crew-only"
    ? `This thread has a crew: pass role=<id> (${ids}). ${CREW_ONLY_POLICY_TEXT}`
    : `This thread has a crew (Crew first): pass role=<id> (${ids}) when a role fits; you may also spawn without a role.`;
}
