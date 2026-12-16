import { describe, expect, it } from "vitest";
import type { AgentSlashCommand, PromptSegment, SkillScanResult } from "@/shared/contracts";
import { inlinePromptSegmentText, skillSegmentFromSlashCommand } from "@/shared/promptContent";
import { buildSkillSlashCommands } from "@/renderer/components/skills/useSkills";
import { resolveAvailableSlashCommands } from "@/renderer/components/thread/threadSlashCommands";
import { buildSdkUserMessage } from "@/supervisor/agents/claude/sdkPrompt";
import {
  claudeSkillInvocationFor,
  claudeSkillText,
  leadingSkill,
} from "@/supervisor/agents/claude/skillPrompt";

function formatClaudePromptSegments(segments: readonly PromptSegment[]): string {
  const lead = leadingSkill(segments);
  return segments
    .map((segment) =>
      segment.kind === "skill" ? claudeSkillText(segment, lead) : inlinePromptSegmentText(segment),
    )
    .join("")
    .trim();
}

// Scan -> composer -> Claude prompt for skills that only one side may start.
describe("Claude skill invocation from scanned skills", () => {
  function scannedFixtureSkills(): SkillScanResult {
    const modelonlyInvocation = claudeSkillInvocationFor({ "user-invocable": "false" });
    return {
      skills: [
        {
          id: "useronly",
          name: "useronly",
          description: "useronly skill",
          folderName: "useronly",
          absolutePath: "/fixture/.claude/skills/useronly",
          skillFilePath: "/fixture/.claude/skills/useronly/SKILL.md",
          rootPath: "/fixture/.claude/skills",
          providerId: "claude",
          providerLabel: "Claude",
          scope: "global",
          scopeLabel: "Personal",
          origin: "external",
          enabled: true,
          mutable: true,
          valid: true,
          linked: false,
        },
        {
          id: "modelonly",
          name: "modelonly",
          description: "modelonly skill",
          folderName: "modelonly",
          absolutePath: "/fixture/.claude/skills/modelonly",
          skillFilePath: "/fixture/.claude/skills/modelonly/SKILL.md",
          rootPath: "/fixture/.claude/skills",
          providerId: "claude",
          providerLabel: "Claude",
          scope: "global",
          scopeLabel: "Personal",
          origin: "external",
          enabled: true,
          mutable: true,
          valid: true,
          linked: false,
          ...(modelonlyInvocation ? { invocation: modelonlyInvocation } : {}),
        },
      ],
      effectiveSkillIds: ["useronly", "modelonly"],
      invocation: "slash",
      issues: [],
      canLinkToGlobal: false,
    };
  }

  function composerCommands(): Map<string, AgentSlashCommand> {
    const scan = scannedFixtureSkills();
    // A capability cache written before this rule existed still offers the
    // model-only skill as `/modelonly`. The scanned entry must replace it.
    const staleCached: AgentSlashCommand[] = [
      {
        id: "modelonly",
        label: "modelonly",
        section: "skills",
        skillName: "modelonly",
        skillInvocation: "/modelonly",
        skillProvider: "Claude",
        skillScope: "global",
      },
    ];
    const commands = resolveAvailableSlashCommands(undefined, staleCached, {
      skillCommands: buildSkillSlashCommands(scan),
    });
    return new Map(
      commands.filter((command) => command.section === "skills").map((c) => [c.id, c]),
    );
  }

  function promptFor(command: AgentSlashCommand | undefined): PromptSegment[] {
    const skill = skillSegmentFromSlashCommand(command);
    if (!skill) throw new Error(`no skill segment for ${command?.id}`);
    return [skill, { kind: "text", content: " hi" }];
  }

  async function sdkText(segments: PromptSegment[]): Promise<string> {
    const message = await buildSdkUserMessage("", segments);
    const content = message.message.content as Array<{ type: string; text?: string }>;
    return content.map((block) => block.text ?? "").join("");
  }

  it("sends a user-only skill as its slash command", async () => {
    const segments = promptFor(composerCommands().get("useronly"));

    expect(await sdkText(segments)).toBe("/useronly hi");
    expect(formatClaudePromptSegments(segments)).toBe("/useronly hi");
  });

  it("asks the model to use a model-only skill", async () => {
    const segments = promptFor(composerCommands().get("modelonly"));

    expect(await sdkText(segments)).toBe("Use the modelonly skill. hi");
    expect(formatClaudePromptSegments(segments)).toBe("Use the modelonly skill. hi");
  });
});
