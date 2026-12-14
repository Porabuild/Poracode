import { WebSocket } from "ws";
import { ManagedRemoteAuth } from "../managedAuth";
import { ManagedListener } from "../managedListener";
import { useNativeRemoteProfile as createNativeRemoteProfile } from "../nativeRemoteProfile.testFixtures";
import { bindRemoteManagedRoutes } from "../managedRoutes";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RemoteAccessServer,
  type RemoteAccessServerOptions,
} from "../RemoteAccessServer.testFixtures";
import { LOCAL_CLIENT_HTML_HEAD_BYTES } from "../localClientHtml.testFixtures";

/**
 * Route-precedence and deep-link-refresh coverage for the bundled web client
 * (plan D2) against a real HTTP listener: the bundled build must win over the
 * pairing-page fallbacks, the SPA fallback must answer navigations only, and
 * API/auth/static traffic must never be swallowed by it.
 *
 * The install-layout root is redirected to a temp fixture through the module
 * seam, so no test writes into the repository tree.
 */

let bundledRoot = "";
const root = createNativeRemoteProfile();
let dispatch: Awaited<ReturnType<typeof bindRemoteManagedRoutes>>;
beforeEach(async () => {
  dispatch = await bindRemoteManagedRoutes(root());
});

vi.mock("../bundledWebClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bundledWebClient")>();
  return { ...actual, resolveBundledWebClientDir: () => bundledRoot };
});

vi.mock("@/host/db", () => ({
  addRuntimePersistenceHealthListener: vi.fn<(...args: unknown[]) => () => void>(() => () => {}),
  dbApplyThreadRuntimeEvents: vi.fn<(...args: unknown[]) => void>(),
  dbGetThreadRuntimeItem: vi.fn<(...args: unknown[]) => unknown>(() => null),
  dbGetThreads: vi.fn<(...args: unknown[]) => unknown[]>(() => []),
  dbGetThread: vi.fn<(...args: unknown[]) => unknown>(() => null),
  dbGetProject: vi.fn<(...args: unknown[]) => unknown>(() => null),
  dbGetState: vi.fn<(...args: unknown[]) => unknown>(() => null),
  dbReplaceThreadRuntimeSnapshot: vi.fn<(...args: unknown[]) => void>(),
  dbSetState: vi.fn<(...args: unknown[]) => void>(),
  runRuntimeControlWrite: vi.fn<(...args: unknown[]) => { ok: boolean }>(() => ({ ok: true })),
}));

const INDEX_MARKER = "BUNDLED-INDEX-MARKER";
const WORKER_MARKER = "BUNDLED-WORKER-MARKER";
const MANIFEST_MARKER = "Bundled manifest";

const servers: RemoteAccessServer[] = [];
let fixtureRoot = "";
let templateRoot = "";
let missingRoot = "";
let relativeBuildRoot = "";

// URL graph captured from the R35 relative Vite build. The bootstrap body is
// immaterial to resolution; the emitted entry/lazy-module/CSS names are kept.
// An archived complete build can exercise the same assertions without copying
// it: PORACODE_STATIC_TEST_BUILD_ROOT=/absolute/path/to/dist/renderer.
const RELATIVE_BUILD_GRAPH: Readonly<Record<string, string>> = {
  "index.html": `<!doctype html><html><head>
    <link rel="manifest" href="./manifest.webmanifest" />
    <link rel="icon" href="./app-icon.svg" />
    <link rel="icon" href="./icons/icon-192.png" />
    <script type="module" crossorigin src="./assets/index-BelynKyW.js"></script>
    <link rel="modulepreload" crossorigin href="./assets/preload-helper-HclGiUj8.js">
    <link rel="stylesheet" crossorigin href="./assets/git-diff-B1Ts6-1_.css">
    </head><body><div id="root"></div></body></html>`,
  "manifest.webmanifest": '{"name":"Poracode","start_url":"/"}',
  "app-icon.svg": "<svg></svg>",
  "icons/icon-192.png": "fixture-icon",
  "assets/index-BelynKyW.js": `const deps=["./main-DxfI7DQN.js","./main-Kexy3Ari.css"];
    import "./preload-helper-HclGiUj8.js";
    export const load=()=>import("./main-DxfI7DQN.js");`,
  "assets/preload-helper-HclGiUj8.js": "export const href=(path,base)=>new URL(path,base).href;",
  "assets/git-diff-B1Ts6-1_.css": ".diff{display:block}",
  "assets/main-DxfI7DQN.js": "export const boot=true;",
  "assets/main-Kexy3Ari.css": "#root{height:100%}",
};

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "poracode-router-web-"));
  templateRoot = mkdtempSync(join(tmpdir(), "poracode-router-template-"));
  relativeBuildRoot = mkdtempSync(join(tmpdir(), "poracode-router-relative-build-"));
  for (const [path, body] of Object.entries(RELATIVE_BUILD_GRAPH)) {
    mkdirSync(dirname(join(relativeBuildRoot, path)), { recursive: true });
    writeFileSync(join(relativeBuildRoot, path), body);
  }
  missingRoot = join(tmpdir(), "poracode-router-web-missing");
  mkdirSync(join(fixtureRoot, "assets"));
  mkdirSync(join(fixtureRoot, "poracode-ssh-runtime"));
  writeFileSync(join(fixtureRoot, "index.html"), `<!doctype html><title>${INDEX_MARKER}</title>`);
  writeFileSync(
    join(fixtureRoot, "manifest.webmanifest"),
    `{"name":"${MANIFEST_MARKER}","start_url":"/"}`,
  );
  writeFileSync(join(fixtureRoot, "service-worker.js"), `const ${WORKER_MARKER} = true;`);
  writeFileSync(join(fixtureRoot, "app-icon.svg"), '<svg id="bundled-icon"></svg>');
  writeFileSync(join(fixtureRoot, "notification.mp3"), Buffer.from("bundled-audio"));
  writeFileSync(join(fixtureRoot, "assets/app-abc123.js"), 'console.log("bundled-asset");');
  writeFileSync(join(fixtureRoot, "poracode-ssh-runtime/manifest.json"), '{"archive":"bundled"}');
  writeFileSync(join(fixtureRoot, "poracode-ssh-runtime/runtime.bin"), Buffer.from("bundled-bin"));
  // The desktop/checkout renderer build ships the raw worker template; the
  // router must keep the pairing worker for it.
  writeFileSync(join(templateRoot, "index.html"), `<!doctype html><title>${INDEX_MARKER}</title>`);
  writeFileSync(
    join(templateRoot, "service-worker.js"),
    'const BUILD_VERSION = "__PORACODE_BUILD_VERSION__";',
  );
  bundledRoot = fixtureRoot;
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
  rmSync(templateRoot, { recursive: true, force: true });
  rmSync(relativeBuildRoot, { recursive: true, force: true });
});

afterEach(async () => {
  bundledRoot = fixtureRoot;
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
});

function createServer(overrides: Partial<RemoteAccessServerOptions> = {}): RemoteAccessServer {
  const server = new RemoteAccessServer({
    managedRouteDispatch: dispatch,
    listener: new ManagedListener(root()),
    truncateThreadRuntime: () => {},
    appVersion: "1.0.0",
    identity: { desktopId: "desktop-static-test", label: "Static Assets Test" },
    host: "127.0.0.1",
    port: 0,
    callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
    tls: null,
    ...overrides,
  });
  servers.push(server);
  return server;
}

// Explicit close closes each response's socket, making server teardown deterministic.
function request(url: URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("connection", "close");
  return fetch(url, { ...init, headers });
}

describe("bundled web client route precedence", () => {
  it("serves the MCP App proxy with HTTP-enforced isolation before SPA fallback", async () => {
    const info = await createServer().start();
    const url = new URL("/mcp-apps/sandbox/v1", info.httpBaseUrl);
    url.searchParams.set(
      "csp",
      JSON.stringify({
        connectDomains: ["https://api.example.com", "https://bad.test; default-src *"],
      }),
    );
    const response = await request(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("sandbox allow-scripts;");
    expect(response.headers.get("content-security-policy")).toContain(
      "connect-src https://api.example.com;",
    );
    expect(response.headers.get("content-security-policy")).not.toContain("bad.test");
    expect(response.headers.get("permissions-policy")).toContain("camera=()");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("event.source === inner.contentWindow && event.origin === 'null'");
    expect(html).not.toContain(INDEX_MARKER);
  });

  it("serves the bundled build instead of the pairing artifacts", async () => {
    const info = await createServer().start();

    const document = await request(new URL("/", info.httpBaseUrl));
    expect(document.status).toBe(200);
    expect(document.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await document.text()).toContain(INDEX_MARKER);

    const manifest = await request(new URL("/manifest.webmanifest", info.httpBaseUrl));
    expect(manifest.status).toBe(200);
    expect(await manifest.text()).toContain(MANIFEST_MARKER);

    const worker = await request(new URL("/service-worker.js", info.httpBaseUrl));
    expect(worker.status).toBe(200);
    expect(worker.headers.get("cache-control")).toBe("no-cache, no-store, must-revalidate");
    const workerBody = await worker.text();
    expect(workerBody).toContain(WORKER_MARKER);
    expect(workerBody).not.toContain("poracode-remote-local");

    const icon = await request(new URL("/app-icon.svg", info.httpBaseUrl));
    expect(await icon.text()).toContain("bundled-icon");

    const audio = await request(new URL("/notification.mp3", info.httpBaseUrl));
    expect(audio.status).toBe(200);
    expect(audio.headers.get("content-type")).toBe("audio/mpeg");

    const asset = await request(new URL("/assets/app-abc123.js", info.httpBaseUrl));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    const runtime = await request(new URL("/poracode-ssh-runtime/manifest.json", info.httpBaseUrl));
    expect(runtime.status).toBe(200);
    expect(await runtime.json()).toEqual({ archive: "bundled" });
  });

  it("limits sockets on the live native listener and frees its slot after close", async () => {
    const authStore = await ManagedRemoteAuth.open(root());
    const info = await createServer({
      authStore,
      maxSocketsPerPrincipal: 1,
      maxTotalSockets: 2,
    }).start();
    const credential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token")!;
    const { accessToken } = await authStore.exchangePairingCredential({ credential });
    const sockets: WebSocket[] = [];
    const connectOnce = async () => {
      const { ticket } = await authStore.issueWebSocketTicket({ accessToken });
      const url = new URL("/ws", info.wsBaseUrl);
      url.searchParams.set("ticket", ticket);
      const socket = new WebSocket(url);
      sockets.push(socket);
      return new Promise<number>((resolveStatus, reject) => {
        socket.once("open", () => resolveStatus(101));
        socket.on("error", reject);
        socket.once("unexpected-response", (_request, response) => {
          response.resume();
          resolveStatus(response.statusCode ?? 0);
          socket.terminate();
        });
      });
    };
    try {
      expect(await connectOnce()).toBe(101);
      expect(await connectOnce()).toBe(429);
      const first = sockets[0]!;
      const closed = once(first, "close");
      first.close();
      await closed;
      await expect.poll(connectOnce).toBe(101);
    } finally {
      for (const socket of sockets) socket.terminate();
    }
  });

  it("checks reconnect epochs on the native listener before delivering queued control traffic", async () => {
    const authStore = await ManagedRemoteAuth.open(root());
    const info = await createServer({ authStore }).start();
    const credential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token")!;
    const { accessToken } = await authStore.exchangePairingCredential({ credential });
    const response = await request(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
      method: "POST",
      headers: { authorization: "Bearer " + accessToken },
    });
    expect(response.status).toBe(200);
    const { ticket } = (await response.json()) as { ticket: string };
    const url = new URL("/ws", info.wsBaseUrl);
    url.searchParams.set("ticket", ticket);
    url.searchParams.set("eventEpoch", "v1");
    const socket = new WebSocket(url);
    const frames: Record<string, unknown>[] = [];
    socket.on("message", (data) => frames.push(JSON.parse(String(data))));
    try {
      await once(socket, "open");
      expect(socket.extensions).toContain("permessage-deflate");
      const pong = once(socket, "pong");
      socket.ping("control");
      socket.send(" ".repeat(4096), { fin: false, compress: true });
      socket.send(JSON.stringify({ type: "ping", id: "queued" }), { fin: true, compress: true });
      expect((await pong)[0]).toEqual(Buffer.from("control"));
      await expect.poll(() => frames.length).toBeGreaterThanOrEqual(2);
      expect(frames[0]).toMatchObject({
        type: "ready",
        epoch: expect.stringMatching(/^[a-f0-9-]{36}$/),
      });
      expect(frames[1]).toMatchObject({ type: "pong", id: "queued" });
    } finally {
      socket.terminate();
    }
  });

  it("streams compressed native HTML and ranges spanning the rewritten head", async () => {
    const head = '<html><head><link href="./assets/app.css"></head>';
    const body = "<body>" + "ü".repeat(140000) + "</body></html>";
    const file = join(fixtureRoot, "index.html");
    const original = readFileSync(file);
    try {
      writeFileSync(file, head + body);
      const info = await createServer().start();
      const url = new URL("/", info.httpBaseUrl);
      const full = await request(url, { headers: { "accept-encoding": "gzip" } });
      expect(full.headers.get("content-encoding")).toBe("gzip");
      const html = await full.text();
      expect(html).toContain('href="/assets/app.css"');
      expect(html.endsWith(body)).toBe(true);
      const edge = Buffer.byteLength(html.slice(0, html.indexOf("<body>")));
      const range = await request(url, {
        headers: { range: "bytes=" + (edge - 4) + "-" + (edge + 5), "accept-encoding": "gzip" },
      });
      expect(range.status).toBe(206);
      expect(range.headers.get("content-encoding")).toBeNull();
      expect(await range.text()).toBe("ead><body>");
      const invalid = await request(url, { headers: { range: "bytes=999999-" } });
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get("content-range")).toBe("bytes */" + Buffer.byteLength(html));
    } finally {
      writeFileSync(file, original);
    }
  });

  it("answers HEAD for bundled files without a body", async () => {
    const info = await createServer().start();
    const response = await request(new URL("/manifest.webmanifest", info.httpBaseUrl), {
      method: "HEAD",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
    expect(await response.text()).toBe("");
  });

  it("serves byte ranges for bundled media", async () => {
    const info = await createServer().start();
    const response = await request(new URL("/notification.mp3", info.httpBaseUrl), {
      headers: { range: "bytes=0-3" },
    });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("bund");
  });

  it("refreshes deep links through the bundled app shell", async () => {
    const info = await createServer().start();
    const response = await request(
      new URL("/thread/thread-1?host=https%3A%2F%2Fexample", info.httpBaseUrl),
      {
        headers: { accept: "text/html,application/xhtml+xml" },
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await response.text()).toContain(INDEX_MARKER);
  });

  it("loads a relative built HTML and lazy CSS graph at root and nested route URLs", async () => {
    bundledRoot = process.env.PORACODE_STATIC_TEST_BUILD_ROOT
      ? resolve(process.env.PORACODE_STATIC_TEST_BUILD_ROOT)
      : relativeBuildRoot;
    // Every generated artifact supplied for qualification must keep its whole
    // original head in the supported recognition window.
    const sourceHtml = readFileSync(join(bundledRoot, "index.html"), "utf8");
    const sourceHeadEnd = sourceHtml.indexOf("</head>") + "</head>".length;
    expect(sourceHeadEnd).toBeGreaterThan("</head>".length);
    expect(Buffer.byteLength(sourceHtml.slice(0, sourceHeadEnd))).toBeLessThanOrEqual(
      LOCAL_CLIENT_HTML_HEAD_BYTES,
    );
    const info = await createServer().start();
    for (const path of ["/", "/thread/thread-1?host=https%3A%2F%2Fexample#resume"]) {
      const documentUrl = new URL(path, info.httpBaseUrl);
      const response = await request(documentUrl, {
        headers: { accept: "text/html" },
      });
      expect(response.status).toBe(200);
      expect(response.url).toBe(documentUrl.href.replace(/#.*$/u, ""));
      const html = await response.text();
      expect(html).toContain('<meta name="poracode-build-asset-base" content="/">');
      expect(html).not.toMatch(/<base\b/iu);
      const baseHref = /<base\s+href=["']([^"']+)["']/iu.exec(html)?.[1];
      const documentBase = baseHref ? new URL(baseHref, documentUrl) : documentUrl;
      expect(new URL("notes.md", documentBase).href).toBe(new URL("notes.md", documentUrl).href);
      expect(new URL("#section", documentBase).href).toBe(new URL("#section", documentUrl).href);
      const urls = [
        ...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/giu),
        ...html.matchAll(/<link\b[^>]*\bhref=["']([^"']+)["']/giu),
      ].map((match) => new URL(match[1]!, documentBase));
      expect(urls.length).toBeGreaterThan(0);
      expect(urls.some((url) => /\/assets\/index-[^/]+\.js$/u.test(url.pathname))).toBe(true);
      for (const url of urls) {
        const asset = await request(url);
        expect({ path: url.pathname, status: asset.status }).toEqual({
          path: url.pathname,
          status: 200,
        });
        if (!/\/assets\/index-[^/]+\.js$/u.test(url.pathname)) {
          await asset.arrayBuffer();
          continue;
        }
        const entry = await asset.text();
        // Vite's relative preload dependencies and dynamic imports resolve
        // from the module URL. Both the lazy main JS and its CSS must survive.
        const lazyPaths = new Set(
          [...entry.matchAll(/["'`]([^"'`]*\/main-[^"'`]+\.(?:js|css))["'`]/gu)].map(
            (match) => match[1]!,
          ),
        );
        expect([...lazyPaths].some((dependency) => dependency.endsWith(".js"))).toBe(true);
        expect([...lazyPaths].some((dependency) => dependency.endsWith(".css"))).toBe(true);
        for (const dependency of lazyPaths) {
          const lazyUrl = new URL(dependency, url);
          const lazyAsset = await request(lazyUrl);
          expect({ path: lazyUrl.pathname, status: lazyAsset.status }).toEqual({
            path: lazyUrl.pathname,
            status: 200,
          });
          expect(lazyAsset.headers.get("content-type")).toContain(
            dependency.endsWith(".css") ? "text/css" : "application/javascript",
          );
          await lazyAsset.arrayBuffer();
        }
      }
      // The fix must not turn a nested asset pathname into another asset alias.
      expect(
        (await request(new URL("/thread/assets/index-BelynKyW.js", info.httpBaseUrl))).status,
      ).toBe(404);
    }
  });

  it("never lets the SPA fallback swallow API errors, auth or files", async () => {
    const info = await createServer().start();

    const unauthorized = await request(new URL("/api/snapshot", info.httpBaseUrl), {
      headers: { accept: "text/html" },
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("content-type")).toContain("application/json");

    const unknownApi = await request(new URL("/api/does-not-exist", info.httpBaseUrl), {
      headers: { accept: "text/html" },
    });
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.headers.get("content-type")).toContain("application/json");

    const missingAsset = await request(new URL("/assets/missing.js", info.httpBaseUrl), {
      headers: { accept: "text/html" },
    });
    expect(missingAsset.status).toBe(404);
    expect(missingAsset.headers.get("content-type")).not.toContain("text/html");

    const arbitraryFile = await request(new URL("/secrets.json", info.httpBaseUrl), {
      headers: { accept: "text/html" },
    });
    expect(arbitraryFile.status).toBe(404);
    expect(arbitraryFile.headers.get("content-type")).not.toContain("text/html");

    const programmatic = await request(new URL("/thread/thread-1", info.httpBaseUrl));
    expect(programmatic.status).toBe(404);
    for (const path of [
      "/oauth/missing",
      "/.well-known/missing",
      "/forward/8080",
      "/thread/assets/index-BelynKyW.js",
      "/thread/icons/icon-192.png",
    ]) {
      const refused = await request(new URL(path, info.httpBaseUrl), {
        headers: { accept: "text/html" },
      });
      expect({ path, status: refused.status }).toEqual({ path, status: 404 });
      expect(refused.headers.get("content-type")).not.toContain("text/html");
    }
  });

  it("falls back to the pairing worker for an unfinalized bundled build", async () => {
    bundledRoot = templateRoot;
    const info = await createServer().start();

    const document = await request(new URL("/", info.httpBaseUrl));
    expect(await document.text()).toContain(INDEX_MARKER);

    const worker = await request(new URL("/service-worker.js", info.httpBaseUrl));
    expect(worker.status).toBe(200);
    expect(worker.headers.get("cache-control")).toBe("no-cache, no-store, must-revalidate");
    expect(await worker.text()).toContain("poracode-remote-local-1.0.0");

    const manifest = await request(new URL("/manifest.webmanifest", info.httpBaseUrl));
    expect(manifest.status).toBe(200);
    expect(await manifest.text()).not.toContain(MANIFEST_MARKER);

    const icon = await request(new URL("/app-icon.svg", info.httpBaseUrl));
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toContain("image/svg+xml");
    expect(await icon.text()).toContain("<svg");
  });

  it("keeps the pairing entry when the install layout ships no web client", async () => {
    bundledRoot = missingRoot;
    const info = await createServer().start();

    const document = await request(new URL("/", info.httpBaseUrl));
    expect(document.status).toBe(200);
    const html = await document.text();
    expect(html).toContain("Poracode");
    expect(html).toContain('rel="manifest"');
    expect(html).not.toContain(INDEX_MARKER);

    const manifest = await request(new URL("/manifest.webmanifest", info.httpBaseUrl));
    expect(manifest.status).toBe(200);
    await expect(manifest.json()).resolves.toMatchObject({ name: "Poracode", start_url: "/" });

    const worker = await request(new URL("/service-worker.js", info.httpBaseUrl));
    expect(worker.status).toBe(200);
    expect(worker.headers.get("cache-control")).toBe("no-cache, no-store, must-revalidate");
    expect(await worker.text()).toContain("poracode-remote-local-1.0.0");

    const icon = await request(new URL("/app-icon.svg", info.httpBaseUrl));
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toContain("image/svg+xml");

    // No pairing equivalent: the bundled-only paths stay truthful 404s.
    const audio = await request(new URL("/notification.mp3", info.httpBaseUrl));
    expect(audio.status).toBe(404);
    const runtime = await request(new URL("/poracode-ssh-runtime/manifest.json", info.httpBaseUrl));
    expect(runtime.status).toBe(404);

    // And an unmatched navigation stays a 404 instead of pretending to be the app.
    const deepLink = await request(new URL("/thread/thread-1", info.httpBaseUrl), {
      headers: { accept: "text/html" },
    });
    expect(deepLink.status).toBe(404);
  });

  it("holds the ingress slot until a slow static response completes", async () => {
    writeFileSync(join(fixtureRoot, "assets/slow.bin"), Buffer.alloc(4 * 1024 * 1024, 9));
    const info = await createServer({ maxConcurrentIngressWork: 1 }).start();
    const origin = new URL(info.httpBaseUrl);
    const socket = connect(Number(origin.port), origin.hostname);
    socket.on("error", () => {});
    try {
      await once(socket, "connect");
      socket.write("GET /assets/slow.bin HTTP/1.1\r\nHost: localhost\r\n\r\n");
      const [head] = (await once(socket, "data")) as [Buffer];
      expect(head.length).toBeGreaterThan(0);
      // Stop reading: the response is now in flight but cannot finish, so its
      // request lifetime (and the single ingress slot it holds) stays open.
      socket.pause();
      const blocked = await request(new URL("/assets/app-abc123.js", info.httpBaseUrl));
      expect(blocked.status).toBe(503);
      socket.destroy();
      await vi.waitFor(async () => {
        const released = await request(new URL("/assets/app-abc123.js", info.httpBaseUrl));
        expect(released.status).toBe(200);
      });
    } finally {
      socket.destroy();
    }
  });

  it("tears an in-flight static stream down on shutdown instead of draining it", async () => {
    writeFileSync(join(fixtureRoot, "assets/shutdown.bin"), Buffer.alloc(32 * 1024 * 1024, 5));
    const server = createServer({
      maxConcurrentIngressWork: 1,
      shutdownConnectionGraceMs: 100,
    });
    const info = await server.start();
    const origin = new URL(info.httpBaseUrl);
    const socket = connect(Number(origin.port), origin.hostname);
    socket.on("error", () => {});
    try {
      await once(socket, "connect");
      socket.write("GET /assets/shutdown.bin HTTP/1.1\r\nHost: localhost\r\n\r\n");
      const [head] = (await once(socket, "data")) as [Buffer];
      expect(head.length).toBeGreaterThan(0);
      // Stop reading far beyond any socket buffer: the transfer cannot finish
      // on its own and still holds the only ingress slot.
      socket.pause();
      const blocked = await request(new URL("/assets/app-abc123.js", info.httpBaseUrl));
      expect(blocked.status).toBe(503);
      const started = Date.now();
      await expect(server.dispose()).resolves.toBeUndefined();
      // Disposal is bounded by the 100 ms connection grace, not by draining
      // the stalled response.
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      socket.destroy();
    }
  });
});
