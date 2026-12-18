import type { AgentCapability } from "@/shared/contracts";
import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";

/** Provider label carried by Claude's own (SDK-reported) skill entries. */
export const CLAUDE_NATIVE_SKILL_PROVIDER = "Claude";

/**
 * The CLI starts a skill when the prompt begins with `/name`. It expands the
 * SKILL.md into the conversation and runs a normal, streamed model turn. The
 * model's `Skill` tool refuses skills marked `disable-model-invocation`, so a
 * prompt that asks the model to use the skill cannot start those. The literal
 * slash form works for every skill the user can invoke.
 */
export function claudeSkillInvocation(name: string): string {
  return `/${name}`;
}

/**
 * `skillNames` are the entries the SDK reports under `skills` on the session's
 * `system` init message. Skills appear in *both* that list and the
 * slash-command list, so a command whose name is a known skill becomes a skill
 * entry. The composer then shows it as a skill chip.
 */
export function mapClaudeSlashCommands(
  commands: readonly SlashCommand[],
  skillNames?: ReadonlySet<string> | Set<string>,
): NonNullable<AgentCapability["slashCommands"]> {
  return commands.map((c) => {
    const base = {
      id: c.name,
      label: c.description?.trim() ? `${c.name} — ${c.description}` : c.name,
      ...(c.description?.trim() ? { description: c.description } : {}),
      ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
    };
    if (!skillNames?.has(c.name)) return base;
    return {
      ...base,
      section: "skills" as const,
      skillName: c.name,
      skillInvocation: claudeSkillInvocation(c.name),
      skillProvider: CLAUDE_NATIVE_SKILL_PROVIDER,
      // Provider-native skills carry no SKILL.md path; scope is only used for
      // display/precedence, and the SDK reports one flat catalog.
      skillScope: "global" as const,
    };
  });
}
