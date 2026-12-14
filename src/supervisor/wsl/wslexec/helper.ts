import { deployExecutablesToWslHome } from "../wslDeploy";
import { probeDistroArch } from "../runtime";
import { wslExecBinaryPath } from "./binary";
import { WSLEXEC_BINARY_NAME } from "./protocol";

export interface WslexecHelperOptions {
  deploy?: (
    distro: string,
    files: { src: string; relDest: string }[],
  ) => { linuxBaseDir: string } | null | Promise<{ linuxBaseDir: string } | null>;
  probeArch?: (distro: string) => Promise<"x64" | "arm64" | null>;
  helpersDir?: string;
}

/** Shared arch discovery and packaged-helper staging for wslexec modes. */
export async function stageWslexecHelper(
  distro: string,
  options: WslexecHelperOptions,
): Promise<{ linuxBinary: string }> {
  const probe = options.probeArch ?? ((name: string) => probeDistroArch(name));
  const arch = await probe(distro).catch(() => null);
  if (!arch) throw new Error(`WSL helper is unavailable for distro "${distro}".`);
  const binary = wslExecBinaryPath(arch, options.helpersDir);
  if (!binary) throw new Error(`WSL helper binary is missing for linux-${arch}.`);
  const deploy = options.deploy ?? deployExecutablesToWslHome;
  const deployed = await Promise.resolve(
    deploy(distro, [{ src: binary, relDest: `wslexec/${WSLEXEC_BINARY_NAME}` }]),
  ).catch(() => null);
  if (!deployed) throw new Error(`WSL helper could not be staged in distro "${distro}".`);
  return { linuxBinary: `${deployed.linuxBaseDir}/wslexec/${WSLEXEC_BINARY_NAME}` };
}
