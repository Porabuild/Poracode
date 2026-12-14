import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { ensureRemoteRuntimeInstalled } from "./sshRuntimeInstall";

const hostdAvailable = Boolean(tryResolveHostdBinary());
const tempDirs: string[] = [];

interface Fixture {
  readonly root: string;
  readonly hash: string;
  readonly archivePath: string;
  readonly archiveSha256: string;
  readonly cacheDir: string;
  readonly sshCommand: string;
  readonly scpCommand: string;
  readonly knownHostsFile: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function executable(path: string, content: string): void {
  writeFileSync(path, `#!/bin/sh\nset -eu\n${content}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
}

function createFixture(
  options: {
    probe?: "ready" | "install";
    hangProbe?: boolean;
    mutateArchiveDuringPrepare?: boolean;
  } = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "poracode-ssh-install-e2e-"));
  tempDirs.push(root);
  const hash = "b".repeat(64);
  const archivePath = join(root, "runtime.tar.gz");
  const archiveBytes = Buffer.from("synthetic runtime archive bytes\n");
  writeFileSync(archivePath, archiveBytes);
  const archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");
  const sshCommand = join(root, "ssh");
  const scpCommand = join(root, "scp");
  const cacheDir = join(root, "cache");
  const knownHostsFile = join(root, "known_hosts");
  const quote = shellQuote;

  executable(
    sshCommand,
    [
      `root=${quote(root)}`,
      'count_file="$root/ssh.count"',
      "count=0",
      '[ ! -f "$count_file" ] || count="$(cat "$count_file")"',
      "count=$((count + 1))",
      'printf "%s" "$count" >"$count_file"',
      'printf "ssh-%s\\n" "$count" >>"$root/calls.log"',
      'args_file="$root/ssh-$count.args"',
      ': >"$args_file"',
      'for arg do printf "%s\\n" "$arg" >>"$args_file"; done',
      "parent_pid=$PPID",
      "trap 'printf done >\"$root/ssh-$count.done\"' EXIT",
      "trap 'exit 0' INT TERM",
      'cat >"$root/ssh-$count.stdin"',
      ...(options.hangProbe
        ? [
            'if [ "$count" -eq 1 ]; then',
            '  while kill -0 "$parent_pid" 2>/dev/null; do sleep 0.02; done',
            "  exit 0",
            "fi",
          ]
        : []),
      'if [ "$count" -eq 1 ]; then',
      `  printf "%s\\n" ${quote(options.probe === "ready" ? "ready" : "install")}`,
      'elif [ "$count" -eq 2 ]; then',
      ...(options.mutateArchiveDuringPrepare
        ? [`  printf "mutated archive\\n" >${quote(archivePath)}`]
        : []),
      '  printf "prepared\\n"',
      "else",
      '  printf "ready\\n"',
      "fi",
    ].join("\n"),
  );
  executable(
    scpCommand,
    [
      `root=${quote(root)}`,
      'printf "scp\\n" >>"$root/calls.log"',
      'previous=""',
      'for arg do printf "%s\\n" "$arg" >>"$root/scp.args"; last="$previous"; previous="$arg"; done',
      'cat "$last" >"$root/scp.archive"',
    ].join("\n"),
  );
  return {
    root,
    hash,
    archivePath,
    archiveSha256,
    cacheDir,
    sshCommand,
    scpCommand,
    knownHostsFile,
  };
}

function installOptions(fixture: Fixture, extra: Record<string, unknown> = {}) {
  return {
    connection: {
      id: "5fd00aa4-28c2-4dfa-aef5-7efcc7f229b3",
      label: "QA host",
      target: "qa@example.test",
      port: 2222,
      identityFile: join(fixture.root, "identity.key"),
      hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    },
    archivePath: fixture.archivePath,
    archiveSha256: fixture.archiveSha256,
    hash: fixture.hash,
    cacheDir: fixture.cacheDir,
    sshCommand: fixture.sshCommand,
    scpCommand: fixture.scpCommand,
    knownHosts: { strict: true as const, userKnownHostsFile: fixture.knownHostsFile },
    ...extra,
  };
}

function recordedArgs(root: string, path: string): string[] {
  return readFileSync(join(root, path), "utf8").trimEnd().split("\n");
}

async function waitForFile(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(!hostdAvailable || process.platform === "win32")(
  "native SSH runtime installation",
  () => {
    it("returns ready after the probe without checking or uploading the archive", async () => {
      const fixture = createFixture({ probe: "ready" });
      const missingArchive = join(fixture.root, "missing.tar.gz");
      const result = await ensureRemoteRuntimeInstalled(
        installOptions(fixture, {
          archivePath: missingArchive,
          archiveSha256: "0".repeat(64),
        }),
      );

      expect(result).toEqual({ installed: false });
      expect(readFileSync(join(fixture.root, "calls.log"), "utf8").trim().split("\n")).toEqual([
        "ssh-1",
      ]);
      expect(existsSync(join(fixture.root, "scp.args"))).toBe(false);
      expect(recordedArgs(fixture.root, "ssh-1.stdin").join("\n")).toContain(
        "ensure_poracode_node",
      );
    });

    it("probes, prepares, uploads, then installs with strict trust flags", async () => {
      const fixture = createFixture({ probe: "install" });
      const result = await ensureRemoteRuntimeInstalled(installOptions(fixture));

      expect(result).toEqual({ installed: true });
      expect(readFileSync(join(fixture.root, "calls.log"), "utf8").trim().split("\n")).toEqual([
        "ssh-1",
        "ssh-2",
        "scp",
        "ssh-3",
      ]);
      const sshArgs = recordedArgs(fixture.root, "ssh-1.args");
      const scpArgs = recordedArgs(fixture.root, "scp.args");
      for (const args of [sshArgs, scpArgs]) {
        expect(args).toContain("BatchMode=yes");
        expect(args).toContain("ConnectTimeout=10");
        expect(args).toContain("ForwardAgent=no");
        expect(args).toContain("StrictHostKeyChecking=yes");
        expect(args).toContain(`UserKnownHostsFile=${fixture.knownHostsFile}`);
        expect(args).toContain("GlobalKnownHostsFile=/dev/null");
        expect(args).toContain("UpdateHostKeys=no");
        expect(args).toContain("-i");
        expect(args).toContain(join(fixture.root, "identity.key"));
      }
      expect(sshArgs).toContain("-T");
      expect(sshArgs).toEqual(expect.arrayContaining(["-p", "2222"]));
      expect(scpArgs).toContain("-q");
      expect(scpArgs).toEqual(expect.arrayContaining(["-P", "2222"]));
      expect(scpArgs.at(-1)).toMatch(/^qa@example\.test:\.poracode\/ssh\/uploads\//u);
      expect(readFileSync(join(fixture.root, "ssh-2.stdin"), "utf8")).toContain("mkdir -p");
      expect(readFileSync(join(fixture.root, "ssh-3.stdin"), "utf8")).toContain("tar -xzf");
    });

    it("uploads the verified archive snapshot if its source path changes after validation", async () => {
      const fixture = createFixture({ probe: "install", mutateArchiveDuringPrepare: true });
      const expectedArchive = readFileSync(fixture.archivePath);

      await expect(ensureRemoteRuntimeInstalled(installOptions(fixture))).resolves.toEqual({
        installed: true,
      });

      expect(readFileSync(join(fixture.root, "scp.archive"))).toEqual(expectedArchive);
      expect(readFileSync(fixture.archivePath, "utf8")).toBe("mutated archive\n");
    });

    it("fails closed on a mismatched archive digest before prepare or upload", async () => {
      const fixture = createFixture({ probe: "install" });
      await expect(
        ensureRemoteRuntimeInstalled(installOptions(fixture, { archiveSha256: "0".repeat(64) })),
      ).rejects.toThrow("content integrity check");

      expect(readFileSync(join(fixture.root, "calls.log"), "utf8").trim().split("\n")).toEqual([
        "ssh-1",
      ]);
      expect(existsSync(join(fixture.root, "scp.args"))).toBe(false);
      expect(existsSync(join(fixture.root, "ssh-2.stdin"))).toBe(false);
    });

    it("aborts a hanging probe and joins the disposable SSH fake", async () => {
      const fixture = createFixture({ hangProbe: true });
      const abort = new AbortController();
      const pending = ensureRemoteRuntimeInstalled({
        ...installOptions(fixture),
        signal: abort.signal,
      });
      await waitForFile(join(fixture.root, "ssh-1.stdin"));
      abort.abort();

      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await waitForFile(join(fixture.root, "ssh-1.done"));
      expect(readFileSync(join(fixture.root, "calls.log"), "utf8").trim().split("\n")).toEqual([
        "ssh-1",
      ]);
      expect(existsSync(join(fixture.root, "scp.args"))).toBe(false);
    });
  },
);
