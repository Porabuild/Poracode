import { parseArgs } from "node:util";
import { parseServeCliOptions } from "./serverConfig";
import { parseUpgradeCliOptions } from "./serverUpgrade";
import { parseServiceCliOptions } from "./serverService";
import { parseSetupCliOptions } from "./cliSetup";
import { parseUpCliOptions } from "./cliUp";
import { parseStatusCliOptions } from "./cliStatus";
import { parseLogsCliOptions } from "./cliLogs";
import { checkRepositoryArguments } from "@/shared/repositoryArgs";

export type ServerCliCommand =
  | "admin"
  | "configure"
  | "completion"
  | "print"
  | "tui"
  | "setup"
  | "service"
  | "serve"
  | "pair-json"
  | "status-json"
  | "activate"
  | "doctor"
  | "logs"
  | "backup"
  | "init-tls"
  | "upgrade"
  | "update"
  | "uninstall"
  | "install-command"
  | "migrate-install"
  | "install-activate"
  | "up"
  | "stop"
  | "version"
  | "help";

/** `update [VERSION] [--channel stable|nightly] [--prefix PATH] [--json]` */
export function parseSelfUpdateCliOptions(args: readonly string[]): {
  readonly version?: string;
  readonly channel?: "stable" | "nightly";
  readonly prefix?: string;
  readonly json: boolean;
} {
  let version: string | undefined;
  let channel: "stable" | "nightly" | undefined;
  let prefix: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--json") json = true;
    else if (argument === "--channel") {
      const value = args[++index];
      if (value !== "stable" && value !== "nightly")
        throw new Error("--channel must be stable or nightly. Run update --help.");
      channel = value;
    } else if (argument === "--prefix") {
      const value = args[++index];
      if (!value?.trim() || value.startsWith("--"))
        throw new Error("--prefix requires a path. Run update --help.");
      prefix = value;
    } else if (!argument.startsWith("-") && version === undefined) version = argument;
    else throw new Error(`Unknown update argument ${argument}. Run update --help.`);
  }
  if (version !== undefined && channel !== undefined)
    throw new Error("Pass a version or --channel, not both. Run update --help.");
  return {
    ...(version !== undefined ? { version } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(prefix !== undefined ? { prefix } : {}),
    json,
  };
}

/** `uninstall [--prefix PATH] [--bin-dir PATH] [--yes] [--json]` */
export function parseUninstallCliOptions(args: readonly string[]): {
  readonly prefix?: string;
  readonly binDir?: string;
  readonly yes: boolean;
  readonly json: boolean;
} {
  let prefix: string | undefined;
  let binDir: string | undefined;
  let yes = false;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--yes") yes = true;
    else if (argument === "--json") json = true;
    else if (argument === "--prefix" || argument === "--bin-dir") {
      const value = args[++index];
      if (!value?.trim() || value.startsWith("--"))
        throw new Error(`${argument} requires a path. Run uninstall --help.`);
      if (argument === "--prefix") prefix = value;
      else binDir = value;
    } else throw new Error(`Unknown uninstall argument ${argument}. Run uninstall --help.`);
  }
  return {
    ...(prefix !== undefined ? { prefix } : {}),
    ...(binDir !== undefined ? { binDir } : {}),
    yes,
    json,
  };
}

export interface ActivateCliOptions {
  readonly json: boolean;
  readonly signInAgain: boolean;
}

export interface DoctorCliOptions {
  readonly json: boolean;
  /** Optional log file for the redacted recent-errors tail. */
  readonly logFile?: string;
}

export interface BackupCliOptions {
  readonly json: boolean;
  /** Backup destination directory; must not exist and must not overlap the root. */
  readonly to: string;
}

export interface InitTlsCliOptions {
  readonly json: boolean;
  /** Certificate output path; defaults to `<profile>/tls/server.crt`. */
  readonly certPath?: string;
  /** Key output path; defaults to `<profile>/tls/server.key` (mode 0600). */
  readonly keyPath?: string;
}

const INIT_TLS_USAGE = "Usage: poracode-server init-tls [--json] [--cert <path>] [--key <path>]";

export function parseInitTlsCliOptions(args: readonly string[]): InitTlsCliOptions {
  let json = false;
  let certPath: string | undefined;
  let keyPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--json") {
      json = true;
    } else if (argument === "--cert" || argument === "--key") {
      const value = args[index + 1];
      if (value === undefined) throw new Error(INIT_TLS_USAGE);
      if (argument === "--cert") certPath = value;
      else keyPath = value;
      index += 1;
    } else {
      throw new Error(INIT_TLS_USAGE);
    }
  }
  return { json, ...(certPath ? { certPath } : {}), ...(keyPath ? { keyPath } : {}) };
}

const PAIR_USAGE = "Usage: poracode-server pair [--json] [--scope viewer|operator]";

export interface PairCliOptions {
  readonly json: boolean;
  readonly scope?: "operator" | "viewer";
}

export function parsePairCliOptions(args: readonly string[]): PairCliOptions {
  let json = false;
  let scope: "operator" | "viewer" | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--json") {
      json = true;
    } else if (argument === "--scope") {
      const value = args[index + 1];
      if (value !== "viewer" && value !== "operator") throw new Error(PAIR_USAGE);
      scope = value;
      index += 1;
    } else {
      throw new Error(PAIR_USAGE);
    }
  }
  return { json, ...(scope ? { scope } : {}) };
}

export interface TuiCliOptions {
  readonly continue?: boolean;
  readonly sessionId?: string;
  readonly prompt?: string;
  readonly auto?: boolean;
  readonly directory?: string;
  /** Repositories of every new thread: `NAME_OR_ID[@BASE_BRANCH]`. */
  readonly repositories?: readonly string[];
  /** One-time pairing link of a remote host to pair with and open. */
  readonly pairingUrl?: string;
  /** Label for the server `--pair` saves. */
  readonly serverName?: string;
  /** A saved server's name or id to open instead of the local host. */
  readonly server?: string;
  /** Download and verify this install's TUI binary, then exit. */
  readonly prefetch?: boolean;
}

const TUI_USAGE =
  "Usage: poracode tui [--continue|-c] [--session ID] [--prompt TEXT] [--auto] [--repo NAME_OR_ID[@BASE_BRANCH] ...] [--pair LINK [--name NAME] | --server NAME] [DIRECTORY] | poracode tui --prefetch";

export function assertTuiTerminal(stdinIsTTY: boolean, stdoutIsTTY: boolean) {
  if (!stdinIsTTY || !stdoutIsTTY)
    throw new Error("poracode tui requires an interactive terminal.");
}

export function parseTuiCliOptions(args: readonly string[]): TuiCliOptions {
  const parsed = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      continue: { type: "boolean", short: "c" },
      session: { type: "string" },
      prompt: { type: "string" },
      auto: { type: "boolean" },
      repo: { type: "string", multiple: true },
      pair: { type: "string" },
      name: { type: "string" },
      server: { type: "string" },
      prefetch: { type: "boolean" },
    },
  });
  if (parsed.values.prefetch === true) {
    if (
      parsed.positionals.length > 0 ||
      parsed.values.continue !== undefined ||
      parsed.values.session !== undefined ||
      parsed.values.prompt !== undefined ||
      parsed.values.auto !== undefined ||
      parsed.values.repo !== undefined ||
      parsed.values.pair !== undefined ||
      parsed.values.name !== undefined ||
      parsed.values.server !== undefined
    )
      throw new Error(TUI_USAGE);
  }
  if (
    parsed.positionals.length > 1 ||
    parsed.values.session === "" ||
    parsed.positionals[0] === "" ||
    parsed.values.pair === "" ||
    parsed.values.server === "" ||
    parsed.values.name?.trim() === "" ||
    (parsed.values.pair !== undefined && parsed.values.server !== undefined) ||
    (parsed.values.name !== undefined && parsed.values.pair === undefined)
  )
    throw new Error(TUI_USAGE);
  if (parsed.values.repo) {
    checkRepositoryArguments(parsed.values.repo);
    if (parsed.values.continue || parsed.values.session !== undefined)
      throw new Error("--repo is for new threads. Remove --continue or --session.");
  }
  return {
    ...(parsed.values.continue !== undefined ? { continue: parsed.values.continue } : {}),
    ...(parsed.values.session !== undefined ? { sessionId: parsed.values.session } : {}),
    ...(parsed.values.prompt !== undefined ? { prompt: parsed.values.prompt } : {}),
    ...(parsed.values.auto !== undefined ? { auto: parsed.values.auto } : {}),
    ...(parsed.values.repo !== undefined ? { repositories: parsed.values.repo } : {}),
    ...(parsed.positionals[0] !== undefined ? { directory: parsed.positionals[0] } : {}),
    ...(parsed.values.pair !== undefined ? { pairingUrl: parsed.values.pair } : {}),
    ...(parsed.values.name !== undefined ? { serverName: parsed.values.name.trim() } : {}),
    ...(parsed.values.server !== undefined ? { server: parsed.values.server } : {}),
    ...(parsed.values.prefetch !== undefined ? { prefetch: parsed.values.prefetch } : {}),
  };
}

export function parseServerCliCommand(
  args: readonly string[],
  isInteractive = process.stdin.isTTY === true && process.stdout.isTTY === true,
): ServerCliCommand {
  if (args.length === 0) return isInteractive ? "tui" : "serve";
  if (args[0] === "completion") return "completion";
  if (
    [
      "providers",
      "run",
      "projects",
      "auth",
      "clients",
      "pairings",
      "plugins",
      "mcp",
      "sessions",
      "configure",
      "setup",
      "pair",
      "connect",
      "status",
      "service",
      "serve",
      "tui",
      "-p",
      "--print",
      "stop",
      "doctor",
      "logs",
      "activate",
      "backup",
      "init-tls",
      "upgrade",
      "update",
      "uninstall",
      "up",
      "install-command",
      "migrate-install",
      "install-activate",
    ].includes(args[0]!) &&
    ["--help", "-h"].includes(args.at(-1)!)
  )
    return "help";
  if (args.length === 1 && ["--help", "-h", "help"].includes(args[0]!)) return "help";
  // Truthful artifact version (plan D1/D3); must be checked before the serve
  // branch, which claims every leading `--` flag.
  if (args.length === 1 && ["--version", "-v", "version"].includes(args[0]!)) return "version";
  if (args[0] === "tui") return "tui";
  if (args[0] === "-p" || args[0] === "--print") return "print";
  // `serve` is the default command; its flags (and the bare `serve` keyword)
  // are validated here and re-parsed at dispatch (the established pattern).
  if (args[0] === "serve" || args[0]!.startsWith("--")) {
    parseServeCliOptions(args);
    return "serve";
  }
  if (
    [
      "providers",
      "projects",
      "run",
      "auth",
      "clients",
      "pairings",
      "plugins",
      "mcp",
      "sessions",
    ].includes(args[0]!)
  )
    return "admin";
  if (args[0] === "configure") return "configure";
  if (args[0] === "setup") {
    parseSetupCliOptions(args.slice(1));
    return "setup";
  }
  if (args[0] === "service") {
    parseServiceCliOptions(args.slice(1));
    return "service";
  }
  if (args[0] === "pair" || args[0] === "connect") {
    parsePairCliOptions(args.slice(1));
    return "pair-json";
  }
  if (args[0] === "status") {
    parseStatusCliOptions(args.slice(1));
    return "status-json";
  }
  if (args[0] === "activate") {
    parseActivateCliOptions(args.slice(1));
    return "activate";
  }
  if (args[0] === "doctor") {
    parseDoctorCliOptions(args.slice(1));
    return "doctor";
  }
  if (args[0] === "logs") {
    parseLogsCliOptions(args.slice(1));
    return "logs";
  }
  if (args[0] === "backup") {
    parseBackupCliOptions(args.slice(1));
    return "backup";
  }
  if (args[0] === "init-tls") {
    parseInitTlsCliOptions(args.slice(1));
    return "init-tls";
  }
  if (args[0] === "stop") {
    parseStopCliOptions(args.slice(1));
    return "stop";
  }
  if (args[0] === "upgrade") {
    parseUpgradeCliOptions(args.slice(1));
    return "upgrade";
  }
  if (args[0] === "update") {
    parseSelfUpdateCliOptions(args.slice(1));
    return "update";
  }
  if (args[0] === "uninstall") {
    parseUninstallCliOptions(args.slice(1));
    return "uninstall";
  }
  if (args[0] === "install-command") {
    if (args.length !== 1) throw new Error("Usage: poracode install-command");
    return "install-command";
  }
  if (args[0] === "migrate-install") {
    if (args.length !== 1) throw new Error("Usage: poracode migrate-install");
    return "migrate-install";
  }
  if (args[0] === "install-activate") {
    if (args.length !== 3) throw new Error("Usage: poracode install-activate PREFIX RELEASE");
    return "install-activate";
  }
  if (args[0] === "up") {
    parseUpCliOptions(args.slice(1));
    return "up";
  }
  throw new Error(
    "Usage: poracode [tui [--continue|-c] [--session ID] [--prompt TEXT] [--auto] [--repo NAME_OR_ID[@BASE_BRANCH] ...] [--pair LINK [--name NAME] | --server NAME] [DIRECTORY] | " +
      "-p|--print PROMPT [--provider PROVIDER] [--model MODEL] [--effort EFFORT] [--format text|json] [--directory PATH] [--repo NAME_OR_ID[@BASE_BRANCH] ...] | " +
      "serve [--open|--no-open] [--config PATH] [--host HOST] [--port PORT] | " +
      "setup | activate | doctor | logs | backup | init-tls | upgrade | pair | status | stop | --version | --help]",
  );
}

export function parseStopCliOptions(args: readonly string[]): { expectedPid?: number } {
  // Local to the pinned launcher/server release. Older parsers refuse this
  // option before shutdown; never retry with an unqualified profile stop.
  if (!args.length) return {};
  if (args.length === 2 && args[0] === "--if-pid" && /^[1-9]\d*$/u.test(args[1]!)) {
    const expectedPid = Number(args[1]);
    if (Number.isSafeInteger(expectedPid)) return { expectedPid };
  }
  throw new Error("Usage: poracode-server stop [--if-pid <positive-integer>]");
}

/** Deliberate activation flags; anything unknown is a usage error. */
export function parseActivateCliOptions(args: readonly string[]): ActivateCliOptions {
  let json = false;
  let signInAgain = false;
  for (const argument of args) {
    if (argument === "--json") json = true;
    else if (argument === "--sign-in-again") signInAgain = true;
    else throw new Error("Usage: poracode-server activate [--json] [--sign-in-again]");
  }
  return { json, signInAgain };
}

/** Read-only diagnostics flags; anything unknown is a usage error. */
export function parseDoctorCliOptions(args: readonly string[]): DoctorCliOptions {
  let json = false;
  let logFile: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--json") {
      json = true;
    } else if (argument === "--log-file") {
      const value = args[index + 1];
      if (value === undefined) {
        throw new Error("Usage: poracode-server doctor [--json] [--log-file <path>]");
      }
      logFile = value;
      index += 1;
    } else {
      throw new Error("Usage: poracode-server doctor [--json] [--log-file <path>]");
    }
  }
  return { json, ...(logFile !== undefined ? { logFile } : {}) };
}

/** Verified-backup flags; the destination is required, anything else is a usage error. */
export function parseBackupCliOptions(args: readonly string[]): BackupCliOptions {
  let json = false;
  let to: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--json") {
      json = true;
    } else if (argument === "--to") {
      const value = args[index + 1];
      if (value === undefined) {
        throw new Error("Usage: poracode-server backup --to <directory> [--json]");
      }
      to = value;
      index += 1;
    } else {
      throw new Error("Usage: poracode-server backup --to <directory> [--json]");
    }
  }
  if (to === undefined) {
    throw new Error("Usage: poracode-server backup --to <directory> [--json]");
  }
  return { json, to };
}
