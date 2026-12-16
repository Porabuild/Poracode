import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SshHostKeyTrust,
  SshHostKeyTrustError,
  type SshHostKeyTrustOptions,
  type SshHostKeyObservation,
} from "./sshHostKeyTrust";
import type { NativeSshTrustTransport } from "./nativeSshTrustTransport";
import {
  createCommandBackedSshTrustFixture,
  parseHostKeyObservations,
  parseSshResolvedConfig,
  sshKeyFingerprint,
  sshKnownHostsLookupName,
  type SshCommandExecutorFixture,
} from "./sshHostKeyTrust.testFixtures";

const roots: string[] = [];
const sshCommand = process.platform === "win32" ? "ssh.exe" : "ssh";
const keyscanCommand = process.platform === "win32" ? "ssh-keyscan.exe" : "ssh-keyscan";
const keygenCommand = process.platform === "win32" ? "ssh-keygen.exe" : "ssh-keygen";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "poracode-trust-test-"));
  roots.push(root);
  return root;
}

const blobA = Buffer.from("ssh-ed25519 fixture key A").toString("base64");
const blobB = Buffer.from("ssh-ed25519 fixture key B").toString("base64");
const blobRsa = Buffer.from("ssh-rsa fixture key C").toString("base64");
const fingerprintA = sshKeyFingerprint(blobA)!;
const fingerprintRsa = sshKeyFingerprint(blobRsa)!;

function observation(keyType: string, blob: string): SshHostKeyObservation {
  return {
    keyType,
    keyBlob: blob,
    fingerprint: sshKeyFingerprint(blob)!,
    hostField: "host.example",
  };
}

class FakeExecutor implements SshCommandExecutorFixture {
  readonly calls: Array<{ command: string; args: readonly string[] }> = [];
  private readonly responses = new Map<string, { stdout: string; stderr?: string }>();
  private readonly failures = new Map<string, Error>();

  respond(command: string, args: readonly string[], stdout: string): void {
    this.responses.set(`${command} ${args.join(" ")}`, { stdout });
  }

  fail(command: string, args: readonly string[], error: Error): void {
    this.failures.set(`${command} ${args.join(" ")}`, error);
  }

  run(command: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    this.calls.push({ command, args });
    const key = `${command} ${args.join(" ")}`;
    const failure = this.failures.get(key);
    if (failure) return Promise.reject(failure);
    const response = this.responses.get(key);
    if (response === undefined) {
      return Promise.reject(new Error(`Unexpected command: ${key}`));
    }
    return Promise.resolve({ stdout: response.stdout, stderr: response.stderr ?? "" });
  }
}

function fixtureTrust(
  options: Omit<SshHostKeyTrustOptions, "nativeTransport"> & {
    readonly executor: SshCommandExecutorFixture;
    readonly systemKnownHostsFiles?: readonly string[];
  },
): SshHostKeyTrust {
  const { executor, systemKnownHostsFiles, ...trustOptions } = options;
  return new SshHostKeyTrust({
    ...trustOptions,
    nativeTransport: createCommandBackedSshTrustFixture({
      executor,
      ...trustOptions,
      ...(systemKnownHostsFiles === undefined ? {} : { systemKnownHostsFiles }),
    }),
  });
}

describe("sshKeyFingerprint", () => {
  it("a base64 key blob", () => {
    expect(sshKeyFingerprint(Buffer.from("hello").toString("base64"))).toBe(
      "SHA256:LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ",
    );
  });

  it("input that is not base64", () => {
    expect(sshKeyFingerprint("not base64!")).toBeNull();
  });
});

describe("parseSshResolvedConfig", () => {
  it("a full ssh -G dump", () => {
    const parsed = parseSshResolvedConfig(
      ["host build", "hostname 10.0.0.7", "port 2222", "hostkeyalias build-alias", "user dev"].join(
        "\n",
      ),
    );
    expect(parsed).toEqual({ host: "10.0.0.7", port: 2222, hostKeyAlias: "build-alias" });
  });

  it("output without a hostname", () => {
    expect(parseSshResolvedConfig("port 2222")).toBeNull();
  });
});

describe("sshKnownHostsLookupName", () => {
  it("a host key alias", () => {
    expect(
      sshKnownHostsLookupName({ host: "10.0.0.7", port: 2222, hostKeyAlias: "build-alias" }),
    ).toBe("build-alias");
  });

  it("port 22", () => {
    expect(sshKnownHostsLookupName({ host: "example.com", port: 22 })).toBe("example.com");
  });

  it("a non-standard port", () => {
    expect(sshKnownHostsLookupName({ host: "example.com", port: 2200 })).toBe("[example.com]:2200");
  });
});

describe("parseHostKeyObservations", () => {
  it("known-hosts lines, preferring ed25519 and dropping repeats", () => {
    const text = [
      "# Host host.example found: line 3",
      "@revoked host.example ssh-ed25519 " + blobB,
      "@cert-authority *.example ssh-ed25519 " + blobB,
      `host.example ssh-rsa ${blobRsa}`,
      `host.example ssh-ed25519 ${blobA}`,
      `host.example ssh-ed25519 ${blobA}`,
    ].join("\n");
    expect(parseHostKeyObservations(text)).toEqual([
      {
        keyType: "ssh-ed25519",
        keyBlob: blobA,
        fingerprint: fingerprintA,
        hostField: "host.example",
      },
      {
        keyType: "ssh-rsa",
        keyBlob: blobRsa,
        fingerprint: fingerprintRsa,
        hostField: "host.example",
      },
    ]);
  });

  it("drops lines that are not trusted host-key material", () => {
    const text = [
      `host.example ssh-unknown-type ${blobA}`,
      "host.example ssh-ed25519 not!base64!",
      "host.example ssh-ed25519",
      `host.example ssh-ed25519 ${blobA}`,
    ].join("\n");
    expect(parseHostKeyObservations(text)).toEqual([
      {
        keyType: "ssh-ed25519",
        keyBlob: blobA,
        fingerprint: fingerprintA,
        hostField: "host.example",
      },
    ]);
  });
});

describe("SshHostKeyTrust", () => {
  it("uses native hostd for resolution, probing, trusted-key reads, and atomic writes", async () => {
    const sampleObservation = {
      keyType: "ssh-ed25519",
      keyBlob: blobA,
      fingerprint: fingerprintA,
      hostField: "host.example",
    };
    const calls: string[] = [];
    const invoke: NativeSshTrustTransport["invoke"] = async <T>(
      op: Parameters<NativeSshTrustTransport["invoke"]>[0],
    ): Promise<T> => {
      calls.push(op);
      const values: Record<string, unknown> = {
        "host.ssh.resolveTarget": {
          host: "host.example",
          port: 22,
          lookupName: "host.example",
        },
        "host.ssh.probe": { observations: [sampleObservation], preferred: sampleObservation },
        "host.ssh.readSystemTrust": {
          lookupName: "host.example",
          observations: [sampleObservation],
        },
        "host.ssh.writeKnownHosts": { written: true },
      };
      return values[op] as T;
    };
    const nativeTransport: NativeSshTrustTransport = {
      invoke,
      dispose: vi.fn<() => Promise<void>>(async () => undefined),
    };
    const trust = new SshHostKeyTrust({ nativeTransport });
    const target = await trust.resolveTarget({ target: "host.example" });
    await expect(trust.probe(target)).resolves.toMatchObject({ preferred: sampleObservation });
    await expect(trust.readSystemTrust(target)).resolves.toEqual({
      lookupName: "host.example",
      observations: [sampleObservation],
    });
    await trust.writeKnownHostsFile("/tmp/known_hosts", [
      trust.knownHostsLine(sampleObservation, target),
    ]);
    expect(calls).toEqual([
      "host.ssh.resolveTarget",
      "host.ssh.probe",
      "host.ssh.readSystemTrust",
      "host.ssh.writeKnownHosts",
    ]);
  });

  describe("resolveTarget", () => {
    it("resolves a target through ssh -G without connecting", async () => {
      const executor = new FakeExecutor();
      executor.respond(sshCommand, ["-G", "-p", "2222", "build"], "hostname 10.0.0.7\nport 2222\n");
      const trust = fixtureTrust({ executor });
      await expect(trust.resolveTarget({ target: "build", port: 2222 })).resolves.toEqual({
        host: "10.0.0.7",
        port: 2222,
        lookupName: "[10.0.0.7]:2222",
      });
    });

    it("passes the configured ssh config file to ssh -G", async () => {
      const executor = new FakeExecutor();
      executor.respond(
        sshCommand,
        ["-G", "-F", "/etc/poracode/ssh_config", "-p", "2222", "build"],
        "hostname 10.0.0.7\nport 2222\n",
      );
      const trust = fixtureTrust({ executor, sshConfigFile: "/etc/poracode/ssh_config" });
      await expect(trust.resolveTarget({ target: "build", port: 2222 })).resolves.toEqual({
        host: "10.0.0.7",
        port: 2222,
        lookupName: "[10.0.0.7]:2222",
      });
    });
  });

  describe("probe", () => {
    it("returns every offered key, most-preferred first", async () => {
      const executor = new FakeExecutor();
      executor.respond(
        keyscanCommand,
        ["-T", "15", "-p", "2222", "10.0.0.7"],
        `# 10.0.0.7:2222 SSH-2.0-OpenSSH\n10.0.0.7 ssh-rsa ${blobRsa}\n10.0.0.7 ssh-ed25519 ${blobA}\n`,
      );
      const trust = fixtureTrust({ executor });
      const probe = await trust.probe({
        host: "10.0.0.7",
        port: 2222,
        lookupName: "[10.0.0.7]:2222",
      });
      expect(probe.observations).toEqual([
        {
          keyType: "ssh-ed25519",
          keyBlob: blobA,
          fingerprint: fingerprintA,
          hostField: "10.0.0.7",
        },
        {
          keyType: "ssh-rsa",
          keyBlob: blobRsa,
          fingerprint: fingerprintRsa,
          hostField: "10.0.0.7",
        },
      ]);
      expect(probe.preferred).toEqual({
        keyType: "ssh-ed25519",
        keyBlob: blobA,
        fingerprint: fingerprintA,
        hostField: "10.0.0.7",
      });
    });

    it("fails closed when the probe yields no usable host key", async () => {
      const executor = new FakeExecutor();
      executor.respond(keyscanCommand, ["-T", "15", "-p", "22", "host.example"], "# nothing\n");
      const trust = fixtureTrust({ executor });
      const failure = trust.probe({
        host: "host.example",
        port: 22,
        lookupName: "host.example",
      });
      await expect(failure).rejects.toBeInstanceOf(SshHostKeyTrustError);
      await expect(failure).rejects.toMatchObject({ code: "probe-failed" });
    });
  });

  describe("readSystemTrust", () => {
    it("reads trusted entries and tolerates a missing file", async () => {
      const executor = new FakeExecutor();
      executor.fail(
        keygenCommand,
        ["-F", "host.example", "-f", "/home/dev/.ssh/known_hosts"],
        new Error("no file"),
      );
      executor.respond(
        keygenCommand,
        ["-F", "host.example", "-f", "/etc/ssh/known_hosts"],
        `# Host host.example found: line 1\nhost.example ssh-ed25519 ${blobA}\n`,
      );
      const trust = fixtureTrust({
        executor,
        systemKnownHostsFiles: ["/home/dev/.ssh/known_hosts", "/etc/ssh/known_hosts"],
      });
      await expect(
        trust.readSystemTrust({ host: "host.example", port: 22, lookupName: "host.example" }),
      ).resolves.toEqual({
        lookupName: "host.example",
        observations: [
          {
            keyType: "ssh-ed25519",
            keyBlob: blobA,
            fingerprint: fingerprintA,
            hostField: "host.example",
          },
        ],
      });
    });
  });

  describe("writeKnownHostsFile", () => {
    it("writes exactly the accepted lines", async () => {
      const executor = new FakeExecutor();
      const trust = fixtureTrust({ executor });
      const path = join(tempDir(), "known-hosts", "env.known_hosts");
      const target = { host: "host.example", port: 22, lookupName: "host.example" };
      await trust.writeKnownHostsFile(path, [
        trust.knownHostsLine(observation("ssh-ed25519", blobA), target),
      ]);
      expect(readFileSync(path, "utf8")).toBe(
        [
          "# Poracode environment host keys (accepted).",
          "# Regenerated by an explicit manage re-trust; edits are not preserved.",
          `host.example ssh-ed25519 ${blobA}`,
          "",
        ].join("\n"),
      );
    });

    it.skipIf(process.platform === "win32")("writes the policy file owner-only", async () => {
      const executor = new FakeExecutor();
      const trust = fixtureTrust({ executor });
      const path = join(tempDir(), "known-hosts", "env.known_hosts");
      await trust.writeKnownHostsFile(path, []);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    });
  });
});
