import { WslBridgeClient, type WslLocation } from "../bridge/client";
import type { WslBridgeServer } from "../bridge";
import { WslfsClient } from "./client";
import { WSLFS_UNIMPLEMENTED_VERBS, type WslfsResponse } from "./protocol";

/**
 * Drop-in `WslBridgeClient` that routes supported filesystem verbs through
 * the distro-local `poracode-wslfs` binary — where every path resolution is
 * handle-contained inside the distro namespace — and falls back to the
 * bridge per request when the daemon is unavailable, unimplemented, or
 * erroring in ways the bridge would answer differently.
 *
 * Fallback honesty rules (the migration contract):
 *
 *   - `undefined` from the native client (cannot stage/start/probe) → bridge.
 *   - `EUNIMPLEMENTED`/`EDAEMON`/`ETIMEOUT`/`EDISPOSED` → bridge. A timeout
 *     can mean the operation is still running in a dying daemon, so the
 *     bridge retry must be idempotent-safe: mutations that timed out surface
 *     their error to the caller instead of double-applying. In practice the
 *     verbs routed here are all idempotent or existence-checked by the
 *     caller, and the timeout kills the daemon before the fallback runs.
 *   - `EPROTOCOL` pins the distro unsupported inside the client, so the
 *     bridge path is permanent until the next staging refresh.
 *   - Real operation errors (ESCAPE, ELOOP, EEXIST, EMTIME, ENOENT…) are
 *     rethrown as ErrnoExceptions exactly as the bridge would have thrown
 *     them — consumers branch on those codes and must not observe a
 *     different vocabulary.
 */

function asNodeErr(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

const FALLBACK_CODES = new Set(["EUNIMPLEMENTED", "EDAEMON", "EDISPOSED", "EUNAVAIL"]);

/**
 * Translate a bridge-style absolute path into the root-relative form the
 * contained service expects. Returns `undefined` when the path is not under
 * the root — the bridge would have answered such requests with ESCAPE, so
 * the fallback produces identical behavior rather than trusting the client.
 */
function relativeToRoot(projectRoot: string, absolutePath: string): string | undefined {
  const root = projectRoot.replace(/\/+$/u, "") || "/";
  if (absolutePath === root) return "";
  const prefix = root === "/" ? "/" : `${root}/`;
  if (!absolutePath.startsWith(prefix)) return undefined;
  return absolutePath.slice(prefix.length);
}

export class WslfsRoutingClient extends WslBridgeClient {
  constructor(
    server: WslBridgeServer,
    private readonly wslfs: WslfsClient,
  ) {
    super(server);
  }

  /** Attempt one native verb. `undefined` means: fall back to the bridge. */
  private async native(
    distro: string,
    kind: string,
    fields: Record<string, unknown>,
  ): Promise<WslfsResponse | undefined> {
    if (WSLFS_UNIMPLEMENTED_VERBS.has(kind) || !this.wslfs.isSupported(distro)) {
      return undefined;
    }
    const response = await this.wslfs.request(distro, kind, fields).catch(() => undefined);
    if (!response) return undefined;
    if (response.code && FALLBACK_CODES.has(response.code)) return undefined;
    return response;
  }

  /** Throw the bridge-shaped error for a native error response. */
  private throwIfError(response: WslfsResponse): void {
    if (!response.error) return;
    throw asNodeErr(response.code ?? "EIO", response.error);
  }

  override async readdir(
    location: WslLocation,
    absolutePath: string,
    options?: { includeChildCount?: boolean },
  ): Promise<{ entries: import("../bridge/client").WslDirEntry[] }> {
    const rel = relativeToRoot(location.linuxPath, absolutePath);
    if (rel !== undefined) {
      const response = await this.native(location.distro, "readdir", {
        projectRoot: location.linuxPath,
        path: rel,
        includeChildCount: Boolean(options?.includeChildCount),
      });
      if (response?.result) {
        const entries = (response.result.entries ?? []) as {
          name: string;
          type: "file" | "directory" | "symlink" | "other";
          isDirectoryLink?: boolean;
          hasChildren?: boolean;
        }[];
        return { entries };
      }
      if (response) this.throwIfError(response);
    }
    return super.readdir(location, absolutePath, options);
  }

  override async stat(
    location: WslLocation,
    paths: string[],
    options?: { follow?: boolean },
  ): Promise<{ stats: import("../bridge/client").WslStatResult[] }> {
    // wslfs stats one path per request; the batch fans out concurrently
    // over the same pipe. Any path outside the root — or any daemon-level
    // failure — drops the whole batch to the bridge so results never mix
    // resolution authorities within one answer.
    const rels = paths.map((p) => relativeToRoot(location.linuxPath, p));
    if (rels.every((rel) => rel !== undefined)) {
      const responses = await Promise.all(
        rels.map((rel) =>
          this.native(location.distro, "stat", {
            projectRoot: location.linuxPath,
            path: rel,
            follow: Boolean(options?.follow ?? true),
          }),
        ),
      );
      if (responses.every((response) => response !== undefined)) {
        const stats = responses.map((response, index) => {
          const path = paths[index] ?? "";
          if (!response) throw asNodeErr("EIO", "wslfs stat vanished");
          if (response.error) {
            // The bridge reports per-path errors inside the result rather
            // than failing the batch; mirror that with exists:false entries
            // carrying the code.
            return { path, exists: false, code: response.code ?? "EIO" };
          }
          const result = response.result ?? {};
          const code = typeof result.code === "string" ? result.code : undefined;
          if (result.exists !== true) {
            return { path, exists: false, ...(code ? { code } : {}) };
          }
          const kind = result.kind as string | undefined;
          return {
            path,
            exists: true,
            isDirectory: kind === "directory",
            isFile: kind === "file",
            isSymlink: result.isSymlink === true,
            ...(typeof result.size === "number" ? { size: result.size } : {}),
            ...(typeof result.mtimeMs === "number" ? { mtimeMs: result.mtimeMs } : {}),
          };
        });
        return { stats };
      }
    }
    return super.stat(location, paths, options);
  }

  override async readFile(
    location: WslLocation,
    absolutePath: string,
    options?: { maxBytes?: number },
  ): Promise<import("../bridge/client").WslReadFileResult> {
    const rel = relativeToRoot(location.linuxPath, absolutePath);
    if (rel !== undefined) {
      const response = await this.native(location.distro, "read", {
        projectRoot: location.linuxPath,
        path: rel,
        maxBytes: options?.maxBytes ?? 0,
      });
      if (response?.result) {
        const result = response.result as {
          tooLarge?: boolean;
          size: number;
          mtimeMs?: number;
          contentBase64?: string;
        };
        if (result.tooLarge === true) {
          return { tooLarge: true, size: result.size, mtimeMs: result.mtimeMs ?? 0 };
        }
        return {
          size: result.size,
          mtimeMs: result.mtimeMs ?? 0,
          contentBase64: result.contentBase64 ?? "",
        };
      }
      if (response) this.throwIfError(response);
    }
    return super.readFile(location, absolutePath, options);
  }

  override async writeFile(
    location: WslLocation,
    absolutePath: string,
    content: Buffer,
    options?: { expectedMtimeMs?: number },
  ): Promise<import("../bridge/client").WslWriteFileResult> {
    const rel = relativeToRoot(location.linuxPath, absolutePath);
    if (rel !== undefined) {
      const response = await this.native(location.distro, "write", {
        projectRoot: location.linuxPath,
        path: rel,
        contentBase64: content.toString("base64"),
        expectedMtimeMs: options?.expectedMtimeMs,
      });
      if (response?.result) {
        const result = response.result as { mtimeMs: number; size: number };
        return { mtimeMs: result.mtimeMs, size: result.size };
      }
      if (response) this.throwIfError(response);
    }
    return super.writeFile(location, absolutePath, content, options);
  }

  override async writeNewFile(
    location: WslLocation,
    absolutePath: string,
    content: Buffer,
  ): Promise<import("../bridge/client").WslWriteFileResult> {
    const rel = relativeToRoot(location.linuxPath, absolutePath);
    if (rel !== undefined) {
      const response = await this.native(location.distro, "writeNew", {
        projectRoot: location.linuxPath,
        path: rel,
        contentBase64: content.toString("base64"),
      });
      if (response?.result) {
        const result = response.result as { mtimeMs: number; size: number };
        return { mtimeMs: result.mtimeMs, size: result.size };
      }
      if (response) this.throwIfError(response);
    }
    return super.writeNewFile(location, absolutePath, content);
  }

  override async mkdir(
    location: WslLocation,
    absolutePath: string,
    options?: { recursive?: boolean },
  ): Promise<void> {
    const rel = relativeToRoot(location.linuxPath, absolutePath);
    if (rel !== undefined) {
      const response = await this.native(location.distro, "mkdir", {
        projectRoot: location.linuxPath,
        path: rel,
        recursive: Boolean(options?.recursive),
      });
      if (response?.result) return;
      if (response) this.throwIfError(response);
      if (!response) return super.mkdir(location, absolutePath, options);
      return;
    }
    return super.mkdir(location, absolutePath, options);
  }

  override async rm(
    location: WslLocation,
    absolutePath: string,
    options?: { recursive?: boolean; force?: boolean },
  ): Promise<void> {
    const rel = relativeToRoot(location.linuxPath, absolutePath);
    if (rel !== undefined) {
      const response = await this.native(location.distro, "rm", {
        projectRoot: location.linuxPath,
        path: rel,
        recursive: Boolean(options?.recursive),
        force: Boolean(options?.force),
      });
      if (response?.result) return;
      if (response) this.throwIfError(response);
      if (!response) return super.rm(location, absolutePath, options);
      return;
    }
    return super.rm(location, absolutePath, options);
  }

  override async rename(
    location: WslLocation,
    fromAbsolute: string,
    toAbsolute: string,
  ): Promise<void> {
    const from = relativeToRoot(location.linuxPath, fromAbsolute);
    const to = relativeToRoot(location.linuxPath, toAbsolute);
    if (from !== undefined && to !== undefined) {
      const response = await this.native(location.distro, "rename", {
        projectRoot: location.linuxPath,
        from,
        to,
      });
      if (response?.result) return;
      if (response) this.throwIfError(response);
      if (!response) return super.rename(location, fromAbsolute, toAbsolute);
      return;
    }
    return super.rename(location, fromAbsolute, toAbsolute);
  }

  override async home(location: WslLocation): Promise<{ home: string }> {
    // The daemon answers from its own environment — the truest `$HOME` the
    // distro has — with no project root involved.
    const response = await this.native(location.distro, "home", {});
    if (response?.result && typeof response.result.home === "string") {
      return { home: response.result.home };
    }
    if (response?.error) this.throwIfError(response);
    return super.home(location);
  }
}

export { WslfsClient } from "./client";
export { WSLFS_PROTOCOL_VERSION, WSLFS_BINARY_NAME } from "./protocol";
