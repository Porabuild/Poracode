import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ProcessCpuRow } from "./processCpuAccounting.ts";

export interface WindowsProcessRow extends ProcessCpuRow {
  readonly rssKb: number;
  readonly imageName: string;
}

// SystemProcessInformation returns a single snapshot without opening each process.
// Image names are bounded to the returned snapshot buffer.
const script = `
$ErrorActionPreference = 'Stop'
[Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::InvariantCulture
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PoracodeProcessSnapshot {
  [StructLayout(LayoutKind.Sequential)]
  struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo {
    public uint NextEntryOffset, NumberOfThreads;
    public long WorkingSetPrivateSize;
    public uint HardFaultCount, NumberOfThreadsHighWatermark;
    public ulong CycleTime;
    public long CreateTime, UserTime, KernelTime;
    public UnicodeString ImageName;
    public int BasePriority;
    public IntPtr UniqueProcessId, InheritedFromUniqueProcessId;
    public uint HandleCount, SessionId;
    public UIntPtr UniqueProcessKey, PeakVirtualSize, VirtualSize;
    public uint PageFaultCount;
    public UIntPtr PeakWorkingSetSize, WorkingSetSize;
  }
  [DllImport("ntdll.dll")]
  static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int length, out int needed);
  public static string Read() {
    int size = 1024 * 1024;
    for (int attempt = 0; attempt < 8 && size <= 64 * 1024 * 1024; attempt++) {
      IntPtr buffer = Marshal.AllocHGlobal(size);
      try {
        int needed;
        int status = NtQuerySystemInformation(5, buffer, size, out needed);
        if (status == unchecked((int)0xC0000004) || status == unchecked((int)0xC0000023)) {
          size = Math.Max(size * 2, checked(needed + 65536));
          continue;
        }
        if (status < 0 || needed <= 0 || needed > size) throw new InvalidOperationException();
        var result = new StringBuilder();
        int offset = 0, count = 0;
        int header = Marshal.SizeOf(typeof(ProcessInfo));
        while (true) {
          if (offset > needed - header || ++count > 65536) throw new InvalidOperationException();
          var row = (ProcessInfo)Marshal.PtrToStructure(IntPtr.Add(buffer, offset), typeof(ProcessInfo));
          long pid = row.UniqueProcessId.ToInt64(), parent = row.InheritedFromUniqueProcessId.ToInt64();
          if (pid > 0) {
            if (result.Length > 0) result.Append(';');
            result.Append(pid).Append(',').Append(parent).Append(',').Append(row.CreateTime)
              .Append(',').Append(checked(row.UserTime + row.KernelTime) / 10000)
              .Append(',').Append(row.WorkingSetSize.ToUInt64() / 1024);
            long nameOffset = row.ImageName.Buffer.ToInt64() - buffer.ToInt64();
            string name = row.ImageName.Length == 0 ? "" :
              nameOffset >= 0 && nameOffset + row.ImageName.Length <= needed && row.ImageName.Length % 2 == 0
                ? Marshal.PtrToStringUni(row.ImageName.Buffer, row.ImageName.Length / 2) : null;
            if (name == null) throw new InvalidOperationException();
            string lower = name.ToLowerInvariant();
            string stem = lower.EndsWith(".exe", StringComparison.Ordinal) ? lower.Substring(0, lower.Length - 4) : lower;
            bool known = stem == "execd-v1" || stem.StartsWith("poracode-", StringComparison.Ordinal) ||
              stem == "claude" || stem == "codex" || stem == "gemini" || stem == "opencode" || stem == "cursor-agent" || stem == "agy" || stem == "aider" || stem == "qoder" || stem == "kimi" || stem == "grok" ||
              stem == "node" || stem == "xcodebuild" || stem == "swift-frontend" || stem == "swiftc" ||
              stem == "clang" || stem == "clang++" ||
              stem == "gradle" || stem == "gradlew" || stem == "javac" || stem == "kotlinc" ||
              stem == "cargo" || stem == "rustc" || stem == "vitest" || stem == "jest" ||
              stem == "playwright" || stem == "esbuild" || stem == "tsc";
            string category = stem.StartsWith("llvm-", StringComparison.Ordinal) ? "llvm-tool.exe" : known ? stem + ".exe" : "";
            result.Append(',').Append(category);
          }
          if (row.NextEntryOffset == 0) break;
          if (row.NextEntryOffset < header || row.NextEntryOffset > needed - offset)
            throw new InvalidOperationException();
          offset += checked((int)row.NextEntryOffset);
        }
        return result.ToString();
      } finally { Marshal.FreeHGlobal(buffer); }
    }
    throw new InvalidOperationException();
  }
}
'@
[Console]::WriteLine('ready')
while ($null -ne ($request = [Console]::ReadLine())) {
  if ($request -ne 'sample') { exit 1 }
  try { [Console]::WriteLine([PoracodeProcessSnapshot]::Read()) }
  catch { [Console]::WriteLine('failed') }
}
`;

export function parseWindowsProcessTable(output: string): WindowsProcessRow[] | null {
  if (!output || output.length > 8 * 1024 * 1024) return null;
  const rows: WindowsProcessRow[] = [];
  const seen = new Set<number>();
  for (const line of output.split(";")) {
    const match = /^(\d+),(\d+),(\d+),(\d+),(\d+),([^,;]*)$/u.exec(line);
    if (!match) return null;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const cpuMs = Number(match[4]);
    const rssKb = Number(match[5]);
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      seen.has(pid) ||
      !Number.isSafeInteger(ppid) ||
      !Number.isSafeInteger(cpuMs) ||
      !Number.isSafeInteger(rssKb)
    )
      return null;
    seen.add(pid);
    rows.push({
      pid,
      ppid,
      started: match[3]!,
      cpuMs,
      counterResolutionMs: 1,
      rssKb,
      imageName: match[6]!,
    });
  }
  return rows.length ? rows : null;
}

class WindowsProcessProbe {
  private connection:
    | { child: ChildProcessWithoutNullStreams; lines: ReturnType<typeof createInterface> }
    | undefined;
  private pending: Promise<WindowsProcessRow[] | null> | undefined;
  private ready = false;
  private retryAfter = 0;
  private references = 0;
  private last: { at: number; rows: WindowsProcessRow[] } | undefined;

  acquire(): void {
    this.references++;
  }

  async release(): Promise<void> {
    if (--this.references > 0) return;
    await this.pending;
    if (this.references > 0) return;
    this.last = undefined;
    if (!this.connection) return;
    const { child, lines } = this.connection;
    this.connection = undefined;
    lines.close();
    this.ready = false;
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => child.kill(), 1_000);
      timeout.unref();
      child.once("close", () => {
        clearTimeout(timeout);
        resolve();
      });
      child.stdin.end();
    });
  }

  read(): Promise<WindowsProcessRow[] | null> {
    if (this.pending) return this.pending;
    if (!this.references || Date.now() < this.retryAfter) return Promise.resolve(null);
    if (this.last && performance.now() - this.last.at < 25) return Promise.resolve(this.last.rows);
    this.pending = this.request().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private request(): Promise<WindowsProcessRow[] | null> {
    if (!this.connection) {
      const executable = join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const child = spawn(
        executable,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64"),
        ],
        { windowsHide: true },
      );
      // PowerShell can split CRLF across reads. Keep framing state between requests.
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.connection = { child, lines };
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      child.stderr.resume();
      child.once("close", () => {
        if (this.connection?.child === child) {
          this.connection = undefined;
          this.ready = false;
        }
      });
    }
    const { child, lines } = this.connection;
    return new Promise((resolve) => {
      const finish = (rows: WindowsProcessRow[] | null) => {
        clearTimeout(timeout);
        lines.off("line", onLine);
        child.off("close", failed);
        child.off("error", failed);
        child.stdin.off("error", failed);
        if (!rows) {
          this.connection = undefined;
          lines.close();
          this.ready = false;
          this.retryAfter = Date.now() + 30_000;
          child.kill();
        }
        resolve(rows);
      };
      const failed = () => finish(null);
      const timeout = setTimeout(failed, this.ready ? 3_000 : 15_000);
      child.once("close", failed);
      child.once("error", failed);
      child.stdin.once("error", failed);
      const onLine = (line: string) => {
        if (!this.ready && line === "ready") {
          this.ready = true;
          child.stdin.write("sample\n");
        } else {
          const rows = this.ready ? parseWindowsProcessTable(line) : null;
          if (rows) this.last = { at: performance.now(), rows };
          finish(rows);
        }
      };
      lines.on("line", onLine);
      if (this.ready) child.stdin.write("sample\n");
    });
  }
}

export const windowsProcessProbe = new WindowsProcessProbe();
