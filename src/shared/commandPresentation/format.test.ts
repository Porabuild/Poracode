import { describe, expect, it } from "vitest";
import { formatCommandIntent } from "./format";
import type { CommandIntent, CommandTitleLabel, CommandTitleLabels } from "./model";

// Explicit English labels, defined once. Strings match the en msgids used by
// the renderer's commandSummary labels (Run/View/Search/List/Check/Git/
// Format files/Package manager/Install packages/List packages/Package config
// and 'Search: "{query}" in {scope}').
const ENGLISH_LABEL_TEXT: Record<CommandTitleLabel | "view", string> = {
  run: "Run",
  view: "View",
  search: "Search",
  list: "List",
  check: "Check",
  git: "Git",
  "format-files": "Format files",
  "package-manager": "Package manager",
  "install-packages": "Install packages",
  "list-packages": "List packages",
  "package-config": "Package config",
};
const englishLabels: CommandTitleLabels = {
  label: (key) => ENGLISH_LABEL_TEXT[key],
  searchIn: (query, scope) => `Search: "${query}" in ${scope}`,
};

describe("formatCommandIntent", () => {
  it("describes PowerShell Get-Content -Path ranges", () => {
    const intent: CommandIntent = {
      kind: "view",
      title: {
        kind: "view",
        text: "src/renderer/components/thread/ChatPane/parts/items/ToolCallGroup.tsx",
        lines: "551-660",
      },
      path: {
        path: "src/renderer/components/thread/ChatPane/parts/items/ToolCallGroup.tsx",
        filePath: true,
      },
    };
    expect(formatCommandIntent(intent, englishLabels)).toEqual({
      title: "View 551:660: src/renderer/components/thread/ChatPane/parts/items/ToolCallGroup.tsx",
      kind: "view",
      parts: {
        prefix: "View 551:660: ",
        path: "src/renderer/components/thread/ChatPane/parts/items/ToolCallGroup.tsx",
        filePath: true,
      },
    });
  });

  it("describes PowerShell Get-Content array slices as viewed lines", () => {
    const intent: CommandIntent = {
      kind: "view",
      title: {
        kind: "view",
        text: "src/renderer/commands/registry.ts",
        lines: "431-491",
      },
      path: {
        path: "src/renderer/commands/registry.ts",
        filePath: true,
      },
    };
    expect(formatCommandIntent(intent, englishLabels)).toEqual({
      title: "View 431:491: src/renderer/commands/registry.ts",
      kind: "view",
      parts: {
        prefix: "View 431:491: ",
        path: "src/renderer/commands/registry.ts",
        filePath: true,
      },
    });
  });

  it("describes PowerShell Get-Content variable paths with range loops as viewed lines", () => {
    const intent: CommandIntent = {
      kind: "view",
      title: {
        kind: "view",
        text: "src/supervisor/agents/base/index.ts",
        lines: "250-315,380-430,610-650",
      },
      path: {
        path: "src/supervisor/agents/base/index.ts",
        filePath: true,
      },
    };
    expect(formatCommandIntent(intent, englishLabels)).toEqual({
      title: "View 250:315,380:430,610:650: src/supervisor/agents/base/index.ts",
      kind: "view",
      parts: {
        prefix: "View 250:315,380:430,610:650: ",
        path: "src/supervisor/agents/base/index.ts",
        filePath: true,
      },
    });
  });

  it("describes ripgrep all-line windows as viewed lines", () => {
    const intent: CommandIntent = {
      kind: "view",
      title: {
        kind: "view",
        text: "src/renderer/components/thread/ChatPane/parts/items/commandSummary.ts",
        lines: "2-181",
      },
      path: {
        path: "src/renderer/components/thread/ChatPane/parts/items/commandSummary.ts",
        filePath: true,
      },
    };
    expect(formatCommandIntent(intent, englishLabels)).toEqual({
      title: "View 2:181: src/renderer/components/thread/ChatPane/parts/items/commandSummary.ts",
      kind: "view",
      parts: {
        prefix: "View 2:181: ",
        path: "src/renderer/components/thread/ChatPane/parts/items/commandSummary.ts",
        filePath: true,
      },
    });
  });

  it("describes numbered file output piped through sed as viewed lines", () => {
    const intent: CommandIntent = {
      kind: "view",
      title: {
        kind: "view",
        text: "src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts",
        lines: "1-260",
      },
      path: {
        path: "src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts",
      },
    };
    expect(formatCommandIntent(intent, englishLabels)).toEqual({
      title: "View 1:260: src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts",
      kind: "view",
      parts: {
        prefix: "View 1:260: ",
        path: "src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts",
      },
    });
  });
});
