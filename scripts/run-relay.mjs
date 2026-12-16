#!/usr/bin/env node

// Launches the staged native `poracode-relay` binary directly for `bun run relay`.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./lib/native-helper-prepare.mjs";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const RELAY_ENV_KEYS = Object.freeze([
  "PORACODE_RELAY_HOST",
  "PORACODE_RELAY_PORT",
  "PORACODE_RELAY_PUBLIC_BASE_URL",
  "PORACODE_RELAY_FORWARD_BASE_URL",
]);

/** Target directory id matching `scripts/prepare-relay.mjs` staging layout. */
export function relayTargetId(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") return "darwin-universal";
  if (platform === "win32") return `win32-${arch}`;
  if (platform === "linux") return `linux-${arch}`;
  throw new Error(`Unsupported platform for poracode-relay: ${platform}`);
}

export function relayExecutableName(platform = process.platform) {
  return platform === "win32" ? "poracode-relay.exe" : "poracode-relay";
}

/**
 * Locate the native `poracode-relay` binary: honor non-empty `PORACODE_RELAY_BIN`
 * first, otherwise resolve `resources/relay/<target>/poracode-relay[.exe]`.
 */
export function resolveRelayBinary({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  repoRoot = defaultRepoRoot,
  exists = existsSync,
} = {}) {
  const override = env.PORACODE_RELAY_BIN?.trim();
  if (override) {
    if (!exists(override)) {
      throw new Error(
        `poracode-relay binary not found at PORACODE_RELAY_BIN (${override}). Run bun run prepare:relay.`,
      );
    }
    return override;
  }

  const candidate = join(
    repoRoot,
    "resources",
    "relay",
    relayTargetId(platform, arch),
    relayExecutableName(platform),
  );
  if (!exists(candidate)) {
    throw new Error(`poracode-relay binary not found at ${candidate}. Run bun run prepare:relay.`);
  }
  return candidate;
}

export function buildRelayArgs(argv = process.argv.slice(2)) {
  return ["--serve", ...argv];
}

/**
 * Forward `PORACODE_RELAY_*` settings via environment (trimmed when non-empty;
 * empty/whitespace overrides are dropped so the binary uses its defaults).
 */
export function buildRelayEnv(env = process.env) {
  const nextEnv = { ...env };
  for (const key of RELAY_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length > 0) nextEnv[key] = trimmed;
    else delete nextEnv[key];
  }
  return nextEnv;
}

/**
 * Spawn `poracode-relay --serve` with inherited stdio, forward `SIGINT` /
 * `SIGTERM`, and return the child's exit code (1 on signal exit or spawn failure).
 */
export function runRelayCli({
  argv = process.argv.slice(2),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  repoRoot = defaultRepoRoot,
  exists = existsSync,
  spawnImpl = spawn,
  processObj = process,
  onError = (error) => {
    console.error(`[poracode-relay] ${error instanceof Error ? error.message : String(error)}`);
  },
} = {}) {
  let binaryPath;
  try {
    binaryPath = resolveRelayBinary({ env, platform, arch, repoRoot, exists });
  } catch (error) {
    onError(error);
    return Promise.resolve(1);
  }

  const args = buildRelayArgs(argv);
  const childEnv = buildRelayEnv(env);
  const child = spawnImpl(binaryPath, args, {
    env: childEnv,
    stdio: "inherit",
  });

  return new Promise((resolveExit) => {
    let settled = false;

    const forwardSignal = (signal) => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(signal);
        } catch {
          // Child may have exited between check and signal delivery.
        }
      }
    };
    const onSigint = () => forwardSignal("SIGINT");
    const onSigterm = () => forwardSignal("SIGTERM");

    const cleanup = () => {
      processObj.off("SIGINT", onSigint);
      processObj.off("SIGTERM", onSigterm);
      child.off("exit", onExit);
      child.off("error", onSpawnError);
    };

    const finish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveExit(code);
    };

    const onExit = (code) => {
      finish(code ?? 1);
    };

    const onSpawnError = (error) => {
      onError(error);
      finish(1);
    };

    processObj.on("SIGINT", onSigint);
    processObj.on("SIGTERM", onSigterm);
    child.once("exit", onExit);
    child.once("error", onSpawnError);
  });
}

if (isMain(import.meta.url)) {
  const exitCode = await runRelayCli();
  process.exit(exitCode);
}
