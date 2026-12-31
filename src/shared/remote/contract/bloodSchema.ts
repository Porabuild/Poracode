import { SENSITIVE_AGENT_SETTING_KEYS } from "../../agentSecrets";
import { SCHEDULE_TIME_ZONES } from "../../scheduleTimeZones";
import { sortKeys } from "./canonical";
import {
  assertNativeSchemaKeywordCoverage,
  assertNativeSemanticValidatorCoverage,
  schemaUnionKind,
  schemaUnionOptions,
  semanticIds,
  transformIds,
  unionDiscriminator,
  unknownFieldPolicy,
} from "./native/emitterCommon";
import {
  buildNativeSchemaGraph,
  collectNativeSchemaRoots,
  structuralSchemaHash,
} from "./native/schemaGraph";
import type { JsonSchema } from "./native/types";
import { parseNativeBindingIr } from "./native/validate";
import { compareUnicodeCodePoints } from "./unicodeOrder";

export const BLOOD_SCHEMA_PATH = "blood/contracts/v3.schema";

// The protocol graph is data, including the registry's per-adapter setting
// policy. Both builds carry this same file. No adapter IDs are emitted as
// client source, and no schema from an untrusted peer is executed.
export function buildBloodSchema(raw: unknown, manifest: unknown): string {
  const ir = parseNativeBindingIr(raw, manifest);
  assertNativeSemanticValidatorCoverage(ir);
  const graph = buildNativeSchemaGraph(collectNativeSchemaRoots(ir));
  assertNativeSchemaKeywordCoverage(graph);
  // One-based indices leave zero for absent links. Stable structural hashes
  // intern all repeated fields and nested containers across the entire IR.
  const numbers = new Map(graph.validationNodes.map((node, i) => [node.hash, i + 1]));
  const numberOf = (hash: string) => {
    const index = numbers.get(hash);
    if (!index) throw new Error("Missing Blood schema reference");
    return index;
  };
  const id = (schema: JsonSchema) => numberOf(structuralSchemaHash(schema));
  const encode = (value: unknown) => JSON.stringify(sortKeys(value));
  const rules = graph.validationNodes.map(({ schema }) => {
    const properties = schema.properties as Record<string, JsonSchema> | undefined;
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const fields = Object.keys(properties ?? {})
      .sort(compareUnicodeCodePoints)
      .map((name) => ({
        name,
        rule: id(properties![name]!),
        required: required.has(name),
      }));
    const union = schemaUnionKind(schema);
    const options = schemaUnionOptions(schema);
    const discriminator = union ? unionDiscriminator(options) : undefined;
    const literals = Array.isArray(schema.enum)
      ? schema.enum
      : Object.hasOwn(schema, "const")
        ? [schema.const]
        : [];
    const transforms = transformIds(schema);
    const semantic = semanticIds(schema);
    const record = {
      kind: schema.type ?? "any",
      ...(fields.length ? { fields } : {}),
      ...(literals.length ? { literals: literals.map(encode) } : {}),
      ...(union ? { variants: options.map(id), exclusive: union === "oneOf" } : {}),
      ...(discriminator
        ? {
            tag: discriminator.property,
            tags: discriminator.optionValues.map((values) => values.map(encode)),
          }
        : {}),
      ...(schema.items ? { item: id(schema.items as JsonSchema) } : {}),
      ...(schema.propertyNames ? { keys: id(schema.propertyNames as JsonSchema) } : {}),
      ...(typeof schema.additionalProperties === "object" && schema.additionalProperties
        ? { extra: id(schema.additionalProperties as JsonSchema) }
        : {}),
      ...(schema.type === "object"
        ? { unknown: schema.additionalProperties === false ? "reject" : unknownFieldPolicy(schema) }
        : {}),
      ...(Object.hasOwn(schema, "default") ? { fallback: encode(schema.default) } : {}),
      ...(transforms.length ? { transforms } : {}),
      ...(semantic.length ? { semantic } : {}),
      ...Object.fromEntries(
        [
          "minLength",
          "maxLength",
          "minimum",
          "maximum",
          "exclusiveMinimum",
          "exclusiveMaximum",
          "minItems",
          "maxItems",
          "format",
          "pattern",
        ]
          .filter((k) => schema[k] !== undefined)
          .map((k) => [k, schema[k]]),
      ),
    };
    return encode(record);
  });
  const roots = [...graph.roots].map(([name, node]) => ({ name, rule: numberOf(node.hash) }));
  const sensitive = Object.keys(SENSITIVE_AGENT_SETTING_KEYS)
    .sort(compareUnicodeCodePoints)
    .map((name) => ({
      name,
      fields: [...SENSITIVE_AGENT_SETTING_KEYS[name]!].sort(compareUnicodeCodePoints),
    }));
  return [
    '{"format":1,',
    '"source":' + encode(ir.sourceHash) + ",",
    '"manifest":' + encode(ir.manifestHash) + ",",
    '"sensitive":' + encode(sensitive) + ",",
    '"zones":' + encode(Object.keys(SCHEDULE_TIME_ZONES).sort(compareUnicodeCodePoints)) + ",",
    '"roots":[' + roots.map(encode).join(",\n") + "],",
    '"rules":[' + rules.join(",\n") + "]}",
    "",
  ].join("\n");
}
