import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { WslFilesystem, WSLFS_PROTOCOL_VERSION } from "./index";
import type { WslfsResponse } from "./protocol";
const root = resolve(__dirname, "../../../../native");
const binary = process.env.PORACODE_WSLFS_TEST_BIN ?? join(root, "target/debug/poracode-wslfs");
// Run the real facade and native protocol on POSIX. EOF exercises receipt drain.
const fs = new WslFilesystem({
  async request(_distro, kind, fields) {
    if (!existsSync(binary))
      execFileSync("cargo", ["build", "--locked", "-p", "poracode-wslfs"], {
        cwd: root,
        timeout: 120000,
      });
    const request = { protocolVersion: WSLFS_PROTOCOL_VERSION, id: 1, kind, ...fields };
    return JSON.parse(
      execFileSync(binary, ["--serve-v2"], {
        input: JSON.stringify(request) + "\n",
        encoding: "utf8",
        timeout: 5000,
      }),
    ) as WslfsResponse;
  },
});
type Params = {
  projectRoot: string;
  path?: string;
  paths?: string[];
  from?: string | undefined;
  to?: string | undefined;
  contentBase64?: string;
  includeChildCount?: boolean;
  follow?: boolean;
  maxEntries?: number;
  ignore?: string[];
  root?: string | undefined;
  fileName?: string;
  newestFirst?: boolean;
  recursive?: boolean;
  force?: boolean;
};
export async function nativeFs(
  kind: string,
  args: Params,
): Promise<{ status: number; body: unknown }> {
  const loc = { kind: "wsl" as const, linuxPath: args.projectRoot, uncPath: "", distro: "fixture" };
  const path = args.path ?? loc.linuxPath;
  async function run() {
    switch (kind) {
      case "readdir":
        return fs.readdir(loc, path, { includeChildCount: !!args.includeChildCount });
      case "stat":
        return fs.stat(loc, args.paths ?? [], { follow: !!args.follow });
      case "read":
        return fs.readFile(loc, path);
      case "write":
        return fs.writeFile(loc, path, Buffer.from(args.contentBase64 ?? "", "base64"));
      case "find":
        return fs.find(loc, {
          ...(args.root === undefined ? {} : { root: args.root }),
          ...(args.ignore === undefined ? {} : { ignore: args.ignore }),
          ...(args.newestFirst === undefined ? {} : { newestFirst: args.newestFirst }),
          ...(args.fileName === undefined ? {} : { fileName: args.fileName }),
          maxEntries: args.maxEntries ?? 50000,
        });
      case "rename":
        return fs.rename(loc, args.from!, args.to!);
      case "move-no-replace":
        return fs.moveNoReplace(loc, args.from!, args.to!);
      case "rm":
        return fs.rm(loc, path, { force: !!args.force, recursive: !!args.recursive });
      default:
        throw new Error("Unknown fixture verb");
    }
  }
  try {
    return { status: 200, body: { ok: true, data: await run() } };
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    const code = error.code;
    return {
      status: code === "EEXIST" ? 409 : code === "ENOENT" ? 404 : 400,
      body: { ok: false, code, message: error.message },
    };
  }
}
