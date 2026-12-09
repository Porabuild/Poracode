import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyImportFiles, hashImportFile, inventoryImportFiles } from "./hostImportFiles";

const roots: string[] = [];

function scratch(): string {
  const created = mkdtempSync(join(tmpdir(), "poracode-host-import-files-"));
  roots.push(created);
  return realpathSync.native(created);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A promotion-shaped source: desktop namespace root with a direct userData child. */
function seedPromotionSource(): string {
  const root = scratch();
  const source = join(root, "namespace");
  mkdirSync(join(source, "userData", "Cache"), { recursive: true });
  writeFileSync(join(source, "userData", "Cache", "data_0"), "cached");
  mkdirSync(join(source, "userData", "Code Cache"), { recursive: true });
  writeFileSync(join(source, "userData", "Code Cache", "js"), "code-cache");
  mkdirSync(join(source, "userData", "GPUCache"), { recursive: true });
  writeFileSync(join(source, "userData", "GPUCache", "data_1"), "gpu");
  // Newer Electron keeps live Dawn shader-cache SQLite databases here.
  mkdirSync(join(source, "userData", "GPUPersistentCache", "DawnGraphiteCache", "hash"), {
    recursive: true,
  });
  writeFileSync(
    join(source, "userData", "GPUPersistentCache", "DawnGraphiteCache", "hash", "cache.db-wal"),
    "dawn-wal",
  );
  mkdirSync(join(source, "userData", "Service Worker", "ScriptCache"), { recursive: true });
  writeFileSync(join(source, "userData", "Service Worker", "ScriptCache", "index"), "sw");
  mkdirSync(join(source, "userData", "Partitions", "p1", "Cache"), { recursive: true });
  writeFileSync(join(source, "userData", "Partitions", "p1", "Cache", "x"), "part");
  mkdirSync(join(source, "userData", "Partitions", "p1", "Session Storage"), { recursive: true });
  writeFileSync(join(source, "userData", "Partitions", "p1", "Session Storage", "s"), "session");
  // A user project nested well away from the Chromium root, legitimately
  // named like a cache — and even like the Electron userData itself.
  mkdirSync(join(source, "projects", "demo", "Cache"), { recursive: true });
  writeFileSync(join(source, "projects", "demo", "Cache", "keep-me"), "project-cache");
  mkdirSync(join(source, "projects", "demo", "userData", "Cache"), { recursive: true });
  writeFileSync(join(source, "projects", "demo", "userData", "Cache", "mine"), "user-data-dir");
  mkdirSync(join(source, "projects", "demo", "userData", "Partitions", "p9", "Cache"), {
    recursive: true,
  });
  writeFileSync(
    join(source, "projects", "demo", "userData", "Partitions", "p9", "Cache", "also-mine"),
    "user-partition",
  );
  writeFileSync(join(source, "state.sqlite"), "database");
  return source;
}

describe("inventoryImportFiles excludeChromiumCaches", () => {
  it("copies a promotion while the root Graphite GPU cache changes, preserving same-named user data", async () => {
    const source = seedPromotionSource();
    const liveCache = join(source, "userData", "GraphiteDawnCache", "data_0");
    mkdirSync(join(source, "userData", "GraphiteDawnCache"), { recursive: true });
    writeFileSync(liveCache, "old cache");
    const userData = join(source, "projects", "demo", "GraphiteDawnCache", "keep-me");
    mkdirSync(join(source, "projects", "demo", "GraphiteDawnCache"), { recursive: true });
    writeFileSync(userData, "real user data");
    const options = { excludeChromiumCaches: true };
    const before = await inventoryImportFiles(source, options);
    const destination = join(scratch(), "staged");
    mkdirSync(destination);
    let changed = false;
    await expect(
      copyImportFiles(source, destination, before, {
        ...options,
        onCopyProgress() {
          if (!changed) {
            changed = true;
            writeFileSync(liveCache, "new GPU cache generation");
          }
        },
      }),
    ).resolves.toBeUndefined();
    expect(changed).toBe(true);
    expect(existsSync(join(destination, "userData", "GraphiteDawnCache"))).toBe(false);
    expect(
      readFileSync(join(destination, "projects", "demo", "GraphiteDawnCache", "keep-me"), "utf8"),
    ).toBe("real user data");
    const offline = await inventoryImportFiles(source);
    expect(
      offline.entries.some((entry) => entry.path === "userData/GraphiteDawnCache/data_0"),
    ).toBe(true);
  });
  it("excludes caches at the userData root and Partitions/*/Cache, and copies everything else", async () => {
    const source = seedPromotionSource();
    const full = await inventoryImportFiles(source);
    const scoped = await inventoryImportFiles(source, { excludeChromiumCaches: true });

    // The full (offline-backup) inventory keeps everything…
    expect(full.entries.map((entry) => entry.path)).toContain("userData/Cache/data_0");
    expect(full.entries.map((entry) => entry.path)).toContain("userData/Partitions/p1/Cache/x");

    // …while the promotion inventory drops exactly the Chromium-owned caches.
    const paths = scoped.entries.map((entry) => entry.path);
    expect(paths).not.toContain("userData/Cache");
    expect(paths).not.toContain("userData/Cache/data_0");
    expect(paths).not.toContain("userData/Code Cache/js");
    expect(paths).not.toContain("userData/GPUCache/data_1");
    expect(paths).not.toContain("userData/GPUPersistentCache");
    expect(paths).not.toContain("userData/GPUPersistentCache/DawnGraphiteCache/hash/cache.db-wal");
    expect(paths).not.toContain("userData/Service Worker/ScriptCache/index");
    expect(paths).not.toContain("userData/Partitions/p1/Cache");
    expect(paths).not.toContain("userData/Partitions/p1/Cache/x");
    // Non-cache userData content at the same depths survives…
    expect(paths).toContain("userData/Partitions/p1/Session Storage/s");
    // …and same-named user directories at other depths are copied, not
    // treated as Chromium roots (the exclusion is scoped to the userData
    // ROOT of the source).
    expect(paths).toContain("projects/demo/Cache");
    expect(paths).toContain("projects/demo/Cache/keep-me");
    expect(paths).toContain("projects/demo/userData/Cache/mine");
    expect(paths).toContain("projects/demo/userData/Partitions/p9/Cache/also-mine");
    expect(scoped.bytes).toBeLessThan(full.bytes);
  });

  it("skips the runtime singleton symlinks only at the userData root", async () => {
    const source = seedPromotionSource();
    symlinkSync("poracode-1000.sock", join(source, "userData", "SingletonLock"));
    // A nested regular file that shares the name stays in the inventory.
    writeFileSync(join(source, "projects", "demo", "userData", "SingletonLock"), "user-lock");

    const scoped = await inventoryImportFiles(source, {
      skipRuntimeSingletonSymlinks: true,
      excludeChromiumCaches: true,
    });
    const paths = scoped.entries.map((entry) => entry.path);
    expect(paths).not.toContain("userData/SingletonLock");
    expect(paths).toContain("projects/demo/userData/SingletonLock");
    // With the skip off, the root singleton is treated like any other
    // symlink: this one's target is contained, so it is preserved rather
    // than skipped (an absolute-target singleton is refused below).
    const unskipped = await inventoryImportFiles(source, {
      skipRuntimeSingletonSymlinks: false,
      excludeChromiumCaches: true,
    });
    expect(unskipped.entries.map((entry) => entry.path)).toContain("userData/SingletonLock");
    expect(
      unskipped.entries.find((entry) => entry.path === "userData/SingletonLock"),
    ).toMatchObject({ kind: "symlink", target: "poracode-1000.sock" });
  });
});

describe("inventoryImportFiles contained relative symlinks", () => {
  /**
   * A managed-runtime-shaped source: the official Node archive the app
   * extracts under `runtime/` ships bin/npm, bin/npx and bin/corepack as
   * relative links into ../lib/node_modules (regression fixture for the
   * 2.0.0-nightly promotion refusal).
   */
  function seedRuntimeSource(): string {
    const root = scratch();
    const source = join(root, "namespace");
    const bin = join(source, "runtime", "node-v22.14.0-darwin-arm64", "bin");
    const lib = join(source, "runtime", "node-v22.14.0-darwin-arm64", "lib", "node_modules");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(lib, "npm", "bin"), { recursive: true });
    mkdirSync(join(lib, "corepack", "dist"), { recursive: true });
    writeFileSync(join(bin, "node"), "node-binary");
    writeFileSync(join(lib, "npm", "bin", "npm-cli.js"), "npm-cli");
    writeFileSync(join(lib, "corepack", "dist", "corepack.js"), "corepack");
    symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(bin, "npm"));
    symlinkSync("../lib/node_modules/npm/bin/npx-cli.js", join(bin, "npx"));
    symlinkSync("../lib/node_modules/corepack/dist/corepack.js", join(bin, "corepack"));
    return source;
  }

  it("preserves the managed runtime's relative links through inventory and copy", async () => {
    const source = seedRuntimeSource();
    const inventory = await inventoryImportFiles(source);
    const linkEntries = inventory.entries.filter((entry) => entry.kind === "symlink");
    expect(linkEntries.map((entry) => entry.path)).toEqual([
      "runtime/node-v22.14.0-darwin-arm64/bin/corepack",
      "runtime/node-v22.14.0-darwin-arm64/bin/npm",
      "runtime/node-v22.14.0-darwin-arm64/bin/npx",
    ]);
    expect(linkEntries.every((entry) => entry.target!.startsWith("../lib/"))).toBe(true);
    // Links are data shape, not file content: excluded from files/bytes.
    expect(inventory.files).toBe(3);
    expect(inventory.bytes).toBe("node-binarynpm-clicorepack".length);

    const destination = join(scratch(), "staged");
    await copyImportFiles(source, destination, inventory);
    const staged = join(destination, "runtime", "node-v22.14.0-darwin-arm64", "bin");
    // The links exist as links, resolve inside the copy, and re-inventory
    // to the identical digest (copyImportFiles verifies this itself).
    for (const name of ["corepack", "npm", "npx"]) {
      expect(lstatSync(join(staged, name)).isSymbolicLink()).toBe(true);
    }
    expect(readFileSync(join(staged, "npm"), "utf8")).toBe("npm-cli");
    expect(readFileSync(join(staged, "corepack"), "utf8")).toBe("corepack");
  });

  it("preserves a dangling contained link without following it", async () => {
    const source = seedRuntimeSource();
    symlinkSync(
      "../lib/node_modules/missing/entry.js",
      join(source, "runtime", "node-v22.14.0-darwin-arm64", "bin", "dangling"),
    );
    const inventory = await inventoryImportFiles(source);
    expect(
      inventory.entries.find(
        (entry) => entry.path === "runtime/node-v22.14.0-darwin-arm64/bin/dangling",
      ),
    ).toMatchObject({ kind: "symlink", target: "../lib/node_modules/missing/entry.js" });
  });

  it("refuses absolute and root-escaping link targets", async () => {
    const absolute = seedRuntimeSource();
    symlinkSync("/etc/hosts", join(absolute, "runtime", "escape-abs"));
    symlinkSync(
      process.platform === "win32" ? "C:\\Windows\\explorer.exe" : "\\\\server\\share",
      join(absolute, "runtime", "escape-win"),
    );
    await expect(inventoryImportFiles(absolute)).rejects.toThrow(
      /symbolic link or special file: runtime\/escape-abs/u,
    );
    // escape-win sorts after escape-abs, so the walk above never reached it;
    // alone it is refused too (backslash target on POSIX, drive letter on
    // Windows where `\` normalizes to `/` before the check).
    const windows = seedRuntimeSource();
    symlinkSync(
      process.platform === "win32" ? "C:\\Windows\\explorer.exe" : "\\\\server\\share",
      join(windows, "runtime", "escape-win"),
    );
    await expect(inventoryImportFiles(windows)).rejects.toThrow(
      /symbolic link or special file: runtime\/escape-win/u,
    );

    const escaping = seedRuntimeSource();
    // Four levels up from bin climbs past the walked root: `../outside-root`.
    symlinkSync(
      "../../../../outside-root",
      join(escaping, "runtime", "node-v22.14.0-darwin-arm64", "bin", "escape-up"),
    );
    await expect(inventoryImportFiles(escaping)).rejects.toThrow(
      /symbolic link or special file: runtime\/node-v22\.14\.0-darwin-arm64\/bin\/escape-up/u,
    );
  });

  it("refuses a Windows drive-letter link target", async () => {
    const source = seedRuntimeSource();
    // `C:/...` carries no backslash, so it reaches the drive-letter check on
    // every platform; on Windows the same spelling is an absolute path.
    symlinkSync("C:/Windows/explorer.exe", join(source, "runtime", "escape-drive"));
    await expect(inventoryImportFiles(source)).rejects.toThrow(
      /symbolic link or special file: runtime\/escape-drive/u,
    );
  });
});

describe("inventory digest stability", () => {
  it("keeps the promotion inventory digest stable across the async I/O migration", async () => {
    // Pinned value captured from the synchronous implementation before the
    // async rewrite. A receipt written by an older app version re-validates
    // only if traversal order, entry shape and digest derivation stay
    // byte-identical; this fails loudly on any drift.
    const source = seedPromotionSource();
    const inventory = await inventoryImportFiles(source, {
      skipRuntimeSingletonSymlinks: true,
      excludeChromiumCaches: true,
    });
    expect(inventory.sha256).toBe(
      "0c796088528166b1c8dc748152a646dc3de53c6ba1b917c28e77b20e2e0d88b3",
    );
  });
});

describe("hashImportFile", () => {
  it("streams a file to the same digest as a one-shot hash", async () => {
    const path = join(scratch(), "blob.bin");
    const bytes = Buffer.alloc(200_000, 9);
    writeFileSync(path, bytes);
    await expect(hashImportFile(path)).resolves.toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  });

  it("refuses a source file that disappears between the walk and the hash", async () => {
    const source = join(scratch(), "namespace");
    mkdirSync(source);
    writeFileSync(join(source, "a.txt"), "a");
    writeFileSync(join(source, "b.txt"), "b");
    let probes = 0;
    await expect(
      inventoryImportFiles(source, {
        assertActive: () => {
          probes += 1;
          // Two walk probes (a.txt, b.txt), then the first hash probe.
          if (probes === 3) rmSync(join(source, "a.txt"));
        },
      }),
    ).rejects.toThrow(/ENOENT/u);
  });

  it("probes cancellation between chunks and stops reading a large file", async () => {
    const path = join(scratch(), "blob.bin");
    writeFileSync(path, Buffer.alloc(200_000, 3));
    let calls = 0;
    await expect(
      hashImportFile(path, {
        assertActive: () => {
          calls += 1;
          if (calls === 3) throw new Error("owner lost during hash");
        },
      }),
    ).rejects.toThrow(/owner lost during hash/u);
    expect(calls).toBe(3);
  });
});

describe("copyImportFiles", () => {
  it("excludes root SQLite custody files while retaining same-named nested files", async () => {
    const source = seedPromotionSource();
    const names = [
      "execution-custody.sqlite",
      "execution-custody.sqlite-wal",
      "execution-custody.sqlite-shm",
      "execution-custody.sqlite-journal",
    ];
    mkdirSync(join(source, "nested"));
    for (const name of names) {
      writeFileSync(join(source, name), "live SQLite bytes");
      writeFileSync(join(source, "nested", name), "ordinary nested bytes");
    }
    const inventory = await inventoryImportFiles(source);
    const destination = join(scratch(), "staged");
    await copyImportFiles(source, destination, inventory);
    for (const name of names) {
      expect(inventory.entries.map((entry) => entry.path)).not.toContain(name);
      expect(existsSync(join(destination, name))).toBe(false);
      expect(readFileSync(join(destination, "nested", name), "utf8")).toBe("ordinary nested bytes");
    }
  });

  it("copies exactly the scoped inventory and the copy re-inventories identically", async () => {
    const source = seedPromotionSource();
    const options = { excludeChromiumCaches: true } as const;
    const inventory = await inventoryImportFiles(source, options);
    const destination = join(scratch(), "staged");

    const progress: Array<[number, number]> = [];
    await copyImportFiles(source, destination, inventory, {
      ...options,
      onCopyProgress: (copied, total) => progress.push([copied, total]),
    });

    // The receipt (staged inventory) reflects exactly the exclusion shape.
    const paths = inventory.entries.map((entry) => entry.path);
    expect(paths).not.toContain("userData/Cache");
    expect(paths).toContain("projects/demo/Cache/keep-me");
    expect(existsSync(join(destination, "userData", "Cache"))).toBe(false);
    expect(existsSync(join(destination, "userData", "Partitions", "p1", "Cache"))).toBe(false);
    expect(readFileSync(join(destination, "projects", "demo", "Cache", "keep-me"), "utf8")).toBe(
      "project-cache",
    );
    expect(
      readFileSync(
        join(destination, "projects", "demo", "userData", "Partitions", "p9", "Cache", "also-mine"),
        "utf8",
      ),
    ).toBe("user-partition");
    expect(progress.length).toBe(inventory.files);
    expect(progress.at(-1)?.[0]).toBe(inventory.bytes);
    expect(progress.at(-1)?.[1]).toBe(inventory.bytes);
    // Root bookkeeping entries never enter the inventory (the database
    // migrates through the SQLite backup API instead).
    expect(paths).not.toContain("state.sqlite");
    expect(existsSync(join(destination, "state.sqlite"))).toBe(false);
  });

  it("delivers progress incrementally while another macrotask can run", async () => {
    const source = seedPromotionSource();
    const options = { excludeChromiumCaches: true } as const;
    const inventory = await inventoryImportFiles(source, options);
    const destination = join(scratch(), "staged");
    let deferredRan = false;
    let progressCount = 0;
    await copyImportFiles(source, destination, inventory, {
      ...options,
      onCopyProgress: () => {
        progressCount += 1;
        if (!deferredRan) setImmediate(() => (deferredRan = true));
      },
    });
    // A synchronous copy would finish before `setImmediate` could ever run.
    expect(progressCount).toBe(inventory.files);
    expect(deferredRan).toBe(true);
  });

  it("honors the cancellation probe and never completes a cancelled copy", async () => {
    const source = seedPromotionSource();
    const options = { excludeChromiumCaches: true } as const;
    const inventory = await inventoryImportFiles(source, options);
    const destination = join(scratch(), "staged");
    const progress: number[] = [];
    let probes = 0;
    await expect(
      copyImportFiles(source, destination, inventory, {
        ...options,
        assertActive: () => {
          probes += 1;
          if (probes === 6) throw new Error("owner lost during copy");
        },
        onCopyProgress: (copied) => progress.push(copied),
      }),
    ).rejects.toThrow(/owner lost during copy/u);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.length).toBeLessThan(inventory.files);
  });

  it("aborts during destination verification when the owner is lost", async () => {
    const source = seedPromotionSource();
    const options = { excludeChromiumCaches: true } as const;
    const inventory = await inventoryImportFiles(source, options);
    const destination = join(scratch(), "staged");
    let probes = 0;
    await expect(
      copyImportFiles(source, destination, inventory, {
        ...options,
        assertActive: () => {
          probes += 1;
          // The copy loop probes once per inventoried entry; the first probe
          // after that belongs to the verification re-inventory of the
          // destination, so this throw can only land in that phase.
          if (probes === inventory.entries.length + 1) {
            throw new Error("owner lost during verification");
          }
        },
      }),
    ).rejects.toThrow(/owner lost during verification/u);
    expect(probes).toBe(inventory.entries.length + 1);
    // The helper never cleans staging up itself: the caller keeps custody of
    // the unpublished destination, so the copied files are still there.
    expect(readFileSync(join(destination, "projects", "demo", "Cache", "keep-me"), "utf8")).toBe(
      "project-cache",
    );
  });

  it("refuses a destination that changed while files were copied", async () => {
    const source = seedPromotionSource();
    const options = { excludeChromiumCaches: true } as const;
    const inventory = await inventoryImportFiles(source, options);
    const destination = join(scratch(), "staged");
    let corrupted = false;
    await expect(
      copyImportFiles(source, destination, inventory, {
        ...options,
        onCopyProgress: () => {
          if (corrupted) return;
          corrupted = true;
          writeFileSync(join(destination, "projects", "demo", "Cache", "keep-me"), "corrupted");
        },
      }),
    ).rejects.toThrow(/changed while its files were copied/u);
    expect(corrupted).toBe(true);
  });
});
