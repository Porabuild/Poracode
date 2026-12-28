// Isolated loopback origin. Both renderers get the production fonts and
// stylesheet, never each other's screenshots, trees, or computed geometry.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { build } from "esbuild";
import { transformAsync } from "@babel/core";
import { rendererStyles } from "../../scripts/extract-theme-tokens.mjs";

export const repo = resolve(import.meta.dirname, "../../..");
export const buildDir = join(repo, "tmp/blood/kit");
export const shots = join(repo, "tmp/pr-shots/blood-kit");

async function bundle() {
  const result = await build({
    entryPoints: [join(import.meta.dirname, "reference/root.jsx")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome130",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.env.DEV": "false",
    },
    write: false,
    plugins: [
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
const mime = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".png": "image/png",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".wgsl": "text/plain",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};
export async function serve() {
  const page =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/ref/renderer.css"><script type="module" src="/ref/root.js"></script></head><body><div id="root"></div></body></html>';
  const content = new Map([
    ["/ref/index.html", page],
    ["/ref/renderer.css", await rendererStyles()],
    ["/ref/root.js", await bundle()],
  ]);
  async function respond(req, res) {
    try {
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      let bytes = content.get(path);
      if (!bytes && /^\/web\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(path))
        bytes = await readFile(join(buildDir, path));
      if (
        !bytes &&
        /^\/(?:(?:ref|renderer)\/)?(?:fonts\/)?Geist(?:Mono)?-Variable\.woff2$/u.test(path)
      ) {
        bytes = await readFile(join(repo, "src/renderer/fonts", path.split("/").at(-1)));
      }
      if (!bytes) return res.writeHead(404).end();
      res.writeHead(200, {
        "Content-Type": mime[extname(path)] ?? "application/octet-stream",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'",
        "Cache-Control": "no-store",
      });
      res.end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  }
  const server = createServer((req, res) => {
    void respond(req, res);
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    async close() {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    },
  };
}
