import { describe, expect, it } from "vitest";
import {
  assertTuiTerminal,
  parseActivateCliOptions,
  parseBackupCliOptions,
  parseDoctorCliOptions,
  parseInitTlsCliOptions,
  parsePairCliOptions,
  parseServerCliCommand,
  parseStopCliOptions,
  parseTuiCliOptions,
} from "./cliParse";

describe("parseServerCliCommand", () => {
  describe("routes all completion operations for offline dispatch rather than server startup", () => {
    it.each([
      { name: "bash", args: ["bash"] },
      { name: "--help", args: ["--help"] },
      { name: "--json", args: ["--json"] },
      { name: "--query 1 --current= --", args: ["--query", "1", "--current=", "--"] },
    ])("$name", ({ args }) => {
      expect(parseServerCliCommand(["completion", ...args], false)).toBe("completion");
    });
  });

  describe("routes guided setup without starting from help or accepting script flags", () => {
    it("setup", () => {
      expect(parseServerCliCommand(["setup"], false)).toBe("setup");
    });

    it("setup --no-start", () => {
      expect(parseServerCliCommand(["setup", "--no-start"], false)).toBe("setup");
    });

    it("setup --start --open", () => {
      expect(parseServerCliCommand(["setup", "--start", "--open"], false)).toBe("setup");
    });

    it("setup --start --no-open", () => {
      expect(parseServerCliCommand(["setup", "--start", "--no-open"], false)).toBe("setup");
    });

    it("setup --no-start --open", () => {
      expect(() => parseServerCliCommand(["setup", "--no-start", "--open"], false)).toThrow(
        expect.objectContaining({
          name: "Error",
          message: "--open requires starting the server; it cannot be combined with --no-start.",
        }),
      );
    });

    it("setup --json", () => {
      expect(() => parseServerCliCommand(["setup", "--json"], false)).toThrow(
        expect.objectContaining({
          name: "TypeError",
          message: "Unknown option '--json'",
          code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
        }),
      );
    });
  });

  describe("requires an explicit prefix for native service operations", () => {
    it("service install --prefix path", () => {
      expect(
        parseServerCliCommand(
          ["service", "install", "--prefix", "/explicit-installed-prefix"],
          false,
        ),
      ).toBe("service");
    });

    it("service status --prefix path --json", () => {
      expect(
        parseServerCliCommand(
          ["service", "status", "--prefix", "/explicit-installed-prefix", "--json"],
          false,
        ),
      ).toBe("service");
    });

    it("service install", () => {
      expect(() => parseServerCliCommand(["service", "install"], false)).toThrow("--prefix");
    });

    it("service start --prefix path --force", () => {
      expect(() =>
        parseServerCliCommand(["service", "start", "--prefix", "/explicit", "--force"], false),
      ).toThrow("service");
    });
  });

  describe("serves by default", () => {
    it("a bare non-interactive launch", () => {
      expect(parseServerCliCommand([], false)).toBe("serve");
    });

    it("--no-open", () => {
      expect(parseServerCliCommand(["--no-open"], false)).toBe("serve");
    });

    it("serve --open", () => {
      expect(parseServerCliCommand(["serve", "--open"], false)).toBe("serve");
    });
  });

  describe("opens the TUI only for a bare interactive invocation", () => {
    it("a bare interactive launch", () => {
      expect(parseServerCliCommand([], true)).toBe("tui");
    });

    it("--open", () => {
      expect(parseServerCliCommand(["--open"], true)).toBe("serve");
    });
  });

  describe("parses explicit TUI flags and one-shot print aliases", () => {
    it("tui", () => {
      expect(parseServerCliCommand(["tui"], false)).toBe("tui");
    });

    it("-p prompt", () => {
      expect(parseServerCliCommand(["-p", "Reply with exactly: OK"], false)).toBe("print");
    });

    it("--print prompt", () => {
      expect(parseServerCliCommand(["--print", "Reply with exactly: OK"], false)).toBe("print");
    });

    it("tui --help", () => {
      expect(parseServerCliCommand(["tui", "--help"], false)).toBe("help");
    });
  });

  describe("recognizes the TLS material generation command", () => {
    it("init-tls", () => {
      expect(parseServerCliCommand(["init-tls"], false)).toBe("init-tls");
    });

    it("init-tls --json", () => {
      expect(parseServerCliCommand(["init-tls", "--json"], false)).toBe("init-tls");
    });

    it("init-tls --cert path --key path", () => {
      expect(
        parseServerCliCommand(["init-tls", "--cert", "/a/c.pem", "--key", "/a/k.pem"], false),
      ).toBe("init-tls");
    });
  });

  describe("recognizes the explicit machine-readable pairing command", () => {
    it("pair --json", () => {
      expect(parseServerCliCommand(["pair", "--json"], false)).toBe("pair-json");
    });

    it("pair --json --scope viewer", () => {
      expect(parseServerCliCommand(["pair", "--json", "--scope", "viewer"], false)).toBe(
        "pair-json",
      );
    });

    it("pair", () => {
      expect(parseServerCliCommand(["pair"], false)).toBe("pair-json");
    });

    it("connect", () => {
      expect(parseServerCliCommand(["connect"], false)).toBe("pair-json");
    });
  });

  describe("recognizes the authenticated owner status command", () => {
    it("status --json", () => {
      expect(parseServerCliCommand(["status", "--json"], false)).toBe("status-json");
    });

    it("status --details", () => {
      expect(parseServerCliCommand(["status", "--details"], false)).toBe("status-json");
    });

    it("status --json --details", () => {
      expect(parseServerCliCommand(["status", "--json", "--details"], false)).toBe("status-json");
    });

    it.each([
      { name: "--details --details", args: ["--details", "--details"] },
      { name: "--json --json", args: ["--json", "--json"] },
      { name: "--start", args: ["--start"] },
    ])("$name", ({ args }) => {
      expect(() => parseServerCliCommand(["status", ...args], false)).toThrow("Usage:");
    });
  });

  describe("recognizes the authenticated graceful stop command and rejects extra arguments", () => {
    it("stop", () => {
      expect(parseServerCliCommand(["stop"], false)).toBe("stop");
    });

    it("stop --force", () => {
      expect(() => parseServerCliCommand(["stop", "--force"], false)).toThrow("stop");
    });

    it("stop --if-pid 4242", () => {
      expect(parseServerCliCommand(["stop", "--if-pid", "4242"], false)).toBe("stop");
    });
  });

  describe("recognizes the staged-import activation command", () => {
    it("activate", () => {
      expect(parseServerCliCommand(["activate"], false)).toBe("activate");
    });

    it("activate --json", () => {
      expect(parseServerCliCommand(["activate", "--json"], false)).toBe("activate");
    });

    it("activate --sign-in-again --json", () => {
      expect(parseServerCliCommand(["activate", "--sign-in-again", "--json"], false)).toBe(
        "activate",
      );
    });
  });

  describe("recognizes the read-only doctor command", () => {
    it("doctor", () => {
      expect(parseServerCliCommand(["doctor"], false)).toBe("doctor");
    });

    it("doctor --json", () => {
      expect(parseServerCliCommand(["doctor", "--json"], false)).toBe("doctor");
    });

    it("doctor --log-file path", () => {
      expect(parseServerCliCommand(["doctor", "--log-file", "/tmp/server.log"], false)).toBe(
        "doctor",
      );
    });

    it("doctor --json --log-file path", () => {
      expect(
        parseServerCliCommand(["doctor", "--json", "--log-file", "/tmp/server.log"], false),
      ).toBe("doctor");
    });
  });

  describe("recognizes the in-place upgrade command", () => {
    it("upgrade --from path", () => {
      expect(parseServerCliCommand(["upgrade", "--from", "/tmp/a.tar.gz"], false)).toBe("upgrade");
    });

    it("upgrade --from path --json", () => {
      expect(parseServerCliCommand(["upgrade", "--from", "/tmp/a.tar.gz", "--json"], false)).toBe(
        "upgrade",
      );
    });
  });

  describe("recognizes the explicit upgrade recovery flags", () => {
    it("upgrade --resume --from path", () => {
      expect(parseServerCliCommand(["upgrade", "--resume", "--from", "/tmp/a.tar.gz"], false)).toBe(
        "upgrade",
      );
    });

    it("upgrade --resume --confirm", () => {
      expect(parseServerCliCommand(["upgrade", "--resume", "--confirm"], false)).toBe("upgrade");
    });

    it("upgrade --abandon-journal --confirm", () => {
      expect(parseServerCliCommand(["upgrade", "--abandon-journal", "--confirm"], false)).toBe(
        "upgrade",
      );
    });

    it("upgrade --abandon-journal", () => {
      expect(() => parseServerCliCommand(["upgrade", "--abandon-journal"], false)).toThrow(
        /Usage/u,
      );
    });

    it("--resume --abandon-journal --confirm", () => {
      expect(() =>
        parseServerCliCommand(["upgrade", "--resume", "--abandon-journal", "--confirm"], false),
      ).toThrow(/Usage/u);
    });
  });

  describe("recognizes the verified backup command", () => {
    it("backup --to path", () => {
      expect(parseServerCliCommand(["backup", "--to", "/tmp/backup"], false)).toBe("backup");
    });

    it("backup --json --to path", () => {
      expect(parseServerCliCommand(["backup", "--json", "--to", "/tmp/backup"], false)).toBe(
        "backup",
      );
    });
  });

  it.each(["--help", "-h", "help"])("recognizes %s without starting an owner", (argument) => {
    expect(parseServerCliCommand([argument], false)).toBe("help");
  });

  describe.each([
    "serve",
    "status",
    "stop",
    "doctor",
    "activate",
    "backup",
    "init-tls",
    "upgrade",
    "service",
    "setup",
    "configure",
  ])("routes %s help before required flags and operational validation", (command) => {
    it("command --help", () => {
      expect(parseServerCliCommand([command, "--help"], false)).toBe("help");
    });

    it("command -h", () => {
      expect(parseServerCliCommand([command, "-h"], false)).toBe("help");
    });
  });

  describe.each([
    ["providers", "configure"],
    ["auth", "login"],
    ["clients", "revoke"],
    ["pairings", "create"],
    ["service", "install"],
    ["plugins", "refresh"],
    ["mcp", "inspect"],
    ["mcp", "add"],
    ["mcp", "configure"],
  ])("routes %s %s help without requiring a target or creating an operation", (command, action) => {
    it("command action --help", () => {
      expect(parseServerCliCommand([command, action, "--help"], false)).toBe("help");
    });

    it("command action -h", () => {
      expect(parseServerCliCommand([command, action, "-h"], false)).toBe("help");
    });
  });

  describe("routes plugin/MCP administration without treating inventory commands as server startup", () => {
    it("plugins list --json", () => {
      expect(parseServerCliCommand(["plugins", "list", "--json"], false)).toBe("admin");
    });

    it("mcp inspect exact-id", () => {
      expect(parseServerCliCommand(["mcp", "inspect", "exact-id"], false)).toBe("admin");
    });
  });

  it.each(["--version", "-v", "version"])(
    "recognizes %s without starting an owner (plan D1/D3)",
    (argument) => {
      expect(parseServerCliCommand([argument], false)).toBe("version");
    },
  );

  describe("recognizes the serve command with operability flags", () => {
    it("serve", () => {
      expect(parseServerCliCommand(["serve"], false)).toBe("serve");
    });

    it("serve --config path", () => {
      expect(parseServerCliCommand(["serve", "--config", "/tmp/p.json"], false)).toBe("serve");
    });

    it("--host 127.0.0.1", () => {
      expect(parseServerCliCommand(["--host", "127.0.0.1"], false)).toBe("serve");
    });

    it("--port 49200", () => {
      expect(parseServerCliCommand(["--port", "49200"], false)).toBe("serve");
    });

    it("serve --host 0.0.0.0 --port 49200", () => {
      expect(parseServerCliCommand(["serve", "--host", "0.0.0.0", "--port", "49200"], false)).toBe(
        "serve",
      );
    });
  });

  it.each([
    { args: ["pair", "--secret"] },
    { args: ["serve", "pair"] },
    { args: ["--signal"] },
    { args: ["activate", "--serve"] },
    { args: ["doctor", "--serve"] },
    { args: ["backup", "--to"] },
    { args: ["backup"] },
  ])("rejects unsupported arguments (%j)", ({ args }) => {
    expect(() => parseServerCliCommand(args, false)).toThrow(/Usage/u);
  });
});

describe("assertTuiTerminal", () => {
  describe("requires both terminal input and output for explicit TUI launches", () => {
    it("terminal input and output", () => {
      expect(() => assertTuiTerminal(true, true)).not.toThrow();
    });

    it("non-terminal input", () => {
      expect(() => assertTuiTerminal(false, true)).toThrow("requires an interactive terminal");
    });

    it("non-terminal output", () => {
      expect(() => assertTuiTerminal(true, false)).toThrow("requires an interactive terminal");
    });
  });
});

describe("parseTuiCliOptions", () => {
  it("collects --repo for new threads only", () => {
    expect(parseTuiCliOptions(["--repo", "api", "--repo", "web-app@main"])).toEqual({
      repositories: ["api", "web-app@main"],
    });
    expect(() => parseTuiCliOptions(["--repo", "api", "--continue"])).toThrow("new threads");
    expect(() => parseTuiCliOptions(["--repo", "api", "--session", "s"])).toThrow("new threads");
    expect(() => parseTuiCliOptions(["--repo", "@main"])).toThrow("repository name or id");
  });

  describe("parses explicit TUI flags and one-shot print aliases", () => {
    it("-c --session saved --prompt --auto path", () => {
      expect(
        parseTuiCliOptions([
          "-c",
          "--session",
          "saved",
          "--prompt",
          "Continue",
          "--auto",
          "C:/repo",
        ]),
      ).toEqual({
        continue: true,
        sessionId: "saved",
        prompt: "Continue",
        auto: true,
        directory: "C:/repo",
      });
    });

    it("--pair pairing URL --name  mac", () => {
      expect(
        parseTuiCliOptions([
          "--pair",
          "https://mac.local:49152/#token=t&fp=sha256:00",
          "--name",
          " mac ",
        ]),
      ).toEqual({ pairingUrl: "https://mac.local:49152/#token=t&fp=sha256:00", serverName: "mac" });
    });

    it("--server mac path", () => {
      expect(parseTuiCliOptions(["--server", "mac", "C:/repo"])).toEqual({
        server: "mac",
        directory: "C:/repo",
      });
    });

    // --pair and --server pick different hosts; --name only labels a pairing.
    it("--pair pairing URL --server mac", () => {
      expect(() => parseTuiCliOptions(["--pair", "https://x/#token=t", "--server", "mac"])).toThrow(
        "Usage: poracode tui",
      );
    });

    it("--name mac", () => {
      expect(() => parseTuiCliOptions(["--name", "mac"])).toThrow("Usage: poracode tui");
    });

    it("--server empty value", () => {
      expect(() => parseTuiCliOptions(["--server", ""])).toThrow("Usage: poracode tui");
    });

    it("one two", () => {
      expect(() => parseTuiCliOptions(["one", "two"])).toThrow("Usage: poracode tui");
    });

    it("--unknown", () => {
      expect(() => parseTuiCliOptions(["--unknown"])).toThrow("Unknown option");
    });
  });

  describe("parses --prefetch alone and refuses it combined with anything else", () => {
    it("--prefetch", () => {
      expect(parseTuiCliOptions(["--prefetch"])).toEqual({ prefetch: true });
    });

    it.each([
      { name: "--prefetch -c", args: ["--prefetch", "-c"] },
      { name: "--prefetch some/dir", args: ["--prefetch", "some/dir"] },
      { name: "--prefetch --server x", args: ["--prefetch", "--server", "x"] },
    ])("$name", ({ args }) => {
      expect(() => parseTuiCliOptions(args)).toThrow("Usage: poracode tui");
    });
  });
});

describe("parsePairCliOptions", () => {
  describe("recognizes the explicit machine-readable pairing command", () => {
    it("--json", () => {
      expect(parsePairCliOptions(["--json"])).toEqual({ json: true });
    });

    it("--json --scope viewer", () => {
      expect(parsePairCliOptions(["--json", "--scope", "viewer"])).toEqual({
        json: true,
        scope: "viewer",
      });
    });

    it("--scope viewer", () => {
      expect(parsePairCliOptions(["--scope", "viewer"])).toEqual({ json: false, scope: "viewer" });
    });
  });
});

describe("parseStopCliOptions", () => {
  describe("recognizes the authenticated graceful stop command and rejects extra arguments", () => {
    it("--if-pid 4242", () => {
      expect(parseStopCliOptions(["--if-pid", "4242"])).toEqual({ expectedPid: 4242 });
    });

    it.each([
      { name: "0", value: "0" },
      { name: "-1", value: "-1" },
      { name: "2.5", value: "2.5" },
      { name: "2e3", value: "2e3" },
      { name: "9007199254740992", value: "9007199254740992" },
      { name: "empty value", value: "" },
    ])("$name", ({ value }) => {
      expect(() => parseStopCliOptions(["--if-pid", value])).toThrow("stop");
    });
  });
});

describe("parseActivateCliOptions", () => {
  it("defaults to cooperative migration with human output", () => {
    expect(parseActivateCliOptions([])).toEqual({ json: false, signInAgain: false });
  });

  describe("parses the explicit flags in any order", () => {
    it("--json", () => {
      expect(parseActivateCliOptions(["--json"])).toEqual({ json: true, signInAgain: false });
    });

    it("--sign-in-again", () => {
      expect(parseActivateCliOptions(["--sign-in-again"])).toEqual({
        json: false,
        signInAgain: true,
      });
    });

    it("--sign-in-again --json", () => {
      expect(parseActivateCliOptions(["--sign-in-again", "--json"])).toEqual({
        json: true,
        signInAgain: true,
      });
    });
  });

  it.each([["--serve"], ["restore"], ["--json=1"]])("rejects unknown flags (%s)", (flag) => {
    expect(() => parseActivateCliOptions([flag!])).toThrow(/Usage/u);
  });
});

describe("parseDoctorCliOptions", () => {
  it("defaults to human output without a log tail", () => {
    expect(parseDoctorCliOptions([])).toEqual({ json: false });
  });

  describe("parses the log file flag with its value", () => {
    it("--log-file path", () => {
      expect(parseDoctorCliOptions(["--log-file", "/tmp/server.log"])).toEqual({
        json: false,
        logFile: "/tmp/server.log",
      });
    });

    it("--json --log-file path", () => {
      expect(parseDoctorCliOptions(["--json", "--log-file", "/tmp/server.log"])).toEqual({
        json: true,
        logFile: "/tmp/server.log",
      });
    });
  });

  it.each([["--log-file"], ["--json=1"], ["verbose"]])(
    "rejects unsupported arguments (%s)",
    (arg) => {
      expect(() => parseDoctorCliOptions([arg!])).toThrow(/Usage/u);
    },
  );
});

describe("parseInitTlsCliOptions", () => {
  describe("defaults to no explicit paths, accepts --cert/--key/--json", () => {
    it("no arguments", () => {
      expect(parseInitTlsCliOptions([])).toEqual({ json: false });
    });

    it("--json", () => {
      expect(parseInitTlsCliOptions(["--json"])).toEqual({ json: true });
    });

    it("--cert path --key path", () => {
      expect(parseInitTlsCliOptions(["--cert", "/tls/c.pem", "--key", "/tls/k.pem"])).toEqual({
        json: false,
        certPath: "/tls/c.pem",
        keyPath: "/tls/k.pem",
      });
    });
  });

  it.each([["--cert"], ["--key"], ["--out"]])(
    "rejects %s without a value or unknown flags",
    (arg) => {
      expect(() => parseInitTlsCliOptions([arg!])).toThrow(/Usage/u);
    },
  );
});

describe("parseBackupCliOptions", () => {
  describe("requires the destination directory", () => {
    it("--to path", () => {
      expect(parseBackupCliOptions(["--to", "/tmp/backup"])).toEqual({
        json: false,
        to: "/tmp/backup",
      });
    });

    it("--json --to path", () => {
      expect(parseBackupCliOptions(["--json", "--to", "/tmp/backup"])).toEqual({
        json: true,
        to: "/tmp/backup",
      });
    });

    it("no arguments", () => {
      expect(() => parseBackupCliOptions([])).toThrow(/Usage/u);
    });

    it("--json", () => {
      expect(() => parseBackupCliOptions(["--json"])).toThrow(/Usage/u);
    });
  });

  describe("rejects a destination-less --to flag and unknown flags", () => {
    it("--to", () => {
      expect(() => parseBackupCliOptions(["--to"])).toThrow(/Usage/u);
    });

    it("--to path --extra", () => {
      expect(() => parseBackupCliOptions(["--to", "/tmp/backup", "--extra"])).toThrow(/Usage/u);
    });
  });
});
