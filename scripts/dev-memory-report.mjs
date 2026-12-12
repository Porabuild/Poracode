#!/usr/bin/env node

// Development-only memory report for a running managed session.
//
// Collects per-process RSS (and macOS phys_footprint) for a process tree, then
// optionally captures a renderer V8 heap snapshot over CDP and Node heap
// snapshots over the V8 inspector. Output is a directory with summary.json and
// *.heapsnapshot files. This is a local diagnostic, not a production feature.

import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const SIZE_UNITS = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 };

export function parseByteSize(value) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)\s*$/i.exec(String(value ?? ""));
  if (!match) throw new Error(`Unrecognized byte size: ${value}`);
  return Math.round(Number(match[1]) * SIZE_UNITS[match[2].toLowerCase()]);
}

export function parsePort(value, label = "port") {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  return port;
}

function timestampForPath(date) {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

export function parseMemoryReportArgs(
  argv,
  { cwd = process.cwd(), now = new Date(), env = process.env } = {},
) {
  const options = { pid: null, cdpPort: null, inspectPorts: [], out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    const [flag, inline] = argument.includes("=")
      ? [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)]
      : [argument, undefined];
    if (!["--pid", "--cdp-port", "--inspect-ports", "--out"].includes(flag)) {
      throw new Error(`Unknown argument: ${argument}`);
    }
    const value = inline ?? argv[++index];
    if (value === undefined || value === "" || (inline === undefined && value.startsWith("--"))) {
      throw new Error(`${flag} requires a value`);
    }
    if (flag === "--pid") {
      const pid = Number(value);
      if (!Number.isInteger(pid) || pid <= 0) throw new Error("--pid must be a positive integer");
      options.pid = pid;
    } else if (flag === "--cdp-port") {
      options.cdpPort = parsePort(value, "--cdp-port");
    } else if (flag === "--inspect-ports") {
      options.inspectPorts = [
        ...new Set(
          String(value)
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
            .map((part) => parsePort(part, "--inspect-ports")),
        ),
      ];
    } else {
      options.out = value;
    }
  }
  if (options.help) return options;
  const rootPid =
    options.pid ?? (env.PORACODE_MEMORY_REPORT_PID?.trim() || undefined) ?? process.pid;
  if (!Number.isInteger(Number(rootPid)) || Number(rootPid) <= 0) {
    throw new Error("--pid must be a positive integer");
  }
  const outDir = resolve(cwd, options.out ?? join("tmp", `memory-report-${timestampForPath(now)}`));
  return {
    pid: Number(rootPid),
    cdpPort: options.cdpPort,
    inspectPorts: options.inspectPorts,
    outDir,
    help: false,
  };
}

export function parseProcessTable(text) {
  const processes = [];
  for (const line of String(text ?? "").split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line);
    if (!match) continue;
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssBytes: Number(match[3]) * 1024,
      name: match[4].trim(),
    });
  }
  return processes;
}

export function selectProcessTree(processes, rootPid) {
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const children = new Map();
  for (const process of processes) {
    const siblings = children.get(process.ppid) ?? [];
    siblings.push(process.pid);
    children.set(process.ppid, siblings);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a - b);
  const tree = [];
  const seen = new Set();
  const pending = [rootPid];
  while (pending.length > 0) {
    const pid = pending.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const process = byPid.get(pid);
    if (!process) continue;
    tree.push(process);
    pending.push(...(children.get(pid) ?? []));
  }
  return tree;
}

export function parseFootprintOutput(text) {
  const match = /phys_footprint:\s*(\d+(?:\.\d+)?\s*[KMGT]?B)/iu.exec(String(text ?? ""));
  return match ? parseByteSize(match[1]) : null;
}

export function buildMemoryReportSummary({
  generatedAt = new Date().toISOString(),
  outDir,
  rootPid,
  cdpPort = null,
  inspectPorts = [],
  processes = [],
  snapshots = [],
  errors = [],
}) {
  const normalized = processes.map((process) => ({
    pid: process.pid,
    ppid: process.ppid,
    name: process.name ? basename(process.name) : String(process.pid),
    rssBytes: Number.isFinite(process.rssBytes) ? process.rssBytes : null,
    physFootprintBytes: Number.isFinite(process.physFootprintBytes)
      ? process.physFootprintBytes
      : null,
  }));
  const measured = normalized.filter((process) => Number.isFinite(process.physFootprintBytes));
  return {
    schemaVersion: 1,
    kind: "poracode-dev-memory-report",
    generatedAt,
    outDir,
    rootPid,
    cdpPort,
    inspectPorts,
    processCount: normalized.length,
    totals: {
      rssBytes: normalized.reduce((total, process) => total + (process.rssBytes ?? 0), 0),
      physFootprintBytes:
        measured.length > 0
          ? measured.reduce((total, process) => total + process.physFootprintBytes, 0)
          : null,
      physFootprintProcesses: measured.length,
    },
    processes: normalized,
    snapshots,
    errors,
  };
}

export function selectInspectorTarget(targets) {
  return (
    targets?.find(
      (target) =>
        typeof target?.webSocketDebuggerUrl === "string" &&
        target.type !== "browser" &&
        !target.webSocketDebuggerUrl.includes("devtools/browser"),
    ) ?? null
  );
}

/** Resolve one inspector target from a CDP or Node inspector HTTP endpoint. */
async function inspectorTarget(port, fetchImpl) {
  const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`inspector ${port} returned HTTP ${response.status}`);
  const target = selectInspectorTarget(await response.json());
  if (!target) throw new Error(`inspector ${port} exposes no debuggable target`);
  return target;
}

export async function takeHeapSnapshot({
  port,
  outputPath,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = 120_000,
}) {
  if (typeof WebSocketImpl !== "function")
    throw new Error("This Node runtime does not expose a WebSocket client");
  const target = await inspectorTarget(port, fetchImpl);
  const socket = new WebSocketImpl(target.webSocketDebuggerUrl);
  const chunks = [];
  let nextId = 1;
  const pending = new Map();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`heap snapshot on port ${port} exceeded ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  const rejectPending = (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
    } catch {
      return;
    }
    if (message.method === "HeapProfiler.addHeapSnapshotChunk") {
      chunks.push(message.params.chunk);
      return;
    }
    if (message.id === undefined) return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  socket.addEventListener("close", () =>
    rejectPending(new Error(`inspector ${port} closed early`)),
  );
  const send = (method, params = {}) =>
    new Promise((resolvePromise, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolvePromise, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  try {
    await Promise.race([
      new Promise((resolvePromise, reject) => {
        socket.addEventListener("open", resolvePromise, { once: true });
        socket.addEventListener("error", () => reject(new Error(`cannot connect to ${port}`)), {
          once: true,
        });
      }),
      timeout,
    ]);
    await send("HeapProfiler.enable");
    await Promise.race([send("HeapProfiler.takeHeapSnapshot", { reportProgress: false }), timeout]);
  } finally {
    clearTimeout(timer);
    rejectPending(new Error(`heap snapshot on port ${port} did not finish`));
    socket.close();
  }
  const snapshot = chunks.join("");
  if (!snapshot.trimStart().startsWith("{"))
    throw new Error(`heap snapshot on port ${port} was empty or malformed`);
  await writeFile(outputPath, snapshot);
  return { path: outputPath, bytes: Buffer.byteLength(snapshot) };
}

async function listProcessTable() {
  const { stdout } = await execute("ps", ["-axo", "pid=,ppid=,rss=,comm="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseProcessTable(stdout);
}

async function collectProcessMetrics(processes, { platform = process.platform } = {}) {
  return await Promise.all(
    processes.map(async (process) => {
      let physFootprintBytes = null;
      if (platform === "darwin") {
        try {
          const { stdout } = await execute("footprint", ["-p", String(process.pid)], {
            maxBuffer: 8 * 1024 * 1024,
          });
          physFootprintBytes = parseFootprintOutput(stdout);
        } catch {
          // footprint needs task access; RSS from ps remains the fallback.
        }
      }
      return { ...process, physFootprintBytes };
    }),
  );
}

export async function createMemoryReport(
  options,
  {
    platform = process.platform,
    listProcesses = listProcessTable,
    collect = collectProcessMetrics,
    snapshot = takeHeapSnapshot,
    now = new Date(),
  } = {},
) {
  await mkdir(options.outDir, { recursive: true });
  const errors = [];
  let processes = [];
  try {
    processes = selectProcessTree(await listProcesses(), options.pid);
    if (processes.length === 0) errors.push(`process ${options.pid} was not found`);
  } catch (error) {
    errors.push(`process table: ${error instanceof Error ? error.message : String(error)}`);
  }
  const metrics =
    processes.length > 0 ? await collect(processes, { platform }).catch(() => processes) : [];
  const snapshots = [];
  if (options.cdpPort) {
    try {
      const result = await snapshot({
        port: options.cdpPort,
        outputPath: join(options.outDir, "renderer.heapsnapshot"),
      });
      snapshots.push({ kind: "renderer", port: options.cdpPort, ...result });
    } catch (error) {
      errors.push(
        `renderer heap snapshot: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  for (const port of options.inspectPorts) {
    try {
      const result = await snapshot({
        port,
        outputPath: join(options.outDir, `node-${port}.heapsnapshot`),
      });
      snapshots.push({ kind: "node", port, ...result });
    } catch (error) {
      errors.push(
        `node heap snapshot (${port}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const summary = buildMemoryReportSummary({
    generatedAt: now.toISOString(),
    outDir: options.outDir,
    rootPid: options.pid,
    cdpPort: options.cdpPort,
    inspectPorts: options.inspectPorts,
    processes: metrics,
    snapshots,
    errors,
  });
  await writeFile(join(options.outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

export const memoryReportHelp = `Usage: node scripts/dev-memory-report.mjs [options]

  --pid NUMBER              Root process of the tree (default: this process)
  --cdp-port NUMBER         Capture the renderer V8 heap over Electron CDP
  --inspect-ports LIST      Comma-separated Node inspector ports to snapshot
  --out PATH                Report directory (default: tmp/memory-report-<timestamp>)
  -h, --help                Print usage and exit
`;

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  try {
    const options = parseMemoryReportArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(memoryReportHelp);
    } else {
      const summary = await createMemoryReport(options);
      console.log(
        `Memory report: ${summary.processCount} processes, ${summary.snapshots.length} heap snapshots, ${summary.errors.length} errors`,
      );
      console.log(`Summary: ${join(options.outDir, "summary.json")}`);
      if (summary.errors.length > 0) process.exitCode = 1;
    }
  } catch (error) {
    console.error(`dev-memory-report: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
