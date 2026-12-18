import { describe, expect, it } from "vitest";
import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { skillSegmentFromSlashCommand } from "@/shared/promptContent";
import {
  CLAUDE_NATIVE_SKILL_PROVIDER,
  claudeSkillInvocation,
  mapClaudeSlashCommands,
} from "./slashCommands";

describe("mapClaudeSlashCommands", () => {
  const commands = [
    { name: "compact", description: "Compact the conversation", argumentHint: "" },
    { name: "code-review", description: "Review the current diff", argumentHint: "<target>" },
    { name: "clear", description: "   ", argumentHint: "" },
  ] as unknown as SlashCommand[];

  it("maps every command as a plain slash command when no skills are reported", () => {
    expect(mapClaudeSlashCommands(commands)).toEqual([
      {
        id: "compact",
        label: "compact — Compact the conversation",
        description: "Compact the conversation",
      },
      {
        id: "code-review",
        label: "code-review — Review the current diff",
        description: "Review the current diff",
        argumentHint: "<target>",
      },
      {
        id: "clear",
        label: "clear",
      },
    ]);
  });

  it("splits commands that are also skills into slash-invoked skill entries", () => {
    const mapped = mapClaudeSlashCommands(commands, new Set(["code-review"]));

    expect(mapped[0]).not.toHaveProperty("section");
    expect(mapped[1]).toEqual({
      id: "code-review",
      label: "code-review — Review the current diff",
      description: "Review the current diff",
      argumentHint: "<target>",
      section: "skills",
      skillName: "code-review",
      skillInvocation: claudeSkillInvocation("code-review"),
      skillProvider: CLAUDE_NATIVE_SKILL_PROVIDER,
      skillScope: "global",
    });
    // Provider-native skills have no SKILL.md on disk.
    expect(mapped[1]).not.toHaveProperty("skillPath");
  });

  it("binds a provider-native skill command to a skill segment without a path", () => {
    const [, skillCommand] = mapClaudeSlashCommands(commands, new Set(["code-review"]));

    expect(skillSegmentFromSlashCommand(skillCommand!)).toEqual({
      kind: "skill",
      name: "code-review",
      invocation: "/code-review",
      provider: "Claude",
      scope: "global",
    });
  });
});
