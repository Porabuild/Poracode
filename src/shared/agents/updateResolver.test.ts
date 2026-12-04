import { describe, expect, it } from "vitest";
import {
  isVersionInWindow,
  pickLatestVersionInWindow,
  resolveSharedUpdateCommand,
} from "./updateResolver";

const claudeUpdate = {
  builtIn: { binary: "claude", args: ["update"] },
  npm: "@anthropic-ai/claude-code",
  brew: "claude",
  winget: "Anthropic.ClaudeCode",
};

const codexUpdate = {
  builtIn: { binary: "codex", args: ["update"] },
  npm: "@openai/codex",
};

const geminiUpdate = {
  npm: "@google/gemini-cli",
  brew: "gemini-cli",
};

const cursorUpdate = {
  builtIn: { binary: "cursor-agent", args: ["update"] },
  homebrewCask: "cursor-cli",
};

const kimiUpdate = {
  npm: "@moonshot-ai/kimi-code",
  installer: {
    posix: {
      binary: "sh",
      args: ["-c", "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"],
    },
    windows: {
      binary: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
      ],
    },
  },
};

describe("resolveSharedUpdateCommand", () => {
  it.each([
    "C:\\Users\\me\\AppData\\Roaming\\fnm\\node-versions\\v24\\installation\\test-agent.cmd",
    "C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default\\test-agent.cmd",
    "C:\\Users\\me\\AppData\\Local\\fnm_multishells\\123_456\\test-agent.cmd",
  ])("recognizes the npm installation behind a Windows fnm launcher: %s", (executablePath) => {
    expect(
      resolveSharedUpdateCommand({
        update: { npm: "test-agent" },
        executablePath,
        envKind: "windows",
        installedPackageManagerOnly: true,
      }),
    ).toEqual({
      binary: "npm",
      args: ["install", "-g", "test-agent@latest"],
      strategy: "npm-global",
    });
  });

  it("shares Windows package-manager preferences between execution and previews", () => {
    const update = {
      builtIn: { binary: "test-agent", args: ["update"] },
      npm: "test-agent",
      preferPackageManagerOnWindows: ["pnpm-global" as const],
      windowsNpmInstallArgs: ["--allow-scripts=test-agent"],
    };
    expect(
      resolveSharedUpdateCommand({
        update,
        executablePath: "E:\\pnpm\\test-agent.cmd",
        envKind: "windows",
      }),
    ).toEqual({
      binary: "pnpm",
      args: ["add", "-g", "test-agent@latest"],
      strategy: "pnpm-global",
    });
    expect(
      resolveSharedUpdateCommand({
        update,
        executablePath: "C:\\npm\\test-agent.cmd",
        envKind: "windows",
      })?.strategy,
    ).toBe("built-in");
    expect(
      resolveSharedUpdateCommand({
        update,
        executablePath: "/home/me/pnpm/test-agent",
        envKind: "posix",
      })?.strategy,
    ).toBe("built-in");
    expect(
      resolveSharedUpdateCommand({
        update,
        executablePath: "C:\\native\\test-agent.exe",
        envKind: "windows",
        skipBuiltIn: true,
      }),
    ).toEqual({
      binary: "npm",
      args: ["install", "-g", "test-agent@latest", "--allow-scripts=test-agent"],
      strategy: "npm-global",
    });
    expect(
      resolveSharedUpdateCommand({
        update,
        executablePath: "/usr/local/lib/node_modules/test-agent/bin.js",
        envKind: "posix",
        skipBuiltIn: true,
      })?.args,
    ).toEqual(["install", "-g", "test-agent@latest"]);
  });

  it("resolves a self-updater's installed manager without treating a native install as npm", () => {
    const update = { builtIn: { binary: "test-agent", args: ["update"] }, npm: "test-agent" };
    expect(
      resolveSharedUpdateCommand({
        update,
        executablePath: "/usr/local/lib/node_modules/test-agent/bin.js",
        envKind: "posix",
        installedPackageManagerOnly: true,
      })?.strategy,
    ).toBe("npm-global");
    expect(
      resolveSharedUpdateCommand({
        update,
        executablePath: "/Users/me/.local/bin/test-agent",
        envKind: "posix",
        installedPackageManagerOnly: true,
      }),
    ).toBeUndefined();
  });

  describe("recognizes Homebrew Caskroom realpaths as Homebrew cask installs", () => {
    it.each([
      {
        name: "Apple Silicon Caskroom",
        input: "/opt/homebrew/Caskroom/cursor-cli/2026.11.19/cursor-agent",
      },
      { name: "Intel Caskroom", input: "/usr/local/Caskroom/cursor-cli/2026.11.19/cursor-agent" },
    ])("$name", ({ input }) => {
      const executablePath = input;
      expect(
        resolveSharedUpdateCommand({
          update: cursorUpdate,
          executablePath,
          envKind: "posix",
          skipBuiltIn: true,
        }),
      ).toEqual({
        binary: "brew",
        args: ["upgrade", "--cask", "cursor-cli"],
        strategy: "brew",
      });
    });
  });

  it("distinguishes Linuxbrew Cellar installs from Linuxbrew global npm packages", () => {
    expect(
      resolveSharedUpdateCommand({
        update: geminiUpdate,
        executablePath: "/home/linuxbrew/.linuxbrew/Cellar/gemini-cli/0.69.0/bin/gemini",
        envKind: "posix",
      }),
    ).toEqual({
      binary: "brew",
      args: ["upgrade", "gemini-cli"],
      strategy: "brew",
    });

    expect(
      resolveSharedUpdateCommand({
        update: geminiUpdate,
        executablePath:
          "/home/linuxbrew/.linuxbrew/lib/node_modules/@google/gemini-cli/bundle/gemini.js",
        envKind: "posix",
      }),
    ).toEqual({
      binary: "npm",
      args: ["install", "-g", "@google/gemini-cli@latest"],
      strategy: "npm-global",
    });
  });

  it("returns the provider's built-in updater when one is configured", () => {
    expect(
      resolveSharedUpdateCommand({
        update: claudeUpdate,
        executablePath: "/usr/local/bin/claude",
        envKind: "posix",
      }),
    ).toEqual({ binary: "claude", args: ["update"], strategy: "built-in" });
  });

  it("uses Codex's built-in updater before npm fallback", () => {
    expect(
      resolveSharedUpdateCommand({
        update: codexUpdate,
        executablePath: "/home/user/.local/share/pnpm/codex",
        envKind: "posix",
      }),
    ).toEqual({ binary: "codex", args: ["update"], strategy: "built-in" });
  });

  it("uses package-manager fallback when built-in updater is skipped", () => {
    expect(
      resolveSharedUpdateCommand({
        update: codexUpdate,
        executablePath: "/home/user/.local/share/pnpm/codex",
        envKind: "posix",
        skipBuiltIn: true,
      }),
    ).toEqual({
      binary: "pnpm",
      args: ["add", "-g", "@openai/codex@latest"],
      strategy: "pnpm-global",
    });
  });

  describe("re-runs the provider install script (installer strategy) for posix and WSL", () => {
    it.each([
      { name: "POSIX install", input: "posix" },
      { name: "WSL install", input: "wsl" },
    ] as const)("$name", ({ input }) => {
      const envKind = input;
      expect(
        resolveSharedUpdateCommand({
          update: kimiUpdate,
          executablePath: "/home/user/.kimi-code/bin/kimi",
          envKind,
        }),
      ).toEqual({
        binary: "sh",
        args: ["-c", "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"],
        strategy: "installer",
      });
    });
  });

  it("uses the Windows install script for the installer strategy on Windows", () => {
    expect(
      resolveSharedUpdateCommand({
        update: kimiUpdate,
        executablePath: "C:\\Users\\demo\\.kimi-code\\bin\\kimi.exe",
        envKind: "windows",
      }),
    ).toEqual({
      binary: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
      ],
      strategy: "installer",
    });
  });

  it("prefers a package manager over the installer when the binary lives in one", () => {
    // Installed via pnpm global → update through pnpm, not the curl installer.
    expect(
      resolveSharedUpdateCommand({
        update: kimiUpdate,
        executablePath: "/home/user/.local/share/pnpm/kimi",
        envKind: "posix",
      }),
    ).toEqual({
      binary: "pnpm",
      args: ["add", "-g", "@moonshot-ai/kimi-code@latest"],
      strategy: "pnpm-global",
    });
  });

  it("prefers the installer over the npm last-resort for unrecognised install paths", () => {
    expect(
      resolveSharedUpdateCommand({
        update: kimiUpdate,
        executablePath: "/opt/custom/kimi",
        envKind: "posix",
      })?.strategy,
    ).toBe("installer");
  });

  it("uses pnpm-global when the executable lives under ~/.local/share/pnpm", () => {
    expect(
      resolveSharedUpdateCommand({
        update: geminiUpdate,
        executablePath: "/home/user/.local/share/pnpm/gemini",
        envKind: "posix",
      }),
    ).toEqual({
      binary: "pnpm",
      args: ["add", "-g", "@google/gemini-cli@latest"],
      strategy: "pnpm-global",
    });
  });

  it("uses pnpm-global when the executable lives under a custom Windows pnpm bin directory", () => {
    expect(
      resolveSharedUpdateCommand({
        update: geminiUpdate,
        executablePath: "E:\\dev\\pnpm\\bin\\gemini.cmd",
        envKind: "windows",
      }),
    ).toEqual({
      binary: "pnpm",
      args: ["add", "-g", "@google/gemini-cli@latest"],
      strategy: "pnpm-global",
    });
  });

  it("uses pnpm-global when the executable lives in a pnpm virtual store", () => {
    expect(
      resolveSharedUpdateCommand({
        update: codexUpdate,
        executablePath:
          "E:\\dev\\pnpm\\global\\v11\\node_modules\\.pnpm\\@openai+codex@0.151.0\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe",
        envKind: "windows",
        skipBuiltIn: true,
      }),
    ).toEqual({
      binary: "pnpm",
      args: ["add", "-g", "@openai/codex@latest"],
      strategy: "pnpm-global",
    });
  });

  it("uses bun-global when the executable lives under ~/.bun/bin", () => {
    expect(
      resolveSharedUpdateCommand({
        update: geminiUpdate,
        executablePath: "/home/user/.bun/bin/gemini",
        envKind: "posix",
      }),
    ).toEqual({
      binary: "bun",
      args: ["i", "-g", "@google/gemini-cli@latest"],
      strategy: "bun-global",
    });
  });

  it.each([
    "/home/user/.bun/bin/test-agent",
    "/home/user/.bun/install/global/node_modules/test-agent/dist/index.js",
  ])("keeps the Bun installation lane for launcher and canonical paths: %s", (executablePath) => {
    expect(
      resolveSharedUpdateCommand({
        update: { npm: "test-agent" },
        executablePath,
        envKind: "posix",
        installedPackageManagerOnly: true,
      })?.strategy,
    ).toBe("bun-global");
  });

  it("uses npm-global when the executable lives under a node_modules tree", () => {
    expect(
      resolveSharedUpdateCommand({
        update: geminiUpdate,
        executablePath: "/usr/local/lib/node_modules/@google/gemini-cli/bin/gemini",
        envKind: "posix",
      }),
    ).toEqual({
      binary: "npm",
      args: ["install", "-g", "@google/gemini-cli@latest"],
      strategy: "npm-global",
    });
  });

  it("uses brew when a formula-backed executable lives under Homebrew", () => {
    expect(
      resolveSharedUpdateCommand({
        update: geminiUpdate,
        executablePath: "/opt/homebrew/bin/gemini",
        envKind: "posix",
      }),
    ).toEqual({
      binary: "brew",
      args: ["upgrade", "gemini-cli"],
      strategy: "brew",
    });
  });

  it("uses brew cask when a cask-backed executable lives under Homebrew", () => {
    expect(
      resolveSharedUpdateCommand({
        update: cursorUpdate,
        executablePath: "/opt/homebrew/bin/cursor-agent",
        envKind: "posix",
        skipBuiltIn: true,
      }),
    ).toEqual({
      binary: "brew",
      args: ["upgrade", "--cask", "cursor-cli"],
      strategy: "brew",
    });
  });

  it("does not guess a cask updater when the path is not Homebrew-managed", () => {
    expect(
      resolveSharedUpdateCommand({
        update: cursorUpdate,
        executablePath: "/home/user/.local/bin/cursor-agent",
        envKind: "posix",
        skipBuiltIn: true,
      }),
    ).toBeUndefined();
  });

  it("falls back to npm-global when path is unrecognised but provider publishes on npm", () => {
    expect(
      resolveSharedUpdateCommand({
        update: geminiUpdate,
        executablePath: "/some/random/place/gemini",
        envKind: "posix",
      }),
    ).toEqual({
      binary: "npm",
      args: ["install", "-g", "@google/gemini-cli@latest"],
      strategy: "npm-global",
    });
  });

  it("returns undefined when no update metadata is available", () => {
    expect(
      resolveSharedUpdateCommand({
        update: undefined,
        executablePath: "/opt/homemade/agent",
        envKind: "posix",
      }),
    ).toBeUndefined();
  });
});

describe("supported version windows", () => {
  const cursorSdkWindow = { minVersion: "1.0.24", maxExclusiveMajor: 2 };

  describe("isVersionInWindow", () => {
    it("1.0.24, cursorSdkWindow", () => {
      expect(isVersionInWindow("1.0.24", { minVersion: "1.0.24", maxExclusiveMajor: 2 })).toBe(
        true,
      );
    });

    it("1.99.4, cursorSdkWindow", () => {
      expect(isVersionInWindow("1.99.4", { minVersion: "1.0.24", maxExclusiveMajor: 2 })).toBe(
        true,
      );
    });

    it("1.0.23, cursorSdkWindow", () => {
      expect(isVersionInWindow("1.0.23", { minVersion: "1.0.24", maxExclusiveMajor: 2 })).toBe(
        false,
      );
    });

    it("0.99.0, cursorSdkWindow", () => {
      expect(isVersionInWindow("0.99.0", { minVersion: "1.0.24", maxExclusiveMajor: 2 })).toBe(
        false,
      );
    });

    it("2.0.0, cursorSdkWindow", () => {
      expect(isVersionInWindow("2.0.0", { minVersion: "1.0.24", maxExclusiveMajor: 2 })).toBe(
        false,
      );
    });

    it("1.1.0-beta.1, cursorSdkWindow", () => {
      expect(
        isVersionInWindow("1.1.0-beta.1", { minVersion: "1.0.24", maxExclusiveMajor: 2 }),
      ).toBe(false);
    });

    it("nightly, cursorSdkWindow", () => {
      expect(isVersionInWindow("nightly", { minVersion: "1.0.24", maxExclusiveMajor: 2 })).toBe(
        false,
      );
    });
  });

  describe("pickLatestVersionInWindow", () => {
    it("picks the greatest published version inside the window", () => {
      expect(
        pickLatestVersionInWindow(
          ["1.0.24", "1.0.31", "1.0.9", "1.2.0-rc.1", "2.1.0"],
          cursorSdkWindow,
        ),
      ).toBe("1.0.31");
    });

    it('["2.0.0", "3.1.4", "1.0.23"], cursorSdkWindow', () => {
      expect(
        pickLatestVersionInWindow(["2.0.0", "3.1.4", "1.0.23"], {
          minVersion: "1.0.24",
          maxExclusiveMajor: 2,
        }),
      ).toBeUndefined();
    });

    it("[], cursorSdkWindow", () => {
      expect(
        pickLatestVersionInWindow([], { minVersion: "1.0.24", maxExclusiveMajor: 2 }),
      ).toBeUndefined();
    });

    // treats an omitted window as any stable version.
    it("stable and prerelease versions without a version window", () => {
      expect(pickLatestVersionInWindow(["0.1.0", "9.9.9", "10.0.0-rc.1"], {})).toBe("9.9.9");
    });
  });
});
