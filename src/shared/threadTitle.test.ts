import { describe, expect, it } from "vitest";
import { attachmentPromptSegments } from "./canvasAreaPrompt";
import type { ThreadTitleCommand } from "./contracts";
import {
  isSlashCommandPrompt,
  makeThreadTitle,
  resolveThreadTitlePrompt,
  titlePromptFromSegments,
} from "./threadTitle";

const COMMANDS: readonly ThreadTitleCommand[] = [
  { command: "task", argumentSubcommands: ["amend"], controlArguments: ["stop", "Status"] },
];

describe("resolveThreadTitlePrompt", () => {
  it.each([
    ["a declared command's argument", "/task Ship the fix", "Ship the fix"],
    ["a spaced uppercase command", "  /TASK   Ship\n the fix ", "Ship\n the fix"],
    ["the argument after a content subcommand", "/task amend Ship it", "Ship it"],
    ["a control word after a content subcommand", "/task amend stop", "stop"],
    ["a word that starts with a subcommand", "/task amendments first", "amendments first"],
    ["a full argument that starts with a control word", "/task stop the leak", "stop the leak"],
  ])("uses %s as the title prompt", (_name, prompt, expected) => {
    expect(resolveThreadTitlePrompt(prompt, COMMANDS)).toBe(expected);
  });

  it.each([
    ["a bare command", "/task"],
    ["a bare command with trailing spaces", "/task   "],
    ["a bare control verb", "/task stop"],
    ["an uppercase control verb", "/task STATUS"],
    ["a content subcommand without an argument", "/task amend"],
    ["a command whose name starts with a declared command", "/tasks Ship it"],
    ["an undeclared command", "/other Ship it"],
    ["a command after ordinary words", "Ship it /task x"],
    ["plain text", "plain prompt"],
  ])("keeps the original prompt for %s", (_name, prompt) => {
    expect(resolveThreadTitlePrompt(prompt, COMMANDS)).toBe(prompt);
  });

  it("keeps a command prompt when command metadata is absent", () => {
    expect(resolveThreadTitlePrompt("/task Ship it", undefined)).toBe("/task Ship it");
  });

  it("keeps a command prompt when the command list is empty", () => {
    expect(resolveThreadTitlePrompt("/task Ship it", [])).toBe("/task Ship it");
  });
});

describe("isSlashCommandPrompt", () => {
  it.each([
    ["a leading command with indentation", "  /task x", true],
    ["a slash without a command name", "/", false],
    ["a space after the slash", "/ task", false],
    ["a slash command after another word", "path /task", false],
  ])("classifies %s", (_name, prompt, expected) => {
    expect(isSlashCommandPrompt(prompt)).toBe(expected);
  });
});

describe("titlePromptFromSegments", () => {
  const area = (prompt: string) => ({
    segment: { kind: "attachment", path: "/tmp/area.png" } as const,
    isImage: true,
    prompt,
    sourceUrl: "https://example.com/private?token=1",
  });

  it("names a thread by the canvas prompts, not their generated headers", () => {
    const segments = attachmentPromptSegments(
      [area("Widen this button"), area("Add a price")],
      [{ kind: "text", content: "Update the page" }],
    );
    expect(makeThreadTitle(titlePromptFromSegments("raw", segments))).toBe(
      "Update the page Widen this button Add a price",
    );
  });

  it("names a thread that has only a canvas prompt", () => {
    const segments = attachmentPromptSegments([area("Widen this button")], []);
    expect(titlePromptFromSegments("raw", segments)).toBe("Widen this button");
  });
});
