#!/usr/bin/env node
/**
 * Poracode in-distro bridge server — runs INSIDE a WSL distro.
 *
 * Owns two kinds of endpoints, both guarded by the shared bearer secret:
 *
 *   1. `/v1/agent-event` — ingress for CLI hook plugins that live inside
 *      the distro. They can't reach the Windows-host `HookIngress` via
 *      WSL2 NAT loopback, so they POST to this bridge and it forwards the
 *      envelope out over stdout to the supervisor.
 *
 *   2. Project watch subscriptions and the browser MCP proxy.
 *      Git and process requests use private poracode-wslexec pipes.
 *
 * Wire format on stdout (unchanged; reads are HTTP responses):
 *   {"type":"boot","port":<n>,"protocolVersion":<n>,"version":"<x>"}\n once
 *   {"type":"event","payload":<envelope>}\n                       per hook
 *   {"type":"error","message":"…"}\n                              optional
 *
 * The script intentionally has no `import`s beyond `node:*` and writes
 * only transient response buffers — no state on disk.
 *
 * The `version` field in `boot` is consumed by the Windows-side
 * `WslBridgeServer` to detect stale copies. Bump on every behavioural
 * change to the wire format, auth model, or endpoint surface.
 */

import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { watch as fsWatch } from "node:fs";
// We always run on Linux inside a distro, so force POSIX semantics — this
// also keeps the unit tests path-agnostic when executed on a Windows host.
import { isAbsolute, normalize, resolve as resolvePath } from "node:path/posix";
import { createRequire } from "node:module";

// Bumped on every behavioural change. Windows side reads this via regex.
// Parent-pipe EOF now releases idle bridges and orphaned helpers.
// 2.17.0: forces replacement of 2.16.0 helpers deployed before
// symlink-ancestor mutation rejection — that behavior shipped while the
// constant still said 2.16.0, so the handshake cannot tell them apart.
// 2.18.0: project reads, listings and editor writes reject symlink escapes.
// 2.19.0: checkpoint Git and login-shell capture yield while subprocesses run.
// 2.20.0: git exec and batch commands accept `input` and write it to stdin.
// 2.21.0: rename and find enforce project containment across symlinks.
// 2.22.0: filesystem operations moved exclusively to poracode-wslfs.
// 2.23.0: process and Git routes removed in favor of wslexec.
const BRIDGE_VERSION = "2.23.0";

/**
 * Lazily loads `@parcel/watcher` (staged next to this script as
 * `watcher.node`). Returns null if the binding is missing or the host CPU
 * can't load it — callers fall back to `fs.watch`.
 */
let cachedParcel;
function loadParcelWatcher() {
  if (cachedParcel !== undefined) return cachedParcel;
  try {
    const require = createRequire(import.meta.url);
    const binding = require("./watcher.node");
    if (binding && typeof binding.subscribe === "function") {
      cachedParcel = binding;
      return binding;
    }
  } catch {
    // fall through
  }
  cachedParcel = null;
  return null;
}

const PROTOCOL_VERSION = Number(process.env.PORACODE_HOOK_PROTOCOL_VERSION ?? "1") || 1;
const SECRET = process.env.PORACODE_HOOK_SECRET;
const HOOK_PATH = "/v1/agent-event";
const MCP_PATH = "/mcp";
const MAX_HOOK_BODY_BYTES = 64 * 1024;
// Large enough for a ~1MB editable file after base64 expansion (+33%) plus
// JSON framing. Hard cap — anything larger should use a streaming transport.
const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MCP_BODY_BYTES = 1024 * 1024;
const VALID_INTENTS = new Set([
  "session.started",
  "session.turn_started",
  "session.needs_approval",
  "session.needs_reply",
  "session.turn_finished",
  "session.turn_errored",
]);

if (!SECRET) {
  emit({ type: "error", message: "PORACODE_HOOK_SECRET missing in bridge env" });
  process.exit(2);
}

function emit(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function respond(res, status, body) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function respondOk(res, data) {
  respond(res, 200, { ok: true, data });
}

function respondErr(res, status, code, message) {
  respond(res, status, { ok: false, code, message });
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let oversized = false;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (oversized) return;
      if (total > maxBytes) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (oversized) {
        reject(new Error("payload_too_large"));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function resolveDefaultGateway() {
  try {
    const out = execFileSync("ip", ["route", "show", "default"], {
      encoding: "utf8",
      timeout: 3000,
    });
    for (const line of String(out ?? "").split(/\r?\n/)) {
      const m = line.match(/^\s*default\s+via\s+(\S+)\s/u);
      if (m?.[1] && m[1] !== "127.0.0.1" && m[1] !== "::1") return m[1];
    }
  } catch {
    // fall through
  }
  return null;
}

let cachedNetworkingMode;

// Networking mode of this distro ("mirrored" | "nat" | null when
// undetectable). `wslinfo` ships with modern WSL; older distros lack it.
function resolveNetworkingMode() {
  if (cachedNetworkingMode !== undefined) return cachedNetworkingMode;
  try {
    const out = execFileSync("wslinfo", ["--networking-mode"], {
      encoding: "utf8",
      timeout: 3000,
    });
    cachedNetworkingMode =
      String(out ?? "")
        .trim()
        .toLowerCase() || null;
  } catch {
    cachedNetworkingMode = null;
  }
  return cachedNetworkingMode;
}

// In NAT mode the host's loopback URL must be rewritten to the WSL default
// gateway (the host's vEthernet IP); in mirrored mode 127.0.0.1 already
// reaches the host and the gateway is the LAN router, so the rewrite would
// break the proxy. `wslinfo` tells us which mode we're in and orders the
// candidates; the caller still falls back to the other candidate on
// connection failure in case detection was wrong or unavailable.
function resolveBrowserMcpUpstreamCandidates() {
  const raw = process.env.PORACODE_BROWSER_MCP_URL;
  if (!raw) return [];
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return [];
  }
  parsed.pathname = `${parsed.pathname.replace(/\/$/, "")}/mcp`;
  const loopbackUrl = parsed.toString();
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    return [loopbackUrl];
  }
  const gateway = resolveDefaultGateway();
  if (!gateway) return [loopbackUrl];
  const rewritten = new URL(loopbackUrl);
  rewritten.hostname = gateway;
  const gatewayUrl = rewritten.toString();
  // NAT: gateway is the host, loopback is this distro — gateway first.
  // Mirrored or undetectable: loopback reaches the host — loopback first.
  return resolveNetworkingMode() === "nat" ? [gatewayUrl, loopbackUrl] : [loopbackUrl, gatewayUrl];
}

let knownBrowserMcpUpstreamUrl = null;

function validateEnvelope(json) {
  if (!json || typeof json !== "object") return null;
  const protocolVersion = json.protocolVersion;
  const agentKind = json.agentKind;
  const pluginVersion = json.pluginVersion;
  const ts = json.ts;
  const intent = json.intent;
  if (
    typeof protocolVersion !== "number" ||
    !Number.isInteger(protocolVersion) ||
    protocolVersion < 1
  )
    return null;
  if (typeof agentKind !== "string" || agentKind.length === 0) return null;
  if (typeof pluginVersion !== "string" || pluginVersion.length === 0) return null;
  if (typeof ts !== "number" || !Number.isInteger(ts) || ts < 0) return null;
  if (typeof intent !== "string" || !VALID_INTENTS.has(intent)) return null;
  const threadId =
    typeof json.threadId === "string" && json.threadId.length > 0 ? json.threadId : undefined;
  const sessionId =
    typeof json.sessionId === "string" && json.sessionId.length > 0 ? json.sessionId : undefined;
  if (!threadId && !sessionId) return null;
  return json;
}

/**
 * Return the normalized absolute form of `target` if (a) `target` is an
 * absolute POSIX path, (b) `projectRoot` is an absolute POSIX path, and
 * (c) `target` is equal to or nested within `projectRoot`. Returns null on
 * any violation — callers surface this as ESCAPE.
 */
function resolveSafePath(projectRoot, target) {
  if (typeof projectRoot !== "string" || !isAbsolute(projectRoot)) return null;
  if (typeof target !== "string" || !isAbsolute(target)) return null;
  const normRoot = normalize(projectRoot);
  const normTarget = normalize(target);
  if (normTarget !== normRoot && !normTarget.startsWith(normRoot === "/" ? "/" : normRoot + "/"))
    return null;
  return normTarget;
}

/**
 * Active watch subscriptions keyed by client-supplied `subscriptionId`.
 * Each subscription owns N inner watchers (one per `paths[]` entry). The
 * supervisor sees events as `{type:"watch",subscriptionId,scope,paths}`.
 */
const subscriptions = new Map();
let watchSeq = 0;

function watchSubscribeHandler(req, body) {
  if (typeof body.subscriptionId !== "string" || body.subscriptionId.length === 0) {
    return { status: 400, code: "EINVAL", message: "subscriptionId required" };
  }
  if (subscriptions.has(body.subscriptionId)) {
    return { status: 409, code: "EEXIST", message: "subscriptionId already active" };
  }
  if (!Array.isArray(body.paths) || body.paths.length === 0) {
    return { status: 400, code: "EINVAL", message: "paths[] required" };
  }
  const ignore = Array.isArray(body.ignore) ? body.ignore.filter((v) => typeof v === "string") : [];
  const projectRoot =
    typeof body.projectRoot === "string" && isAbsolute(body.projectRoot)
      ? normalize(body.projectRoot)
      : null;
  if (!projectRoot) {
    return { status: 400, code: "EINVAL", message: "projectRoot must be absolute" };
  }

  const unsubs = [];
  for (const entry of body.paths) {
    if (!entry || typeof entry.path !== "string" || typeof entry.scope !== "string") {
      rollback(unsubs);
      return { status: 400, code: "EINVAL", message: "paths[].path and .scope required" };
    }
    const target = resolveSafePath(projectRoot, entry.path);
    if (!target) {
      rollback(unsubs);
      return { status: 400, code: "ESCAPE", message: `${entry.path} escapes projectRoot` };
    }
    try {
      const unsub = startWatch(target, entry.scope, ignore, (scope, changedPaths) => {
        emit({ type: "watch", subscriptionId: body.subscriptionId, scope, paths: changedPaths });
      });
      unsubs.push(unsub);
    } catch (err) {
      rollback(unsubs);
      const code = typeof err?.code === "string" ? err.code : "EIO";
      return { status: 500, code, message: String(err?.message ?? err) };
    }
  }

  subscriptions.set(body.subscriptionId, {
    dispose: () => {
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // best effort
        }
      }
    },
  });
  watchSeq += 1;
  return { status: 200, data: { ok: true } };
}

function watchUnsubscribeHandler(req, body) {
  if (typeof body.subscriptionId !== "string") {
    return { status: 400, code: "EINVAL", message: "subscriptionId required" };
  }
  const sub = subscriptions.get(body.subscriptionId);
  if (!sub) return { status: 200, data: { ok: true, noop: true } };
  sub.dispose();
  subscriptions.delete(body.subscriptionId);
  return { status: 200, data: { ok: true } };
}

function rollback(unsubs) {
  for (const unsub of unsubs) {
    try {
      unsub();
    } catch {
      // best effort
    }
  }
}

/**
 * Start watching `target` (absolute POSIX path). Tries parcel-watcher first,
 * falls back to recursive `fs.watch`. Returns a sync `unsubscribe()` fn.
 * `onChange(scope, paths)` is called in either case; `paths` is the list of
 * changed POSIX paths relative to `target` (empty array for fs.watch fallback).
 */
function startWatch(target, scope, ignore, onChange) {
  const parcel = loadParcelWatcher();
  if (parcel) {
    const ignorePaths = ignore.map((name) => resolvePath(target, name));
    // Root watcher's own .git subtree handled separately via a second
    // subscription — same pattern wsl-watcher.cjs used.
    let active = true;
    const subPromise = parcel.subscribe(
      target,
      (err, events) => {
        if (!active || err) return;
        const evts = Array.isArray(events) ? events : [];
        const rel = evts
          .map((e) => normalizeRelative(target, e && e.path))
          .filter((s) => s.length > 0);
        onChange(scope, rel.slice(0, 5));
      },
      { backend: "inotify", ignore: ignorePaths },
    );
    return () => {
      active = false;
      subPromise.then((s) => s?.unsubscribe?.()).catch(() => undefined);
    };
  }

  // fs.watch fallback. Use the filename when Node provides one; pathless
  // events still wake the supervisor so WSL trees do not go stale.
  const watcher = fsWatch(target, { recursive: true }, (_ev, filename) => {
    let normalized = "";
    if (filename && typeof filename === "string") {
      normalized = filename.replace(/\\/g, "/");
      if (shouldIgnore(normalized, ignore)) return;
    }
    onChange(scope, normalized ? [normalized] : []);
  });
  watcher.on("error", () => undefined);
  return () => {
    try {
      watcher.close();
    } catch {
      // best effort
    }
  };
}

function normalizeRelative(root, p) {
  if (!p || typeof p !== "string") return "";
  if (!p.startsWith(root)) return "";
  const rel = p.slice(root.length).replace(/^\/+/, "");
  return rel;
}

function shouldIgnore(relativePath, ignore) {
  if (ignore.length === 0) return false;
  const first = relativePath.split("/", 1)[0];
  return ignore.includes(first);
}

const WATCH_ROUTES = new Map([
  ["/v1/watch/subscribe", watchSubscribeHandler],
  ["/v1/watch/unsubscribe", watchUnsubscribeHandler],
]);

async function handleHook(req, res) {
  let body;
  try {
    body = await readBody(req, MAX_HOOK_BODY_BYTES);
  } catch {
    respond(res, 413, { error: "payload_too_large" });
    return;
  }

  let json;
  try {
    json = JSON.parse(body);
  } catch {
    respond(res, 400, { error: "invalid_json" });
    return;
  }

  const rawProtocol = json && typeof json === "object" ? json.protocolVersion : undefined;
  if (typeof rawProtocol === "number" && rawProtocol < 1) {
    respond(res, 426, {
      error: "upgrade_required",
      supportedProtocol: PROTOCOL_VERSION,
      minProtocol: 1,
    });
    return;
  }

  const envelope = validateEnvelope(json);
  if (!envelope) {
    respond(res, 400, { error: "invalid_envelope" });
    return;
  }

  if (envelope.protocolVersion > PROTOCOL_VERSION) {
    respond(res, 200, { ok: true, downgraded: true, supportedProtocol: PROTOCOL_VERSION });
  } else {
    respond(res, 202, { ok: true });
  }

  emit({ type: "event", payload: envelope });
}

function isLocalhostOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

async function handleMcpProxy(req, res) {
  if (req.method === "OPTIONS") {
    const origin = req.headers.origin;
    if (typeof origin === "string" && isLocalhostOrigin(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, X-Poracode-Token, Content-Type, Mcp-Session-Id",
      );
      res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    }
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method === "GET") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST");
    res.end();
    return;
  }
  if (req.method !== "POST") {
    respond(res, 405, { error: "method not allowed" });
    return;
  }

  const candidates = resolveBrowserMcpUpstreamCandidates();
  if (knownBrowserMcpUpstreamUrl && candidates.includes(knownBrowserMcpUpstreamUrl)) {
    candidates.splice(candidates.indexOf(knownBrowserMcpUpstreamUrl), 1);
    candidates.unshift(knownBrowserMcpUpstreamUrl);
  }
  const upstreamToken = process.env.PORACODE_BROWSER_MCP_TOKEN;
  if (candidates.length === 0 || !upstreamToken) {
    respond(res, 503, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "browser MCP upstream unavailable" },
    });
    return;
  }

  let body;
  try {
    body = await readBody(req, MAX_MCP_BODY_BYTES);
  } catch (err) {
    respond(res, String(err?.message ?? err) === "payload_too_large" ? 413 : 500, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "browser MCP proxy request failed" },
    });
    return;
  }

  const headers = {
    authorization: `Bearer ${upstreamToken}`,
    "content-type": req.headers["content-type"] ?? "application/json",
  };
  const sessionId = req.headers["mcp-session-id"];
  if (typeof sessionId === "string") {
    headers["mcp-session-id"] = sessionId;
  } else if (Array.isArray(sessionId) && typeof sessionId[0] === "string") {
    headers["mcp-session-id"] = sessionId[0];
  }

  let upstream;
  let lastError;
  for (const candidateUrl of candidates) {
    try {
      upstream = await fetch(candidateUrl, {
        method: "POST",
        headers,
        body,
      });
      knownBrowserMcpUpstreamUrl = candidateUrl;
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!upstream) {
    respond(res, 502, {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32000,
        message: `browser MCP upstream request failed: ${String(lastError?.message ?? lastError)}`,
      },
    });
    return;
  }

  res.statusCode = upstream.status;
  for (const name of ["content-type", "cache-control", "mcp-session-id"]) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  const buffer = Buffer.from(await upstream.arrayBuffer());
  res.end(buffer);
}

async function handleAction(req, res, handler) {
  let body;
  try {
    body = await readBody(req, MAX_REQUEST_BODY_BYTES);
  } catch {
    respondErr(res, 413, "TOO_LARGE", "request body too large");
    return;
  }
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    respondErr(res, 400, "EINVAL", "invalid json");
    return;
  }
  let outcome;
  try {
    outcome = await handler(req, json);
  } catch (err) {
    respondErr(res, 500, "EIO", String(err?.message ?? err));
    return;
  }
  if (outcome.status === 200 && outcome.data !== undefined) {
    respondOk(res, outcome.data);
    return;
  }
  respondErr(res, outcome.status, outcome.code ?? "EIO", outcome.message ?? "error");
}

const server = createServer((req, res) => {
  void handleRequest(req, res).catch((error) => {
    const message = String(error?.message ?? error);
    emit({ type: "error", message });
    if (!res.headersSent) {
      respondErr(res, 500, "EIO", message);
    } else if (!res.writableEnded) {
      res.end();
    }
  });
});

async function handleRequest(req, res) {
  const url = req.url ?? "";
  const pathOnly = url.split("?")[0];
  if (pathOnly === MCP_PATH || pathOnly === `${MCP_PATH}/`) {
    const auth = req.headers["authorization"];
    if (req.method !== "OPTIONS" && (typeof auth !== "string" || auth !== `Bearer ${SECRET}`)) {
      respondErr(res, 401, "EAUTH", "unauthorized");
      return;
    }
    await handleMcpProxy(req, res);
    return;
  }
  if (req.method !== "POST") {
    respondErr(res, 405, "EMETHOD", "method_not_allowed");
    return;
  }
  const auth = req.headers["authorization"];
  if (typeof auth !== "string" || auth !== `Bearer ${SECRET}`) {
    respondErr(res, 401, "EAUTH", "unauthorized");
    return;
  }
  if (url.startsWith(HOOK_PATH)) {
    await handleHook(req, res);
    return;
  }
  const watchHandler = WATCH_ROUTES.get(pathOnly);
  if (watchHandler) {
    await handleAction(req, res, watchHandler);
    return;
  }
  respondErr(res, 404, "ENOENT", `no handler for ${pathOnly}`);
}

server.on("error", (error) => {
  emit({ type: "error", message: String(error?.message ?? error) });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") {
    emit({ type: "error", message: "unexpected listen address" });
    process.exit(2);
    return;
  }
  emit({
    type: "boot",
    port: address.port,
    protocolVersion: PROTOCOL_VERSION,
    version: BRIDGE_VERSION,
  });
});

function shutdown() {
  for (const sub of subscriptions.values()) {
    try {
      sub.dispose();
    } catch {
      // best effort
    }
  }
  subscriptions.clear();
  server.close(() => process.exit(0));
  // Hard-stop fallback in case close() hangs on a stuck socket.
  setTimeout(() => process.exit(0), 250).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
if (process.env.PORACODE_BRIDGE_PARENT_STDIN === "1") {
  process.stdin.on("end", shutdown);
  process.stdin.resume();
}
