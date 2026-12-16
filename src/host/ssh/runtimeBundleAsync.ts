import { dirname, join } from "node:path";
import { SSH_RUNTIME_MANIFEST_VERSION } from "@/shared/sshRuntimeManifest";
import { RUNTIME_BUILD_SOURCE_HASH } from "@/shared/runtimeBuildIdentity";
import { readRuntimeBuildManifests } from "./runtimeBuildManifests";
import { runtimeStatSignatureAsync } from "./runtimeBundleFilesAsync";
import { readPreassembledSshRuntimeArchive } from "./runtimeArchive";
import { HostdSshTrustTransport } from "./nativeSshTrustTransport";
import {
  nativeRuntimeBundleRequest,
  runtimePackageJson,
  sshRuntimeVersion,
  type SshRuntimeBundle,
  type SshRuntimeBundleOptions,
} from "./runtimeBundleShared";

export interface SshRuntimeBundleAsyncOptions extends SshRuntimeBundleOptions {
  readonly preassembledArchiveDir?: string;
  readonly signal?: AbortSignal;
}

export interface SshRuntimeBundleAsyncResult extends SshRuntimeBundle {
  readonly source: "preassembled" | "staged";
}

/** Builds, verifies, caches and archives the runtime entirely in native hostd. */
export async function ensureSshRuntimeBundleAsync(
  options: SshRuntimeBundleAsyncOptions,
): Promise<SshRuntimeBundleAsyncResult> {
  const preassembled = await readPreassembledSshRuntimeArchive(
    options.preassembledArchiveDir,
    options.signal,
  );
  if (preassembled.bundle) return { ...preassembled.bundle, source: "preassembled" };
  options.signal?.throwIfAborted();

  const build = readRuntimeBuildManifests(options.mainBundleDir);
  const runtimePackage = runtimePackageJson(build.dependencies);
  const key = JSON.stringify([
    SSH_RUNTIME_MANIFEST_VERSION,
    RUNTIME_BUILD_SOURCE_HASH,
    build.digest,
    options.mainBundleDir,
    options.agentPluginsDir,
    options.wslHelpersDir,
    options.bundledSkillsDir ?? null,
    options.bundledPluginsDir ?? null,
    options.cacheDir,
    options.preassembledArchiveDir ?? null,
  ]);
  const ptyJobOwner = build.resources.some((resource) => resource.kind === "pty-job-owner")
    ? join(dirname(options.wslHelpersDir), "pty-job-owner")
    : undefined;
  const execd = build.resources.some((resource) => resource.kind === "execd")
    ? join(dirname(options.wslHelpersDir), "execd")
    : undefined;
  const signature = await runtimeStatSignatureAsync(
    [
      ...build.manifestFiles.map((file) => join(options.mainBundleDir, file)),
      ...build.files.map((file) => join(options.mainBundleDir, file.path)),
      options.agentPluginsDir,
      options.wslHelpersDir,
      ...(ptyJobOwner ? [ptyJobOwner] : []),
      ...(execd ? [execd] : []),
      ...(options.bundledSkillsDir ? [options.bundledSkillsDir] : []),
      ...(options.bundledPluginsDir ? [options.bundledPluginsDir] : []),
    ],
    runtimePackage,
    options.signal,
  );
  const transport = new HostdSshTrustTransport();
  try {
    const built = await transport.invoke<{
      archivePath: string;
      hash: string;
      archiveSha256: string;
    }>(
      "host.ssh.bundle.build",
      nativeRuntimeBundleRequest(options, build, runtimePackage, key, signature),
      options.signal,
    );
    return { ...built, version: sshRuntimeVersion(), source: "staged" };
  } finally {
    await transport.dispose();
  }
}
