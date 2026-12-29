export const DESKTOP_CLI_MANIFEST_VERSION: 2;
export const DESKTOP_CLI_RESOURCE_DIRECTORIES: Readonly<Record<string, string>>;

export interface DesktopCliBundle {
  readonly formatVersion: 2;
  readonly runtime: "native";
  readonly platform: NodeJS.Platform;
  readonly channel: "stable" | "nightly";
  readonly commandName: "poracode" | "poracode-next";
  readonly appVersion: string;
  readonly executableName: string;
  /** Relative to the resources folder: `cli/<target>/poracode-cli[.exe]`. */
  readonly program: string;
  /** Only the launcher. Code signing covers the program. */
  readonly files: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
  readonly resourcesDir: string;
  readonly programPath: string;
}

export function readSelectedDesktopBundle(options: {
  readonly resourcesDir: string;
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
}): DesktopCliBundle;
