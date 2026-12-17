/**
 * Runs inside WSL (login-shell `node` invocation) to execute the Claude Agent SDK
 * with a Linux `claude` path. Prints one JSON object on stdout:
 * `{ "slashCommands": AgentSlashCommand[], "fastAvailable"?: boolean }`.
 *
 * Args: <claudePath> <timeoutMs> [<fastModeCachePath>]. When the cache path is
 * given (a `/mnt/c/...` mount of the host cache), fast-mode availability is
 * probed once per account and shared with the native path.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { AsyncPromptQueue } from "./promptQueue";
import { resolveFastAvailability } from "./fastModeProbe";
import { CLAUDE_SDK_CLI_PARITY_ENV } from "./sdkCliParity";
import { spawnClaudeProbeProcess } from "./sdkProbeProcess";
import { claudeCapabilitiesFromSdkModels } from "./models";
import { mapClaudeSlashCommands } from "./slashCommands";

/** Best-effort lookup of SDK-registered skill names; falls back to plain slash commands on error. */
async function readSkillNames(runtime: {
  reloadSkills: () => Promise<{ skills: readonly { name: string }[] }>;
}): Promise<Set<string> | undefined> {
  try {
    const { skills } = await runtime.reloadSkills();
    return new Set(skills.map((skill) => skill.name));
  } catch {
    return undefined;
  }
}

async function main() {
  const claudePath = process.argv[2];
  const timeoutMs = Math.min(Math.max(Number(process.argv[3]) || 12_000, 3000), 60_000);
  const cachePath = process.argv[4]?.trim() || undefined;

  if (!claudePath?.trim()) {
    console.error(JSON.stringify({ error: "missing_claude_path" }));
    process.exitCode = 2;
    return;
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const queue = new AsyncPromptQueue();

  try {
    const q = query({
      prompt: queue,
      options: {
        abortController: abort,
        pathToClaudeCodeExecutable: claudePath,
        persistSession: false,
        cwd: "/tmp",
        // Defaults under the distro login env, so a value set there still wins.
        env: { ...CLAUDE_SDK_CLI_PARITY_ENV, ...process.env },
        settingSources: ["user", "project", "local"],
        allowedTools: [],
        stderr: () => {},
        spawnClaudeCodeProcess: spawnClaudeProbeProcess,
      },
    });

    const init = await q.initializationResult();
    const slashCommands = mapClaudeSlashCommands(init.commands, await readSkillNames(q));
    const modelCapabilities = claudeCapabilitiesFromSdkModels(init.models);
    const fastAvailable = cachePath
      ? await resolveFastAvailability(q, queue, init.account?.email, cachePath)
      : undefined;

    const payload = {
      ...(modelCapabilities ?? {}),
      slashCommands,
      ...(fastAvailable !== undefined ? { fastAvailable } : {}),
    };
    console.log(JSON.stringify(payload));
    try {
      queue.close();
      q.close();
    } catch {
      // ignore
    }
    abort.abort();
  } catch (error) {
    console.error(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
  }
}

void main();
