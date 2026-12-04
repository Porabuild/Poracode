// @vitest-environment node

import { describe, expect, it } from "vitest";
import { formatFileCitationMarkdown } from "./fileCitationMarkdown";
import { parsePathRefUrl } from "../../thread/ChatPane/parts/items/markdownPathRefs";
import { resolveThreadTranscriptMarkdownFormatter } from "../../thread/threadTranscriptMarkdown";

describe("Codex file citation markdown", () => {
  it("registers through the provider manifest for existing and new transcripts", () => {
    expect(resolveThreadTranscriptMarkdownFormatter("codex")).toBe(formatFileCitationMarkdown);
  });

  const filePathCases = [
    {
      label: "posix pdf",
      path: "/tmp/report.pdf",
      expected: "Created [report.pdf](https://poracode.local/path/v2/%2Ftmp%2Freport.pdf).",
      href: "https://poracode.local/path/v2/%2Ftmp%2Freport.pdf",
    },
    {
      label: "OneDrive pptx",
      path: "D:/OneDrive - Institute/Robotics (Review)/figures/source/workflow_3.pptx",
      expected:
        "Created [workflow\\_3.pptx](https://poracode.local/path/v2/D%3A%2FOneDrive%20-%20Institute%2FRobotics%20%28Review%29%2Ffigures%2Fsource%2Fworkflow_3.pptx).",
      href: "https://poracode.local/path/v2/D%3A%2FOneDrive%20-%20Institute%2FRobotics%20%28Review%29%2Ffigures%2Fsource%2Fworkflow_3.pptx",
    },
    {
      label: "windows docx",
      path: String.raw`C:\Users\me\My Documents\draft.docx`,
      expected:
        "Created [draft.docx](https://poracode.local/path/v2/C%3A%5CUsers%5Cme%5CMy%20Documents%5Cdraft.docx).",
      href: "https://poracode.local/path/v2/C%3A%5CUsers%5Cme%5CMy%20Documents%5Cdraft.docx",
    },
    {
      label: "UNC xlsx",
      path: String.raw`\\server\share\report.xlsx`,
      expected:
        "Created [report.xlsx](https://poracode.local/path/v2/%5C%5Cserver%5Cshare%5Creport.xlsx).",
      href: "https://poracode.local/path/v2/%5C%5Cserver%5Cshare%5Creport.xlsx",
    },
    {
      label: "posix unicode pdf",
      path: "/tmp/日本語 [draft](50%)_v2).pdf",
      expected:
        "Created [日本語 \\[draft\\](50%)\\_v2).pdf](https://poracode.local/path/v2/%2Ftmp%2F%E6%97%A5%E6%9C%AC%E8%AA%9E%20%5Bdraft%5D%2850%25%29_v2%29.pdf).",
      href: "https://poracode.local/path/v2/%2Ftmp%2F%E6%97%A5%E6%9C%AC%E8%AA%9E%20%5Bdraft%5D%2850%25%29_v2%29.pdf",
    },
    {
      label: "posix braces pdf",
      path: "/tmp/file{with}braces.pdf",
      expected:
        "Created [file{with}braces.pdf](https://poracode.local/path/v2/%2Ftmp%2Ffile%7Bwith%7Dbraces.pdf).",
      href: "https://poracode.local/path/v2/%2Ftmp%2Ffile%7Bwith%7Dbraces.pdf",
    },
    {
      label: "posix no extension",
      path: "/tmp/no-extension",
      expected: "Created [no-extension](https://poracode.local/path/v2/%2Ftmp%2Fno-extension).",
      href: "https://poracode.local/path/v2/%2Ftmp%2Fno-extension",
    },
  ];

  describe("formatFileCitationMarkdown", () => {
    const citation = ':codex-file-citation{path="/tmp/report.pdf" purpose="output"}';
    const citationMarkdown = "[report.pdf](https://poracode.local/path/v2/%2Ftmp%2Freport.pdf)";

    it.each(filePathCases)(
      "retains the entire explicit file path: $label",
      ({ path, expected }) => {
        expect(
          formatFileCitationMarkdown(
            `Created :codex-file-citation{path="${path}" purpose="output"}.`,
          ),
        ).toBe(expected);
      },
    );

    it("accepts reordered attributes and source locators without treating them as code lines", () => {
      const text =
        ':codex-file-citation{purpose="source" artifact_kind="workbook" sheet="Revenue Model" range="C27" path="/tmp/book.xlsx"}';
      expect(formatFileCitationMarkdown(text)).toBe(
        "[book.xlsx](https://poracode.local/path/v2/%2Ftmp%2Fbook.xlsx)",
      );
    });

    it("supports quoted attribute values and preserves literal Windows backslashes", () => {
      const text = String.raw`:codex-file-citation{path='C:\notes\today\report.pdf' purpose='output'}`;
      expect(formatFileCitationMarkdown(text)).toBe(
        "[report.pdf](https://poracode.local/path/v2/C%3A%5Cnotes%5Ctoday%5Creport.pdf)",
      );
    });

    it("formats deeply nested containers without exhausting the renderer call stack", () => {
      const prefix = "> ".repeat(5_000);
      expect(formatFileCitationMarkdown(`${prefix}${citation}`)).toBe(
        `${prefix}${citationMarkdown}`,
      );
    });

    it.each(["\n", "\r\n"])("keeps multiline attribute offsets intact with %j", (newline) => {
      const multiline = citation.replace(' purpose="output"', `${newline}  purpose="output"`);
      expect(formatFileCitationMarkdown(`- Created ${multiline}`)).toBe(
        `- Created ${citationMarkdown}`,
      );
    });

    it.each([
      `\`${citation}\``,
      `\`\`${citation}\`\``,
      `\`\`\`text\n${citation}\n\`\`\``,
      `~~~text\n${citation}\n~~~`,
      `\`\`\`\`markdown\n\`\`\`\n${citation}\n\`\`\`\``,
      `> \`\`\`text\n> ${citation}\n> \`\`\``,
      `    ${citation}`,
      `\\${citation}`,
      `\`\`\`text\n${citation}`,
    ])("does not rewrite a literal example: %s", (text) => {
      expect(formatFileCitationMarkdown(text)).toBe(text);
    });

    it("resumes after literal code and converts multiple citations without changing surrounding prose", () => {
      const text = `\`${citation}\`\n\nCreated ${citation}, with matching ${citation}.`;
      expect(formatFileCitationMarkdown(text)).toBe(
        `\`${citation}\`\n\nCreated ${citationMarkdown}, with matching ${citationMarkdown}.`,
      );
    });

    it("leaves an already formatted transcript unchanged", () => {
      const formatted = `\`${citation}\`\n\nCreated ${citationMarkdown}, with matching ${citationMarkdown}.`;
      expect(formatFileCitationMarkdown(formatted)).toBe(formatted);
    });

    it("does not let a list-contained fence suppress a later citation", () => {
      const text = `- \`\`\`text\n  ${citation}\n  \`\`\`\n\nCreated ${citation}.`;
      expect(formatFileCitationMarkdown(text)).toBe(
        `- \`\`\`text\n  ${citation}\n  \`\`\`\n\nCreated ${citationMarkdown}.`,
      );
    });

    it("treats an unmatched prose backtick as text and keeps scanning", () => {
      const text = `A prose marker: \`\n\nCreated ${citation}.`;
      expect(formatFileCitationMarkdown(text)).toBe(
        `A prose marker: \`\n\nCreated ${citationMarkdown}.`,
      );
    });

    it("keeps blockquote-indented code literal while formatting a later quote paragraph", () => {
      const text = `>     ${citation}\n>\n> Created ${citation}`;
      expect(formatFileCitationMarkdown(text)).toBe(
        `>     ${citation}\n>\n> Created ${citationMarkdown}`,
      );
    });

    it("handles nested list and blockquote fences using Markdown container boundaries", () => {
      const text = `1. > \`\`\`markdown\n   > ${citation}\n   > \`\`\`\n\n1. > Created ${citation}`;
      expect(formatFileCitationMarkdown(text)).toBe(
        `1. > \`\`\`markdown\n   > ${citation}\n   > \`\`\`\n\n1. > Created ${citationMarkdown}`,
      );
    });

    it("does not parse quoted attribute punctuation as surrounding Markdown", () => {
      const path = "/tmp/報告 [最終] (50%).pdf";
      const backtick = "`";
      const text = `Created :codex-file-citation{path="${path}" purpose="output" note="* [literal] (${backtick}quoted${backtick})"}.`;
      expect(formatFileCitationMarkdown(text)).toBe(
        "Created [報告 \\[最終\\] (50%).pdf](https://poracode.local/path/v2/%2Ftmp%2F%E5%A0%B1%E5%91%8A%20%5B%E6%9C%80%E7%B5%82%5D%20%2850%25%29.pdf).",
      );
    });

    it("keeps an escaped directive literal without suppressing a later real one", () => {
      const text = `\\${citation}\n\nCreated ${citation}`;
      expect(formatFileCitationMarkdown(text)).toBe(`\\${citation}\n\nCreated ${citationMarkdown}`);
    });

    it("keeps an incomplete directive literal while formatting a later complete one", () => {
      const incomplete = ':codex-file-citation{path="/tmp/report.pdf" purpose="output"';
      const text = `${incomplete}\n\nCreated ${citation}`;
      expect(formatFileCitationMarkdown(text)).toBe(`${incomplete}\n\nCreated ${citationMarkdown}`);
    });

    it.each([
      ':codex-file-citation{purpose="output"}',
      ':codex-file-citation{path=""}',
      ':codex-file-citation{path="/a.pdf" path="/b.pdf"}',
      ':codex-file-citation{path="/a.pdf" broken}',
      ':codex-file-citation{path="javascript:alert(1)"}',
      ':codex-file-citation{path="https://example.test/report.pdf"}',
      ':codex-file-citation{path="/tmp/\u0000.pdf"}',
    ])("leaves malformed or non-file input visible: %s", (text) => {
      expect(formatFileCitationMarkdown(text)).toBe(text);
    });

    it("handles every streamed prefix without corrupting or losing incomplete text", () => {
      for (let length = 0; length < citation.length; length++) {
        const text = `Created ${citation.slice(0, length)}`;
        expect(formatFileCitationMarkdown(text)).toBe(text);
      }
      expect(formatFileCitationMarkdown(`Created ${citation}`)).toBe(`Created ${citationMarkdown}`);
    });
  });

  describe("parsePathRefUrl", () => {
    it.each(filePathCases)("decodes the file path href for $label", ({ path, href }) => {
      expect(parsePathRefUrl(href)).toEqual({ kind: "file", path });
    });

    it("decodes the reordered workbook citation href", () => {
      expect(parsePathRefUrl("https://poracode.local/path/v2/%2Ftmp%2Fbook.xlsx")).toEqual({
        kind: "file",
        path: "/tmp/book.xlsx",
      });
    });

    it("decodes the single-quoted Windows path href", () => {
      expect(
        parsePathRefUrl("https://poracode.local/path/v2/C%3A%5Cnotes%5Ctoday%5Creport.pdf"),
      ).toEqual({ kind: "file", path: String.raw`C:\notes\today\report.pdf` });
    });

    it("decodes the punctuation-heavy path href", () => {
      expect(
        parsePathRefUrl(
          "https://poracode.local/path/v2/%2Ftmp%2F%E5%A0%B1%E5%91%8A%20%5B%E6%9C%80%E7%B5%82%5D%20%2850%25%29.pdf",
        ),
      ).toEqual({ kind: "file", path: "/tmp/報告 [最終] (50%).pdf" });
    });
  });
});
