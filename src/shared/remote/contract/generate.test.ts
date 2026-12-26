import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { BLOOD_BINDING_PATH } from "./blood";
import { BLOOD_SCHEMA_PATH } from "./bloodSchema";
import { sha256Hex } from "./canonical";
import * as generator from "./generate";
import { buildRemoteV3GeneratedFiles, buildRemoteV3IrDocument } from "./generate";
import * as nativeGenerator from "./native/generate";
import {
  checkRemoteV3Generated,
  generatedDirectory,
  writeRemoteV3Generated,
} from "./writeGenerated";
import { REMOTE_CONTRACT_INVENTORY } from "./registry";
import { gitStatusResultSchema, prStateSchema } from "../../contracts";
import { compareUnicodeCodePoints } from "./unicodeOrder";
import { REMOTE_BINDING_FORMAT_VERSION, REMOTE_GENERATOR_VERSION } from "./versions";

const sampleGitStatus = {
  isRepo: true,
  branch: "main",
  tracking: "origin/main",
  hasRemote: true,
  remoteInfo: {
    url: "git@github.com:acme/app.git",
    platform: "github" as const,
    owner: "acme",
    repo: "app",
  },
  ahead: 0,
  behind: 1,
  staged: [],
  unstaged: [{ path: "src/a.ts", status: "modified", staged: false, insertions: 2, deletions: 1 }],
  totalInsertions: 2,
  totalDeletions: 1,
};

// One real generation shared by the artifact-currency and determinism cases:
// the first caller spies on the generate module export, runs the real
// one-argument checker (which builds the map internally), records that
// successful return plus the checker result and the native binding output
// built inside it, then restores the spies. Later callers reuse the recorded
// values read-only; the determinism case still builds its second map
// independently and compares the full native output (files and manifest).
let sharedGeneration:
  | {
      files: ReturnType<typeof generator.buildRemoteV3GeneratedFiles>;
      checkErrors: string[];
      nativeOutput: ReturnType<typeof nativeGenerator.buildNativeBindingOutput>;
    }
  | undefined;

/**
 * Runs `build` behind a pass-through spy on the native binding generator and
 * returns its result plus a detached copy of the single native output the
 * build produced. Fails loudly unless exactly one build returned successfully.
 */
function captureNativeBindingOutput<T>(build: () => T): {
  value: T;
  nativeOutput: ReturnType<typeof nativeGenerator.buildNativeBindingOutput>;
} {
  const spy = vi.spyOn(nativeGenerator, "buildNativeBindingOutput");
  try {
    const value = build();
    if (spy.mock.calls.length !== 1) {
      throw new Error(`expected exactly 1 native binding build, saw ${spy.mock.calls.length}`);
    }
    const result = spy.mock.results[0];
    if (result === undefined || result.type !== "return") {
      throw new Error("native binding build did not return an output");
    }
    return { value, nativeOutput: structuredClone(result.value) };
  } finally {
    spy.mockRestore();
  }
}

function generatedFilesAndCheck() {
  if (!sharedGeneration) {
    const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
    const spy = vi.spyOn(generator, "buildRemoteV3GeneratedFiles");
    try {
      const native = captureNativeBindingOutput(() => checkRemoteV3Generated(repositoryRoot));
      if (spy.mock.calls.length !== 1) {
        throw new Error(
          `checkRemoteV3Generated made ${spy.mock.calls.length} generation calls, expected exactly 1`,
        );
      }
      const result = spy.mock.results[0];
      if (result === undefined || result.type !== "return") {
        throw new Error("checkRemoteV3Generated did not return a generated-files map");
      }
      sharedGeneration = {
        files: result.value,
        checkErrors: native.value,
        nativeOutput: native.nativeOutput,
      };
    } finally {
      spy.mockRestore();
    }
  }
  return sharedGeneration;
}

describe("remote v3 generator", () => {
  it.each([
    ["android/app/build.gradle.kts", /version\("generatorVersion", (\d+)\)/],
    [
      "android/app/src/main/kotlin/com/poracode/app/protocol/GeneratedRemoteV3Contract.kt",
      /const val GENERATOR_VERSION = (\d+)/,
    ],
    [
      "ios/App/App/Protocol/GeneratedRemoteV3Contract.swift",
      /static let expectedGeneratorVersion = (\d+)/,
    ],
    [
      "ios/App/App/Transport/PortForwarding/PortForwardingRemoteV3Contract.swift",
      /RemoteContractMetadata\.generatorVersion == (\d+)/,
    ],
    [
      "ios/App/App/Transport/BrowserMirror/BrowserMirrorRemoteV3Adapter.swift",
      /RemoteContractMetadata\.generatorVersion == (\d+)/,
    ],
    [
      "ios/App/App/Transport/AdvancedOperations/AdvancedOperationsRemoteV3Contract.swift",
      /RemoteContractMetadata\.generatorVersion == (\d+)/,
    ],
  ])("keeps native generator admission aligned in %s", (path, pin) => {
    const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
    const source = readFileSync(join(repositoryRoot, path), "utf8");
    expect(source.match(pin)?.[1]).toBe(String(REMOTE_GENERATOR_VERSION));
  });

  it(
    "emits stable sorted artifacts with version, hash, and inventory counts",
    { timeout: 60_000 },
    () => {
      const first = generatedFilesAndCheck();
      const { value: second, nativeOutput: secondNative } = captureNativeBindingOutput(() =>
        buildRemoteV3GeneratedFiles(),
      );
      expect(first.files).toEqual(second);
      const blood = first.files[BLOOD_BINDING_PATH] ?? "";
      expect(blood).toContain("pub const VERSION: u64 = 17");
      expect(blood.match(/=> \.Some\(Route \{/gu)).toHaveLength(136);
      expect(blood.match(/=> \.Some\(Procedure \{/gu)).toHaveLength(212);
      expect(blood.match(/omitted: true/gu)).toHaveLength(69);
      const schema = first.files[BLOOD_SCHEMA_PATH] ?? "";
      expect(blood).toContain('pub const SCHEMA_HASH: str = "' + sha256Hex(schema) + '"');
      const data = JSON.parse(schema) as {
        format: number;
        source: string;
        manifest: string;
        roots: { name: string; rule: number }[];
        rules: { kind: string }[];
      };
      expect(data.format).toBe(1);
      expect(data.roots.length).toBeGreaterThan(600);
      expect(data.roots.every((root) => root.rule >= 1 && root.rule <= data.rules.length)).toBe(
        true,
      );
      expect(new Set(data.roots.map((root) => root.name)).size).toBe(data.roots.length);
      expect(secondNative).toEqual(first.nativeOutput);
      const ir = JSON.parse(first.files["ir.json"]) as {
        doNotEdit: string;
        protocolVersion: number;
        bindingFormatVersion: number;
        generatorVersion: number;
        sourceHash: string;
        manifestHash: string;
        inventory: typeof REMOTE_CONTRACT_INVENTORY;
        routes: Array<{ id: string }>;
        procedures: Array<{ name: string }>;
      };
      expect(data.source).toBe(ir.sourceHash);
      expect(data.manifest).toBe(ir.manifestHash);
      expect(ir.doNotEdit).toMatch(/Do not edit/i);
      expect(ir.protocolVersion).toBe(17);
      expect(ir.bindingFormatVersion).toBe(2);
      expect(ir.generatorVersion).toBe(9);
      expect(ir.sourceHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(ir.manifestHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(ir.inventory.routes).toBe(136);
      expect(ir.inventory.procedures).toBe(212);
      expect(ir.inventory.voidProcedureResults).toBe(69);
      expect(ir.inventory.jsonProcedureResults).toBe(143);
      expect(ir.routes.map((route) => route.id)).toEqual(
        [...ir.routes.map((route) => route.id)].sort(compareUnicodeCodePoints),
      );
      expect(ir.procedures.map((procedure) => procedure.name)).toEqual(
        [...ir.procedures.map((procedure) => procedure.name)].sort(compareUnicodeCodePoints),
      );
      expect(buildRemoteV3IrDocument()).toEqual(ir);
    },
  );

  it(
    "--check is side-effect free and fails on stale, missing, and extra files",
    { timeout: 120_000 },
    () => {
      const expected = {
        "inventory.json": '{"routes":1}\n',
        "native/swift/Route.swift": "// Generated route\n",
      };
      const root = mkdtempSync(join(tmpdir(), "remote-v3-"));
      try {
        writeRemoteV3Generated(root, expected);
        expect(checkRemoteV3Generated(root, expected)).toEqual([]);

        const generated = generatedDirectory(root);
        const extra = join(generated, "extra.json");
        const missing = join(generated, "inventory.json");
        const stale = join(generated, "native/swift/Route.swift");
        writeFileSync(extra, "{}\n");
        rmSync(missing);
        writeFileSync(stale, "// Stale route\n");
        expect(checkRemoteV3Generated(root, expected)).toEqual([
          "extra generated file: extra.json",
          "missing generated file: inventory.json",
          "stale generated file: native/swift/Route.swift",
        ]);
        expect(readFileSync(extra, "utf8")).toBe("{}\n");
        expect(existsSync(missing)).toBe(false);
        expect(readFileSync(stale, "utf8")).toBe("// Stale route\n");

        writeRemoteV3Generated(root, expected);
        expect(checkRemoteV3Generated(root, expected)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("checks the Blood target outside the generated tree without replacing handwritten code", () => {
    const root = mkdtempSync(join(tmpdir(), "remote-v3-blood-"));
    try {
      const expected = {
        "inventory.json": "{}\n",
        [BLOOD_BINDING_PATH]: "namespace protocol\n",
        [BLOOD_SCHEMA_PATH]: "{}\n",
      };
      writeRemoteV3Generated(root, expected);
      const binding = join(root, BLOOD_BINDING_PATH);
      const sibling = join(root, "blood/packages/protocol/contract.blood");
      writeFileSync(sibling, "handwritten");
      writeFileSync(binding, "stale");
      expect(checkRemoteV3Generated(root, expected)).toEqual([
        `stale generated file: ${BLOOD_BINDING_PATH}`,
      ]);
      expect(readFileSync(binding, "utf8")).toBe("stale");
      rmSync(binding);
      expect(checkRemoteV3Generated(root, expected)).toEqual([
        `missing generated file: ${BLOOD_BINDING_PATH}`,
      ]);
      writeRemoteV3Generated(root, expected);
      expect(checkRemoteV3Generated(root, expected)).toEqual([]);
      expect(readFileSync(sibling, "utf8")).toBe("handwritten");
      const graph = join(root, BLOOD_SCHEMA_PATH);
      writeFileSync(graph, "stale");
      expect(checkRemoteV3Generated(root, expected)).toEqual([
        `stale generated file: ${BLOOD_SCHEMA_PATH}`,
      ]);
      rmSync(graph);
      expect(checkRemoteV3Generated(root, expected)).toEqual([
        `missing generated file: ${BLOOD_SCHEMA_PATH}`,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a directory in place of a Blood resource before changing any target", () => {
    const root = mkdtempSync(join(tmpdir(), "remote-v3-blood-directory-"));
    try {
      const expected = {
        "inventory.json": "old\n",
        [BLOOD_BINDING_PATH]: "original",
        [BLOOD_SCHEMA_PATH]: "{}",
      };
      writeRemoteV3Generated(root, expected);
      const location = join(root, BLOOD_SCHEMA_PATH);
      rmSync(location);
      mkdirSync(location);
      const keep = join(location, "handwritten");
      writeFileSync(keep, "keep");
      expect(checkRemoteV3Generated(root, expected)).toEqual([
        `invalid generated file: ${BLOOD_SCHEMA_PATH}`,
      ]);
      expect(() =>
        writeRemoteV3Generated(root, {
          ...expected,
          "inventory.json": "new",
          [BLOOD_BINDING_PATH]: "updated",
        }),
      ).toThrow("Invalid generated Blood target");
      expect(readFileSync(join(generatedDirectory(root), "inventory.json"), "utf8")).toBe("old\n");
      expect(readFileSync(join(root, BLOOD_BINDING_PATH), "utf8")).toBe("original");
      expect(readFileSync(keep, "utf8")).toBe("keep");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("result schemas validate representative fixtures and reject mutations", () => {
    expect(gitStatusResultSchema.parse(sampleGitStatus).ahead).toBe(0);
    expect(
      gitStatusResultSchema.safeParse({ ...sampleGitStatus, remoteInfo: undefined }).success,
    ).toBe(false);
    expect(gitStatusResultSchema.safeParse({ ...sampleGitStatus, ahead: null }).success).toBe(
      false,
    );
    expect(prStateSchema.safeParse("merged").success).toBe(true);
    expect(prStateSchema.safeParse("unknown").success).toBe(false);
  });
});

describe("remote v3 binding-format artifacts", () => {
  it("keeps generated IR/schema/inventory current", { timeout: 45_000 }, () => {
    const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
    expect(REMOTE_BINDING_FORMAT_VERSION).toBe(2);
    expect(REMOTE_GENERATOR_VERSION).toBe(9);
    expect(generatedFilesAndCheck().checkErrors).toEqual([]);
    const inventory = JSON.parse(
      readFileSync(join(repositoryRoot, "protocol/remote/v3/generated/inventory.json"), "utf8"),
    ) as {
      inventory: typeof REMOTE_CONTRACT_INVENTORY;
      sourceHash: string;
      manifestHash: string;
      bindingFormatVersion: number;
      generatorVersion: number;
    };
    expect(inventory.inventory).toEqual(REMOTE_CONTRACT_INVENTORY);
    expect(inventory.bindingFormatVersion).toBe(2);
    expect(inventory.generatorVersion).toBe(9);
    expect(inventory.sourceHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(inventory.manifestHash).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});
