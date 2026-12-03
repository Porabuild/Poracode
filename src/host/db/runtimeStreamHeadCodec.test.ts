import { describe, expect, it } from "vitest";
import {
  appendRuntimeStreamHeadCounters,
  assertRuntimeStreamHeadBlock,
  assertRuntimeStreamHeadMetadata,
  decodeRuntimeStreamKey,
  encodeRuntimeStreamKey,
  isRuntimeStreamHeadKeyEligible,
  isRuntimeStreamHeadSeed,
  runtimeStreamHeadCounters,
  type RuntimeStreamHeadMetadata,
} from "./runtimeStreamHeadCodec";
import { HEAD_CHARS } from "./runtimeStreamCap";
import { RUNTIME_STREAM_HEAD_BLOCK_CHARS } from "./runtimeStreamHeadSchema";

function escapedOracle(text: string) {
  const wire = JSON.stringify(text);
  return {
    head_chars: text.length,
    head_wire_bytes: Buffer.byteLength(wire, "utf8") - 2,
    head_json_units: wire.length - 2,
    head_has_content: text.trim() ? 1 : 0,
    head_last_unit: text.length ? text.charCodeAt(text.length - 1) : -1,
  };
}

describe("runtime stream head codec", () => {
  it.each(["", "normal", 'quote"\\\n', "Ω😀", "\ud800", "\udc00", "\ud800�", "0", "__proto__"])(
    "round-trips exact UTF16 stream key %j",
    (key) => {
      expect(decodeRuntimeStreamKey(encodeRuntimeStreamKey(key))).toBe(key);
      expect(Buffer.from(encodeRuntimeStreamKey(key), "utf8").toString("utf8")).toBe(
        encodeRuntimeStreamKey(key),
      );
    },
  );

  it.each(["broken", "null", "0", "{}", "[]", '"\\u0061"'])(
    "refuses invalid/noncanonical key %j",
    (key) => {
      expect(() => decodeRuntimeStreamKey(key)).toThrow(/runtime stream head key|JSON/);
    },
  );

  it("keeps corrupt/prototype-sensitive seeds and keys on the legacy path", () => {
    for (const value of [
      undefined,
      null,
      [],
      3,
      "text",
      { text: 2 },
      { text: "x".repeat(HEAD_CHARS + 2) },
      JSON.parse('{"__proto__":"x"}'),
    ]) {
      expect(isRuntimeStreamHeadSeed(value)).toBe(false);
    }
    expect(
      isRuntimeStreamHeadSeed({ "\ud800": "\udc00", empty: "", exact: "x".repeat(HEAD_CHARS + 1) }),
    ).toBe(true);
    for (const key of ["constructor", "__proto__", "toString"])
      expect(isRuntimeStreamHeadKeyEligible(key)).toBe(false);
  });

  it.each([
    "",
    "ascii",
    '"\\\b\f\n\r\t\u0000\u0001',
    "Ω漢字😀",
    "\ud800",
    "\udc00",
    "\ud800\ud800\udc00\udc00",
    " \t\n\u00a0\u1680\u2000\u2028\u2029\u202f\u205f\u3000\ufeff ",
    "start\ud83d\ude00end\ud800\u0001",
  ])("matches escaped/content oracle at every delta boundary for %j", (text) => {
    expect(runtimeStreamHeadCounters(text)).toEqual(escapedOracle(text));
    for (let boundary = 0; boundary <= text.length; boundary++) {
      const prefix = runtimeStreamHeadCounters(text.slice(0, boundary));
      expect(appendRuntimeStreamHeadCounters(prefix, text.slice(boundary))).toEqual(
        escapedOracle(text),
      );
    }
    let incremental = runtimeStreamHeadCounters("");
    for (let unit = 0; unit < text.length; unit++) {
      incremental = appendRuntimeStreamHeadCounters(incremental, text.slice(unit, unit + 1));
      expect(incremental).toEqual(escapedOracle(text.slice(0, unit + 1)));
    }
  });
});

describe("assertRuntimeStreamHeadMetadata", () => {
  const seed = "seed: ";
  const openText = `${seed}${"x".repeat(94)}`;
  const openHead: RuntimeStreamHeadMetadata = {
    head_id: 7,
    thread_id: "thread-1",
    item_id: "item-1",
    stream_key: encodeRuntimeStreamKey("stdout"),
    stream_order: 0,
    seed_chars: seed.length,
    ...runtimeStreamHeadCounters(openText),
    next_seq: 1,
    open_seq: 0,
    open_chars: openText.length - seed.length,
  };
  const boundaryText = `${seed}${"y".repeat(RUNTIME_STREAM_HEAD_BLOCK_CHARS)}`;
  const boundaryHead: RuntimeStreamHeadMetadata = {
    head_id: 8,
    thread_id: "thread-1",
    item_id: "item-1",
    stream_key: encodeRuntimeStreamKey("stdout"),
    stream_order: 0,
    seed_chars: seed.length,
    ...runtimeStreamHeadCounters(boundaryText),
    next_seq: 1,
    open_seq: null,
    open_chars: 0,
  };
  const emptyHead: RuntimeStreamHeadMetadata = {
    head_id: 3,
    thread_id: "thread-1",
    item_id: "item-1",
    stream_key: encodeRuntimeStreamKey("stdout"),
    stream_order: 0,
    seed_chars: 0,
    ...runtimeStreamHeadCounters(""),
    next_seq: 0,
    open_seq: null,
    open_chars: 0,
  };
  const emptyHeadViolations: ReadonlyArray<Partial<RuntimeStreamHeadMetadata>> = [
    { head_has_content: 1 },
    { head_last_unit: 120 },
  ];
  const cappedSeed = "c".repeat(HEAD_CHARS - 94);
  const cappedHead: RuntimeStreamHeadMetadata = {
    head_id: 9,
    thread_id: "thread-1",
    item_id: "item-1",
    stream_key: encodeRuntimeStreamKey("stdout"),
    stream_order: 0,
    seed_chars: cappedSeed.length,
    ...runtimeStreamHeadCounters(`${cappedSeed}${"x".repeat(94)}`),
    next_seq: 1,
    open_seq: null,
    open_chars: 0,
  };

  it("accepts valid empty metadata", () => {
    expect(assertRuntimeStreamHeadMetadata(emptyHead)).toBeUndefined();
  });

  it("accepts a valid open partial block", () => {
    expect(assertRuntimeStreamHeadMetadata(openHead)).toBeUndefined();
  });

  it("accepts a head closed on a block boundary", () => {
    expect(assertRuntimeStreamHeadMetadata(boundaryHead)).toBeUndefined();
  });

  it("accepts a capped head with no open block", () => {
    expect(assertRuntimeStreamHeadMetadata(cappedHead)).toBeUndefined();
  });

  it("rejects a next_seq that doesn't match the block count", () => {
    expect(() =>
      assertRuntimeStreamHeadMetadata({ ...openHead, next_seq: 2, open_seq: 1 }),
    ).toThrow(new Error("Invalid runtime stream head metadata."));
  });

  it("rejects an open_seq past the last block", () => {
    expect(() => assertRuntimeStreamHeadMetadata({ ...openHead, open_seq: 1 })).toThrow(
      new Error("Invalid runtime stream head metadata."),
    );
  });

  it("rejects an open block with zero chars", () => {
    expect(() => assertRuntimeStreamHeadMetadata({ ...openHead, open_chars: 0 })).toThrow(
      new Error("Invalid runtime stream head metadata."),
    );
  });

  it("rejects open_chars that don't match the partial block", () => {
    expect(() => assertRuntimeStreamHeadMetadata({ ...openHead, open_chars: 10 })).toThrow(
      new Error("Invalid runtime stream head metadata."),
    );
  });

  it("rejects a closed head that still has a partial block", () => {
    expect(() =>
      assertRuntimeStreamHeadMetadata({ ...openHead, open_seq: null, open_chars: 0 }),
    ).toThrow(new Error("Invalid runtime stream head metadata."));
  });

  it("rejects a head closed on a block boundary that still has an open block", () => {
    expect(() =>
      assertRuntimeStreamHeadMetadata({ ...boundaryHead, open_seq: 0, open_chars: 5 }),
    ).toThrow(new Error("Invalid runtime stream head metadata."));
  });

  it.each(emptyHeadViolations)("rejects an empty head carrying %j", (patch) => {
    expect(() => assertRuntimeStreamHeadMetadata({ ...emptyHead, ...patch })).toThrow(
      new Error("Invalid runtime stream head metadata."),
    );
  });

  it("rejects a noncanonical stream key", () => {
    expect(() =>
      assertRuntimeStreamHeadMetadata({ ...emptyHead, stream_key: '"\\u0073tdout"' }),
    ).toThrow(new Error("Invalid runtime stream head key."));
  });

  it("rejects a capped head that still has an open block", () => {
    expect(() =>
      assertRuntimeStreamHeadMetadata({ ...cappedHead, open_seq: 0, open_chars: 94 }),
    ).toThrow(new Error("Invalid runtime stream head metadata."));
  });

  it("rejects wire bytes past the head_chars bound", () => {
    expect(() =>
      assertRuntimeStreamHeadMetadata({
        ...openHead,
        head_wire_bytes: openHead.head_chars * 6 + 1,
      }),
    ).toThrow(new Error("Invalid runtime stream head metadata."));
  });

  it("rejects json units past the head_chars bound", () => {
    expect(() =>
      assertRuntimeStreamHeadMetadata({
        ...openHead,
        head_json_units: openHead.head_chars * 6 + 1,
      }),
    ).toThrow(new Error("Invalid runtime stream head metadata."));
  });
});

describe("assertRuntimeStreamHeadBlock", () => {
  it.each([
    {
      label: "a surrogate pair counted as two UTF-16 units",
      chars: 4,
      data: Buffer.from("a😀b", "utf16le"),
    },
    { label: "a single unit", chars: 1, data: Buffer.from("x", "utf16le") },
    {
      label: "a full block",
      chars: RUNTIME_STREAM_HEAD_BLOCK_CHARS,
      data: Buffer.from("x".repeat(RUNTIME_STREAM_HEAD_BLOCK_CHARS), "utf16le"),
    },
  ])("accepts $label", (block) => {
    expect(assertRuntimeStreamHeadBlock(block)).toBeUndefined();
  });

  it.each([
    { label: "fewer bytes than chars", chars: 4, data: Buffer.from("abc", "utf16le") },
    { label: "more bytes than chars", chars: 2, data: Buffer.from("abc", "utf16le") },
    { label: "zero chars", chars: 0, data: Buffer.alloc(0) },
    {
      label: "chars past the block size",
      chars: RUNTIME_STREAM_HEAD_BLOCK_CHARS + 1,
      data: Buffer.alloc((RUNTIME_STREAM_HEAD_BLOCK_CHARS + 1) * 2),
    },
  ])("rejects a block with $label", (block) => {
    expect(() => assertRuntimeStreamHeadBlock(block)).toThrow(
      new Error("Invalid runtime stream head block."),
    );
  });

  it("rejects a non-Buffer payload", () => {
    const block = { chars: 1, data: new Uint8Array(2) };
    expect(() =>
      assertRuntimeStreamHeadBlock(block as unknown as { chars: number; data: Buffer }),
    ).toThrow(new Error("Invalid runtime stream head block."));
  });
});
