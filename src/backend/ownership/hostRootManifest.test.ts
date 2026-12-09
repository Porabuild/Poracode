import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostOwnerLease } from "./hostOwnerLease";
import {
  HOST_ROOT_LAYOUT_VERSION,
  HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE,
  HOST_ROOT_MANIFEST_FILE,
  resolveHostRootPaths,
} from "./hostRootPaths";
import {
  createHostRootManifest,
  HostActivationRequiredError,
  HostImportRequiredError,
  prepareOwnedHostRoot,
  readHostRootManifest,
  setHostRootLayoutVersion,
  writeHostRootManifest,
  type HostRootManifest,
} from "./hostRootManifest";

const roots: string[] = [];
const leases: HostOwnerLease[] = [];

function owner() {
  const root = mkdtempSync(join(tmpdir(), "poracode-owner-manifest-"));
  roots.push(root);
  const lease = HostOwnerLease.acquire(
    resolveHostRootPaths(join(realpathSync.native(root), "profile")),
    "headless",
  );
  leases.push(lease);
  return lease;
}

afterEach(() => {
  for (const lease of leases.splice(0)) lease.release();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("owned host-root activation boundary", () => {
  it("creates a versioned empty host while leaving the profile namespace absent", () => {
    const lease = owner();
    const manifest = prepareOwnedHostRoot(lease);
    expect(manifest.source).toEqual({ kind: "empty", activation: "ready" });
    expect(readHostRootManifest(lease.paths)).toEqual(manifest);
    expect(existsSync(lease.paths.profileNamespace)).toBe(false);
    expect(prepareOwnedHostRoot(lease)).toEqual(manifest);
  });

  it("refuses an existing legacy profile before creating or changing its owned root", () => {
    const lease = owner();
    mkdirSync(lease.paths.profileNamespace);
    const settings = join(lease.paths.profileNamespace, "settings.json");
    const original = '{"synthetic":true,"scheduledAutomation":"must-remain-inactive"}\n';
    writeFileSync(settings, original);
    expect(() => prepareOwnedHostRoot(lease)).toThrow(HostImportRequiredError);
    expect(readFileSync(settings, "utf8")).toBe(original);
    expect(existsSync(lease.paths.dataRoot)).toBe(false);
  });

  it("treats a namespace holding only CLI tooling directories as empty", () => {
    const lease = owner();
    for (const name of ["server", "runtime", "tls"]) {
      const dir = join(lease.paths.profileNamespace, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "payload.bin"), "tooling");
    }
    const manifest = prepareOwnedHostRoot(lease);
    expect(manifest.source).toEqual({ kind: "empty", activation: "ready" });
    for (const name of ["server", "runtime", "tls"]) {
      expect(readFileSync(join(lease.paths.profileNamespace, name, "payload.bin"), "utf8")).toBe(
        "tooling",
      );
    }
  });

  it("still refuses a tooling name held by a regular file", () => {
    const lease = owner();
    mkdirSync(lease.paths.profileNamespace);
    writeFileSync(join(lease.paths.profileNamespace, "tls"), "not-a-directory");
    expect(() => prepareOwnedHostRoot(lease)).toThrow(HostImportRequiredError);
    expect(existsSync(lease.paths.dataRoot)).toBe(false);
  });

  it("refuses tooling directories mixed with custodial profile files", () => {
    const lease = owner();
    mkdirSync(join(lease.paths.profileNamespace, "server"), { recursive: true });
    writeFileSync(join(lease.paths.profileNamespace, "settings.json"), "{}");
    expect(() => prepareOwnedHostRoot(lease)).toThrow(HostImportRequiredError);
    expect(existsSync(lease.paths.dataRoot)).toBe(false);
  });

  it.each([{}, { allowNonCustodialNamespace: true }])(
    "refuses tooling directories beside state.sqlite (%j)",
    (options) => {
      const lease = owner();
      mkdirSync(join(lease.paths.profileNamespace, "server"), { recursive: true });
      writeFileSync(join(lease.paths.profileNamespace, "state.sqlite"), "database");
      expect(() => prepareOwnedHostRoot(lease, options)).toThrow(HostImportRequiredError);
      expect(existsSync(lease.paths.dataRoot)).toBe(false);
    },
  );

  it("refuses a symlink named like a tooling directory", () => {
    const lease = owner();
    mkdirSync(lease.paths.profileNamespace);
    const target = join(lease.paths.profileNamespace, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(lease.paths.profileNamespace, "server"), "dir");
    expect(() => prepareOwnedHostRoot(lease)).toThrow(HostImportRequiredError);
    expect(existsSync(lease.paths.dataRoot)).toBe(false);
  });

  it("does not reinterpret unmarked existing state as an empty installation", () => {
    const lease = owner();
    mkdirSync(lease.paths.dataRoot);
    const database = join(lease.paths.dataRoot, "state.sqlite");
    writeFileSync(database, "not-opened-by-bootstrap");
    expect(() => prepareOwnedHostRoot(lease)).toThrow(/without a valid/u);
    expect(readFileSync(database, "utf8")).toBe("not-opened-by-bootstrap");
    expect(existsSync(join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE))).toBe(false);
  });

  it("will not activate imported schedules, provider references or root-owned paths", () => {
    const lease = owner();
    mkdirSync(lease.paths.dataRoot);
    const manifest = createHostRootManifest(lease.paths, {
      kind: "offline-backup",
      activation: "required",
      receiptSha256: "a".repeat(64),
    });
    writeFileSync(join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE), JSON.stringify(manifest));
    expect(() => prepareOwnedHostRoot(lease)).toThrow(HostActivationRequiredError);
    expect(readHostRootManifest(lease.paths)).toEqual(manifest);
  });

  it.each([0, 3, "1", undefined])(
    "refuses an unknown layout without rewriting it (%s)",
    (version) => {
      const lease = owner();
      prepareOwnedHostRoot(lease);
      const path = join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE);
      const old = JSON.parse(readFileSync(path, "utf8"));
      const serialized = JSON.stringify({ ...old, layoutVersion: version });
      writeFileSync(path, serialized);
      expect(() => prepareOwnedHostRoot(lease)).toThrow(/Unsupported.*layout version/u);
      expect(readFileSync(path, "utf8")).toBe(serialized);
    },
  );

  it.each([
    { profileNamespace: "/some-other-profile" },
    { dataRoot: "/some-other-root" },
    { source: { kind: "offline-backup", activation: "ready" } },
    { source: { kind: "future", activation: "ready" } },
  ])("refuses a copied or unrecognized root marker (%j)", (change) => {
    const lease = owner();
    const manifest = prepareOwnedHostRoot(lease);
    const path = join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE);
    const serialized = JSON.stringify({ ...manifest, ...change });
    writeFileSync(path, serialized);
    expect(() => prepareOwnedHostRoot(lease)).toThrow(/manifest|activation/u);
    expect(readFileSync(path, "utf8")).toBe(serialized);
  });

  it("defaults new roots to layout 1 and fences layout 2 through the lease-checked switch", () => {
    const lease = owner();
    const manifest = prepareOwnedHostRoot(lease);
    expect(manifest.layoutVersion).toBe(HOST_ROOT_LAYOUT_VERSION);
    expect(HOST_ROOT_LAYOUT_VERSION).toBe(1);
    expect(HOST_ROOT_LAYOUT_VERSION_CREDENTIAL_FENCE).toBe(2);
    const fenced = setHostRootLayoutVersion(lease.paths, lease, 2);
    expect(fenced).toEqual({ ...manifest, layoutVersion: 2 });
    expect(readHostRootManifest(lease.paths)?.layoutVersion).toBe(2);
    const reopened = setHostRootLayoutVersion(lease.paths, lease, 1);
    expect(reopened.layoutVersion).toBe(1);
    expect(readHostRootManifest(lease.paths)).toEqual(manifest);
  });

  it("pre-upgrade: a v1-only reader rejects layout 2 while the current reader accepts both", () => {
    // Mirrors the pre-fence reader rule `layoutVersion !== 1` that older
    // binaries carry: they fail loudly on a fenced root instead of
    // treating it as a readable v1 root and minting a fresh key.
    const lease = owner();
    prepareOwnedHostRoot(lease);
    const path = join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE);
    const v1 = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const v2Text = JSON.stringify({ ...v1, layoutVersion: 2 });
    const legacyV1ReaderAccepts = (serialized: string): boolean => {
      const candidate = JSON.parse(serialized) as Record<string, unknown>;
      return candidate.layoutVersion === 1;
    };
    expect(legacyV1ReaderAccepts(JSON.stringify(v1))).toBe(true);
    expect(legacyV1ReaderAccepts(v2Text)).toBe(false);
    writeFileSync(path, v2Text);
    // The updated reader accepts the fence (and still refuses 3, above).
    expect(readHostRootManifest(lease.paths)?.layoutVersion).toBe(2);
    writeFileSync(path, JSON.stringify(v1));
    expect(readHostRootManifest(lease.paths)?.layoutVersion).toBe(1);
  });

  it("refuses a layout switch after its owner generation is released", () => {
    const lease = owner();
    const manifest = prepareOwnedHostRoot(lease);
    const path = join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE);
    const original = readFileSync(path);
    lease.release();
    expect(() => setHostRootLayoutVersion(lease.paths, lease, 2)).toThrow(/no longer active/u);
    expect(readFileSync(path)).toEqual(original);
    expect(manifest.layoutVersion).toBe(1);
  });

  it("cannot initialize state after its owner generation is released", () => {
    const lease = owner();
    lease.release();
    expect(() => prepareOwnedHostRoot(lease)).toThrow(/no longer active/u);
    expect(existsSync(lease.paths.dataRoot)).toBe(false);
  });

  it("refuses a manifest rewrite after its owner generation is released", () => {
    const lease = owner();
    const manifest = prepareOwnedHostRoot(lease);
    const path = join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE);
    const original = readFileSync(path);
    const changed: HostRootManifest = {
      ...manifest,
      createdAt: new Date(Date.parse(manifest.createdAt) + 1_000).toISOString(),
    };
    lease.release();
    expect(() => writeHostRootManifest(lease, changed)).toThrow(
      "The Poracode owner generation is no longer active.",
    );
    expect(readFileSync(path)).toEqual(original);
  });

  describe("activated offline-backup manifest form (Gate 2.5 S5.1)", () => {
    const activatedSource = () => ({
      kind: "offline-backup" as const,
      activation: "ready" as const,
      receiptSha256: "b".repeat(64),
      activationVersion: 1 as const,
      activatedAt: new Date().toISOString(),
    });

    function stagedRoot(lease: ReturnType<typeof owner>) {
      mkdirSync(lease.paths.dataRoot, { recursive: true });
      const staged = createHostRootManifest(lease.paths, {
        kind: "offline-backup",
        activation: "required",
        receiptSha256: "b".repeat(64),
      });
      writeFileSync(
        join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE),
        `${JSON.stringify(staged)}\n`,
      );
      return staged;
    }

    it("persists a validated activated manifest that normal startup accepts", () => {
      const lease = owner();
      const staged = stagedRoot(lease);
      expect(() => prepareOwnedHostRoot(lease)).toThrow(HostActivationRequiredError);
      const activated = { ...staged, source: activatedSource() };
      writeHostRootManifest(lease, activated);
      expect(readHostRootManifest(lease.paths)).toEqual(activated);
      // An activated root is ready: services may start after activation.
      expect(prepareOwnedHostRoot(lease)).toEqual(activated);
    });

    it("refuses a writer manifest bound to another profile or with an unsupported state", () => {
      const lease = owner();
      const activated = createHostRootManifest(lease.paths, activatedSource());
      expect(() =>
        writeHostRootManifest(lease, { ...activated, profileNamespace: "/some-other-profile" }),
      ).toThrow(/does not match this owned profile/u);
      expect(() =>
        writeHostRootManifest(lease, {
          ...activated,
          source: { kind: "offline-backup", activation: "ready" } as HostRootManifest["source"],
        }),
      ).toThrow(/activation state/u);
      expect(existsSync(join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE))).toBe(false);
    });

    it("pre-upgrade: the previous reader rules refuse an activated root loudly", () => {
      // Mirrors the pre-activation source discriminator in hostRootManifest.ts
      // (layout 1 before Gate 2.5 Batch 2): only empty/ready and staged
      // offline-backup/required were readable; every other offline-backup
      // state threw "Unsupported Poracode host-root activation state." — an
      // old binary therefore fails loudly on an activated root and can never
      // misread it as staged, empty, or startable-in-place.
      const lease = owner();
      const source = activatedSource();
      const activated = { ...stagedRoot(lease), source };
      const legacyReaderAccepts = (candidate: { kind: unknown; activation: unknown }): boolean =>
        (candidate.kind === "empty" && candidate.activation === "ready") ||
        (candidate.kind === "offline-backup" && candidate.activation === "required");
      expect(legacyReaderAccepts(activated.source)).toBe(false);
      // The current reader accepts the activated form and reports it as ready.
      writeFileSync(
        join(lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE),
        `${JSON.stringify(activated)}\n`,
      );
      expect(readHostRootManifest(lease.paths)?.source).toEqual(source);
    });
  });
});
