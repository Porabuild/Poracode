import { describe, expect, it } from "vitest";
import { summarizeShellCommand } from "./shellCommand";

describe("summarizeShellCommand", () => {
  it("pulls PowerShell -Command single-quoted script", () => {
    const full = String.raw`cd C:\Users\work\proj && "C:\\Program Files\\pwsh\\pwsh.exe" -Command 'Get-Content src/renderer/state/slices/runtimeEventSlice.ts'`;
    expect(summarizeShellCommand(full)).toBe(
      "Get-Content src/renderer/state/slices/runtimeEventSlice.ts",
    );
  });

  it("pulls POSIX shell -lc double-quoted script", () => {
    const full = `/bin/zsh -lc "sed -n '1,260p' src/supervisor/runtime.ts"`;
    expect(summarizeShellCommand(full)).toBe("sed -n '1,260p' src/supervisor/runtime.ts");
  });

  it("unescapes doubled single-quotes inside PS -Command", () => {
    const full = `cd /tmp && pwsh -Command 'Write-Output ''hi'''`;
    expect(summarizeShellCommand(full)).toBe(`Write-Output 'hi'`);
  });

  it("falls back to last && segment when no -Command match", () => {
    expect(summarizeShellCommand("cd /a && cd /b && pnpm exec oxfmt src/foo.ts")).toBe(
      "pnpm exec oxfmt src/foo.ts",
    );
  });

  it("returns trimmed full string when already short", () => {
    expect(summarizeShellCommand("  ls -la  ")).toBe("ls -la");
  });

  it("distinguishes commands after the same long environment setup before clipping", () => {
    const setup =
      'export PATH="$HOME/.blood/bin:$HOME/.blood/toolchains/v0.0.23:$HOME/.local/bin:$PATH" BLOOD_JOBS=3 BLOOD_BUILD_MODE=release';
    for (const command of ["blood build gallery", "node scripts/screenshots.mjs"]) {
      expect(summarizeShellCommand(`cd /tmp && /bin/bash -lc '${setup}\n${command}'`)).toBe(
        command,
      );
    }
  });

  it.each([
    ['export PATH="/a b;/c:$PATH"; export JOBS=3 && MODE=test make check', "make check"],
    [`/bin/sh -c 'export A=1&&echo "a && b"'`, 'echo "a && b"'],
    [String.raw`/bin/sh -c "export PATH=\"/a b:$PATH\"; make check"`, "make check"],
    ["python3 -c 'x=1; print(x)'", "x=1; print(x)"],
    [`/bin/bash -lc 'export MODE=test; echo '"'"'gallery preview'"'"''`, "echo 'gallery preview'"],
    ["export A=1\r\nB=2 git status", "git status"],
    ["export PATH=/bin; export JOBS=3", "export PATH=/bin; export JOBS=3"],
    ["export PATH=/bin", "export PATH=/bin"],
    ['echo "export PATH=/bin; npm test"', 'echo "export PATH=/bin; npm test"'],
  ])("only skips setup followed by a command in %s", (source, expected) => {
    expect(summarizeShellCommand(source)).toBe(expected);
  });
});
