import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildRemoteProtocolManifest, buildRemoteV3IrDocument } from "../generate";
import { buildRemoteV3AuthorityInput, sourceHashOf } from "../hashes";
import { compareUnicodeCodePoints } from "../unicodeOrder";
import {
  assertNativeSchemaKeywordCoverage,
  assertNativeSemanticValidatorCoverage,
  objectFields,
  rootAdapters,
  supportedNativeSchemaKeywords,
} from "./emitterCommon";
import {
  buildNativeBindingOutput,
  NATIVE_BINDINGS_MANIFEST_MAX_BYTES,
  NATIVE_BINDINGS_MANIFEST_MAX_LINE_LENGTH,
} from "./generate";
import {
  buildNativeSchemaGraph,
  collectNativeSchemaRoots,
  resolveLocalSchemaReferences,
} from "./schemaGraph";
import * as schemaGraphModule from "./schemaGraph";
import type {
  JsonSchema,
  NativeBindingIr,
  NativeBindingOutput,
  NativeSchemaGraph,
  NativeSchemaRoot,
} from "./types";
import { parseNativeBindingIr, supportedPortableSemanticValidatorIds } from "./validate";
import { zodToJsonSchema } from "../jsonSchema";
import { emitSwiftBindings } from "./emitSwift";

const here = dirname(fileURLToPath(import.meta.url));
const generatedDirectory = join(here, "../../../../../protocol/remote/v3/generated/native");

type AuthorityInput = { readonly ir: Record<string, unknown>; readonly manifest: unknown };
type AuthorityArtifacts = {
  readonly output: NativeBindingOutput;
  readonly graph: NativeSchemaGraph;
  readonly roots: readonly NativeSchemaRoot[];
};
let authorityInput: AuthorityInput | undefined;
let authorityArtifacts: AuthorityArtifacts | undefined;

function input(): AuthorityInput {
  return (authorityInput ??= {
    ir: buildRemoteV3IrDocument(),
    manifest: buildRemoteProtocolManifest(),
  });
}

// Share the generated source between assertions against the same authority.
function outputForAuthority(): NativeBindingOutput {
  return (authorityArtifacts ??= buildAuthorityArtifacts()).output;
}

function authoritativeGraph(): NativeSchemaGraph {
  return (authorityArtifacts ??= buildAuthorityArtifacts()).graph;
}

function authoritativeRoots(): readonly NativeSchemaRoot[] {
  return (authorityArtifacts ??= buildAuthorityArtifacts()).roots;
}

function buildAuthorityArtifacts(): AuthorityArtifacts {
  const { ir, manifest } = input();
  const realBuildGraph = schemaGraphModule.buildNativeSchemaGraph;
  let interceptedCalls = 0;
  let snapshot: NativeSchemaGraph | undefined;
  let rootsSnapshot: readonly NativeSchemaRoot[] | undefined;
  const spy = vi.spyOn(schemaGraphModule, "buildNativeSchemaGraph").mockImplementation((roots) => {
    interceptedCalls += 1;
    if (roots.length === 622) rootsSnapshot = structuredClone([...roots]);
    const graph = realBuildGraph(roots);
    if (roots.length === 622) snapshot = structuredClone(graph);
    return graph;
  });
  try {
    const inputsBeforeBuild = structuredClone({ ir, manifest });
    const output = buildNativeBindingOutput(ir, manifest);
    expect(ir, "native binding generation mutated its input IR").toStrictEqual(
      inputsBeforeBuild.ir,
    );
    expect(manifest, "native binding generation mutated its input manifest").toStrictEqual(
      inputsBeforeBuild.manifest,
    );
    if (interceptedCalls !== 1 || snapshot === undefined || rootsSnapshot === undefined) {
      throw new Error(
        `authoritative build must construct exactly one 622-root schema graph (saw ${interceptedCalls} builds)`,
      );
    }
    return { output, graph: snapshot, roots: rootsSnapshot };
  } finally {
    spy.mockRestore();
  }
}

let parsedIr: NativeBindingIr | undefined;
function parsedAuthority(): NativeBindingIr {
  const { ir, manifest } = input();
  return (parsedIr ??= parseNativeBindingIr(ir, manifest));
}

function resign(ir: Record<string, unknown>, manifest: unknown): void {
  const unsignedIr = { ...ir };
  delete unsignedIr.sourceHash;
  delete unsignedIr.manifestHash;
  ir.sourceHash = sourceHashOf(buildRemoteV3AuthorityInput({ unsignedIr, manifest }));
}

describe("remote v3 native binding generator", () => {
  it(
    "reproduces the committed native source tree and authority metadata",
    { timeout: 120_000 },
    () => {
      // The full-output determinism assertion (files and in-memory manifest)
      // moved to the main generator suite, which captures both native builds
      // from buildRemoteV3GeneratedFiles; this case keeps the first output.
      const first = outputForAuthority();
      const { outputHash } = JSON.parse(
        readFileSync(join(generatedDirectory, "native-bindings.json"), "utf8"),
      ) as Pick<NativeBindingOutput["manifest"], "outputHash">;
      expect(first.manifest).toMatchObject({
        formatVersion: 5,
        protocolVersion: 15,
        bindingFormatVersion: 2,
        generatorVersion: 7,
        outputHash,
        sourceHash: "sha256:6f50d877932513398e6593729906bd53a7df341c22750484060c234612596292",
        manifestHash: "sha256:d497d2d7a7342cb2f7d21370f6abb514ec08f9024ffa152546cbb2b4da7735c2",
        counts: {
          routes: 128,
          procedures: 194,
          voidProcedureResults: 67,
          jsonProcedureResults: 127,
          webSocketClientVariants: 11,
          // 11 shared + the desktop-internal `desktop-event` frame (V5 plan 2.5).
          webSocketServerVariants: 12,
          schemaRoots: 622,
          structuralTypes: 1645,
          semanticValidators: 31,
          // Content-defined shards (emitterCommon.shardDeclarations) average
          // ~200 lines, so a contract change rewrites only nearby files.
          swiftFiles: 181,
          kotlinFiles: 152,
          stateMachines: 5,
        },
      });
    },
  );

  it("escapes the authoritative search archived flag Swift enum identifiers", () => {
    const output = outputForAuthority().files;
    const models = Object.entries(output)
      .filter(([path]) => path.startsWith("swift/Models"))
      .map(([, contents]) => contents)
      .join("\n");
    const declaration = models.match(
      /public enum RouteconversationU2DSearchQueryU2DIncludeArchived_[a-f0-9]+: String, Codable, Sendable \{([^}]+)\}/,
    );
    expect(declaration?.[1]).toBe('\n  case `true` = "true"\n  case `false` = "false"\n');
  });

  it("preserves escaped Swift enum member names, wire values and collision suffixes", () => {
    const graph = buildNativeSchemaGraph([
      {
        id: "synthetic.enum-identifiers",
        preferredName: "EnumIdentifiers",
        schema: { type: "string", enum: ["normal", "true", "false", "Foo", "foo"] },
        transport: "test",
      },
    ]);
    const output = emitSwiftBindings(parsedAuthority(), graph);
    const models = Object.entries(output).filter(([path]) => path.startsWith("Models_"));
    expect(models).toHaveLength(1);
    expect(models[0]?.[1]).toContain(
      '  case `normal` = "normal"\n' +
        '  case `true` = "true"\n' +
        '  case `false` = "false"\n' +
        '  case `foo` = "Foo"\n' +
        '  case `foo_2c26b46b` = "foo"',
    );
  });

  it("ships the background-task reduce and follow-up queue in both native bundles", () => {
    const output = outputForAuthority().files;
    expect(output["swift/BackgroundTaskReduce.swift"]).toContain(
      "public enum RemoteBackgroundTaskReduce",
    );
    expect(output["kotlin/BackgroundTaskReduce.kt"]).toContain("object RemoteBackgroundTaskReduce");
    expect(output["swift/FollowUpQueueMachine.swift"]).toContain(
      "public enum RemoteFollowUpQueueReduce",
    );
    expect(output["kotlin/FollowUpQueueMachine.kt"]).toContain("object RemoteFollowUpQueueReduce");
  });

  it("ships the terminal hardware-key encoder in both native bundles", () => {
    const output = outputForAuthority().files;
    const swift = output["swift/TerminalKeyEncoding.swift"];
    const kotlin = output["kotlin/TerminalKeyEncoding.kt"];
    expect(swift).toContain("public enum TerminalRawKeyEncoder");
    expect(swift).toContain("static func encode(_ event: TerminalHardwareKeyEvent) -> String");
    expect(swift).toContain('TerminalKeyRule(id: "character-c0-fold"');
    expect(kotlin).toContain("fun terminalHardwareKeySequence(");
    expect(kotlin).toContain("enum class TerminalHardwareKey");
    expect(kotlin).toContain('TerminalKeyRule("character-c0-fold"');
    // No raw control bytes ever reach generated source.
    for (const [language, contents] of [
      ["swift", swift],
      ["kotlin", kotlin],
    ] as const) {
      // Control-character scan over UTF-16 units вЂ” a lone high/low surrogate
      // still reports its unit code, which is all this check needs.
      const text = contents as string;
      const stray: string[] = [];
      for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if ((code < 0x20 && code !== 0x0a) || code === 0x7f) stray.push(text[index]!);
      }
      expect(`${language} control bytes: ${stray.length}`).toBe(`${language} control bytes: 0`);
    }
  });

  it("rejects version and hash drift before emitting source", () => {
    const { ir, manifest } = input();
    expect(() => parseNativeBindingIr({ ...ir, protocolVersion: 4 }, manifest)).toThrow(
      /unsupported protocol version/,
    );
    expect(() => parseNativeBindingIr({ ...ir, bindingFormatVersion: 3 }, manifest)).toThrow(
      /unsupported binding format/,
    );
    expect(() => parseNativeBindingIr({ ...ir, generatorVersion: 6 }, manifest)).toThrow(
      /unsupported generator version/,
    );
    expect(() =>
      parseNativeBindingIr({ ...ir, sourceHash: `sha256:${"0".repeat(64)}` }, manifest),
    ).toThrow(/sourceHash mismatch/);
    expect(() =>
      parseNativeBindingIr({ ...ir, manifestHash: `sha256:${"0".repeat(64)}` }, manifest),
    ).toThrow(/manifestHash mismatch/);
  });

  it("fails closed on malformed compatibility metadata and inventory counts", () => {
    const { ir, manifest } = input();
    for (const unknownObjectFields of [undefined, "passthrough", "garbage"]) {
      const invalid = { ...structuredClone(ir), unknownObjectFields };
      resign(invalid, manifest);
      expect(() => parseNativeBindingIr(invalid, manifest)).toThrow(/unknownObjectFields/);
    }
    const omitted = structuredClone(ir);
    const procedure = (omitted.procedures as Array<{ result: Record<string, unknown> }>).find(
      ({ result }) => result.kind === "omitted",
    )!;
    procedure.result.presence = "present";
    resign(omitted, manifest);
    expect(() => parseNativeBindingIr(omitted, manifest)).toThrow(/omitted-result metadata/);

    for (const count of ["voidProcedureResults", "jsonProcedureResults"] as const) {
      const invalid = structuredClone(ir);
      (invalid.inventory as Record<string, number>)[count]! += 1;
      resign(invalid, manifest);
      expect(() => parseNativeBindingIr(invalid, manifest)).toThrow(
        /procedure result count mismatch/i,
      );
    }
  });

  it("rejects every unregistered reachable Zod transform or overwrite", () => {
    expect(() =>
      zodToJsonSchema(z.object({ value: z.string().transform((value) => value) }), "input"),
    ).toThrow(/no registered portable implementation/);
    expect(() =>
      zodToJsonSchema(z.object({ value: z.string().overwrite((value) => value) }), "input"),
    ).toThrow(/no registered portable implementation/);
  });

  it("resolves local refs and structurally deduplicates with collision-stable names", () => {
    const shared = {
      type: "object",
      properties: { value: { type: "integer" } },
      required: ["value"],
    };
    const resolved = resolveLocalSchemaReferences({
      $defs: { shared },
      type: "array",
      items: { $ref: "#/$defs/shared" },
    });
    expect(resolved).toEqual({ type: "array", items: shared });
    expect(() => resolveLocalSchemaReferences({ $ref: "https://example.com/schema" })).toThrow(
      /Only local JSON Schema references/,
    );

    const graph = buildNativeSchemaGraph([
      { id: "a", preferredName: "same", schema: shared, transport: "json" },
      { id: "b", preferredName: "different", schema: shared, transport: "json" },
      { id: "c", preferredName: "same", schema: { ...shared, required: [] }, transport: "json" },
    ]);
    expect(graph.roots.get("a")).toBe(graph.roots.get("b"));
    expect(graph.roots.get("a")?.name).not.toBe(graph.roots.get("c")?.name);

    const collidingFields = objectFields(
      { type: "object", properties: { A: { type: "string" }, a: { type: "integer" } } },
      "swift",
    );
    expect(new Set(collidingFields.map((field) => field.memberName)).size).toBe(2);
    expect(collidingFields.map((field) => field.wireName)).toEqual(["A", "a"]);
  });

  it("emits three-state fields, strict/strip policies, strict unit envelopes, and safe integers", () => {
    const output = outputForAuthority().files;
    const swift = Object.entries(output)
      .filter(([path]) => path.startsWith("swift/"))
      .map(([, contents]) => contents)
      .join("\n");
    const kotlin = Object.entries(output)
      .filter(([path]) => path.startsWith("kotlin/"))
      .map(([, contents]) => contents)
      .join("\n");
    expect(swift).toContain("enum RemoteField<Value");
    expect(swift).toMatch(/RemoteField<[^>]+> = \.missing/);
    expect(swift).toMatch(/wireName: "contextUsage"[^\n]+required: false, nullable: true/);
    expect(swift).toMatch(/wireName: "generation"[^\n]+required: true, nullable: true/);
    expect(swift).toMatch(/generation: RemoteField<String>\n/);
    expect(swift).toContain('semanticValidatorIds: ["mcp.valid-url"]');
    expect(swift).toContain("maximum: 9007199254740991");
    expect(swift).toContain("Unknown field in strict object");
    expect(swift).toContain("Unit envelope must be exactly {}");
    expect(swift).toContain("Int64(data.utf16.count)");
    expect(swift).toContain("9_007_199_254_740_991");
    expect(swift).toContain("value.sign == .minus");
    expect(kotlin).toContain("sealed interface RemoteField<out T>");
    expect(kotlin).toContain("RemoteField.Missing");
    expect(kotlin).toContain("Unit envelope must be exactly {}");
    expect(kotlin).toContain("data.length.toLong()");
    expect(kotlin).toContain("toRawBits() == (-0.0).toRawBits()");
    expect(kotlin).toMatch(
      /@Serializable\(with = WebSocketServerMessage_[^.]+\.Serializer::class\)/,
    );
    expect(kotlin).toContain("jsonDecoder.decodeJsonElement()");
    expect(kotlin).toContain("jsonEncoder.encodeJsonElement(element)");
    expect(kotlin).toContain("Ambiguous union $name matched options");
    expect(kotlin).toContain('matchesProperty(element, "type", listOf(JsonPrimitive("ready")))');
    expect(kotlin).not.toMatch(/@Serializable\nsealed interface/);
    expect(swift).toContain("var matches: [(Int, WebSocketServerMessage_");
    expect(swift).toContain("Ambiguous union WebSocketServerMessage_");
    expect(swift).toContain(
      'matchesProperty(decoder, property: "type", literals: [.string("ready")])',
    );
    expect(swift).toContain("RemoteUnknownFieldPolicy = .reject");
    expect(swift).toContain("RemoteUnknownFieldPolicy = .strip");
    expect(swift).toContain("defaultValue: RemoteJSONValue?");
    expect(swift).toContain("public let value: Value");
    expect(swift).toContain("encodeSnapshot");
    expect(swift).toContain("validationBoundary: RemoteValidationBoundary = .rootCodecOnly");
    expect(swift).toContain('transformIds: ["agent-settings.strip-sensitive"]');
    expect(kotlin).toContain("val value: T, val validatedSnapshot");
    expect(kotlin).toContain("encodeSnapshot");
    expect(kotlin).toContain("validationBoundary = RemoteValidationBoundary.ROOT_CODEC_ONLY");
    expect(kotlin).toContain('transformIds = listOf("agent-settings.strip-sensitive")');
  });

  it("covers every transport descriptor and permits only portable semantic validators", () => {
    const { ir, manifest } = input();
    const parsed = parsedAuthority();
    const output = outputForAuthority().files;
    const swiftMetadata = Object.entries(output)
      .filter(([path]) => path.startsWith("swift/Metadata"))
      .map(([, contents]) => contents)
      .join("\n");
    const routes = [
      ...swiftMetadata.matchAll(
        /^\s*\.init\(id: "([^"]+)", [^\n]*bodyKind: "([^"]+)", responseKind: "([^"]+)"/gm,
      ),
    ].map(([, id, bodyKind, responseKind]) => [id, bodyKind, responseKind]);
    expect(routes).toEqual(
      parsed.routes.map(({ id, request, response }) => [id, request.bodyKind, response.wireKind]),
    );
    const procedures = [...swiftMetadata.matchAll(/^\s*\.init\(name: "([^"]+)"/gm)].map(
      ([, name]) => name,
    );
    expect(procedures).toEqual(parsed.procedures.map(({ name }) => name));
    expect(parsed.semanticValidatorIds).toEqual(supportedPortableSemanticValidatorIds());
    expect(JSON.stringify(ir)).not.toContain("zod.custom-refine");

    const invalid = structuredClone(ir);
    const invalidRoutes = invalid.routes as Array<{ request: { jsonSchema?: JsonSchema } }>;
    (
      invalidRoutes.find((route) => route.request.jsonSchema)!.request.jsonSchema as Record<
        string,
        unknown
      >
    )["x-poracode-semanticValidators"] = ["generic.refinement"];
    invalid.semanticValidatorIds = [
      ...(invalid.semanticValidatorIds as string[]),
      "generic.refinement",
    ].sort();
    resign(invalid, manifest);
    expect(() => parseNativeBindingIr(invalid, manifest)).toThrow(/unsupported semantic validator/);

    expect(() =>
      assertNativeSemanticValidatorCoverage({
        ...parsed,
        semanticValidatorIds: [...parsed.semanticValidatorIds, "future.validator"],
      } as NativeBindingIr),
    ).toThrow(/No executable native semantic validator implementation for future.validator/);
  });

  it(
    "emits a stable executable codec API for every authoritative root",
    { timeout: 120_000 },
    () => {
      const parsed = parsedAuthority();
      const roots = collectNativeSchemaRoots(parsed);
      const authoritativeIds = roots.map(({ id }) => id).sort();
      expect(authoritativeIds).toHaveLength(622);
      expect(
        authoritativeIds.filter((id) =>
          /^procedure\.(getProviderUsage|refreshProviderUsage)\./.test(id),
        ),
      ).toEqual([
        "procedure.getProviderUsage.request",
        "procedure.getProviderUsage.result",
        "procedure.refreshProviderUsage.request",
        "procedure.refreshProviderUsage.result",
      ]);
      const graph = authoritativeGraph();
      expect(authoritativeRoots()).toEqual(roots);
      const output = outputForAuthority().files;
      const byRootId = (left: { id: string }, right: { id: string }) =>
        compareUnicodeCodePoints(left.id, right.id);
      for (const language of ["swift", "kotlin"] as const) {
        const adapters = rootAdapters(graph, language);
        expect(adapters).toHaveLength(622);
        const source = Object.entries(output)
          .filter(([path]) => path.startsWith(`${language}/RootCodecs`))
          .map(([, contents]) => contents)
          .join("\n");
        const declarations =
          language === "swift"
            ? /^\s*static let (\w+): RemoteRootCodec[^\n]* = \.init\(id: "([^"]+)"/gm
            : /^val RemoteRootCodecs\.(\w+): RemoteRootCodec[^\n]*\n\s*get\(\) = RemoteRootCodec\("([^"]+)"/gm;
        const emitted = Array.from(source.matchAll(declarations), ([, memberName, id]) => ({
          memberName: memberName!,
          id: id!,
        }));
        const emittedIds = emitted.map(({ id }) => id).sort();
        expect(emittedIds).toEqual(authoritativeIds);
        const memberNames = emitted.map(({ memberName }) => memberName);
        expect(new Set(memberNames).size).toBe(memberNames.length);
        expect([...emitted].sort(byRootId)).toEqual(
          adapters.map(({ memberName, id }) => ({ memberName, id })).sort(byRootId),
        );
      }
    },
  );

  it("fails closed on schema keywords without an executable native implementation", () => {
    expect(supportedNativeSchemaKeywords()).toEqual([
      "additionalProperties",
      "anyOf",
      "const",
      "default",
      "description",
      "enum",
      "exclusiveMaximum",
      "exclusiveMinimum",
      "format",
      "items",
      "maxItems",
      "maxLength",
      "maximum",
      "minItems",
      "minLength",
      "minimum",
      "oneOf",
      "pattern",
      "properties",
      "propertyNames",
      "required",
      "title",
      "type",
      "x-poracode-semanticValidators",
      "x-poracode-transforms",
      "x-poracode-unknownFields",
    ]);
    const graph = buildNativeSchemaGraph([
      {
        id: "unsupported",
        preferredName: "Unsupported",
        schema: { type: "string", multipleOf: 2 },
        transport: "test",
      },
    ]);
    expect(() => assertNativeSchemaKeywordCoverage(graph)).toThrow(
      /No executable native JSON Schema implementation for multipleOf/,
    );
  });

  it("keeps every generated language shard within 450 lines and inventories exact bytes", () => {
    const diskManifest = JSON.parse(
      readFileSync(join(generatedDirectory, "native-bindings.json"), "utf8"),
    ) as {
      languages: Record<string, { files: Array<{ path: string; lines: number; bytes: number }> }>;
    };
    for (const language of Object.values(diskManifest.languages)) {
      for (const file of language.files) {
        const contents = readFileSync(join(generatedDirectory, file.path), "utf8");
        expect(contents.split("\n").length - 1).toBe(file.lines);
        expect(Buffer.byteLength(contents)).toBe(file.bytes);
        expect(file.lines).toBeLessThanOrEqual(450);
      }
    }
    const manifestContents = readFileSync(join(generatedDirectory, "native-bindings.json"), "utf8");
    expect(Buffer.byteLength(manifestContents)).toBeLessThanOrEqual(
      NATIVE_BINDINGS_MANIFEST_MAX_BYTES,
    );
    expect(
      Math.max(...manifestContents.split("\n").map((line) => line.length)),
    ).toBeLessThanOrEqual(NATIVE_BINDINGS_MANIFEST_MAX_LINE_LENGTH);
  });

  it(
    "rejects a synthetic generated source line that exceeds the bounded size policy",
    { timeout: 45_000 },
    () => {
      const { ir, manifest } = input();
      const invalid = {
        ...ir,
        inventory: {
          routes: 1,
          procedures: 0,
          voidProcedureResults: 0,
          jsonProcedureResults: 0,
          webSocketClientMessages: 0,
          webSocketServerMessages: 0,
        },
        routes: [
          {
            id: "oversized",
            method: "POST",
            path: "/oversized",
            auth: "bearer",
            scopes: [],
            request: {
              bodyKind: "json",
              jsonSchema: {
                type: "object",
                properties: { huge: { type: "string", default: "x".repeat(40_000) } },
              },
            },
            response: { wireKind: "empty", status: 204 },
          },
        ],
        procedures: [],
        semanticValidatorIds: [],
        webSocket: {
          clientMessages: [],
          serverMessages: [],
          clientSchema: { type: "object" },
          serverSchema: { type: "object" },
          queryCodecs: [],
        },
      };
      resign(invalid, manifest);
      expect(() => buildNativeBindingOutput(invalid, manifest)).toThrow(/character line/);
    },
  );
});
