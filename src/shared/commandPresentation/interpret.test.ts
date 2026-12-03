import { describe, expect, it } from "vitest";
import { deriveCommandIntent } from "./interpret";
import { deriveCommandActionsIntent } from "./actions";
import { formatCommandIntent } from "./format";
import type { CommandIntent, CommandTitleLabels } from "./model";

describe("shared command meaning", () => {
  it("preserves the source file and line range of a wrapped read", () => {
    expect(deriveCommandIntent(`/bin/zsh -lc "sed -n '2,9p' src/東京.ts"`)).toEqual({
      kind: "view",
      title: { kind: "view", text: "src/東京.ts", lines: "2-9" },
      path: { path: "src/東京.ts" },
    });
  });

  it("retains Windows file identity separately from its basename", () => {
    expect(
      deriveCommandIntent("pwsh -Command 'Get-Content -LiteralPath C:\\work\\src\\App.tsx'"),
    ).toEqual({
      kind: "view",
      title: { kind: "view", text: "App.tsx" },
      path: { path: "C:\\work\\src\\App.tsx", filePath: true },
    });
  });

  it("keeps the first batched read's semicolon out of its path", () => {
    const intent = deriveCommandIntent("sed -n '1,5p' a.ts; sed -n '6,10p' a.ts");
    expect(intent).toStrictEqual({
      kind: "view",
      title: { kind: "view", text: "a.ts", lines: "1-5" },
      path: { path: "a.ts" },
    });
  });

  it("retains search arguments without embedding an English sentence", () => {
    expect(deriveCommandIntent(`rg -n -e 'view state' -e 'active' /work/project/src`)).toEqual({
      kind: "search",
      title: { kind: "search", query: "view state", scope: "src", additionalPatterns: 1 },
    });
  });

  it.each<[string, CommandIntent]>([
    [
      "npm run lint",
      { kind: "check", title: { kind: "label", label: "check", text: "npm run lint" } },
    ],
    [
      "pnpm exec oxfmt src/a.ts",
      { kind: "command", title: { kind: "label", label: "format-files" } },
    ],
    [
      "git status --short",
      { kind: "git", title: { kind: "label", label: "git", text: "git status --short" } },
    ],
    [
      "yarn add typescript",
      { kind: "install", title: { kind: "label", label: "install-packages", text: "yarn add" } },
    ],
    [
      "npm config get registry",
      {
        kind: "package",
        title: { kind: "label", label: "package-config", text: "npm config get" },
      },
    ],
    ["echo ready", { kind: "command", title: { kind: "label", label: "run", text: "echo ready" } }],
  ])("classifies %s with a stable label token", (command, expected) => {
    const result = deriveCommandIntent(command);
    expect(result).toStrictEqual(expected);
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual(expected);
  });

  it("retains canonical classified actions and rejects partial unknown lists", () => {
    const actions = [
      { kind: "read", path: "/work/a.ts" },
      { kind: "search", query: "state", path: "/work/src" },
    ];
    const before = structuredClone(actions);
    expect(deriveCommandActionsIntent(actions)).toEqual({
      kind: "search",
      title: { kind: "view", text: "a.ts" },
      additionalActions: 1,
    });
    expect(actions).toEqual(before);
    expect(deriveCommandActionsIntent([...actions, { kind: "future" }])).toBeNull();
  });

  it("does not invent a path for a multiple-file read action", () => {
    expect(
      deriveCommandActionsIntent([
        { kind: "read", path: "a.ts" },
        { kind: "read", path: "b.ts" },
      ]),
    ).toEqual({
      kind: "view",
      title: { kind: "view", text: "a.ts, b.ts" },
    });
  });

  it("localizes one meaning without parsing or changing it", () => {
    const meaning = deriveCommandIntent("sed -n '2,9p' src/app.ts");
    const before = structuredClone(meaning);
    const labels: CommandTitleLabels = {
      label: (key) => (key === "view" ? "Voir" : key === "search" ? "Chercher" : key),
      searchIn: (query, scope) => `Chercher «${query}» dans ${scope}`,
    };
    expect(formatCommandIntent(meaning, labels)).toEqual({
      title: "Voir 2:9: src/app.ts",
      kind: "view",
      parts: { prefix: "Voir 2:9: ", path: "src/app.ts" },
    });
    const search = deriveCommandIntent("rg state src");
    expect(search).toStrictEqual({
      kind: "search",
      title: { kind: "search", query: "state", scope: "src" },
    });
    expect(formatCommandIntent(search, labels)).toStrictEqual({
      title: "Chercher «state» dans src",
      kind: "search",
    });
    expect(meaning).toEqual(before);
  });
});

describe("deriveCommandIntent", () => {
  it("describes PowerShell Get-Content -Path ranges", () => {
    expect(
      deriveCommandIntent(
        "cd C:\\Users\\sdsle\\work\\poracode && \"C:\\\\Program Files\\\\WindowsApps\\\\Microsoft.PowerShell_7.6.1.0_x64__8wekyb3d8bbwe\\\\pwsh.exe\" -Command 'Get-Content -Path src/renderer/components/thread/ChatPane/parts/items/ToolCallGroup.tsx | Select-Object -Skip 550 -First 110'",
      ),
    ).toEqual({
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
    });
  });

  it("describes PowerShell Get-Content array slices as viewed lines", () => {
    expect(
      deriveCommandIntent(
        "pwsh -Command '$lines = Get-Content src/renderer/commands/registry.ts; $lines[430..490] -join \"`n\"'",
      ),
    ).toEqual({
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
    });
  });

  it("describes PowerShell Get-Content variable paths with range loops as viewed lines", () => {
    expect(
      deriveCommandIntent(
        "\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command '$p='\"'src/supervisor/agents/base/index.ts'; \"'$lines=Get-Content -LiteralPath $p; foreach($range in @(@(250,315),@(380,430),@(610,650))){ for($i=$range[0];$i -le $range[1];$i++){ if($i -le $lines.Length){ '\"'{0}: {1}' -f \"'$i,$lines[$i-1] }} }'",
      ),
    ).toEqual({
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
    });
  });

  it("describes ripgrep all-line windows as viewed lines", () => {
    expect(
      deriveCommandIntent(
        "\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command 'rg -n \"''^\" src/renderer/components/thread/ChatPane/parts/items/commandSummary.ts | Select-Object -Skip 1 -First 180'",
      ),
    ).toEqual({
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
    });
  });

  it("describes numbered file output piped through sed as viewed lines", () => {
    expect(
      deriveCommandIntent(
        "nl -ba src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts | sed -n '1,260p'",
      ),
    ).toEqual({
      kind: "view",
      title: {
        kind: "view",
        text: "src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts",
        lines: "1-260",
      },
      path: {
        path: "src/renderer/components/thread/ChatPane/parts/items/toolDisplay.ts",
      },
    });
  });
});
