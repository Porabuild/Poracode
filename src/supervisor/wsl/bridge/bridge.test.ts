import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * End-to-end tests for the in-distro bridge server. `bridge.mjs` uses
 * `node:path/posix` because it runs in a Linux distro in production — so
 * these tests must also execute on a POSIX host to exercise real paths.
 * On Windows dev machines the suite is skipped; CI in WSL / Linux runs it.
 */
const describeOnPosix = process.platform === "linux" ? describe : describe.skip;

const SECRET = "integration-test-secret";
const BRIDGE_SCRIPT = join(__dirname, "bridge.mjs");

it.skipIf(process.platform === "win32")(
  "confines bridge file reads, writes and listings after symlink resolution",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "poracode-bridge-boundary-"));
    const outside = mkdtempSync(join(tmpdir(), "poracode-bridge-private-"));
    const bridge = await startBridge();
    try {
      writeFileSync(join(outside, "synthetic.txt"), "private fixture");
      symlinkSync(outside, join(root, "escape"), "dir");
      for (const [endpoint, path, extra] of [
        ["read", join(root, "escape", "synthetic.txt"), {}],
        [
          "write",
          join(root, "escape", "synthetic.txt"),
          { contentBase64: Buffer.from("changed").toString("base64") },
        ],
        ["readdir", join(root, "escape"), {}],
      ] as const) {
        const response = await post(`${bridge.baseUrl}/v1/fs/${endpoint}`, {
          projectRoot: root,
          path,
          ...extra,
        });
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ code: "ESCAPE" });
      }
      const mediaStat = await post(`${bridge.baseUrl}/v1/fs/stat`, {
        projectRoot: root,
        paths: [join(root, "escape", "synthetic.txt")],
        follow: true,
      });
      expect(mediaStat.status).toBe(200);
      expect(mediaStat.body).toMatchObject({
        data: { stats: [{ exists: false, code: "ESCAPE" }] },
      });
      expect(readFileSync(join(outside, "synthetic.txt"), "utf8")).toBe("private fixture");
      writeFileSync(join(root, "inside.txt"), "inside fixture");
      symlinkSync(join(root, "inside.txt"), join(root, "inside-link.txt"));
      expect(
        (
          await post(`${bridge.baseUrl}/v1/fs/read`, {
            projectRoot: root,
            path: join(root, "inside-link.txt"),
          })
        ).status,
      ).toBe(200);
    } finally {
      await bridge.dispose();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  },
);

interface RunningBridge {
  child: ChildProcess;
  baseUrl: string;
  dispose: () => Promise<void>;
}

async function startBridge(extraEnv: Record<string, string> = {}): Promise<RunningBridge> {
  const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
    env: { ...process.env, PORACODE_HOOK_SECRET: SECRET, ...extraEnv },
    stdio: [extraEnv.PORACODE_BRIDGE_PARENT_STDIN === "1" ? "pipe" : "ignore", "pipe", "ignore"],
  });

  const baseUrl = await new Promise<string>((resolveUrl, reject) => {
    const rl = createInterface({ input: child.stdout! });
    const timer = setTimeout(() => reject(new Error("boot timed out")), 5_000);
    rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.type === "boot" && typeof msg.port === "number") {
          clearTimeout(timer);
          resolveUrl(`http://127.0.0.1:${msg.port}`);
        }
      } catch {
        // ignore non-JSON
      }
    });
    child.once("exit", () => reject(new Error("bridge exited before boot")));
  });

  return {
    child,
    baseUrl,
    dispose: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill();
      }),
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

it("exits the helper when its supervisor closes the parent pipe", async () => {
  const bridge = await startBridge({ PORACODE_BRIDGE_PARENT_STDIN: "1" });
  try {
    const exited = new Promise<number | null>((resolve) => bridge.child.once("exit", resolve));
    bridge.child.stdin!.end();
    expect(await exited).toBe(0);
  } finally {
    await bridge.dispose();
  }
});

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function listenLocalServer(server: Server, preferredHost: string): Promise<string> {
  return new Promise((resolve, reject) => {
    function listen(host: string) {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (host === preferredHost && error.code === "EADDRNOTAVAIL") {
          listen("0.0.0.0");
          return;
        }
        reject(error);
      });
      server.listen(0, host, () => {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("unexpected address");
        resolve(`http://${host}:${address.port}`);
      });
    }
    listen(preferredHost);
  });
}

async function post(url: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : null;
  return { status: response.status, body: parsed };
}

describe.skipIf(process.platform === "win32")(
  "bridge.mjs project-scope symlink containment",
  () => {
    let bridge: RunningBridge;
    let projectRoot: string;
    let outside: string;

    beforeEach(async () => {
      projectRoot = mkdtempSync(join(tmpdir(), "poracode-bridge-project-"));
      outside = mkdtempSync(join(tmpdir(), "poracode-bridge-outside-"));
      bridge = await startBridge();
    });

    afterEach(async () => {
      await bridge.dispose();
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    });

    function linkOrSkip(target: string, path: string, type: "dir" | "file", skip: () => void) {
      try {
        symlinkSync(target, path, type);
      } catch (error) {
        if (
          ["EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        ) {
          skip();
          return;
        }
        throw error;
      }
    }

    it("rejects rename through symlinked source and destination paths", async ({ skip }) => {
      const outsideDir = join(outside, "nested");
      const outsideFile = join(outsideDir, "secret.txt");
      const outsideLink = join(projectRoot, "outside-link");
      const sourceLink = join(projectRoot, "source-link");
      const destinationLink = join(projectRoot, "destination-link");
      const localFile = join(projectRoot, "local.txt");
      mkdirSync(outsideDir);
      writeFileSync(outsideFile, "private");
      writeFileSync(localFile, "local");
      linkOrSkip(outside, outsideLink, "dir", skip);
      linkOrSkip(outsideFile, sourceLink, "file", skip);
      linkOrSkip(outsideFile, destinationLink, "file", skip);

      for (const [from, to] of [
        [join(outsideLink, "nested", "secret.txt"), join(projectRoot, "stolen.txt")],
        [sourceLink, join(projectRoot, "moved-link")],
        [localFile, join(outsideLink, "nested", "written.txt")],
        [localFile, destinationLink],
      ]) {
        const response = await post(`${bridge.baseUrl}/v1/fs/rename`, { projectRoot, from, to });
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ ok: false, code: "ELOOP" });
      }

      expect(readFileSync(outsideFile, "utf8")).toBe("private");
      expect(readFileSync(localFile, "utf8")).toBe("local");
      expect(existsSync(join(outsideDir, "written.txt"))).toBe(false);
      expect(existsSync(join(projectRoot, "stolen.txt"))).toBe(false);
      expect(lstatSync(sourceLink).isSymbolicLink()).toBe(true);
      expect(lstatSync(destinationLink).isSymbolicLink()).toBe(true);

      const destination = join(projectRoot, "destination.txt");
      writeFileSync(destination, "old");
      const allowed = await post(`${bridge.baseUrl}/v1/fs/rename`, {
        projectRoot,
        from: localFile,
        to: destination,
      });
      expect(allowed.status).toBe(200);
      expect(readFileSync(destination, "utf8")).toBe("local");
      expect(existsSync(localFile)).toBe(false);

      const missing = await post(`${bridge.baseUrl}/v1/fs/rename`, {
        projectRoot,
        from: localFile,
        to: destination,
      });
      expect(missing.status).toBe(500);
      expect(missing.body).toMatchObject({ ok: false, code: "ENOENT" });
    });

    it("refuses to rename or replace a project root, including a symlinked root", async ({
      skip,
    }) => {
      const linkedRoot = join(outside, "project-link");
      linkOrSkip(projectRoot, linkedRoot, "dir", skip);
      writeFileSync(join(projectRoot, "source.txt"), "source");

      for (const root of [projectRoot, linkedRoot]) {
        for (const rootEndpoint of [root, `${root}/.`, `${root}/`]) {
          for (const [from, to] of [
            [rootEndpoint, join(root, "moved-root")],
            [join(root, "source.txt"), rootEndpoint],
          ]) {
            const response = await post(`${bridge.baseUrl}/v1/fs/rename`, {
              projectRoot: `${root}/.`,
              from,
              to,
            });
            expect(response.status).toBe(400);
            expect(response.body).toMatchObject({
              ok: false,
              code: "ESCAPE",
              message: "rename endpoints must stay within projectRoot",
            });
            expect(lstatSync(linkedRoot).isSymbolicLink()).toBe(true);
            expect(readFileSync(join(root, "source.txt"), "utf8")).toBe("source");
            expect(existsSync(join(root, "moved-root"))).toBe(false);
          }
        }
      }

      const allowed = await post(`${bridge.baseUrl}/v1/fs/rename`, {
        projectRoot: linkedRoot,
        from: join(linkedRoot, "source.txt"),
        to: join(linkedRoot, "destination.txt"),
      });
      expect(allowed.status).toBe(200);
      expect(lstatSync(linkedRoot).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(projectRoot, "destination.txt"), "utf8")).toBe("source");
      expect(existsSync(join(projectRoot, "source.txt"))).toBe(false);
    });

    it("confines both find modes while allowing symlinks inside the project", async ({ skip }) => {
      const insideDir = join(projectRoot, "inside");
      const insideLink = join(projectRoot, "inside-link");
      const outsideLink = join(projectRoot, "outside-link");
      const danglingLink = join(projectRoot, "dangling-link");
      const loopLink = join(projectRoot, "loop-link");
      mkdirSync(join(outside, "nested"));
      writeFileSync(join(outside, "nested", "secret.txt"), "private");
      mkdirSync(join(insideDir, "nested"), { recursive: true });
      writeFileSync(join(insideDir, "nested", "kept.txt"), "kept");
      linkOrSkip(outside, outsideLink, "dir", skip);
      linkOrSkip(insideDir, insideLink, "dir", skip);
      linkOrSkip(outside, join(insideDir, "escape"), "dir", skip);
      linkOrSkip(join(outside, "missing"), danglingLink, "dir", skip);
      linkOrSkip(loopLink, loopLink, "dir", skip);

      for (const newestFirst of [false, true]) {
        for (const root of [
          outside,
          outsideLink,
          join(outsideLink, "nested"),
          join(insideLink, "escape"),
        ]) {
          const response = await post(`${bridge.baseUrl}/v1/fs/find`, {
            projectRoot,
            root,
            newestFirst,
          });
          expect(response.status).toBe(400);
          expect(response.body).toMatchObject({ ok: false, code: "ESCAPE" });
        }

        for (const [root, expected] of [
          [projectRoot, "inside/nested/kept.txt"],
          [insideLink, "nested/kept.txt"],
          [join(insideLink, "nested"), "kept.txt"],
        ]) {
          const response = await post(`${bridge.baseUrl}/v1/fs/find`, {
            projectRoot,
            root,
            newestFirst,
          });
          expect(response.status).toBe(200);
          const data = (response.body as { data: { entries: { path: string }[] } }).data;
          const paths = data.entries.map((entry) => entry.path);
          expect(paths).toContain(expected);
          expect(paths.some((path) => path.includes("escape") || path.includes("secret"))).toBe(
            false,
          );
        }

        for (const root of [
          join(projectRoot, "missing"),
          join(insideDir, "nested", "kept.txt", "child"),
          danglingLink,
          loopLink,
        ]) {
          const unresolved = await post(`${bridge.baseUrl}/v1/fs/find`, {
            projectRoot,
            root,
            newestFirst,
          });
          expect(unresolved.status).toBe(200);
          expect(unresolved.body).toMatchObject({ data: { entries: [], truncated: false } });
        }
      }
    });
  },
);

describe("bridge.mjs Browser MCP proxy", () => {
  let upstream: Server;
  let upstreamBaseUrl: string;
  let bridge: RunningBridge;
  let received:
    | {
        url: string | undefined;
        authorization: string | undefined;
        sessionId: string | undefined;
        body: string;
      }
    | undefined;

  beforeEach(async () => {
    received = undefined;
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received = {
          url: req.url,
          authorization: req.headers.authorization,
          sessionId:
            typeof req.headers["mcp-session-id"] === "string"
              ? req.headers["mcp-session-id"]
              : undefined,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.setHeader("mcp-session-id", "upstream-session");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
      });
    });
    upstreamBaseUrl = await listenLocalServer(upstream, "0.0.0.0");
    bridge = await startBridge({
      PORACODE_BROWSER_MCP_URL: upstreamBaseUrl,
      PORACODE_BROWSER_MCP_TOKEN: "upstream-token",
    });
  });

  afterEach(async () => {
    await bridge.dispose();
    await closeServer(upstream);
  });

  it("serves a WSL-local MCP endpoint that proxies to the host browser MCP", async () => {
    const response = await fetch(`${bridge.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${SECRET}`,
        "content-type": "application/json",
        "mcp-session-id": "agent-session",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBe("upstream-session");
    await expect(response.json()).resolves.toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { ok: true },
    });
    expect(received).toEqual({
      url: "/mcp",
      authorization: "Bearer upstream-token",
      sessionId: "agent-session",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
  });

  it("reaches a loopback-only upstream even when a default gateway exists (mirrored networking)", async () => {
    // In mirrored WSL networking the default gateway is the LAN router, not
    // the host; the proxy must not force-rewrite 127.0.0.1 to it.
    const loopbackUpstream = createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { via: "loopback" } }));
    });
    const loopbackBaseUrl = await listenLocalServer(loopbackUpstream, "127.0.0.1");
    const loopbackBridge = await startBridge({
      PORACODE_BROWSER_MCP_URL: loopbackBaseUrl,
      PORACODE_BROWSER_MCP_TOKEN: "upstream-token",
    });

    try {
      const response = await fetch(`${loopbackBridge.baseUrl}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        jsonrpc: "2.0",
        id: 7,
        result: { via: "loopback" },
      });
    } finally {
      await loopbackBridge.dispose();
      await closeServer(loopbackUpstream);
    }
  });

  it("matches the host MCP endpoint when clients probe SSE with GET", async () => {
    const response = await fetch(`${bridge.baseUrl}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${SECRET}` },
    });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(received).toBeUndefined();
  });
});

describeOnPosix("bridge.mjs fs endpoints", () => {
  let bridge: RunningBridge;
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = mkdtempSync(join(tmpdir(), "lc-bridge-root-"));
    mkdirSync(join(projectRoot, "src"));
    writeFileSync(join(projectRoot, "README.md"), "hi");
    writeFileSync(join(projectRoot, "src", "index.ts"), "// x");
    bridge = await startBridge();
  });

  afterEach(async () => {
    await bridge.dispose();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("readdir lists files and directories", async () => {
    const { status, body } = await post(`${bridge.baseUrl}/v1/fs/readdir`, {
      projectRoot: projectRoot,
      path: projectRoot,
    });
    expect(status).toBe(200);
    const envelope = body as { ok: boolean; data: { entries: { name: string; type: string }[] } };
    expect(envelope.ok).toBe(true);
    const names = envelope.data.entries.map((e) => e.name).sort();
    expect(names).toEqual(["README.md", "src"]);
  });

  it("readdir with includeChildCount marks empty dirs", async () => {
    mkdirSync(join(projectRoot, "empty"));
    const { body } = await post(`${bridge.baseUrl}/v1/fs/readdir`, {
      projectRoot: projectRoot,
      path: projectRoot,
      includeChildCount: true,
    });
    const envelope = body as {
      data: { entries: { name: string; type: string; hasChildren?: boolean }[] };
    };
    const empty = envelope.data.entries.find((e) => e.name === "empty");
    const src = envelope.data.entries.find((e) => e.name === "src");
    expect(empty?.hasChildren).toBe(false);
    expect(src?.hasChildren).toBe(true);
  });

  it("readdir rejects paths that escape the project root", async () => {
    const { status, body } = await post(`${bridge.baseUrl}/v1/fs/readdir`, {
      projectRoot: projectRoot,
      path: "/etc",
    });
    expect(status).toBe(400);
    const envelope = body as { ok: boolean; code: string };
    expect(envelope.ok).toBe(false);
    expect(envelope.code).toBe("ESCAPE");
  });

  it("rejects unauthorized requests", async () => {
    const response = await fetch(`${bridge.baseUrl}/v1/fs/readdir`, {
      method: "POST",
      headers: { authorization: "Bearer WRONG", "content-type": "application/json" },
      body: JSON.stringify({ projectRoot, path: projectRoot }),
    });
    expect(response.status).toBe(401);
  });

  it("stat returns batched stats with Node-style error codes", async () => {
    const { body } = await post(`${bridge.baseUrl}/v1/fs/stat`, {
      projectRoot: projectRoot,
      paths: [join(projectRoot, "README.md"), join(projectRoot, "missing.txt")],
    });
    const envelope = body as {
      data: {
        stats: { path: string; exists: boolean; isFile?: boolean; code?: string }[];
      };
    };
    expect(envelope.data.stats).toHaveLength(2);
    expect(envelope.data.stats[0]?.exists).toBe(true);
    expect(envelope.data.stats[0]?.isFile).toBe(true);
    expect(envelope.data.stats[1]?.exists).toBe(false);
    expect(envelope.data.stats[1]?.code).toBe("ENOENT");
  });

  it("moves without replacing an existing destination", async () => {
    const source = join(projectRoot, "source.txt");
    const destination = join(projectRoot, "destination.txt");
    writeFileSync(source, "source");
    writeFileSync(destination, "destination");

    const collision = await post(`${bridge.baseUrl}/v1/fs/move-no-replace`, {
      projectRoot,
      from: source,
      to: destination,
    });
    expect(collision.status).toBe(409);
    expect(readFileSync(source, "utf8")).toBe("source");
    expect(readFileSync(destination, "utf8")).toBe("destination");

    rmSync(destination);
    const moved = await post(`${bridge.baseUrl}/v1/fs/move-no-replace`, {
      projectRoot,
      from: source,
      to: destination,
    });
    expect(moved.status).toBe(200);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(destination, "utf8")).toBe("source");
  });

  it("rejects mutations through a symbolic-link ancestor", async () => {
    const outside = mkdtempSync(join(tmpdir(), "poracode-bridge-outside-"));
    try {
      writeFileSync(join(outside, "keep.txt"), "keep");
      symlinkSync(outside, join(projectRoot, "outside-link"));
      const response = await post(`${bridge.baseUrl}/v1/fs/rm`, {
        projectRoot,
        path: join(projectRoot, "outside-link", "keep.txt"),
        recursive: false,
        force: false,
      });

      expect(response.status).toBe(400);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("find walks the tree, skips ignored dirs, and caps at maxEntries", async () => {
    mkdirSync(join(projectRoot, "node_modules"));
    writeFileSync(join(projectRoot, "node_modules", "a.js"), "");
    const { body } = await post(`${bridge.baseUrl}/v1/fs/find`, {
      projectRoot: projectRoot,
      maxEntries: 100,
      ignore: ["node_modules", ".git"],
    });
    const envelope = body as {
      data: { entries: { path: string; name: string; type: string }[]; truncated: boolean };
    };
    const paths = envelope.data.entries.map((e) => e.path).sort();
    expect(paths).toContain("README.md");
    expect(paths).toContain("src");
    expect(paths).toContain("src/index.ts");
    expect(paths.some((p) => p.includes("node_modules"))).toBe(false);
    expect(envelope.data.truncated).toBe(false);
  });

  it("find retains newest matching files across the full tree, evicting the oldest", async () => {
    mkdirSync(join(projectRoot, "old"));
    mkdirSync(join(projectRoot, "mid"));
    mkdirSync(join(projectRoot, "new"));
    const oldPath = join(projectRoot, "old", "session.jsonl");
    const midPath = join(projectRoot, "mid", "session.jsonl");
    const newPath = join(projectRoot, "new", "session.jsonl");
    writeFileSync(oldPath, "old");
    writeFileSync(midPath, "mid");
    writeFileSync(newPath, "new");
    utimesSync(oldPath, new Date(1_000), new Date(1_000));
    utimesSync(midPath, new Date(1_500), new Date(1_500));
    utimesSync(newPath, new Date(2_000), new Date(2_000));

    const { body } = await post(`${bridge.baseUrl}/v1/fs/find`, {
      projectRoot,
      maxEntries: 2,
      fileName: "session.jsonl",
      newestFirst: true,
    });
    const envelope = body as {
      data: {
        entries: { path: string; name: string; type: string; mtimeMs?: number }[];
        truncated: boolean;
      };
    };
    expect(envelope.data.entries).toEqual([
      { path: "new/session.jsonl", name: "session.jsonl", type: "file", mtimeMs: 2_000 },
      { path: "mid/session.jsonl", name: "session.jsonl", type: "file", mtimeMs: 1_500 },
    ]);
    expect(envelope.data.truncated).toBe(true);
  });

  it("classifies symlinks and their target kind", async () => {
    try {
      symlinkSync(join(projectRoot, "src"), join(projectRoot, "src-link"));
    } catch {
      // Symlink creation can require admin on Windows — skip the assertion if
      // the kernel refused to make the link rather than flake the test suite.
      return;
    }
    const { body } = await post(`${bridge.baseUrl}/v1/fs/readdir`, {
      projectRoot: projectRoot,
      path: projectRoot,
    });
    const envelope = body as {
      data: { entries: { name: string; type: string; isDirectoryLink?: boolean }[] };
    };
    const link = envelope.data.entries.find((e) => e.name === "src-link");
    expect(link?.type).toBe("symlink");
    expect(link?.isDirectoryLink).toBe(true);
  });

  it("serves directory requests while checkpoint Git is waiting", async () => {
    git(projectRoot, "init");
    const tools = mkdtempSync(join(tmpdir(), "poracode-bridge-slow-git-"));
    const entered = join(tools, "entered");
    const release = join(tools, "release");
    writeFileSync(
      join(tools, "git"),
      `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "$2" = "--is-inside-work-tree" ]; then
  touch "$PORACODE_TEST_GIT_ENTERED"
  while [ ! -e "$PORACODE_TEST_GIT_RELEASE" ]; do sleep 0.01; done
fi
exec /usr/bin/git "$@"
`,
      { mode: 0o755 },
    );
    const slow = await startBridge({
      PATH: `${tools}:${process.env.PATH}`,
      PORACODE_TEST_GIT_ENTERED: entered,
      PORACODE_TEST_GIT_RELEASE: release,
    });
    const checkpoint = post(`${slow.baseUrl}/v1/git/checkpoint-snapshot`, {
      projectRoot,
      ref: "refs/poracode/checkpoints/thread/item",
      metadata: { threadId: "thread" },
    });
    try {
      const deadline = Date.now() + 5_000;
      while (!existsSync(entered) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(existsSync(entered)).toBe(true);
      const response = await Promise.race([
        post(`${slow.baseUrl}/v1/fs/readdir`, { projectRoot, path: projectRoot }),
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error("Folder request waited on checkpoint Git")),
            1_000,
          ).unref(),
        ),
      ]);
      expect(response.status).toBe(200);
    } finally {
      writeFileSync(release, "release");
      try {
        expect((await checkpoint).status).toBe(200);
      } finally {
        await slow.dispose();
        rmSync(tools, { recursive: true, force: true });
      }
    }
  });

  it("creates git checkpoint snapshots inside the bridge process", async () => {
    git(projectRoot, "init");
    git(projectRoot, "config", "user.email", "test@example.com");
    git(projectRoot, "config", "user.name", "Poracode Test");
    git(projectRoot, "add", "README.md");
    git(projectRoot, "commit", "-m", "init");
    writeFileSync(join(projectRoot, "README.md"), "after");
    writeFileSync(join(projectRoot, "new.txt"), "new");

    const metadata = {
      threadId: "thread-1",
      checkpointItemId: "user-1",
      capturedAt: "2026-05-16T00:00:00.000Z",
      ref: "refs/poracode/checkpoints/dGhyZWFkLTE/dXNlci0x",
      // Finalized checkpoints can carry a large changed-file manifest. Keep it
      // above common argv limits to prove commit-tree receives it over stdin.
      changedFiles: [{ path: `generated/${"x".repeat(300_000)}.txt` }],
    };
    const { status, body } = await post(`${bridge.baseUrl}/v1/git/checkpoint-snapshot`, {
      projectRoot,
      ref: metadata.ref,
      metadata,
    });

    expect(status).toBe(200);
    const envelope = body as { ok: boolean; data: { commit: string } };
    expect(envelope.ok).toBe(true);
    const commit = envelope.data.commit;
    expect(git(projectRoot, "rev-parse", "--verify", metadata.ref).trim()).toBe(commit);
    git(projectRoot, "read-tree", "--reset", "-u", metadata.ref);
    expect(readFileSync(join(projectRoot, "README.md"), "utf8")).toBe("after");
    expect(readFileSync(join(projectRoot, "new.txt"), "utf8")).toBe("new");
    expect(
      readdirSync(join(projectRoot, ".git")).some((name) => name.startsWith("index.poracode-")),
    ).toBe(false);
  });

  it("falls back to a Poracode identity when the repository has no git identity", async () => {
    git(projectRoot, "init");
    // Fresh distros can have no user.name/user.email in any config scope.
    // Route the bridge's own global/system config at nonexistent files so it
    // sees exactly that, instead of inheriting the host's real identity.
    const identityBridge = await startBridge({
      GIT_CONFIG_GLOBAL: join(projectRoot, "absent-global-config"),
      GIT_CONFIG_SYSTEM: join(projectRoot, "absent-system-config"),
      GIT_CONFIG_NOSYSTEM: "1",
    });
    try {
      const metadata = {
        threadId: "thread-1",
        checkpointItemId: "user-1",
        capturedAt: "2026-05-16T00:00:00.000Z",
        ref: "refs/poracode/checkpoints/dGhyZWFkLTE/dXNlci0x",
      };
      const { status, body } = await post(`${identityBridge.baseUrl}/v1/git/checkpoint-snapshot`, {
        projectRoot,
        ref: metadata.ref,
        metadata,
      });

      expect(status).toBe(200);
      const envelope = body as { ok: boolean; data: { commit: string } };
      expect(envelope.ok).toBe(true);
      expect(git(projectRoot, "log", "-1", "--format=%an <%ae>", envelope.data.commit).trim()).toBe(
        "Poracode <checkpoints@poracode.local>",
      );
    } finally {
      await identityBridge.dispose();
    }
  });

  it("runs structured git batches without a shell", async () => {
    git(projectRoot, "init");
    git(projectRoot, "config", "user.email", "test@example.com");
    git(projectRoot, "config", "user.name", "Poracode Test");

    const { status, body } = await post(`${bridge.baseUrl}/v1/git/batch`, {
      timeoutMs: 10_000,
      commands: [
        { cwd: projectRoot, args: ["rev-parse", "--is-inside-work-tree"] },
        { cwd: projectRoot, args: ["status", "--porcelain=v2", "-b"] },
      ],
    });

    expect(status).toBe(200);
    const envelope = body as {
      ok: boolean;
      data: { results: Array<{ ok: boolean; stdout: string; exitCode: number }> };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.results[0]).toMatchObject({ ok: true, stdout: "true\n", exitCode: 0 });
    expect(envelope.data.results[1]?.stdout).toContain("# branch.head");
  });

  it("runs structured process batches without a shell", async () => {
    const { status, body } = await post(`${bridge.baseUrl}/v1/process/batch`, {
      timeoutMs: 10_000,
      commands: [
        {
          command: process.execPath,
          cwd: projectRoot,
          args: ["-e", "process.stdout.write(process.cwd())"],
        },
      ],
    });

    expect(status).toBe(200);
    const envelope = body as {
      ok: boolean;
      data: { results: Array<{ ok: boolean; stdout: string; exitCode: number }> };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.results[0]).toMatchObject({
      ok: true,
      stdout: projectRoot,
      exitCode: 0,
    });
  });

  it("kills a timed-out process and its descendants", async () => {
    const script = [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });',
      "process.stdout.write(String(child.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const { status, body } = await post(`${bridge.baseUrl}/v1/process/exec`, {
      command: process.execPath,
      cwd: projectRoot,
      args: ["-e", script],
      timeoutMs: 1_000,
    });
    const envelope = body as {
      ok: boolean;
      data: { ok: boolean; stdout: string; timedOut?: boolean };
    };
    const descendantPid = Number(envelope.data.stdout);

    try {
      expect(status).toBe(200);
      expect(envelope.ok).toBe(true);
      expect(envelope.data).toMatchObject({ ok: false, timedOut: true });
      expect(Number.isInteger(descendantPid)).toBe(true);
      await expect.poll(() => isProcessRunning(descendantPid), { timeout: 3_000 }).toBe(false);
    } finally {
      try {
        process.kill(descendantPid, "SIGKILL");
      } catch {
        // Already reaped by the bridge timeout.
      }
    }
  });

  it("kills a successful process command's remaining process group", async () => {
    const script = [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      "child.unref();",
      "process.stdout.write(String(child.pid));",
    ].join("\n");
    const { status, body } = await post(`${bridge.baseUrl}/v1/process/exec`, {
      command: process.execPath,
      cwd: projectRoot,
      args: ["-e", script],
      timeoutMs: 5_000,
    });
    const envelope = body as {
      ok: boolean;
      data: { ok: boolean; stdout: string; exitCode: number };
    };
    const descendantPid = Number(envelope.data.stdout);

    try {
      expect(status).toBe(200);
      expect(envelope.ok).toBe(true);
      expect(envelope.data).toMatchObject({ ok: true, exitCode: 0 });
      expect(Number.isInteger(descendantPid)).toBe(true);
      await expect.poll(() => isProcessRunning(descendantPid), { timeout: 3_000 }).toBe(false);
    } finally {
      try {
        process.kill(descendantPid, "SIGKILL");
      } catch {
        // Already reaped by the bridge completion cleanup.
      }
    }
  });

  it("strips inherited Git control variables from process env", async () => {
    await bridge.dispose();
    bridge = await startBridge({ GIT_DIR: "/tmp/host-git-dir" });

    const { status, body } = await post(`${bridge.baseUrl}/v1/process/exec`, {
      command: "sh",
      cwd: projectRoot,
      args: ["-lc", 'printf "%s" "${GIT_DIR:-missing}"'],
      timeoutMs: 10_000,
    });

    expect(status).toBe(200);
    const envelope = body as {
      ok: boolean;
      data: { ok: boolean; stdout: string; exitCode: number };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ ok: true, stdout: "missing", exitCode: 0 });
  });

  it("closes login-shell stdin before collecting its environment", async () => {
    const shell = join(projectRoot, "login-shell");
    writeFileSync(
      shell,
      "#!/bin/sh\nread unused || true\nexport PORACODE_TEST_LOGIN_EOF=ready\nenv -0\n",
      { mode: 0o755 },
    );
    const login = await startBridge({ SHELL: shell });
    try {
      const result = await post(`${login.baseUrl}/v1/process/exec`, {
        cwd: projectRoot,
        command: "/bin/sh",
        args: ["-c", 'printf %s "$PORACODE_TEST_LOGIN_EOF"'],
        loginEnv: true,
      });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ data: { ok: true, stdout: "ready" } });
    } finally {
      await login.dispose();
    }
  }, 5_000);

  it("runs login-env git execs without exposing the bridge secret to hooks", async () => {
    git(projectRoot, "init");
    git(projectRoot, "config", "user.email", "test@example.com");
    git(projectRoot, "config", "user.name", "Poracode Test");
    mkdirSync(join(projectRoot, ".githooks"));
    const hookPath = join(projectRoot, ".githooks", "pre-commit");
    writeFileSync(
      hookPath,
      [
        "#!/bin/sh",
        'printf "%s" "${PORACODE_HOOK_SECRET:-missing}" > "$PWD/hook-env.txt"',
        'printf ":%s" "${PORACODE_HOOK_PROTOCOL_VERSION:-missing}" >> "$PWD/hook-env.txt"',
        "",
      ].join("\n"),
    );
    chmodSync(hookPath, 0o755);
    git(projectRoot, "config", "core.hooksPath", ".githooks");
    writeFileSync(join(projectRoot, "README.md"), "after");
    git(projectRoot, "add", "README.md");

    const { status, body } = await post(`${bridge.baseUrl}/v1/git/exec`, {
      cwd: projectRoot,
      args: ["commit", "-m", "with hook"],
      loginEnv: true,
      timeoutMs: 10_000,
    });

    expect(status).toBe(200);
    const envelope = body as {
      ok: boolean;
      data: { ok: boolean; stdout: string; exitCode: number };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ ok: true, exitCode: 0 });
    expect(readFileSync(join(projectRoot, "hook-env.txt"), "utf8")).toBe("missing:missing");
  });
});

describe.skipIf(process.platform === "win32")("bridge.mjs git stdin", () => {
  const HELLO_BLOB = "ce013625030ba8dba906f756967f9e9ca394464a";
  let bridge: RunningBridge;
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = mkdtempSync(join(tmpdir(), "lc-bridge-stdin-"));
    git(projectRoot, "init");
    bridge = await startBridge();
  });

  afterEach(async () => {
    await bridge.dispose();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  type ExecEnvelope = { ok: boolean; data: { ok: boolean; stdout: string; exitCode: number } };

  it("writes input to the stdin of a git exec", async () => {
    const { status, body } = await post(`${bridge.baseUrl}/v1/git/exec`, {
      cwd: projectRoot,
      args: ["hash-object", "--stdin"],
      input: "hello\n",
      timeoutMs: 10_000,
    });

    expect(status).toBe(200);
    expect((body as ExecEnvelope).data).toMatchObject({
      ok: true,
      stdout: `${HELLO_BLOB}\n`,
      exitCode: 0,
    });
  });

  it("writes per-command input in a git batch", async () => {
    const { status, body } = await post(`${bridge.baseUrl}/v1/git/batch`, {
      timeoutMs: 10_000,
      commands: [
        { cwd: projectRoot, args: ["hash-object", "--stdin"], input: "hello\n" },
        { cwd: projectRoot, args: ["hash-object", "--stdin"] },
      ],
    });

    expect(status).toBe(200);
    const results = (body as { data: { results: Array<{ ok: boolean; stdout: string }> } }).data
      .results;
    expect(results[0]).toMatchObject({ ok: true, stdout: `${HELLO_BLOB}\n` });
    // No input: stdin is closed empty, which hashes the empty blob.
    expect(results[1]).toMatchObject({
      ok: true,
      stdout: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391\n",
    });
  });

  it("rejects non-string input", async () => {
    for (const input of [42, ["hello"], null, { text: "hello" }]) {
      const exec = await post(`${bridge.baseUrl}/v1/git/exec`, {
        cwd: projectRoot,
        args: ["hash-object", "--stdin"],
        input,
      });
      expect(exec.status).toBe(400);
      expect(exec.body).toMatchObject({ code: "EINVAL", message: "input must be a string" });
    }
    const batch = await post(`${bridge.baseUrl}/v1/git/batch`, {
      commands: [{ cwd: projectRoot, args: ["hash-object", "--stdin"], input: 7 }],
    });
    expect(batch.status).toBe(400);
    expect(batch.body).toMatchObject({ code: "EINVAL", message: "input must be a string" });
  });

  it("rejects input over 1 MiB with the validation error", async () => {
    const { status, body } = await post(`${bridge.baseUrl}/v1/git/exec`, {
      cwd: projectRoot,
      args: ["hash-object", "--stdin"],
      input: "x".repeat(1024 * 1024 + 1),
    });

    expect(status).toBe(400);
    expect(body).toMatchObject({ code: "EINVAL", message: "input too large" });
  });

  it("accepts input of exactly 1 MiB", async () => {
    const { status, body } = await post(`${bridge.baseUrl}/v1/git/exec`, {
      cwd: projectRoot,
      args: ["hash-object", "--stdin"],
      input: "x".repeat(1024 * 1024),
      timeoutMs: 10_000,
    });

    expect(status).toBe(200);
    expect((body as ExecEnvelope).data).toMatchObject({ ok: true, exitCode: 0 });
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}
