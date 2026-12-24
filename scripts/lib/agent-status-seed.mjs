import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const AGENT_STATUS_SEED_ENV = "PORACODE_DEV_AGENT_STATUS_SEED";

const INSTALLED_PROFILES = [".poracode", ".poracode-nightly"];

/**
 * Point a development host at the agents the installed app already found, so it
 * lists them without waiting for its own discovery. A value that is already set
 * wins; an empty one starts without agents.
 */
export function agentStatusSeedEnv(env = process.env, home = homedir()) {
  if (env[AGENT_STATUS_SEED_ENV] !== undefined) return {};
  let newest;
  for (const profile of INSTALLED_PROFILES) {
    const path = join(home, `${profile}.host-v1`, "cache", "agent-status-cache.json");
    const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (modified !== undefined && !(newest?.modified >= modified)) newest = { path, modified };
  }
  return newest ? { [AGENT_STATUS_SEED_ENV]: newest.path } : {};
}
