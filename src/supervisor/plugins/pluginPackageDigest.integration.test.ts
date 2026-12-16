import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { runNativeCommand } from "@/shared/native/runNativeCommand";
import { PLUGIN_INSTALL_RECEIPT_FILE } from "./PluginLoader";

const hostdBinary = tryResolveHostdBinary();
const cleanups: string[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function packageRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "poracode-plugin-digest-"));
  cleanups.push(root);
  return root;
}

async function nativeDigest(root: string): Promise<string> {
  if (!hostdBinary) throw new Error("hostd binary is unavailable for the integration test.");
  const { stdout } = await runNativeCommand(hostdBinary, ["--plugin-digest-stdio"], {
    timeout: 15_000,
    maxBuffer: 16 * 1024,
    input: `${JSON.stringify({ root })}\n`,
  });
  const lines = stdout.split(/\r?\n/u).filter((line) => line.length > 0);
  if (lines.length !== 1) throw new Error("hostd returned an invalid plugin digest response.");
  const response: unknown = JSON.parse(lines[0]!);
  if (
    !response ||
    typeof response !== "object" ||
    Object.keys(response).length !== 1 ||
    typeof (response as { digest?: unknown }).digest !== "string" ||
    !/^[0-9a-f]{64}$/u.test((response as { digest: string }).digest)
  ) {
    throw new Error("hostd returned an invalid plugin digest response.");
  }
  return (response as { digest: string }).digest;
}

/** Frozen copy of the pre-native digest algorithm for compatibility checks. */
function legacyDigest(root: string): string {
  if (lstatSync(root).isSymbolicLink()) {
    throw new Error("Linked package roots are not supported by the installer.");
  }
  const hash = createHash("sha256");
  let bytes = 0;
  let files = 0;
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      if (name === ".git" || name === PLUGIN_INSTALL_RECEIPT_FILE) continue;
      const file = join(directory, name);
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        throw new Error("Linked package files are not supported by the installer.");
      }
      if (stat.isDirectory()) {
        visit(file);
        continue;
      }
      if (!stat.isFile()) throw new Error("Unsupported package file type.");
      bytes += stat.size;
      files += 1;
      if (bytes > 100 * 1024 * 1024 || files > 10_000) {
        throw new Error("Plugin package exceeds installation limits.");
      }
      const content = readFileSync(file);
      const path = relative(root, file).split(sep).join("/");
      hash.update(JSON.stringify([path, content.length, stat.mode & 0o111]));
      hash.update(content);
    }
  };
  visit(root);
  return hash.digest("hex");
}

describe("native plugin package digest", () => {
  it.skipIf(!hostdBinary)(
    "matches the existing digest across Unicode paths, nested files, receipts, and executable-bit changes",
    async () => {
      const root = await packageRoot();
      const nested = join(root, "nested", "子 directory");
      await mkdir(nested, { recursive: true });
      await writeFile(join(nested, "𐀀.txt"), "UTF-8 text: café\n");
      await writeFile(join(nested, ".bin"), Buffer.from([0, 255, 128, 10]));
      const script = join(root, "tools", "run-tool");
      await mkdir(join(root, "tools"), { recursive: true });
      await writeFile(script, "#!/bin/sh\nprintf 'synthetic fixture'\n");

      const original = legacyDigest(root);
      expect(await nativeDigest(root)).toBe(original);

      await mkdir(join(root, ".git"), { recursive: true });
      await writeFile(join(root, ".git", "ignored-object"), "not package content");
      await writeFile(
        join(root, PLUGIN_INSTALL_RECEIPT_FILE),
        JSON.stringify({ version: 1, digest: "previous-install-receipt" }),
      );
      expect(legacyDigest(root)).toBe(original);
      expect(await nativeDigest(root)).toBe(original);
      expect((await readFile(join(nested, ".bin"))).equals(Buffer.from([0, 255, 128, 10]))).toBe(
        true,
      );
    },
  );

  it.skipIf(!hostdBinary || process.platform === "win32")(
    "reflects executable-bit changes on POSIX",
    async () => {
      const root = await packageRoot();
      const script = join(root, "tools", "run-tool");
      await mkdir(join(root, "tools"), { recursive: true });
      await writeFile(script, "#!/bin/sh\nprintf 'synthetic fixture'\n");

      const original = legacyDigest(root);
      await chmod(script, 0o755);
      const executable = legacyDigest(root);
      expect(executable).not.toBe(original);
      expect(await nativeDigest(root)).toBe(executable);

      await chmod(script, 0o640);
      const nonExecutable = legacyDigest(root);
      expect(nonExecutable).not.toBe(executable);
      expect(await nativeDigest(root)).toBe(nonExecutable);
    },
  );

  it.skipIf(!hostdBinary || process.platform === "win32")(
    "rejects both linked package files and linked package roots",
    async () => {
      const root = await packageRoot();
      const outside = await packageRoot();
      await writeFile(join(outside, "outside.txt"), "synthetic outside content");
      await symlink(join(outside, "outside.txt"), join(root, "linked-file.txt"));
      expect(() => legacyDigest(root)).toThrow("Linked package files");
      await expect(nativeDigest(root)).rejects.toBeInstanceOf(Error);

      const linkRoot = join(outside, "linked-root");
      await symlink(root, linkRoot, "dir");
      expect(() => legacyDigest(linkRoot)).toThrow("Linked package roots");
      await expect(nativeDigest(linkRoot)).rejects.toBeInstanceOf(Error);

      expect((await lstat(linkRoot)).isSymbolicLink()).toBe(true);
    },
  );
});
