// Bundle the production renderer wrappers in a window with no host or
// network. Only the shell environment is supplied here. The renderer
// owns the control DOM, localization macros and responsive layout rules.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { parse } from "@babel/parser";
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
          // Keep the real dock order and drop-zone store without loading
          // unrelated windows, command actions or persisted editor sessions.
          buildContext.onLoad(
            { filter: /\/src\/renderer\/(?:state\/panelStore\.ts|dnd\.tsx)$/ },
            async ({ path }) => {
              const text = await readFile(path, "utf8");
              const dnd = path.endsWith("dnd.tsx");
              const required = new Set(
                dnd
                  ? [
                      "EMPTY_DND_SNAPSHOT",
                      "dndSnapshot",
                      "dndListeners",
                      "subscribeDndStore",
                      "useDndSelector",
                      "usePanelDockPlacement",
                      "panelDockZoneElements",
                      "setPanelDockZoneElement",
                    ]
                  : ["DOCKABLE_PANEL_TABS"],
              );
              const ast = parse(text, {
                sourceType: "module",
                plugins: dnd ? ["typescript", "jsx"] : ["typescript"],
              });
              const declarations = dnd ? ['import { useSyncExternalStore } from "react";'] : [];
              for (const statement of ast.program.body) {
                const node = statement.declaration ?? statement;
                const name =
                  node.type === "VariableDeclaration" && node.declarations.length === 1
                    ? node.declarations[0].id.name
                    : node.id?.name;
                if (required.delete(name))
                  declarations.push(text.slice(statement.start, statement.end));
              }
              if (required.size)
                throw Error("Review panel dependencies " + Array.from(required).join(", "));
              return { contents: declarations.join("\n"), loader: dnd ? "tsx" : "ts" };
            },
          );
          // ThreadDockUI depends on a barrel with unrelated host-owned features.
          buildContext.onResolve({ filter: /^@\/renderer\/components\/common$/ }, ({ importer }) =>
            importer.endsWith("/ThreadDockUI.tsx")
              ? { path: join(repo, "src/renderer/components/common/Button.tsx") }
              : undefined,
          );
          // Keep the installed ring selectors and format function. Their
          // barrel also registers account management, private profiles and
          // network collectors that have no place in an isolated control.
          buildContext.onResolve({ filter: /^\.\/usageProviders$/ }, ({ importer }) =>
            importer.endsWith("/ProviderUsageCircle.tsx")
              ? { path: join(repo, "packages/agents-usage/src/providers.ts") }
              : undefined,
          );
          buildContext.onLoad(
            { filter: /\/src\/renderer\/components\/providers\/usageFormat\.ts$/ },
            async ({ path }) => {
              const text = await readFile(path, "utf8");
              const ast = parse(text, { sourceType: "module", plugins: ["typescript"] });
              const fn = ast.program.body.find(
                (n) =>
                  n.type === "ExportNamedDeclaration" &&
                  n.declaration?.id?.name === "usageDisplayPercent",
              );
              if (fn?.declaration.type !== "FunctionDeclaration")
                throw Error("Review renamed usage formatter");
              return { contents: text.slice(fn.start, fn.end), loader: "ts" };
            },
          );
          // These indicators use the real ring-only option. Fail if a
          // fixture accidentally requests a registry it has not installed.
          buildContext.onResolve({ filter: /^\.\/ProviderIcon$/ }, ({ importer }) =>
            importer.endsWith("/ProviderUsageCircle.tsx")
              ? { path: "absent-usage-registry", namespace: "kit-usage" }
              : undefined,
          );
          buildContext.onLoad({ filter: /.*/, namespace: "kit-usage" }, () => ({
            contents:
              'export function ProviderIcon(){throw Error("Unexpected provider lookup in the ring-only fixture")}',
            loader: "js",
          }));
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
                ? 'export const isMac=()=>document.documentElement.dataset.platform==="darwin";export const isWindows=()=>document.documentElement.dataset.platform==="win32";export const isRemoteSession=()=>document.documentElement.dataset.clientHost==="browser";export const readBridge=()=>{throw Error("Unexpected bridge call from isolated control")}'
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
