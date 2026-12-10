// Shared real-helper fixture for Vitest suites that exercise the native
// `poracode-git-helper` binary. This module is test-only: it resolves and
// probes an already-built helper and never compiles Rust from a unit shard.
//
// The compatibility contract is the `--hello` handshake: helperVersion must be
// at least GIT_HELPER_MINIMUM_HELPER_VERSION and protocolVersion must match
// GIT_HELPER_PROTOCOL_VERSION. A stale 0.5.0 binary is not usable even though
// it may exist in an ambient staged directory.

import { gitNativeHelperBinaryCandidates, probeGitHelperHello } from "./gitExecWorkerClient";

/**
 * First already-built helper that passes the `--hello` compatibility probe.
 * Returns undefined when no compatible binary exists; callers skip the
 * real-helper suite in that case.
 */
export function findCompatibleGitHelper(): string | undefined {
  for (const candidate of gitNativeHelperBinaryCandidates()) {
    if (probeGitHelperHello(candidate)) return candidate;
  }
  return undefined;
}
