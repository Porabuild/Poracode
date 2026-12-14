import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { z } from "zod";
import type { NativeMcpConfigFile } from "./configFile";

type CreatePrivateTemp = (parent: string) => string;

// New boundary: no proxy manifests are accepted as ownership of native servers.
const manifestSchema = z.object({
  version: z.literal(1),
  configPath: z.string(),
  entries: z.record(z.string(), z.array(z.string().regex(/^[a-f0-9]{64}$/u)).min(1)),
});
export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
export function entryDigest(value: unknown): string {
  return digest(JSON.stringify(canonical(value)));
}
export function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function rejectLinks(path: string): void {
  for (let current = path; ; current = dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink())
      throw new Error("Native MCP setup does not replace symbolic links");
    if (current === dirname(current)) break;
  }
}
function createWindowsPrivateTemp(parent: string): string {
  const binary = tryResolveHostdBinary();
  if (!binary) throw new Error("Native MCP private-file helper is unavailable");
  const absoluteParent = resolve(parent);
  const result = spawnSync(binary, ["--mcp-private-temp-stdio"], {
    encoding: "utf8",
    input: JSON.stringify({ parent: absoluteParent }),
    maxBuffer: 16 * 1024,
    timeout: 5_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error("Native MCP private-file helper failed");
  }
  let reply: unknown;
  try {
    reply = JSON.parse(result.stdout);
  } catch {
    throw new Error("Native MCP private-file helper returned an invalid response");
  }
  const path =
    typeof reply === "object" && reply !== null && "path" in reply
      ? (reply as { path?: unknown }).path
      : undefined;
  if (typeof path !== "string" || !isAbsolute(path)) {
    throw new Error("Native MCP private-file helper returned an invalid path");
  }
  // The helper canonicalizes the parent. On Windows that can add a `\\?\`
  // prefix or normalize casing/short names, so compare canonical filesystem
  // paths instead of mixing its result with the caller's spelling.
  let child: string;
  try {
    rejectLinks(path);
    if (!lstatSync(path).isFile()) throw new Error("invalid temp file");
    child = relative(realpathSync.native(absoluteParent), realpathSync.native(path));
  } catch {
    throw new Error("Native MCP private-file helper returned an invalid path");
  }
  if (
    !child ||
    child === ".." ||
    child.startsWith(`..${sep}`) ||
    isAbsolute(child) ||
    basename(child) !== child ||
    !/^\.poracode-private-[a-f0-9-]+\.tmp$/u.test(child)
  ) {
    throw new Error("Native MCP private-file helper returned an invalid path");
  }
  return path;
}

function atomicWrite(
  path: string,
  text: string,
  expected: string | undefined,
  createPrivateTemp: CreatePrivateTemp,
): void {
  rejectLinks(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp =
    process.platform === "win32"
      ? createPrivateTemp(dirname(path))
      : `${path}.poracode-${randomUUID()}`;
  try {
    // On Windows hostd creates the sibling with a protected owner-only DACL
    // before returning its path. POSIX creates a mode-0600 exclusive file.
    if (process.platform !== "win32") {
      writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    } else {
      writeFileSync(temp, text);
    }
    rejectLinks(path);
    if (readOptional(path) !== expected)
      throw new Error("Native MCP configuration changed; refresh before retrying");
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export class NativeMcpInstallation {
  readonly manifestPath: string;
  constructor(
    readonly config: NativeMcpConfigFile,
    baseDir: string,
    private readonly createPrivateTemp: CreatePrivateTemp = createWindowsPrivateTemp,
  ) {
    this.manifestPath = join(baseDir, "native-mcp-config", `${digest(config.path)}.json`);
  }
  snapshot() {
    const text = readOptional(this.config.path);
    const manifestText = readOptional(this.manifestPath);
    const parsed =
      manifestText === undefined ? undefined : manifestSchema.parse(JSON.parse(manifestText));
    if (parsed && parsed.configPath !== this.config.path)
      throw new Error("Native MCP ownership path mismatch");
    const entries = this.config.read(text ?? "");
    const owned = Object.keys(parsed?.entries ?? {}).filter(
      (name) =>
        Object.hasOwn(entries, name) && parsed!.entries[name]!.includes(entryDigest(entries[name])),
    );
    const modified = Object.keys(parsed?.entries ?? {}).filter(
      (name) => Object.hasOwn(entries, name) && !owned.includes(name),
    );
    return {
      text,
      manifestText,
      entries,
      owned,
      modified,
      revision: digest(JSON.stringify([text, manifestText])),
    };
  }
  /** Explicit settings action only. Launch and detection never call this method. */
  apply(revision: string, additions: Record<string, unknown>, removals: readonly string[]): void {
    const before = this.snapshot();
    if (before.revision !== revision)
      throw new Error("Native MCP configuration changed; refresh before retrying");
    rejectLinks(this.config.path);
    rejectLinks(this.manifestPath);
    for (const name of [...Object.keys(additions), ...removals]) {
      if (Object.hasOwn(before.entries, name) && !before.owned.includes(name))
        throw new Error("Native MCP server is not owned or was edited; leaving it unchanged");
    }
    let next = before.text ?? "";
    for (const name of removals) next = this.config.write(next, name, undefined);
    for (const [name, entry] of Object.entries(additions))
      next = this.config.write(next, name, entry);
    // Validate the entire edited document before creating directories or files.
    const nextEntries = this.config.read(next);
    const ownedNames = new Set([...before.owned, ...Object.keys(additions)]);
    for (const name of removals) ownedNames.delete(name);
    const entries = Object.fromEntries(
      [...ownedNames].map((name) => [name, [entryDigest(nextEntries[name])]]),
    );
    // Journal both exact versions before commit: interrupted updates/removals can be retried.
    const journal = new Map(Object.entries(entries));
    for (const name of before.owned)
      journal.set(name, [
        ...new Set([...(journal.get(name) ?? []), entryDigest(before.entries[name])]),
      ]);
    const pending = JSON.stringify({
      version: 1,
      configPath: this.config.path,
      entries: Object.fromEntries(journal),
    });
    atomicWrite(this.manifestPath, pending, before.manifestText, this.createPrivateTemp);
    atomicWrite(this.config.path, next, before.text, this.createPrivateTemp);
    atomicWrite(
      this.manifestPath,
      JSON.stringify({ version: 1, configPath: this.config.path, entries }),
      pending,
      this.createPrivateTemp,
    );
  }
}
