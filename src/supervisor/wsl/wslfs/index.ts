import type {
  WslLocation,
  WslDirEntry,
  WslStatResult,
  WslFindEntry,
  WslReadFileResult,
  WslWriteFileResult,
} from "../bridge/client";
import { WslfsClient } from "./client";
import type { WslfsRequest, WslfsVerb } from "./protocol";

function failure(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

// Do not normalize across ".." or symlinks. Rust resolves every component
// relative to a pinned project handle inside the requested distro.
function relative(location: WslLocation, absolute: string): string {
  const clean = (path: string) =>
    "/" +
    path
      .split("/")
      .filter((part) => part && part !== ".")
      .join("/");
  const root = clean(location.linuxPath);
  const path = clean(absolute);
  const prefix = root === "/" ? "/" : root + "/";
  if (
    !absolute.startsWith("/") ||
    !location.linuxPath.startsWith("/") ||
    (path !== root && !path.startsWith(prefix)) ||
    path.split("/").includes("..")
  ) {
    throw failure("ESCAPE", "Path escapes the WSL project root.");
  }
  return path === root ? "" : path.slice(prefix.length);
}

type Fields = Omit<WslfsRequest, "protocolVersion" | "id" | "kind">;

/** Files are served only by the distro-local Rust daemon. In particular
 * no transport error is permission to issue a second write. */
export class WslFilesystem {
  constructor(private readonly fs: Pick<WslfsClient, "request">) {}

  private async invoke<T>(location: WslLocation, kind: WslfsVerb, fields: Fields): Promise<T> {
    const reply = await this.fs.request(
      location.distro,
      kind,
      kind === "home" ? {} : { ...fields, projectRoot: location.linuxPath },
    );
    if (!reply)
      throw failure(
        "EUNAVAIL",
        "Native WSL filesystem unavailable. Prepare the WSL helpers and restart the supervisor.",
      );
    if (reply.error || reply.code)
      throw failure(reply.code ?? "EIO", reply.error ?? "WSL filesystem operation failed.");
    if (!reply.result) throw failure("EPROTOCOL", "Native WSL filesystem returned no result.");
    return reply.result as T;
  }

  async readdir(
    location: WslLocation,
    absolute: string,
    options?: { includeChildCount?: boolean },
  ): Promise<{ entries: WslDirEntry[] }> {
    return this.invoke(location, "readdir", {
      path: relative(location, absolute),
      includeChildCount: !!options?.includeChildCount,
    });
  }
  async stat(
    location: WslLocation,
    paths: string[],
    options?: { follow?: boolean },
  ): Promise<{ stats: WslStatResult[] }> {
    const relativePaths = paths.map((path) => relative(location, path));
    const stats: WslStatResult[] = [];
    // Limit outstanding work on the shared pipe for large directory listings.
    for (let i = 0; i < paths.length; i += 32) {
      stats.push(
        ...(await Promise.all(
          relativePaths.slice(i, i + 32).map(async (rel, index): Promise<WslStatResult> => {
            const path = paths[i + index]!;
            try {
              const row = await this.invoke<{
                exists: boolean;
                kind?: string;
                isSymlink?: boolean;
                size?: number;
                mtimeMs?: number;
                code?: string;
              }>(location, "stat", { path: rel, follow: options?.follow ?? true });
              if (!row.exists) return { path, exists: false, code: row.code ?? "ENOENT" };
              return {
                path,
                exists: true,
                isDirectory: row.kind === "directory",
                isFile: row.kind === "file",
                isSymlink: !!row.isSymlink,
                ...(row.size === undefined ? {} : { size: row.size }),
                ...(row.mtimeMs === undefined ? {} : { mtimeMs: row.mtimeMs }),
              };
            } catch (error) {
              const code = (error as NodeJS.ErrnoException)?.code;
              if (
                !code ||
                [
                  "EUNAVAIL",
                  "ETIMEOUT",
                  "EDISPOSED",
                  "EPROTOCOL",
                  "EDAEMON",
                  "EUNIMPLEMENTED",
                ].includes(code)
              )
                throw error;
              return { path, exists: false, code };
            }
          }),
        )),
      );
    }
    return { stats };
  }
  async find(
    location: WslLocation,
    options: {
      root?: string;
      maxEntries: number;
      ignore?: string[];
      fileName?: string;
      newestFirst?: boolean;
    },
  ): Promise<{ entries: WslFindEntry[]; truncated: boolean }> {
    const { root, ...rest } = options;
    return this.invoke(location, "find", {
      ...rest,
      path: relative(location, root ?? location.linuxPath),
    });
  }
  async readFile(
    location: WslLocation,
    absolute: string,
    options?: { maxBytes?: number },
  ): Promise<WslReadFileResult> {
    return this.invoke(location, "read", { ...options, path: relative(location, absolute) });
  }
  async writeFile(
    location: WslLocation,
    absolute: string,
    content: Buffer,
    options?: { expectedMtimeMs?: number },
  ): Promise<WslWriteFileResult> {
    return this.invoke(location, "write", {
      ...options,
      path: relative(location, absolute),
      contentBase64: content.toString("base64"),
    });
  }
  async writeNewFile(
    location: WslLocation,
    absolute: string,
    content: Buffer,
  ): Promise<WslWriteFileResult> {
    return this.invoke(location, "writeNew", {
      path: relative(location, absolute),
      contentBase64: content.toString("base64"),
    });
  }
  async mkdir(
    location: WslLocation,
    absolute: string,
    options?: { recursive?: boolean },
  ): Promise<void> {
    await this.invoke(location, "mkdir", { ...options, path: relative(location, absolute) });
  }
  async rm(
    location: WslLocation,
    absolute: string,
    options?: { recursive?: boolean; force?: boolean },
  ): Promise<void> {
    await this.invoke(location, "rm", { ...options, path: relative(location, absolute) });
  }
  async rename(location: WslLocation, from: string, to: string): Promise<void> {
    await this.move(location, "rename", from, to);
  }
  async moveNoReplace(location: WslLocation, from: string, to: string): Promise<void> {
    await this.move(location, "moveNoReplace", from, to);
  }
  private async move(
    location: WslLocation,
    kind: "rename" | "moveNoReplace",
    source: string,
    target: string,
  ) {
    const from = relative(location, source),
      to = relative(location, target);
    if (!from || !to) throw failure("ESCAPE", "rename endpoints must stay within projectRoot");
    await this.invoke(location, kind, { from, to });
  }
  home(location: WslLocation): Promise<{ home: string }> {
    return this.invoke(location, "home", {});
  }
}
export { WslfsClient };
export { WSLFS_PROTOCOL_VERSION, WSLFS_BINARY_NAME } from "./protocol";
