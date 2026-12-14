import { randomUUID } from "node:crypto";
import { runNativeCommand } from "@/shared/native/runNativeCommand";
import { parseNodeMajor } from "../../runtime/pinnedNode";
import { getWslCommand } from "../../agents/base";

export type LinuxArch = "x64" | "arm64";

export interface NodeProbeOptions {
  signal?: AbortSignal;
}

/**
 * Run `command -v node && node --version` through the user's login shell.
 * Login shells source `.bashrc`/`.zshrc` which load nvm/fnm, so this
 * surfaces the user's nvm-default node even when /bin/sh's PATH wouldn't
 * find it. Returns null when no node is found.
 */
export async function probeUserNode(
  distro: string,
  options?: NodeProbeOptions,
): Promise<{ nodePath: string; version: string } | null> {
  const commands = ["command -v node", "node --version 2>/dev/null"];
  const [pathResult, versionResult] = await batchWslCommandsForBootstrap(
    distro,
    commands,
    options?.signal,
  );

  const nodePath = (pathResult?.stdout ?? "").trim();
  const versionRaw = (versionResult?.stdout ?? "").trim();
  if (!nodePath || !nodePath.startsWith("/")) return null;
  if (!versionRaw.startsWith("v")) return null;
  const version = versionRaw.slice(1).split(/\s/)[0] ?? "";
  if (!parseNodeMajor(version)) return null;
  return { nodePath, version };
}

export async function probeDistroArch(
  distro: string,
  signal?: AbortSignal,
): Promise<LinuxArch | null> {
  const [archResult] = await batchWslCommandsForBootstrap(distro, ["uname -m"], signal);
  const out = (archResult?.stdout ?? "").trim();
  if (out === "x86_64" || out === "amd64") return "x64";
  if (out === "aarch64" || out === "arm64") return "arm64";
  return null;
}

export async function batchWslCommandsForBootstrap(
  distro: string,
  commands: string[],
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string }[]> {
  const token = `__PORACODE_BOOTSTRAP_${randomUUID().replaceAll("-", "")}__`;
  const script = commands
    .map(
      (cmd, index) =>
        `printf '\\n%s\\n' '${token}:${String(index)}:start'; ` +
        `(${cmd}) 2>/dev/null; printf '\\n%s\\n' '${token}:${String(index)}:end'`,
    )
    .join("\n");
  try {
    const { stdout } = await runNativeCommand(
      getWslCommand(),
      ["-d", distro, "--", "/bin/bash", "-l", "-i", "-c", script],
      {
        timeout: 15_000,
        ...(signal ? { signal } : {}),
      },
    );
    return parseBootstrapBatchOutput(stdout, token, commands.length);
  } catch {
    return commands.map(() => ({ ok: false, stdout: "" }));
  }
}

/**
 * Parse only bytes between command-specific markers. Interactive login shells
 * may print arbitrary rc-file banners before the first command; treating that
 * noise as command zero can corrupt architecture and Node probes.
 */
export function parseBootstrapBatchOutput(
  stdout: string,
  token: string,
  commandCount: number,
): { ok: boolean; stdout: string }[] {
  const lines = stdout.split(/\r?\n/u);
  return Array.from({ length: commandCount }, (_, index) => {
    const start = `${token}:${String(index)}:start`;
    const end = `${token}:${String(index)}:end`;
    const startIndex = lines.findIndex((line) => line.trim() === start);
    if (startIndex < 0) return { ok: false, stdout: "" };
    const endOffset = lines.slice(startIndex + 1).findIndex((line) => line.trim() === end);
    if (endOffset < 0) return { ok: false, stdout: "" };
    const raw = lines
      .slice(startIndex + 1, startIndex + 1 + endOffset)
      .join("\n")
      .trim();
    return { ok: raw.length > 0, stdout: raw };
  });
}

export async function resolveWslHomeDirectoryForBootstrap(
  distro: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const { stdout } = await runNativeCommand(
      getWslCommand(),
      ["-d", distro, "--", "sh", "-lc", 'printf %s "$HOME"'],
      {
        timeout: 5_000,
        ...(signal ? { signal } : {}),
      },
    );
    const home = (stdout ?? "")
      .split(/\r?\n/g)
      .map((line) => line.trim())
      .findLast((line) => line.length > 0);
    return home;
  } catch {
    return undefined;
  }
}
