import { describe, expect, it } from "vitest";
import { parseAdminCli, buildAdminCommand, parsePairingTtl } from "./cliAdmin";

describe("parseAdminCli", () => {
  it.each([
    {
      name: "unarchive with confirmation",
      args: ["sessions", "unarchive", "thread", "--yes"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--yes'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--yes\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "reopen with a WSL flag",
      args: ["sessions", "reopen", "thread", "--wsl", "Other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--wsl'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--wsl\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "an unexpected list id",
      args: ["sessions", "list", "unexpected-thread"],
      error: { name: "Error", message: "This command takes no provider argument." },
    },
    {
      name: "stop with a WSL flag",
      args: ["sessions", "stop", "thread", "--wsl", "Other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--wsl'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--wsl\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "list with a runtime flag",
      args: ["sessions", "list", "--runtime", "Other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--runtime'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--runtime\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "inspect with confirmation",
      args: ["sessions", "inspect", "thread", "--yes"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--yes'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--yes\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "configure without a definition",
      args: ["mcp", "configure", "id", "--yes"],
      error: {
        name: "Error",
        message:
          "Choose exactly one --config-file JSON or --config-stdin for a complete MCP definition.",
      },
    },
    {
      name: "add without an id",
      args: ["mcp", "add", "--config-stdin"],
      error: {
        name: "Error",
        message: "MCP definition changes require an exact server ID. Run poracode mcp --help.",
      },
    },
    {
      name: "conflicting definition sources",
      args: ["mcp", "add", "id", "--config-file", "a.json", "--config-stdin"],
      error: {
        name: "Error",
        message:
          "Choose exactly one --config-file JSON or --config-stdin for a complete MCP definition.",
      },
    },
    {
      name: "a blank config path",
      args: ["mcp", "add", "id", "--config-file", " "],
      error: {
        name: "Error",
        message:
          "Choose exactly one --config-file JSON or --config-stdin for a complete MCP definition.",
      },
    },
    {
      name: "add from stdin with confirmation",
      args: ["mcp", "add", "id", "--config-stdin", "--yes"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--yes'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--yes\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "configure from stdin with WSL",
      args: ["mcp", "configure", "id", "--config-stdin", "--wsl", "Other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--wsl'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--wsl\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "add from stdin with a project",
      args: ["mcp", "add", "id", "--config-stdin", "--project", "implicit"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--project'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--project\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "configure from stdin with env file",
      args: ["mcp", "configure", "id", "--config-stdin", "--env-file", "private.json"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--env-file'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--env-file\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "an extra remove operand",
      args: ["mcp", "remove", "id", "extra", "--yes"],
      error: { name: "Error", message: "Unexpected arguments. Run poracode --help." },
    },
    {
      name: "enable with confirmation",
      args: ["mcp", "enable", "id", "--yes"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--yes'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--yes\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "disable with a runtime flag",
      args: ["mcp", "disable", "id", "--runtime", "other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--runtime'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--runtime\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "remove with a WSL flag",
      args: ["mcp", "remove", "id", "--wsl", "Other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--wsl'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--wsl\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "enable with a project flag",
      args: ["mcp", "enable", "id", "--project", "implicit"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--project'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--project\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "remove with an env file",
      args: ["mcp", "remove", "id", "--env-file", "unused.json"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--env-file'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--env-file\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "a driver discovery operand",
      args: ["providers", "drivers", "work"],
      error: {
        name: "Error",
        message:
          "Driver discovery takes no ID or environment target. Run providers drivers --help.",
      },
    },
    {
      name: "driver discovery with WSL",
      args: ["providers", "drivers", "--wsl", "Other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--wsl'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--wsl\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "driver discovery with runtime",
      args: ["providers", "drivers", "--runtime", "other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--runtime'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--runtime\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "driver discovery with a config file",
      args: ["providers", "drivers", "--config-file", "unused.json"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--config-file'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--config-file\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "inspect with an extra operand",
      args: ["mcp", "inspect", "id", "extra"],
      error: { name: "Error", message: "Unexpected arguments. Run poracode --help." },
    },
    {
      name: "MCP list with an id",
      args: ["mcp", "list", "id"],
      error: {
        name: "Error",
        message:
          "Integration inventory takes no ID. Use mcp inspect <server-id> for one saved server.",
      },
    },
    {
      name: "MCP list with WSL",
      args: ["mcp", "list", "--wsl", "Other"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--wsl'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--wsl\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "plugin refresh with an operand",
      args: ["plugins", "refresh", "id"],
      error: {
        name: "Error",
        message:
          "Integration inventory takes no ID. Use mcp inspect <server-id> for one saved server.",
      },
    },
    {
      name: "plugin list with a project flag",
      args: ["plugins", "list", "--project", "/implicit"],
      error: {
        name: "TypeError",
        message:
          "Unknown option '--project'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--project\"",
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      },
    },
    {
      name: "both QR and JSON pairing output",
      args: ["pairings", "create", "--qr", "--json"],
      error: { name: "Error", message: "Choose --qr for terminal output or --json for scripts." },
    },
  ])("$name", ({ args, error }) => {
    expect(() => parseAdminCli(args)).toThrow(expect.objectContaining(error));
  });
});

describe("buildAdminCommand", () => {
  it.each<{
    name: string;
    input: Parameters<typeof buildAdminCommand>[0];
    error: { name: string; message: string };
  }>([
    {
      name: "rename without a title",
      input: {
        group: "sessions",
        action: "rename",
        id: "thread",
        names: [],
        values: {},
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "rename with a blank title",
      input: {
        group: "sessions",
        action: "rename",
        id: "thread",
        names: [],
        values: { title: " " },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "rename with an overlong title",
      input: {
        group: "sessions",
        action: "rename",
        id: "thread",
        names: [],
        values: {
          title:
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "archive without an id",
      input: {
        id: undefined,
        group: "sessions",
        action: "archive",
        names: [],
        values: {},
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "a zero list limit",
      input: {
        id: undefined,
        group: "sessions",
        action: "list",
        names: [],
        values: { limit: "0" },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "a list limit above 100",
      input: {
        id: undefined,
        group: "sessions",
        action: "list",
        names: [],
        values: { limit: "101" },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "a fractional list limit",
      input: {
        id: undefined,
        group: "sessions",
        action: "list",
        names: [],
        values: { limit: "1.2" },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "an empty list cursor",
      input: {
        id: undefined,
        group: "sessions",
        action: "list",
        names: [],
        values: { cursor: "" },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "an empty list project",
      input: {
        id: undefined,
        group: "sessions",
        action: "list",
        names: [],
        values: { project: "" },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "inspect without an id",
      input: {
        id: undefined,
        group: "sessions",
        action: "inspect",
        names: [],
        values: {},
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "stop without an id",
      input: {
        id: undefined,
        group: "sessions",
        action: "stop",
        names: [],
        values: {},
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use sessions list [--limit 1..100] [--cursor CURSOR] [--project ID], or sessions inspect|stop|rename|archive|unarchive|done|reopen <exact-thread-id>. Rename requires --title with 1..500 characters. Run sessions --help.",
      },
    },
    {
      name: "enable without an id",
      input: {
        id: undefined,
        group: "mcp",
        action: "enable",
        names: [],
        values: {},
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use mcp list, or mcp inspect|enable|disable|remove|add|configure <exact-server-id> with its required flags. Run poracode mcp --help.",
      },
    },
    {
      name: "disable without an id",
      input: {
        id: undefined,
        group: "mcp",
        action: "disable",
        names: [],
        values: {},
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use mcp list, or mcp inspect|enable|disable|remove|add|configure <exact-server-id> with its required flags. Run poracode mcp --help.",
      },
    },
    {
      name: "remove without an id",
      input: {
        id: undefined,
        group: "mcp",
        action: "remove",
        names: [],
        values: { yes: true },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use mcp list, or mcp inspect|enable|disable|remove|add|configure <exact-server-id> with its required flags. Run poracode mcp --help.",
      },
    },
    {
      name: "inspect without a server operand",
      input: {
        id: undefined,
        group: "mcp",
        action: "inspect",
        names: [],
        values: {},
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Use mcp list, or mcp inspect|enable|disable|remove|add|configure <exact-server-id> with its required flags. Run poracode mcp --help.",
      },
    },
    {
      name: "both a pairing preset and scope",
      input: {
        id: undefined,
        group: "pairings",
        action: "create",
        names: [],
        values: { preset: "viewer", scope: ["session:read"] },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Invalid pairing options. Choose one preset or explicit known scopes, a 1–120 character label, and a TTL from 1s to 24h (default 10m). Run poracode pairings --help.",
      },
    },
    {
      name: "a pairing TTL over one day",
      input: {
        id: undefined,
        group: "pairings",
        action: "create",
        names: [],
        values: { ttl: "25h" },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Invalid pairing options. Choose one preset or explicit known scopes, a 1–120 character label, and a TTL from 1s to 24h (default 10m). Run poracode pairings --help.",
      },
    },
    {
      name: "a zero pairing TTL",
      input: {
        id: undefined,
        group: "pairings",
        action: "create",
        names: [],
        values: { ttl: "0s" },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Invalid pairing options. Choose one preset or explicit known scopes, a 1–120 character label, and a TTL from 1s to 24h (default 10m). Run poracode pairings --help.",
      },
    },
    {
      name: "an unknown pairing scope",
      input: {
        id: undefined,
        group: "pairings",
        action: "create",
        names: [],
        values: { scope: ["unknown:scope"] },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Invalid pairing options. Choose one preset or explicit known scopes, a 1–120 character label, and a TTL from 1s to 24h (default 10m). Run poracode pairings --help.",
      },
    },
    {
      name: "a blank pairing label",
      input: {
        id: undefined,
        group: "pairings",
        action: "create",
        names: [],
        values: { label: " " },
        target: {},
        json: false,
      },
      error: {
        name: "Error",
        message:
          "Invalid pairing options. Choose one preset or explicit known scopes, a 1–120 character label, and a TTL from 1s to 24h (default 10m). Run poracode pairings --help.",
      },
    },
  ])("$name", ({ input, error }) => {
    expect(() => buildAdminCommand(input, {})).toThrow(expect.objectContaining(error));
  });
});

describe("parsePairingTtl", () => {
  it("a pairing TTL without units", () => {
    expect(() => parsePairingTtl("10")).toThrow(
      expect.objectContaining({
        name: "Error",
        message: "Use a pairing TTL from 1s to 24h, such as 10m.",
      }),
    );
  });
});
