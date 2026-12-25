import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  utimesSync,
} from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, readlink, realpath, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";

export async function copyTree(source, destination) {
  await cp(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
  });
}

/** Records how long each preparation step took, for the log and the session manifest. */
export function phaseTimer(log = console.log) {
  const timings = {};
  return {
    timings,
    async run(name, step) {
      const started = performance.now();
      const result = await step();
      timings[name] = Math.round(performance.now() - started);
      log(`[smoke-runtime] ${name} ${(timings[name] / 1000).toFixed(1)}s`);
      return result;
    },
  };
}

/**
 * Copies one file, keeping its mtime so Cargo sees unchanged sources as fresh.
 * `copyFile` is several times faster than `cp` for thousands of small files and
 * shares blocks on copy-on-write volumes. Windows preserves the time itself.
 */
export function copyFileKeepingTime(source, target) {
  const info = lstatSync(source);
  if (!info.isFile()) {
    cpSync(source, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    return;
  }
  copyFileSync(source, target, constants.COPYFILE_FICLONE);
  if (process.platform !== "win32") utimesSync(target, info.atime, info.mtime);
}

/** Copies an installed package without its nested `node_modules`. */
function copyPackageFiles(source, target) {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) copyPackageFiles(from, to);
    else copyFileKeepingTime(from, to);
  }
}

export async function hashTree(root, excluded = new Set(), included) {
  const hash = createHash("sha256");
  // Bound memory independently of the largest native artifact. Yield between
  // chunks of work without queuing a worker-pool task per read and stat.
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let bytesSinceYield = 0;
  let files = 0;
  let bytes = 0;
  const ancestors = new Set();
  for (const name of included ?? []) {
    const segments = name.split("/");
    while (segments.length > 1) {
      segments.pop();
      ancestors.add(segments.join("/"));
    }
  }
  async function visit(directory) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split("\\").join("/");
      if (excluded.has(name)) continue;
      if (included && !included.has(name) && !ancestors.has(name)) continue;
      if (entry.isDirectory()) await visit(path);
      else if (entry.isSymbolicLink()) {
        const link = await readlink(path);
        assertWithin(root, resolve(dirname(path), link));
        hash.update(`link:${name}\0${link}\0`);
      } else if (entry.isFile()) {
        const fd = openSync(path, "r");
        try {
          const { size, mode } = fstatSync(fd);
          hash.update(`file:${name}\0${mode & 0o777}\0${size}\0`);
          let length = 0;
          for (;;) {
            const count = readSync(fd, buffer);
            if (!count) break;
            hash.update(buffer.subarray(0, count));
            length += count;
            bytesSinceYield += count;
            if (bytesSinceYield >= 16 * 1024 * 1024) {
              await setImmediate();
              bytesSinceYield = 0;
            }
          }
          if (length !== size) throw new Error(`Runtime artifact changed while hashing: ${path}`);
          files++;
          bytes += length;
        } finally {
          closeSync(fd);
        }
        if (files % 128 === 0) await setImmediate();
      } else throw new Error(`Unsupported runtime artifact: ${path}`);
    }
  }
  await visit(root);
  return { sha256: hash.digest("hex"), files, bytes };
}

export function assertWithin(root, path) {
  const rel = relative(resolve(root), resolve(path));
  if (
    rel === ".." ||
    rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(`Runtime path escapes its session: ${path}`);
  }
}

async function linkPackage(source, destination) {
  await mkdir(dirname(destination), { recursive: true });
  await symlink(
    process.platform === "win32" ? source : relative(dirname(destination), source),
    destination,
    process.platform === "win32" ? "junction" : "dir",
  );
}

/** Copy the installed dependency graph, preserving multiple versions and optional native packages.
 * Every runtime link targets a copied package inside the session; no pnpm-store/native-root links survive. */
export async function copyRuntimeDependencies(repoRoot, appRoot, names) {
  const copied = new Map();
  const sourceRequire = createRequire(join(repoRoot, "package.json"));
  const rootManifest = await readFile(join(repoRoot, "package.json"), "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return {};
      throw error;
    });
  const graphRoot = join(appRoot, ".runtime-dependencies");
  async function copyPackage({ source, manifest }) {
    const existing = copied.get(source);
    if (existing) return existing;
    const id = createHash("sha256").update(source).digest("hex").slice(0, 20);
    // The public link keeps the alias. The physical package retains its real
    // name, including self-resolution and deduplication with non-aliased edges.
    const target = join(graphRoot, id, "node_modules", manifest.name);
    copied.set(source, target);
    copyPackageFiles(source, target);
    const resolverForPackage = createRequire(join(source, "package.json"));
    const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
    for (const [peer, metadata] of Object.entries(manifest.peerDependenciesMeta ?? {})) {
      if (metadata.optional) optional.add(peer);
    }
    const children = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...optional,
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]);
    for (const child of children) {
      let childPackage;
      try {
        childPackage = await resolvePackageRoot(child, resolverForPackage, manifest);
      } catch (error) {
        if (optional.has(child) && error.code === "MODULE_NOT_FOUND") continue;
        throw error;
      }
      // Resolve before recursing so an optional package's broken installed graph is not ignored.
      const childTarget = copied.get(childPackage.source) ?? (await copyPackage(childPackage));
      await linkPackage(childTarget, join(target, "node_modules", child));
    }
    return target;
  }
  for (const name of [...new Set(names)].sort()) {
    await linkPackage(
      await copyPackage(await resolvePackageRoot(name, sourceRequire, rootManifest)),
      join(appRoot, "node_modules", name),
    );
  }
  return { packages: copied.size, nodeModulesDir: join(appRoot, "node_modules") };
}

function declaredPackageName(name, manifest) {
  // Optional dependencies override ordinary ones. Root build imports may also
  // come from dev/peer dependencies; a nested edge uses its own manifest only.
  const field = [
    "optionalDependencies",
    "dependencies",
    "devDependencies",
    "peerDependencies",
  ].find((key) => Object.hasOwn(manifest[key] ?? {}, name));
  const spec = field ? manifest[field][name] : undefined;
  if (typeof spec !== "string" || !spec.startsWith("npm:")) return name;
  const alias = /^npm:((?:@[^/@:\s\\]+\/)?[^/@:\s\\]+)@(.+)$/u.exec(spec);
  if (!alias || alias[1] === "." || alias[1] === ".." || !alias[2].trim())
    throw new Error(`Invalid npm alias declaration for runtime dependency: ${name}`);
  return alias[1];
}

async function resolvePackageRoot(name, resolver, ownerManifest) {
  const expectedName = declaredPackageName(name, ownerManifest);
  // Walking Node's search locations also supports packages that do not export package.json or their root.
  // Builtin identifiers have no search paths, but declared npm packages with
  // those names still need copying. A package subpath requests ordinary paths.
  const locations =
    resolver.resolve.paths(name) ?? resolver.resolve.paths(`${name}/package.json`) ?? [];
  for (const location of locations) {
    const candidate = join(location, name);
    try {
      const manifest = JSON.parse(await readFile(join(candidate, "package.json"), "utf8"));
      if (manifest.name !== expectedName) {
        const error = new Error(
          `Installed runtime dependency has wrong package name: ${name} expected ${expectedName}, found ${manifest.name}`,
        );
        error.code = "ERR_RUNTIME_PACKAGE_NAME";
        throw error;
      }
      return { source: await realpath(candidate), manifest };
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
  }
  const error = new Error(`Installed runtime dependency is missing: ${name}`);
  error.code = "MODULE_NOT_FOUND";
  throw error;
}

/** Build-only links are removed before snapshotting the independent runtime graph. */
export async function linkBuildDependencies(repoRoot, appRoot) {
  const modules = join(repoRoot, "node_modules");
  const manifest = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
  const workspaces = new Map();
  for (const workspace of manifest.workspaces ?? []) {
    const pkg = JSON.parse(await readFile(join(repoRoot, workspace, "package.json"), "utf8"));
    workspaces.set(pkg.name, join(appRoot, workspace));
  }
  await mkdir(join(appRoot, "node_modules"), { recursive: true });
  for (const entry of await readdir(modules, { withFileTypes: true })) {
    if (entry.name === ".cache" || entry.name === ".vite") continue;
    const source = join(modules, entry.name);
    if (entry.name.startsWith("@")) {
      for (const child of await readdir(source)) {
        const installed = await realpath(join(source, child));
        const rel = relative(repoRoot, installed);
        const target =
          workspaces.get(entry.name + "/" + child) ??
          (!rel.startsWith("..") && !isAbsolute(rel) && rel.startsWith("packages")
            ? join(appRoot, rel)
            : installed);
        await linkPackage(target, join(appRoot, "node_modules", entry.name, child));
      }
    } else if ((await lstat(source)).isDirectory() || entry.isSymbolicLink()) {
      await linkPackage(
        workspaces.get(entry.name) ?? (await realpath(source)),
        join(appRoot, "node_modules", entry.name),
      );
    }
  }
}
