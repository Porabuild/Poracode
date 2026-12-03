import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  jsonCallEnvelopeSchema,
  omittedCallEnvelopeSchema,
  omittedResultSchema,
  parseRemoteProcedureSuccessEnvelope,
  remoteProcedureCallEnvelopeSchema,
} from "./resultCodec";
import { gitStatusResultSchema, prStateSchema } from "../contracts";

describe("omittedResultSchema", () => {
  it("undefined", () => {
    expect(omittedResultSchema.safeParse(undefined).success).toBe(true);
  });

  it("null", () => {
    expect(omittedResultSchema.safeParse(null).success).toBe(false);
  });

  it("an object value", () => {
    expect(omittedResultSchema.safeParse({}).success).toBe(false);
  });
});

describe("void result serialization", () => {
  it("an undefined result", () => {
    expect(JSON.parse(JSON.stringify({ result: undefined }))).toEqual({});
  });

  it("a null result", () => {
    expect(JSON.stringify({ result: null })).toBe('{"result":null}');
  });
});

describe("remoteProcedureCallEnvelopeSchema", () => {
  it("an empty void envelope", () => {
    expect(remoteProcedureCallEnvelopeSchema(omittedResultSchema).safeParse({}).success).toBe(true);
  });

  it("an explicit undefined void result", () => {
    expect(
      remoteProcedureCallEnvelopeSchema(omittedResultSchema).safeParse({ result: undefined })
        .success,
    ).toBe(false);
  });

  it("an explicit null void result", () => {
    expect(
      remoteProcedureCallEnvelopeSchema(omittedResultSchema).safeParse({ result: null }).success,
    ).toBe(false);
  });

  it("an extra field in a void envelope", () => {
    expect(
      remoteProcedureCallEnvelopeSchema(omittedResultSchema).safeParse({ future: true }).success,
    ).toBe(false);
  });

  it("a JSON envelope without a result", () => {
    expect(remoteProcedureCallEnvelopeSchema(gitStatusResultSchema).safeParse({}).success).toBe(
      false,
    );
  });

  it("a null result for non-nullable Git status", () => {
    expect(
      remoteProcedureCallEnvelopeSchema(gitStatusResultSchema).safeParse({ result: null }).success,
    ).toBe(false);
  });
});

describe("jsonCallEnvelopeSchema", () => {
  it("a Git status result", () => {
    const result = {
      isRepo: true,
      branch: "main",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    expect(jsonCallEnvelopeSchema(gitStatusResultSchema).parse({ result })).toEqual({ result });
  });
});

describe("omittedCallEnvelopeSchema", () => {
  it("an explicit null result", () => {
    expect(omittedCallEnvelopeSchema.safeParse({ result: null }).success).toBe(false);
  });

  it("an omitted result", () => {
    expect(omittedCallEnvelopeSchema.safeParse({}).success).toBe(true);
  });
});

describe("prStateSchema", () => {
  it("lowercase open", () => {
    expect(prStateSchema.safeParse("open").success).toBe(true);
  });

  it("uppercase OPEN", () => {
    expect(prStateSchema.safeParse("OPEN").success).toBe(false);
  });
});

describe("gitStatusResultSchema", () => {
  it("a fractional ahead count", () => {
    expect(
      gitStatusResultSchema.safeParse({
        isRepo: true,
        branch: "main",
        tracking: "",
        hasRemote: false,
        remoteInfo: null,
        ahead: 1.5,
        behind: 0,
        staged: [],
        unstaged: [],
        totalInsertions: 0,
        totalDeletions: 0,
      }).success,
    ).toBe(false);
  });
});

describe("parseRemoteProcedureSuccessEnvelope", () => {
  it("a JSON string result", () => {
    expect(parseRemoteProcedureSuccessEnvelope(z.string(), { result: "ready" })).toEqual("ready");
  });
});

describe("omitted result codec", () => {
  it("parses the empty void call envelope to {}", () => {
    expect(omittedCallEnvelopeSchema.parse({})).toEqual({});
  });

  it("returns undefined for a void procedure success envelope", () => {
    expect(parseRemoteProcedureSuccessEnvelope(omittedResultSchema, {})).toBeUndefined();
  });

  it("rejects result:null on a void procedure success envelope", () => {
    expect(() =>
      parseRemoteProcedureSuccessEnvelope(omittedResultSchema, { result: null }),
    ).toThrowError(/result/);
  });
});
