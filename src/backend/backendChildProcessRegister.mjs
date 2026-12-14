// Module hooks for process tests that fork the real TS backend entry
// (`src/backend/index.ts`) under plain Node. Transpiles TS with Oxc
// (correct type-import elision for the whole backend graph) and JSON-as-JS:
// the backend graph imports bundled plugin manifests
// (`src/shared/plugins/builtInCoreSkills.ts`) as bare JSON imports, which the
// bundler inlines in production but Node's ESM loader would refuse without an
// import attribute.
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "oxc-transform-react";
import {
  loadRuntimePayloadProjectionModule,
  resolveRuntimePayloadProjectionModule,
} from "../build/runtimePayloadProjectionSource.mjs";

// Synchronous hooks keep the crash fixture on the same loader as the app
// entry without a per-module round trip to a second loader or compiler process.
registerHooks({ resolve, load });

const repositoryRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "..");

const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"]);

function candidateFiles(specifier) {
  if (SOURCE_EXTS.has(extname(specifier))) return [specifier];
  return [`${specifier}.ts`, `${specifier}.tsx`, join(specifier, "index.ts")];
}

function resolve(specifier, context, nextResolve) {
  if (context.conditions.includes("require")) return nextResolve(specifier, context);
  const projection = resolveRuntimePayloadProjectionModule(specifier);
  if (projection) return projection;
  if (specifier.startsWith("@/")) {
    const absolute = resolvePath(repositoryRoot, "src", specifier.slice(2));
    for (const candidate of candidateFiles(absolute)) {
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
  }
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const parent = context.parentURL ? fileURLToPath(context.parentURL) : process.cwd();
    const base = specifier.startsWith("/") ? specifier : resolvePath(dirname(parent), specifier);
    for (const candidate of candidateFiles(base)) {
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
  }
  return nextResolve(specifier, context);
}

function load(url, context, nextLoad) {
  if (context.conditions.includes("require")) return nextLoad(url, context);
  const projection = loadRuntimePayloadProjectionModule(url, repositoryRoot);
  if (projection) return projection;
  if (url.endsWith(".json")) {
    return {
      format: "module",
      shortCircuit: true,
      source: `export default ${readFileSync(fileURLToPath(url), "utf8")};`,
    };
  }
  if (url.endsWith(".ts") || url.endsWith(".tsx")) {
    const loader = url.endsWith(".tsx") ? "tsx" : "ts";
    const sourcePath = fileURLToPath(url);
    const source = readFileSync(sourcePath, "utf8");
    // The source graph keeps CommonJS `__dirname`/`__filename`; the production
    // bundler provides them per module, so the hook mirrors that contract.
    const shim = /\b(__dirname|__filename)\b/.test(source)
      ? 'import { dirname as __shim_dirname } from "node:path";\n' +
        'import { fileURLToPath as __shim_f2p } from "node:url";\n' +
        "const __filename = __shim_f2p(import.meta.url);\n" +
        "const __dirname = __shim_dirname(__filename);\n"
      : "";
    const result = transformSync(sourcePath, shim + source, {
      lang: loader,
      sourceType: "module",
      reactCompiler: false,
    });
    if (result.fatal)
      throw new Error("Failed to transform " + sourcePath + ": " + JSON.stringify(result.errors));
    return { format: "module", shortCircuit: true, source: result.code };
  }
  return nextLoad(url, context);
}
