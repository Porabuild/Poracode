import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PromptSegment } from "@/shared/contracts";
import { buildSdkUserMessage } from "./sdkPrompt";

function textOf(message: Awaited<ReturnType<typeof buildSdkUserMessage>>): string {
  const content = message.message.content;
  if (typeof content === "string") return content;
  return content
    .flatMap((block) => (block.type === "text" ? [(block as { text: string }).text] : []))
    .join("");
}

describe("buildSdkUserMessage", () => {
  it("serializes a skill segment as its invocation text, never as an @path", async () => {
    const segments: PromptSegment[] = [
      {
        kind: "skill",
        name: "code-review",
        path: "/repo/.claude/skills/code-review/SKILL.md",
        invocation: "/code-review",
        provider: "Claude",
        scope: "project",
      },
      { kind: "text", content: " on the current diff" },
    ];

    const text = textOf(await buildSdkUserMessage("", segments));

    expect(text).toBe("/code-review on the current diff");
    expect(text).not.toContain("@/repo");
    expect(text).not.toContain("SKILL.md");
  });

  it("serializes a provider-native skill segment that carries no path", async () => {
    const segments: PromptSegment[] = [
      {
        kind: "skill",
        name: "code-review",
        invocation: "/code-review",
        provider: "Claude",
        scope: "global",
      },
    ];

    expect(textOf(await buildSdkUserMessage("", segments))).toBe("/code-review");
  });

  describe("with a leading skill", () => {
    const skill: PromptSegment = {
      kind: "skill",
      name: "simplify",
      invocation: "/simplify",
      provider: "Claude",
      scope: "global",
    };

    function blocksOf(message: Awaited<ReturnType<typeof buildSdkUserMessage>>) {
      return message.message.content as Array<{ type: string; text?: string }>;
    }

    it("puts the slash command in the last block, after attachments", async () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-sdk-prompt-"));
      const image = join(dir, "shot.png");
      writeFileSync(image, "png");
      try {
        const message = await buildSdkUserMessage("", [
          skill,
          { kind: "text", content: " this " },
          { kind: "attachment", path: image, mimeType: "image/png" },
          { kind: "text", content: "please" },
        ]);

        const blocks = blocksOf(message);
        expect(blocks.map((block) => block.type)).toEqual(["image", "text"]);
        expect(blocks.at(-1)?.text).toBe("/simplify this please");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("mentions leading file attachments after the slash command", async () => {
      const message = await buildSdkUserMessage("", [
        { kind: "attachment", path: "/repo/notes.md", mimeType: "text/markdown" },
        skill,
        { kind: "text", content: " test" },
      ]);

      expect(blocksOf(message)).toEqual([
        { type: "text", text: "/simplify test\n\n@/repo/notes.md" },
      ]);
    });

    it("drops blank text before the slash command", async () => {
      const message = await buildSdkUserMessage("", [
        { kind: "text", content: "\n  " },
        skill,
        { kind: "text", content: " test" },
      ]);

      expect(blocksOf(message)).toEqual([{ type: "text", text: "/simplify test" }]);
    });

    it("asks the model to use a skill whose body is inlined", async () => {
      // Inlined instructions mean the CLI cannot find the skill itself, so
      // `/simplify` would fail with "Unknown command".
      const message = await buildSdkUserMessage("", [skill], "Portable skill body");

      expect(blocksOf(message)).toEqual([
        { type: "text", text: "Use the simplify skill." },
        { type: "text", text: "Portable skill body" },
      ]);
    });

    it("asks the model to use a skill that is not at the start", async () => {
      const message = await buildSdkUserMessage("", [{ kind: "text", content: "please " }, skill]);

      expect(textOf(message)).toBe("please Use the simplify skill.");
    });

    it("leads with turn context and keeps the native slash command in the last block", async () => {
      const message = await buildSdkUserMessage(
        "",
        [skill, { kind: "text", content: " this page" }],
        undefined,
        "[client context] tab",
      );

      const blocks = blocksOf(message);
      expect(blocks).toEqual([
        { type: "text", text: "[client context] tab" },
        { type: "text", text: "/simplify this page" },
      ]);
    });

    it("keeps a native leading slash command when poracode_memory precedes it", async () => {
      const memory =
        "<poracode_memory>\n- [feedback/global] Prefer small diffs\n</poracode_memory>";
      const message = await buildSdkUserMessage("", [
        { kind: "text", content: `${memory}\n\n` },
        skill,
        { kind: "text", content: " this page" },
      ]);

      expect(blocksOf(message)).toEqual([
        { type: "text", text: memory },
        { type: "text", text: "/simplify this page" },
      ]);
    });

    it("lifts multiple host-context segments and combines with turnContext", async () => {
      const memory = "<poracode_memory>\n- [feedback/global] Rule\n</poracode_memory>";
      const app = "<poracode_context>tab</poracode_context>";
      const message = await buildSdkUserMessage(
        "",
        [
          { kind: "text", content: "   " },
          { kind: "text", content: `${memory}\n` },
          { kind: "text", content: `${app}\n\n` },
          skill,
          { kind: "text", content: " now" },
        ],
        undefined,
        "[client context]",
      );

      expect(blocksOf(message)).toEqual([
        { type: "text", text: `${memory}\n\n${app}\n\n[client context]` },
        { type: "text", text: "/simplify now" },
      ]);
    });

    it("does not lift mismatched tags, user prose between tags, or stall on repeated tags", async () => {
      const mismatched = await buildSdkUserMessage("", [
        { kind: "text", content: "<poracode_a>hi</poracode_b> " },
        skill,
      ]);
      expect(textOf(mismatched)).toBe("<poracode_a>hi</poracode_b> Use the simplify skill.");

      const withProse = await buildSdkUserMessage("", [
        {
          kind: "text",
          content:
            "<poracode_memory>a</poracode_memory> do not touch prod <poracode_memory>b</poracode_memory> ",
        },
        skill,
      ]);
      expect(textOf(withProse)).toContain("do not touch prod");
      expect(textOf(withProse)).toContain("Use the simplify skill.");

      const start = performance.now();
      const many = "<poracode_a>x</poracode_a>".repeat(50) + " trailing ";
      const stress = await buildSdkUserMessage("", [{ kind: "text", content: many }, skill]);
      expect(performance.now() - start).toBeLessThan(100);
      expect(textOf(stress)).toContain("Use the simplify skill.");

      const interleaved = await buildSdkUserMessage("", [
        {
          kind: "text",
          content: "<poracode_a>foo</poracode_b> prose <poracode_a>bar</poracode_a>",
        },
        skill,
      ]);
      expect(textOf(interleaved)).toContain("prose");
      expect(textOf(interleaved)).toContain("Use the simplify skill.");

      // Length-changing lowercase characters (Turkish `İ` -> `i\u0307`) preserve exact offsets.
      const unicodeValid = await buildSdkUserMessage("", [
        {
          kind: "text",
          content: "<poracode_memory>İİ</poracode_memory>\n<poracode_context>x</poracode_context>",
        },
        skill,
      ]);
      expect(blocksOf(unicodeValid)).toEqual([
        {
          type: "text",
          text: "<poracode_memory>İİ</poracode_memory>\n<poracode_context>x</poracode_context>",
        },
        { type: "text", text: "/simplify" },
      ]);

      const unicodeTrailing = await buildSdkUserMessage("", [
        { kind: "text", content: "<poracode_memory>İİİİİ</poracode_memory>hello" },
        skill,
      ]);
      expect(textOf(unicodeTrailing)).toBe(
        "<poracode_memory>İİİİİ</poracode_memory>helloUse the simplify skill.",
      );
    });
  });

  it("puts turn context ahead of a plain prompt and after-prompt inline instructions", async () => {
    const message = await buildSdkUserMessage("hello", undefined, "Skill body", "[client context]");

    expect(message.message.content).toEqual([
      { type: "text", text: "[client context]" },
      { type: "text", text: "hello\n\nSkill body" },
    ]);
  });

  it("still emits file mentions as @path", async () => {
    const segments: PromptSegment[] = [
      { kind: "text", content: "look at " },
      { kind: "file", path: "/repo/src/index.ts" },
    ];

    expect(textOf(await buildSdkUserMessage("", segments))).toBe("look at @/repo/src/index.ts");
  });
});
