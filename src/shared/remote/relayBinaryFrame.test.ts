import { describe, expect, it } from "vitest";
import { decodeRelayBinaryFrame, encodeRelayBinaryFrame } from "./relayBinaryFrame";

describe("relay binary envelope", () => {
  it("preserves every byte value and message boundaries without base64 expansion", () => {
    const data = Uint8Array.from({ length: 64 * 1024 }, (_, i) => i & 0xff);
    const id = "channel-a";
    const encoded = encodeRelayBinaryFrame(id, data);
    expect(encoded.byteLength).toBe(data.byteLength + id.length + 3);
    const decoded = decodeRelayBinaryFrame(encoded);
    expect(decoded?.id).toBe(id);
    expect(decoded?.data).toEqual(data);
  });

  it.each(["频道-😀", "\uFEFF频道-😀"])(
    "preserves empty messages and Unicode channel id %#",
    (id) => {
      const encoded = encodeRelayBinaryFrame(id, new Uint8Array());
      expect(decodeRelayBinaryFrame(encoded)).toEqual({ id, data: new Uint8Array() });
    },
  );

  it("accepts a channel id at the 128-byte bound", () => {
    const id = "é".repeat(64);
    const data = new Uint8Array([0, 127, 128, 255]);
    const encoded = encodeRelayBinaryFrame(id, data);
    expect(decodeRelayBinaryFrame(encoded)).toEqual({ id, data });
  });

  it("handles input views with offsets and owns the encoded copy", () => {
    const source = new Uint8Array([8, 255, 192, 0, 9]);
    const encoded = encodeRelayBinaryFrame("id", source.subarray(1, 4));
    expect(Array.from(encoded)).toEqual([1, 0, 2, 105, 100, 255, 192, 0]);
    source.fill(0);
    const carrier = new Uint8Array(encoded.byteLength + 6);
    carrier.set(encoded, 3);
    expect(decodeRelayBinaryFrame(carrier.subarray(3, 3 + encoded.byteLength))?.data).toEqual(
      new Uint8Array([255, 192, 0]),
    );
  });

  it.each(["", "a".repeat(129), "\ud800"])("rejects invalid channel id %#", (id) => {
    expect(() => encodeRelayBinaryFrame(id, new Uint8Array())).toThrow(
      "Invalid relay binary channel id",
    );
  });
});

describe("decodeRelayBinaryFrame", () => {
  it.each([
    { input: "empty frame", bytes: [] },
    { input: "incomplete header", bytes: [1, 0] },
    { input: "unsupported kind", bytes: [2, 0, 1, 65] },
    { input: "zero-length id", bytes: [1, 0, 0] },
    { input: "truncated two-byte id", bytes: [1, 0, 2, 65] },
    { input: "missing 128-byte id", bytes: [1, 0, 128] },
    { input: "invalid UTF-8 id", bytes: [1, 0, 1, 255] },
    { input: "129-byte id", bytes: [1, 0, 129, ...new Array<number>(129).fill(65)] },
  ])("rejects $input", ({ bytes }) => {
    expect(decodeRelayBinaryFrame(new Uint8Array(bytes))).toBeNull();
  });

  it.each([127, 128])("accepts a %i-byte id", (length) => {
    const data = new Uint8Array([0, 127, 128, 255]);
    const frame = new Uint8Array([1, 0, length, ...new Array<number>(length).fill(65), ...data]);
    expect(decodeRelayBinaryFrame(frame)).toEqual({ id: "A".repeat(length), data });
  });
});
