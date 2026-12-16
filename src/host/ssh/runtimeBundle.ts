import { join } from "node:path";
import { SSH_RUNTIME_MANIFEST_VERSION } from "@/shared/sshRuntimeManifest";
import { RUNTIME_BUILD_SOURCE_HASH } from "@/shared/runtimeBuildIdentity";
import { runtimeStatSignature } from "./runtimeBundleFiles";
import { readRuntimeBuildManifests } from "./runtimeBuildManifests";
import { invokeHostdSshSync } from "./nativeSshTrustTransport";
import {
  nativeRuntimeBundleRequest,
  runtimePackageJson,
  sshRuntimeVersion,
  type SshRuntimeBundle,
  type SshRuntimeBundleOptions,
} from "./runtimeBundleShared";

export type { SshRuntimeBundle, SshRuntimeBundleOptions } from "./runtimeBundleShared";

/** Build or retrieve the content-addressed SSH payload through native hostd. */
export function ensureSshRuntimeBundle(options: SshRuntimeBundleOptions): SshRuntimeBundle {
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
  ]);
  const signature = runtimeStatSignature(
    [
      ...build.manifestFiles.map((file) => join(options.mainBundleDir, file)),
      ...build.files.map((file) => join(options.mainBundleDir, file.path)),
      options.agentPluginsDir,
      options.wslHelpersDir,
      ...(build.resources.some((resource) => resource.kind === "pty-job-owner")
        ? [join(options.wslHelpersDir, "..", "pty-job-owner")]
        : []),
      ...(build.resources.some((resource) => resource.kind === "execd")
        ? [join(options.wslHelpersDir, "..", "execd")]
        : []),
      ...(options.bundledSkillsDir ? [options.bundledSkillsDir] : []),
      ...(options.bundledPluginsDir ? [options.bundledPluginsDir] : []),
    ],
    runtimePackage,
  );
  const result = invokeHostdSshSync<{
    archivePath: string;
    hash: string;
    archiveSha256: string;
  }>(
    "host.ssh.bundle.build",
    nativeRuntimeBundleRequest(options, build, runtimePackage, key, signature),
  );
  return { ...result, version: sshRuntimeVersion() };
}
