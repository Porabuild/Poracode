import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PORACODE_REMOTE_PROTOCOL_VERSION } from "../../protocol";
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
    if (roots.length === 678) rootsSnapshot = structuredClone([...roots]);
    const graph = realBuildGraph(roots);
    if (roots.length === 678) snapshot = structuredClone(graph);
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
        `authoritative build must construct exactly one 678-root schema graph (saw ${interceptedCalls} builds)`,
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
        protocolVersion: PORACODE_REMOTE_PROTOCOL_VERSION,
        bindingFormatVersion: 2,
        generatorVersion: 9,
        outputHash,
        // Optional readonly workspace-grant fields change generated bindings
        // without advertising mutation support or changing wire versions.
        // Selection-binding integration: protocol 13 adds the strict
        // selection/binding schemas to the wire and moves the authoritative
        // hashes with them. The canonical schedule/PR-watch selection config
        // and the seven persisted AI-utility selections move the IR source
        // hash again. The seven additive media routes then regenerate
        // both authority hashes and all native mirrors from the combined source.
        // Master adds optional profile/theme/import fields; v2 adds the capability-gated
        // flat reorder command. Host-scoped usage adds two procedures and four roots.
        // Regenerate native authority from all combined schemas.
        // Optional context-reload facts also add one generated Swift chunk.
        // Optional core PR state preserves the previous details-only result shape.
        // Background task timing, progress and Stop add two structural types.
        // Optional question-answer metadata adds three structural types and two Swift chunks.
        // The additive prompt-rail history route adds one route, its response root and
        // their native mirrors; native adoption stays planned in native-parity.json.
        // Source-host reviews add one route, twenty-four procedures, and their native mirrors;
        // device workspaces add fourteen routes; saved-message search and fork instructions add roots;
        // review labels, reviewers, reactions, drafts and commit diffs add nine procedures;
        // the optional review-thread diff side adds one field; optional async reply source IDs
        // preserve wire versions; the optional `deferBodies` history query parameter adds one
        // structural type (its literal).
        // Optional response-only quota ring IDs add two structural types.
        // Optional sessionId on the token-exchange result moves the source hash only.
        // Optional crew favorites/usage and model recency move only the source hash.
        // The optional `ready.epoch` and the eventEpoch/lastSeenEpoch handshake
        // parameters move both hashes without changing counts or wire versions.
        // The optional shell snapshotEpoch moves the source hash only.
        // The optional open-string runtime error `reason` moves the source hash only.
        // The optional cut-off marker adds one structural union; older peers omit it.
        // Host-owned Hex voice transcription adds one typed procedure and schema roots.
        // The optional mediaFileRequest `disposition` attachment literal moves the source hash.
        // Background PR polling adds one read procedure and its typed status result.
        // Additive background-task category/command display metadata adds one
        // structural enum and moves the source hash without changing wire versions.
        // Host agent management adds four desktop procedures and their request/result roots;
        // registry listing is an operate-scoped long mutation because it can install/update agents.
        // The additive remote-forge-activity broadcast event moves both authority
        // hashes and grows only the replayable-event count.
        // Link metadata adds one read procedure, two roots and structural types.
        // Thread transfer adds two operate-scoped routes (command and raw upload)
        // with their request, query and result roots and structural types.
        // Optional agent-statuses `detecting` moves only the source hash.
        // Worktree creation adds an optional checkout-pool diagnostic and a longer client deadline.
        // Remote agent management exposes ACP install/remove/auth/logout/account resolution.
        // Optional period activity snapshots (`recent`) on ProfileCoreStats and ProfileTokenStats
        // add five structural types and move only the source hash while keeping older hosts valid.
        // Hex completion waiting adds two structural types and one Swift shard.
        // The additive device-create-duo route and optional foldable fields
        // regenerate both authority hashes and the native mirrors.
        // The additive device-adopt-session route (renderer adoption of an
        // agent-opened lease) does the same.
        // Memory sync and catalog management are additive operator routes.
        // Optional environment settings and MCP OAuth completion add six structural types.
        // Guarded Notes saves add revision metadata and typed save outcomes.
        // Batched worktree source-branch reads add one read procedure and its request/result roots.
        // Additive optional cost-history fields (`cacheSavingsUsd`, `categoryCostUsd`,
        // `dayProviders`, `dayModels`) add three structural types while keeping older peers valid.
        // Remote agent settings allowlists 10 additive desktop procedures (config defaults,
        // native MCP/hook setup, agent plugins, credentials, model providers) with 4 semantic validators.
        // Remote agent profile management adds agent-profiles-read and agent-profiles-command.
        // Agent-plugin packages gained additive optional latestVersion/updating fields.
        // Protocol 15 adds the model_switch item type and the optional
        // previousTurnModel/model start+payload fields; both authority hashes
        // move and the native mirrors re-chunk.
        // Bulk thread removal adds the remove-threads command schema and
        // bulkThreadRemoval capability, moving the source hash and adding three
        // structural types while re-chunking Swift into one fewer shard.
        // Optional UsageWindow.breakdown adds one structural type and moves the source hash.
        // Additive optional subagent viewerId/leaseMs fields keep older peers
        // valid but move the source hash.
        // Read-only news line preferences add optional settings fields.
        // Optional column history adds two types to the internal PTY snapshot.
        // Optional terminal-width metadata (ready columnChanges, cursorSync
        // terminalColumns, baseline-chunk terminalColumns) keeps wire
        // versions and moves the source hash while re-chunking both shards.
        // Terminal generation boundary metadata on cursor-sync types adds one
        // structural type and moves both authority hashes without re-chunking.
        // Additive host settings (autoMarkDoneOnPrMerge, staleThreadUnloadMinutes,
        // hostResourceAdmission, Windows shell config) and getAvailableWindowsShells
        // add one read procedure, two roots, five structural types, and one Kotlin shard.
        // The conditional project MCP command adds three structural types.
        // The optional git `remoteFetchProblem` on statuses and thread git summaries
        // adds one structural type, moves the source hash and re-chunks both shards.
        // Optional `automatic` on message items and `automaticPrompt` on thread start/input
        // move the source hash and re-chunk Swift and Kotlin (two and one fewer shards).
        // The optional `threadTransfer.carriesCrew` capability flag adds one structural type and moves the source hash.
        // Protocol 16 raises the crew maxima (roles 6->64, role parallel 4->32, saved crews
        // 24->500), which the generated validators compile in; both hashes move and the
        // native mirrors re-chunk (Swift gains two shards, Kotlin loses one).
        // Protocol 17 raises role parallel 32->64, moving the source hash and Kotlin
        // shards 152->154 while the manifest hash and Swift shard count (182) stay unchanged.
        // Chunked attachment uploads, foreign-read eligibility, optional repliesFromCursor,
        // and Protocol 17 terminal generation boundaries combine in the merged contract.
        // Optional `maxParallelChunks` on `chunkedAttachmentUpload` moves only the source hash.
        // Optional `iconDataUrl` on `Project` (host-cached project icon) moves only the source hash.
        // Optional PR queue metadata changes the source hash without adding roots or shards.
        // The optional `autoApproval` capability (one structural type) and the optional
        // `showAllPermissionModes` setting move the source hash.
        // Additive `capabilities.terminalInput` and WS `terminal-input` client frame add one
        // WS client variant, one root, two structural types, and one Kotlin shard.
        // Optional usage balances and local activity add four structural types and one Kotlin shard.
        // Optional file sizes change three read results and add one Swift shard.
        // Optional compact inventory and file revision batches add one structural type.
        // Optional schedule `automation.action`/`endsAt` and the `automationOptions` capability
        // add one structural type and move the source hash.
        // Schedule change signals move both hashes and grow only the replayable-event count.
        // Optional `detachOtherWorktree` on a branch switch moves only the source hash.
        // The optional runtime status adds four structural types without adding operations.
        // Additive optional Blood Frontend runtime status fields add two structural enums
        // and one Swift/Kotlin shard each without changing wire versions.
        sourceHash: "sha256:609d99c24b8abd7820cfd06c1771a4cc3bfb0dd5ae3c27a0f7af681115182fe9",
        manifestHash: "sha256:2b332def5b5762e8efa85694c92fece352c1bf44bd70dff6ff3f044aa198fdd1",
        counts: {
          routes: 136,
          procedures: 212,
          voidProcedureResults: 69,
          jsonProcedureResults: 143,
          webSocketClientVariants: 13,
          // 11 shared + the desktop-internal `desktop-event` frame (V5 plan 2.5).
          webSocketServerVariants: 14,
          schemaRoots: 678,
          structuralTypes: 1747,
          semanticValidators: 31,
          // Content-defined shards (emitterCommon.shardDeclarations) average
          // ~200 lines, so a contract change rewrites only nearby files.
          swiftFiles: 191,
          kotlinFiles: 158,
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
    expect(() => parseNativeBindingIr({ ...ir, generatorVersion: 7 }, manifest)).toThrow(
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
      expect(authoritativeIds).toHaveLength(678);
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
        expect(adapters).toHaveLength(678);
        expect(
          adapters
            .map((adapter) => adapter.id)
            .filter((id) => /^procedure\.(getProviderUsage|refreshProviderUsage)\./.test(id)),
        ).toEqual([
          "procedure.getProviderUsage.request",
          "procedure.getProviderUsage.result",
          "procedure.refreshProviderUsage.request",
          "procedure.refreshProviderUsage.result",
        ]);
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
