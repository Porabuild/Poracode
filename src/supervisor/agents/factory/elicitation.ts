import {
  CreateElicitationRequest as AcpCreateElicitationRequest,
  type CreateElicitationRequest,
  type ElicitationPropertySchema,
} from "@agentclientprotocol/sdk/unstable";

/**
 * Factory Droid `AskUser` elicitations split a custom answer into a companion
 * `<key>_other` string field next to an `"other"` choice on `<key>`. Poracode
 * renders that pair as one question with an inline custom-answer control:
 * presentation drops the companion field and the `"other"` choice and sets
 * `allowCustom`, and the response transform maps a custom answer back onto
 * `{ [key]: "other", [<key>_other]: customText }`.
 */
const OTHER_OPTION_CONST = "other";
const OTHER_OPTION_TITLE = "Other answer";
const OTHER_TITLE_SUFFIX = ": Other answer";
const OTHER_DESCRIPTION = "Enter your answer here if you select Other answer.";

type SchemaRecord = Record<string, unknown>;

interface FactoryOtherPair {
  key: string;
  otherKey: string;
  kind: "single" | "multi";
  presetIds: Set<string>;
  projectedSchema: ElicitationPropertySchema;
}

type ChoiceSource =
  | {
      form: "combinator";
      combinatorKey: "oneOf" | "anyOf";
      presetIds: Set<string>;
    }
  | {
      form: "enum";
      otherIndex: number;
      presetIds: Set<string>;
    };

function asRecord(value: unknown): SchemaRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as SchemaRecord)
    : undefined;
}

function hasChoices(schema: SchemaRecord): boolean {
  return (
    (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) ||
    (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) ||
    (Array.isArray(schema.enum) && schema.enum.length > 0)
  );
}

function readOtherFromCombinator(
  entries: unknown,
  combinatorKey: "oneOf" | "anyOf",
): ChoiceSource | undefined {
  if (!Array.isArray(entries)) return undefined;
  const presetIds = new Set<string>();
  let foundOther = false;
  for (const entry of entries) {
    const option = asRecord(entry);
    if (!option || typeof option.const !== "string") continue;
    if (option.const === OTHER_OPTION_CONST && option.title === OTHER_OPTION_TITLE) {
      foundOther = true;
      continue;
    }
    presetIds.add(option.const);
  }
  if (!foundOther || presetIds.size < 1) return undefined;
  return { form: "combinator", combinatorKey, presetIds };
}

function readOtherFromEnum(source: SchemaRecord): ChoiceSource | undefined {
  if (!Array.isArray(source.enum)) return undefined;
  const enumNames = Array.isArray(source.enumNames) ? source.enumNames : [];
  const otherIndex = source.enum.findIndex(
    (value, index) => value === OTHER_OPTION_CONST && enumNames[index] === OTHER_OPTION_TITLE,
  );
  if (otherIndex < 0) return undefined;
  const presetIds = new Set<string>();
  source.enum.forEach((value, index) => {
    if (index !== otherIndex && typeof value === "string") presetIds.add(value);
  });
  if (presetIds.size < 1) return undefined;
  return { form: "enum", otherIndex, presetIds };
}

function readOtherChoice(source: SchemaRecord): ChoiceSource | undefined {
  return (
    readOtherFromCombinator(source.oneOf, "oneOf") ??
    readOtherFromCombinator(source.anyOf, "anyOf") ??
    readOtherFromEnum(source)
  );
}

function projectChoiceSource(source: SchemaRecord, choice: ChoiceSource): SchemaRecord {
  if (choice.form === "combinator") {
    const entries = source[choice.combinatorKey] as unknown[];
    return {
      ...source,
      [choice.combinatorKey]: entries.filter((entry) => {
        const option = asRecord(entry);
        return !(
          option &&
          option.const === OTHER_OPTION_CONST &&
          option.title === OTHER_OPTION_TITLE
        );
      }),
    };
  }
  const enumValues = source.enum as unknown[];
  const projected: SchemaRecord = {
    ...source,
    enum: enumValues.filter((_, index) => index !== choice.otherIndex),
  };
  if (Array.isArray(source.enumNames)) {
    projected.enumNames = source.enumNames.filter((_, index) => index !== choice.otherIndex);
  }
  return projected;
}

function isOtherCompanionSchema(
  schema: ElicitationPropertySchema,
  required: Set<string>,
  otherKey: string,
): boolean {
  const record = asRecord(schema);
  if (!record || record.type !== "string") return false;
  if (required.has(otherKey)) return false;
  if (hasChoices(record)) return false;
  if (record.description === OTHER_DESCRIPTION) return true;
  return typeof record.title === "string" && record.title.endsWith(OTHER_TITLE_SUFFIX);
}

function findFactoryOtherPairs(request: CreateElicitationRequest): FactoryOtherPair[] {
  if (!AcpCreateElicitationRequest.isForm(request)) return [];
  const properties = request.requestedSchema.properties ?? {};
  const required = new Set(request.requestedSchema.required ?? []);
  const pairs: FactoryOtherPair[] = [];

  for (const [key, schema] of Object.entries(properties)) {
    const otherKey = `${key}_other`;
    const otherSchema = properties[otherKey];
    if (!otherSchema || !isOtherCompanionSchema(otherSchema, required, otherKey)) continue;
    const record = asRecord(schema);
    if (!record) continue;

    if (record.type === "string") {
      const choice = readOtherChoice(record);
      if (!choice) continue;
      pairs.push({
        key,
        otherKey,
        kind: "single",
        presetIds: choice.presetIds,
        projectedSchema: {
          ...projectChoiceSource(record, choice),
          allowCustom: true,
        } as unknown as ElicitationPropertySchema,
      });
      continue;
    }

    if (record.type === "array") {
      const items = asRecord(record.items);
      if (!items) continue;
      const choice =
        readOtherFromCombinator(items.anyOf, "anyOf") ??
        readOtherFromCombinator(items.oneOf, "oneOf") ??
        readOtherFromEnum(items);
      if (!choice) continue;
      pairs.push({
        key,
        otherKey,
        kind: "multi",
        presetIds: choice.presetIds,
        projectedSchema: {
          ...record,
          items: projectChoiceSource(items, choice),
          allowCustom: true,
        } as unknown as ElicitationPropertySchema,
      });
    }
  }
  return pairs;
}

export function projectFactoryElicitationPresentation(
  request: CreateElicitationRequest,
): CreateElicitationRequest {
  const pairs = findFactoryOtherPairs(request);
  if (pairs.length === 0) return request;
  if (!AcpCreateElicitationRequest.isForm(request)) return request;

  const byKey = new Map(pairs.map((pair) => [pair.key, pair]));
  const omittedKeys = new Set(pairs.map((pair) => pair.otherKey));
  const properties: Record<string, ElicitationPropertySchema> = {};
  for (const [key, schema] of Object.entries(request.requestedSchema.properties ?? {})) {
    if (omittedKeys.has(key)) continue;
    properties[key] = byKey.get(key)?.projectedSchema ?? schema;
  }

  const originalRequired = request.requestedSchema.required;
  return {
    ...request,
    requestedSchema: {
      ...request.requestedSchema,
      properties,
      ...(Array.isArray(originalRequired)
        ? { required: originalRequired.filter((key) => !omittedKeys.has(key)) }
        : originalRequired !== undefined
          ? { required: originalRequired }
          : {}),
    },
  } as CreateElicitationRequest;
}

export function mapFactoryElicitationResponse(
  response: unknown,
  request: CreateElicitationRequest,
): unknown {
  if (!AcpCreateElicitationRequest.isForm(request)) return response;
  if (!response || typeof response !== "object") return response;
  const responseObj = response as { action?: unknown; content?: unknown };
  if (responseObj.action !== "accept") return response;
  const content = asRecord(responseObj.content);
  if (!content) return response;

  const pairs = findFactoryOtherPairs(request);
  if (pairs.length === 0) return response;

  const mappedContent: Record<string, unknown> = { ...content };
  for (const pair of pairs) {
    if (pair.kind === "single") {
      const value = mappedContent[pair.key];
      if (typeof value === "string" && !pair.presetIds.has(value) && value.length > 0) {
        mappedContent[pair.otherKey] = value;
        mappedContent[pair.key] = OTHER_OPTION_CONST;
      }
      continue;
    }
    const value = mappedContent[pair.key];
    if (!Array.isArray(value)) continue;
    const selectedPresets: string[] = [];
    const customEntries: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string") continue;
      if (pair.presetIds.has(entry)) {
        selectedPresets.push(entry);
      } else if (entry.trim().length > 0) {
        customEntries.push(entry);
      }
    }
    if (customEntries.length > 0) {
      mappedContent[pair.key] = [...selectedPresets, OTHER_OPTION_CONST];
      mappedContent[pair.otherKey] = customEntries.join(", ");
    } else {
      mappedContent[pair.key] = selectedPresets;
    }
  }
  return { ...responseObj, content: mappedContent };
}
