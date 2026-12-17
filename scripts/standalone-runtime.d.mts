/**
 * Type surface for `standalone-runtime.mjs` (self-contained CLI archive
 * naming, native CLI layout, and sidecar metadata).
 */
export declare const STANDALONE_TARGETS: readonly string[];
export declare const STANDALONE_ARCHIVE_METADATA_VERSION: 1;
export declare const STANDALONE_ARCHIVE_KIND: "poracode-standalone-archive";
export declare const STANDALONE_RUNTIME_FORMAT_VERSION: 2;
export declare const STANDALONE_RUNTIME_LEGACY_FORMAT_VERSION: 1;
export declare const STANDALONE_RUNTIME_KIND: "poracode-standalone-runtime";

export declare function isWindowsTarget(target: string): boolean;
export declare function helperTargetId(target: string): string;
export declare function cliBinaryName(target: string): string;
export declare function standaloneCliRelativePath(target: string): string;
export declare function standaloneLauncherRelativePath(target: string): string;
export declare function standaloneArchiveName(version: string, target: string): string;
export declare function standaloneMetadataName(target: string): string;
export declare function sha256File(path: string): string;
export declare function assertStandaloneArchiveMetadata(value: unknown): unknown;
export declare function readStandaloneArchiveMetadata(path: string): unknown;
export declare function writeStandaloneArchiveMetadata(
  path: string,
  metadata: Record<string, unknown>,
): unknown;
export declare function renderSha256Sums(
  entries: readonly { readonly name: string; readonly sha256: string }[],
): string;
