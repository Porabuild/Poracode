import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

export function parsePsCounters(output) {
  const fields = output.trim().split(/\s+/);
  if (
    fields.length !== 4 ||
    !/^\d+(?::\d+){1,2}(?:\.\d+)?$/.test(fields[0]) ||
    fields.slice(1).some((field) => !/^\d+$/.test(field))
  ) {
    throw new Error("Missing macOS process counters");
  }
  const cpu = fields[0].split(":").reduce((total, part) => total * 60 + Number(part), 0) * 1000;
  return { cpu, memory: Number(fields[1]) * 1024, io: Number(fields[2]) + Number(fields[3]) };
}

export function parseLinuxCounters(stat, status, counters, ticks) {
  const fields = stat
    .slice(stat.lastIndexOf(") ") + 2)
    .trim()
    .split(/\s+/);
  const memory = /^VmRSS:\s+(\d+) kB$/m.exec(status);
  const read = /^read_bytes: (\d+)$/m.exec(counters);
  const write = /^write_bytes: (\d+)$/m.exec(counters);
  if (
    !stat.includes(") ") ||
    !/^\d+$/.test(fields[11] ?? "") ||
    !/^\d+$/.test(fields[12] ?? "") ||
    !memory ||
    !read ||
    !write ||
    !Number.isFinite(ticks) ||
    ticks <= 0
  ) {
    throw new Error("Missing Linux counters");
  }
  return {
    cpu: ((Number(fields[11]) + Number(fields[12])) * 1000) / ticks,
    memory: Number(memory[1]) * 1024,
    io: Number(read[1]) + Number(write[1]),
  };
}

export function parseWindowsCounters(output) {
  const fields = output.trim().split(",");
  if (fields.length !== 4 || fields.some((field) => !/^\d+$/.test(field))) {
    throw new Error("Missing Windows counters");
  }
  const [ticks, memory, read, write] = fields.map(Number);
  return { cpu: ticks / 10000, memory, io: read + write };
}

export function sample(pid) {
  if (process.platform === "win32") {
    const command = `
      $ErrorActionPreference = 'Stop'
      Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ProcessCounters {
  [StructLayout(LayoutKind.Sequential)] public struct Counters {
    public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetProcessIoCounters(IntPtr process, out Counters counters);
}
"@
      $p = Get-Process -Id ${pid}
      $c = New-Object ProcessCounters+Counters
      if (![ProcessCounters]::GetProcessIoCounters($p.Handle, [ref]$c)) { throw 'GetProcessIoCounters failed' }
      "$($p.TotalProcessorTime.Ticks),$($p.WorkingSet64),$($c.ReadBytes),$($c.WriteBytes)"
    `;
    return parseWindowsCounters(
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
        encoding: "utf8",
        timeout: 30000,
      }),
    );
  }
  if (process.platform === "linux") {
    const ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    return parseLinuxCounters(
      readFileSync(`/proc/${pid}/stat`, "utf8"),
      readFileSync(`/proc/${pid}/status`, "utf8"),
      readFileSync(`/proc/${pid}/io`, "utf8"),
      ticks,
    );
  }
  if (process.platform === "darwin") {
    return parsePsCounters(
      execFileSync("ps", ["-p", String(pid), "-o", "time=,rss=,inblk=,oublk="], {
        encoding: "utf8",
        timeout: 5000,
      }),
    );
  }
  throw new Error(`Unsupported platform: ${process.platform}`);
}

export function checkIdleBudget(first, last, duration) {
  const cpuMs = last.cpu - first.cpu;
  const io = last.io - first.io;
  // Allow 5% of one core in a cold smoke sample and 1% in a settled soak.
  const cpuLimit = duration * (duration === 5_000 ? 0.05 : 0.01);
  // macOS reports block counts. Windows and Linux report bytes.
  const ioLimit = process.platform === "darwin" ? 256 : 1024 * 1024;
  const memoryGrowthLimit = duration === 5_000 ? 32 * 1024 * 1024 : 64 * 1024 * 1024;
  if (
    ![cpuMs, io, first.memory, last.memory].every(Number.isFinite) ||
    Math.min(first.memory, last.memory) <= 0 ||
    cpuMs < 0 ||
    io < 0 ||
    cpuMs > cpuLimit ||
    io > ioLimit ||
    last.memory - first.memory > memoryGrowthLimit ||
    Math.max(first.memory, last.memory) > 512 * 1024 * 1024
  ) {
    throw new Error("Idle resource budget exceeded");
  }
}

async function main() {
  const binary =
    process.argv[2] ??
    resolvePath(
      process.env.CARGO_TARGET_DIR ?? join(import.meta.dirname, "../native/target"),
      "debug",
      process.platform === "win32" ? "poracode-hostd.exe" : "poracode-hostd",
    );
  if (!binary || !isAbsolute(binary) || !existsSync(binary)) {
    throw new Error("Provide an existing absolute hostd executable path");
  }
  if (process.argv.slice(3).some((arg) => arg !== "--soak")) throw new Error("Unknown option");
  const duration = process.argv.includes("--soak") ? 300_000 : 5_000;
  const root = mkdtempSync(join(tmpdir(), "poracode-idle-"));
  const execd =
    process.env.PORACODE_EXECD_PATH ??
    process.env.PORACODE_EXECD_BIN ??
    join(dirname(binary), process.platform === "win32" ? "poracode-execd.exe" : "poracode-execd");
  if (!isAbsolute(execd) || !existsSync(execd)) {
    rmSync(root, { recursive: true, force: true });
    throw new Error("Provide a sibling poracode-execd or an absolute PORACODE_EXECD_PATH");
  }
  const child = spawn(
    binary,
    ["--serve", "--root", root, "--execd", execd, "--exit-on-stdin-eof"],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const exited = new Promise((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  const ready = createInterface({ input: child.stdout });
  let timer;
  let shutdown;
  try {
    await Promise.race([
      new Promise((resolve, reject) => {
        ready.on("line", (line) => {
          try {
            const message = JSON.parse(line);
            if (message.type === "ready") {
              if (!Number.isInteger(message.port) || message.port <= 0 || !message.helpers?.execd) {
                reject(new Error("hostd ready message lacks a listening port or executor probe"));
              } else {
                resolve();
              }
            }
          } catch {}
        });
        child.once("error", reject);
        child.once("exit", () => reject(new Error("hostd exited before qualification completed")));
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("hostd startup timed out")), 45000);
      }),
    ]);
    clearTimeout(timer);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const first = sample(child.pid);
    const start = performance.now();
    let durationTimer;
    try {
      await Promise.race([
        new Promise((resolve) => {
          durationTimer = setTimeout(resolve, duration);
        }),
        exited.then(() => {
          throw new Error("hostd exited during qualification");
        }),
      ]);
    } finally {
      clearTimeout(durationTimer);
    }
    const last = sample(child.pid);
    const elapsed = performance.now() - start;
    const cpuMs = last.cpu - first.cpu;
    const io = last.io - first.io;
    console.log(JSON.stringify({ platform: process.platform, elapsed, first, last, cpuMs, io }));
    checkIdleBudget(first, last, duration);
  } finally {
    clearTimeout(timer);
    ready.close();
    child.stdin.on("error", () => {});
    child.stdin.end();
    let killTimer;
    shutdown = await Promise.race([
      exited,
      new Promise((resolve) => {
        killTimer = setTimeout(() => resolve(null), 15000);
      }),
    ]);
    clearTimeout(killTimer);
    if (!shutdown) {
      if (process.platform === "win32" && child.pid) {
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        child.kill("SIGKILL");
      }
      await exited;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  if (shutdown?.code !== 0) throw new Error("hostd did not shut down cleanly");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
