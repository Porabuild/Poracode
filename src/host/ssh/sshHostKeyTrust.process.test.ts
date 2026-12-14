import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSshBaseArgs } from "./SshConnectionManager";
import { SshHostKeyTrust, type SshResolvedTarget } from "./sshHostKeyTrust";
import { HostdSshTrustTransport } from "./nativeSshTrustTransport";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

const execFileAsync = promisify(execFile);

/**
 * Real isolated-sshd leg for the host-key trust helper. All keys, authorization
 * data, config and logs live in a disposable temp directory. sshd listens only
 * on loopback, permits public-key auth only, disables forwarding and forces a
 * no-op command. SSH client and hostd resolution both use /dev/null config, and
 * the SSH command uses only the generated client key and scratch known-hosts.
 */

const sshdBinary = "/usr/sbin/sshd";
const sshKeygenBinary = "/usr/bin/ssh-keygen";
const hostdBinary = tryResolveHostdBinary();
const canRun =
  process.platform !== "win32" &&
  existsSync(sshdBinary) &&
  existsSync(sshKeygenBinary) &&
  hostdBinary !== undefined;

async function freePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

async function waitForPort(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`isolated sshd exited (${child.exitCode ?? child.signalCode})`);
    }
    const connected = await new Promise<boolean>((resolveProbe) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      const finish = (ready: boolean) => {
        socket.destroy();
        resolveProbe(ready);
      };
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.setTimeout(500, () => finish(false));
    });
    if (connected) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  throw new Error("isolated sshd did not start listening");
}

async function stopSshd(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  let settle: (() => void) | undefined;
  const closed = new Promise<void>((resolveClose) => {
    settle = resolveClose;
    child.once("close", resolveClose);
  });
  child.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    closed.then(() => true),
    new Promise<boolean>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(false), 500);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!exited) {
    child.kill("SIGKILL");
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const killed = await Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        killTimer = setTimeout(() => resolveTimeout(false), 2_000);
      }),
    ]);
    if (killTimer) clearTimeout(killTimer);
    if (!killed) throw new Error("isolated sshd did not close after SIGKILL");
  }
  child.off("close", settle!);
}

function generateKeyPair(path: string): void {
  execFileSync(sshKeygenBinary, ["-q", "-t", "ed25519", "-N", "", "-f", path], {
    stdio: "pipe",
  });
}

describe.skipIf(!canRun)("SshHostKeyTrust against an isolated sshd", () => {
  let sshd: ChildProcess | undefined;
  let port = 0;
  let scratch = "";
  let clientKey = "";
  let alternateHostKey = "";
  let trust: SshHostKeyTrust;
  let target: SshResolvedTarget;
  const transport = new HostdSshTrustTransport();

  beforeAll(async () => {
    try {
      scratch = mkdtempSync(join(tmpdir(), "poracode-trust-sshd-"));
      chmodSync(scratch, 0o700);
      const hostKey = join(scratch, "host_ed25519");
      alternateHostKey = join(scratch, "alternate_host_ed25519");
      clientKey = join(scratch, "client_ed25519");
      const authorizedKeys = join(scratch, "authorized_keys");
      const configPath = join(scratch, "sshd_config");
      port = await freePort();

      generateKeyPair(hostKey);
      generateKeyPair(alternateHostKey);
      generateKeyPair(clientKey);
      const clientPublicKey = readFileSync(`${clientKey}.pub`, "utf8").trim();
      writeFileSync(
        authorizedKeys,
        `command="/usr/bin/true",no-agent-forwarding,no-port-forwarding,no-pty,no-user-rc,no-X11-forwarding ${clientPublicKey}\n`,
        { mode: 0o600 },
      );
      const user = userInfo().username;
      writeFileSync(
        configPath,
        [
          `Port ${port}`,
          "AddressFamily inet",
          "ListenAddress 127.0.0.1",
          `HostKey ${hostKey}`,
          `PidFile ${join(scratch, "sshd.pid")}`,
          `AuthorizedKeysFile ${authorizedKeys}`,
          `AllowUsers ${user}`,
          "PubkeyAuthentication yes",
          "AuthenticationMethods publickey",
          "PasswordAuthentication no",
          "KbdInteractiveAuthentication no",
          "PermitRootLogin prohibit-password",
          // Temp fixture root lives under os.tmpdir() (sticky 01777).
          "StrictModes no",
          "UsePAM no",
          "AllowTcpForwarding no",
          "AllowAgentForwarding no",
          "AllowStreamLocalForwarding no",
          "X11Forwarding no",
          "PermitTunnel no",
          "PermitTTY no",
          "GatewayPorts no",
          "ForceCommand /usr/bin/true",
          "PrintMotd no",
          "PrintLastLog no",
          "LogLevel ERROR",
        ].join("\n") + "\n",
        { mode: 0o600 },
      );

      sshd = spawn(sshdBinary, ["-f", configPath, "-D", "-E", join(scratch, "sshd.log")], {
        stdio: "ignore",
      });
      await waitForPort(port, sshd);
      trust = new SshHostKeyTrust({
        nativeTransport: transport,
        sshConfigFile: "/dev/null",
      });
      target = await trust.resolveTarget({ target: "127.0.0.1", port });
    } catch (error) {
      if (sshd) await stopSshd(sshd);
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      throw error;
    }
  }, 20_000);

  afterAll(async () => {
    if (sshd) await stopSshd(sshd);
    await transport.dispose();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  it("probes the generated host key and matches ssh-keygen's fingerprint", async () => {
    const probe = await trust.probe(target);
    const expectedBlob = readFileSync(`${join(scratch, "host_ed25519")}.pub`, "utf8")
      .trim()
      .split(/\s+/u)[1];
    expect(probe.preferred.keyType).toBe("ssh-ed25519");
    expect(probe.preferred.keyBlob).toBe(expectedBlob);
  });

  it("accepts the generated key under strict policy and refuses a different generated key", async () => {
    const probe = await trust.probe(target);
    const knownHostsPath = join(scratch, "env.known_hosts");
    await trust.writeKnownHostsFile(knownHostsPath, [
      trust.knownHostsLine(probe.preferred, target),
    ]);
    const user = userInfo().username;
    const baseArgs = [
      ...buildSshBaseArgs(
        {
          id: "11111111-1111-4111-8111-111111111111",
          label: "fixture",
          target: `${user}@127.0.0.1`,
          port,
          identityFile: clientKey,
        },
        "/dev/null",
        { userKnownHostsFile: knownHostsPath, strict: true },
      ),
      "-o",
      "IdentityAgent=none",
      "-o",
      "IdentitiesOnly=yes",
      `${user}@127.0.0.1`,
      "true",
    ];
    await expect(
      execFileAsync("ssh", baseArgs, { timeout: 15_000, maxBuffer: 256 * 1024 }),
    ).resolves.toBeDefined();

    const alternate = readFileSync(`${alternateHostKey}.pub`, "utf8").trim().split(/\s+/u);
    await trust.writeKnownHostsFile(knownHostsPath, [
      `${target.lookupName} ${alternate[0]} ${alternate[1]}`,
    ]);
    await expect(
      execFileAsync("ssh", baseArgs, { timeout: 15_000, maxBuffer: 256 * 1024 }),
    ).rejects.toThrow(/host key verification|identification/i);
  }, 20_000);
});
