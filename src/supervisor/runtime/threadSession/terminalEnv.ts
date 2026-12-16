import type { ProjectLocation } from "@/shared/contracts";
import { runNativeCommand } from "@/shared/native/runNativeCommand";
import { type AgentAdapter, getWslCommand } from "../../agents/base";

const GHOSTTY_TERM = "xterm-ghostty";
const FALLBACK_TERM = "xterm-256color";
const terminfoTermCache = new Map<string, string>();
const terminfoInFlight = new Map<string, Promise<string>>();

export type TerminalColorEnv = {
  TERM: string;
  COLORTERM: string;
};

function terminalTermCacheKey(location: ProjectLocation): string {
  if (location.kind === "wsl") return `wsl:${location.distro}`;
  return `host:${process.platform}`;
}

export function resolveTerminalColorEnv(location: ProjectLocation): TerminalColorEnv {
  const key = terminalTermCacheKey(location);
  const cached = terminfoTermCache.get(key);
  if (cached) {
    return { TERM: cached, COLORTERM: "truecolor" };
  }
  // PTY launch is synchronous. Return a safe term immediately and warm the
  // per-host/distro cache through the native one-shot path for later launches.
  void resolveTerminalColorEnvAsync(location).catch(() => undefined);
  return { TERM: FALLBACK_TERM, COLORTERM: "truecolor" };
}

async function execProbeAsync(command: string, args: readonly string[]): Promise<boolean> {
  try {
    await runNativeCommand(command, args, { timeout: 250, maxBuffer: 256 * 1024 });
    return true;
  } catch {
    return false;
  }
}

export async function resolveTerminalColorEnvAsync(
  location: ProjectLocation,
): Promise<TerminalColorEnv> {
  const key = terminalTermCacheKey(location);
  const cached = terminfoTermCache.get(key);
  if (cached) {
    return { TERM: cached, COLORTERM: "truecolor" };
  }
  let pending = terminfoInFlight.get(key);
  if (!pending) {
    pending = (async () => {
      let ok = false;
      if (location.kind === "wsl") {
        ok =
          process.platform === "win32" &&
          (await execProbeAsync(getWslCommand(), [
            "-d",
            location.distro,
            "--",
            "sh",
            "-lc",
            `infocmp -x ${GHOSTTY_TERM} >/dev/null 2>&1`,
          ]));
      } else if (process.platform !== "win32") {
        ok = await execProbeAsync("infocmp", ["-x", GHOSTTY_TERM]);
      }
      const term = ok ? GHOSTTY_TERM : FALLBACK_TERM;
      terminfoTermCache.set(key, term);
      return term;
    })().finally(() => {
      terminfoInFlight.delete(key);
    });
    terminfoInFlight.set(key, pending);
  }
  return { TERM: await pending, COLORTERM: "truecolor" };
}

const ITERM2_STATUS_ENV = {
  TERM_PROGRAM: "iTerm.app",
  TERM_PROGRAM_VERSION: "3.6.6",
};

export function getIterm2StatusL2TerminalEnv(input: {
  adapter: Pick<AgentAdapter, "partialL1" | "spoofsIterm2StatusEnv">;
  disableCliHookPlugin: boolean;
  cliHookEnvInjected: boolean;
}): Record<string, string> {
  // Partial-L1 CLIs have no hook-driven turn-finished signal, so OSC 9;4
  // progress stays load-bearing even while hook env is injected.
  if (input.adapter.partialL1) {
    return ITERM2_STATUS_ENV;
  }

  if (!input.adapter.spoofsIterm2StatusEnv) {
    return {};
  }

  if (!input.disableCliHookPlugin && input.cliHookEnvInjected) {
    return {};
  }

  return ITERM2_STATUS_ENV;
}
