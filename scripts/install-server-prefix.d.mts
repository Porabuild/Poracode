/**
 * Type surface for `install-server-prefix.mjs`, which
 * `src/server/assemble-server-tarball.test.ts` imports typed.
 */
export interface InstallServerPrefixOptions {
  /** Assembled `poracode-server-*.tar.gz` to install. */
  tarball: string;
  /** Prefix receiving `<prefix>/releases/<id>/` and the `<prefix>/current` symlink. */
  prefix: string;
  /** Explicit release directory name; defaults to a timestamp id. */
  releaseId?: string;
}

export interface InstallServerPrefixResult {
  prefix: string;
  releaseDir: string;
  current: string;
}

export declare function installServerPrefix(
  options: InstallServerPrefixOptions,
): InstallServerPrefixResult;
