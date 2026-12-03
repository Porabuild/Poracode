import { describe, expect, it } from "vitest";
import { ipcProcedureMap } from "../ipc/procedureMap";
import {
  invokeThreadSessionActionPayloadSchema,
  invokeThreadSessionActionResultSchema,
} from "./sessionActions";
import { assertBoundedJson } from "../jsonBounds";

function nestedJsonValue(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let index = 0; index < depth; index += 1) {
    value = { next: value };
  }
  return value;
}

function thrownError(fn: () => void): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to throw");
}

describe("session action wire boundary", () => {
  it("declares typed action ids without a raw RPC method field", () => {
    const incoming = {
      threadId: "thread-1",
      actionId: "fixture.inspect",
      payload: { value: 1 },
      method: "_unknown/rpc",
    };
    const payload = ipcProcedureMap.invokeThreadSessionAction.parseArgs(incoming);
    expect(payload).toEqual({
      threadId: "thread-1",
      actionId: "fixture.inspect",
      payload: { value: 1 },
    });
    expect(
      ipcProcedureMap.listThreadSessionActions.resultSchema?.parse({
        actions: [{ id: "fixture.inspect" }],
      }),
    ).toEqual({ actions: [{ id: "fixture.inspect" }] });
  });

  it("refuses oversized requests and lossy JSON results", () => {
    expect(
      invokeThreadSessionActionPayloadSchema.safeParse({
        threadId: "thread-1",
        actionId: "fixture.inspect",
        payload: { huge: "x".repeat(65536) },
      }).success,
    ).toBe(false);
    for (const value of [
      { value: undefined },
      { value: NaN },
      { value: BigInt(1) },
      { value: new Date() },
      { value: Array(1) },
    ]) {
      expect(invokeThreadSessionActionResultSchema.safeParse(value).success).toBe(false);
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(invokeThreadSessionActionResultSchema.safeParse(cyclic).success).toBe(false);
  });

  it("bounds UTF-8 bytes and permits repeated references without cycles", () => {
    expect(() => assertBoundedJson("é", 3)).toThrow("byte bound");
    const common = { name: "fixture" };
    expect(() => assertBoundedJson({ a: common, b: common }, 100)).not.toThrow();
  });

  it("accepts JSON values nested to the depth bound", () => {
    expect(() => assertBoundedJson(nestedJsonValue(64), 4_096)).not.toThrow();
  });

  it("rejects JSON values nested one level past the bound", () => {
    const error = thrownError(() => assertBoundedJson(nestedJsonValue(65), 4_096));
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toBe("JSON data exceeds the nesting bound.");
  });

  it("rejects objects with symbol keys", () => {
    const error = thrownError(() => assertBoundedJson({ [Symbol("fixture")]: "value" }, 4_096));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe("Data must contain only JSON keys.");
  });
});
