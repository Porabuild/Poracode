/**
 * Builds shortest disambiguating trailing directory labels for open editor tab
 * paths that share a basename (e.g. `src/common/index.ts` -> `common/`,
 * `src/shared/contracts/index.ts` -> `contracts/`). Paths with unique basenames
 * or root-level files with no parent directory are omitted from the map.
 */
export function buildTabParentLabels(paths: readonly string[]): Map<string, string> {
  const byBasename = new Map<string, Array<{ path: string; dirs: string[] }>>();

  for (const path of paths) {
    const normalized = path.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    const basename = segments[segments.length - 1] ?? path;
    const dirs = segments.slice(0, -1);
    const group = byBasename.get(basename);
    if (group) {
      group.push({ path, dirs });
    } else {
      byBasename.set(basename, [{ path, dirs }]);
    }
  }

  const labels = new Map<string, string>();
  for (const group of byBasename.values()) {
    if (group.length <= 1) continue;

    let depth = 1;
    const maxDepth = Math.max(...group.map((item) => item.dirs.length));
    while (depth < maxDepth) {
      const seen = new Set<string>();
      let allUnique = true;
      for (const item of group) {
        const suffix = item.dirs.slice(-depth).join("/");
        if (seen.has(suffix)) {
          allUnique = false;
          break;
        }
        seen.add(suffix);
      }
      if (allUnique) break;
      depth += 1;
    }

    for (const item of group) {
      if (item.dirs.length === 0) continue;
      const suffix = item.dirs.slice(-depth).join("/");
      if (suffix) {
        labels.set(item.path, `${suffix}/`);
      }
    }
  }

  return labels;
}
