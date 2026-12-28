// Bundle the production renderer wrappers in a window with no host or
// network. Only the shell environment is supplied here. The renderer
// owns the control DOM, localization macros and responsive layout rules.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { transformAsync } from "@babel/core";

const repo = resolve(import.meta.dirname, "../..");
export async function renderBundle(entry, globalName) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    ...(globalName ? { format: "iife", globalName } : { format: "esm" }),
    platform: "browser",
    target: "chrome130",
    jsx: "automatic",
    alias: {
      "@": join(repo, "src"),
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.env.DEV": "false",
      "import.meta.env.MODE": JSON.stringify("production"),
      "import.meta.env.BASE_URL": JSON.stringify("/"),
      "import.meta.env.VITE_PORACODE_BUILD_TARGET": JSON.stringify("web"),
    },
    write: false,
    plugins: [
      {
        name: "isolated-renderer-graph",
        setup(buildContext) {
          buildContext.onResolve({ filter: /^\.\/filemarks-assets$/ }, () => ({
            path: "original-icons",
            namespace: "kit-files",
          }));
          buildContext.onLoad({ filter: /.*/, namespace: "kit-files" }, async () => {
            const { referenceFileMarks } = await import("./file-icons.mjs");
            return { contents: await referenceFileMarks(), loader: "js" };
          });
          // Produce the reference imports in memory from the real registry.
          buildContext.onResolve({ filter: /^\.\/artmarks-assets$/ }, (args) => ({
            path: join(args.resolveDir, "artmarks-assets.js"),
            namespace: "kit-icons",
          }));
          buildContext.onLoad({ filter: /.*/, namespace: "kit-icons" }, async ({ path }) => {
            const { kitAssets } = await import("./artwork.mjs");
            return { contents: await kitAssets(path), loader: "js", resolveDir: join(path, "..") };
          });
          buildContext.onResolve({ filter: /^@\/renderer\/state\/sharedSettingsStore$/ }, () => ({
            path: join(import.meta.dirname, "renderer-settings.jsx"),
          }));
          // Electron fixtures have no preload. Declare its surface in
          // these two environment predicates before the adaptive store
          // reads the viewport. No bridge or procedure is ever installed.
          buildContext.onResolve({ filter: /^@\/renderer\/bridge$/ }, () => ({
            path: "bridge",
            namespace: "isolated-renderer",
          }));
          buildContext.onResolve({ filter: /^(?:@\/renderer\/|\.\/)clientRuntime$/ }, (args) =>
            args.path.startsWith("@/") ||
            /\/src\/renderer\/(?:adaptiveLayout|clientSurface)\.ts$/.test(args.importer)
              ? { path: "client-runtime", namespace: "isolated-renderer" }
              : undefined,
          );
          buildContext.onLoad({ filter: /.*/, namespace: "isolated-renderer" }, ({ path }) => ({
            loader: "js",
            contents:
              path === "bridge"
                ? 'export const isRemoteSession=()=>document.documentElement.dataset.clientHost==="browser";export const readBridge=()=>{throw Error("Unexpected bridge call from isolated control")}'
                : 'export const hasElectronHostBridge=()=>document.documentElement.dataset.clientHost==="electron";export const isCompactClientRuntimeSurface=()=>!hasElectronHostBridge()&&matchMedia("(max-width:767px)").matches',
          }));
        },
      },
      {
        name: "renderer-translations",
        setup(buildContext) {
          buildContext.onLoad({ filter: /\/src\/renderer\/.*\.tsx?$/ }, async ({ path }) => {
            const contents = await readFile(path, "utf8");
            if (!contents.includes("/macro")) return;
            const output = await transformAsync(contents, {
              filename: path,
              babelrc: false,
              configFile: false,
              parserOpts: {
                sourceType: "module",
                plugins: path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
              },
              plugins: ["@lingui/babel-plugin-lingui-macro"],
            });
            return { contents: output.code, loader: path.endsWith(".tsx") ? "tsx" : "ts" };
          });
        },
      },
    ],
  });
  return result.outputFiles[0].contents;
}
