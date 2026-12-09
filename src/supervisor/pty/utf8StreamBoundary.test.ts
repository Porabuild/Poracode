import { StringDecoder } from "node:string_decoder";
import { describe, expect, it } from "vitest";
import {
  scanUtf8CommitHighWater,
  utf8IncompleteTailBytes,
  utf8ScanInitialState,
} from "./utf8StreamBoundary";

const bytes = (...hex: number[]) => new Uint8Array(hex);

describe("utf8IncompleteTailBytes", () => {
  it.each([
    ["empty window", [], 0],
    ["plain ascii", [0x61], 0],
    ["complete two-byte é", [0xc3, 0xa9], 0],
    ["complete three-byte €", [0xe2, 0x82, 0xac], 0],
    ["complete four-byte emoji", [0xf0, 0x9f, 0x98, 0x80], 0],
    ["lone lead c2", [0xc2], 1],
    ["lead with one of two continuations e1 80", [0xe1, 0x80], 2],
    ["lead with two of three continuations f0 90 80", [0xf0, 0x90, 0x80], 3],
    ["surrogate-range prefix ed a0 held", [0xed, 0xa0], 2],
    ["overlong-form prefix e0 80 held", [0xe0, 0x80], 2],
    ["out-of-range prefix f4 90 held", [0xf4, 0x90], 2],
    ["out-of-range lead c0 held", [0xc0], 1],
    ["out-of-range lead c1 held", [0xc1], 1],
    ["out-of-range four-byte lead f5 80 80 held", [0xf5, 0x80, 0x80], 3],
    ["completed invalid sequence f5 80 80 80 resolves", [0xf5, 0x80, 0x80, 0x80], 0],
    ["non-lead ff resolves immediately", [0xff], 0],
    ["non-lead f8 resolves immediately", [0xf8], 0],
    ["stray continuation 80 resolves immediately", [0x80], 0],
    ["stray continuation bf resolves immediately", [0xbf], 0],
    ["ascii then stray continuation", [0x61, 0x80], 0],
    ["complete sequence then stray continuation c2 a0 80", [0xc2, 0xa0, 0x80], 0],
    ["complete sequence then new incomplete lead c3 a9 c2", [0xc3, 0xa9, 0xc2], 1],
    ["lead interrupted by ascii resolves c2 41", [0xc2, 0x41], 0],
    ["pure continuation window holds nothing", [0x99, 0x98, 0x80], 0],
    ["four trailing continuations cannot be held", [0x80, 0x80, 0x80, 0x80], 0],
  ])("%s", (_name, hex, expected) => {
    expect(utf8IncompleteTailBytes(bytes(...hex))).toBe(expected);
  });

  it("only needs the final four bytes of a longer stream", () => {
    const prefix = bytes(0x61, 0x62, 0x63, 0x64);
    const incomplete = new Uint8Array([...prefix, 0xe1, 0x80]);
    expect(utf8IncompleteTailBytes(incomplete)).toBe(2);
    const window = incomplete.slice(incomplete.length - 4);
    expect(utf8IncompleteTailBytes(window)).toBe(2);
  });
});

/** Corpus covering every UTF-8 shape category relevant to stream continuity. */
const corpus: readonly (readonly number[])[] = [
  [0x61, 0x62, 0x63], // plain ascii
  [0xc3, 0xa9], // é, complete two-byte
  [0xe2, 0x82, 0xac], // €, complete three-byte
  [0xf0, 0x9f, 0x98, 0x80], // emoji, complete four-byte (surrogate pair in utf-16)
  [0x61, 0xc3, 0xa9, 0x62], // multibyte between ascii
  [0xc3, 0xa9, 0xc3, 0xa9], // repeated complete sequences
  [0xed, 0xa0, 0x80], // surrogate-encoded (invalid, three replacements)
  [0xc0, 0x80], // overlong (invalid)
  [0xc1, 0xbf], // overlong (invalid)
  [0xe0, 0x80, 0x80], // overlong three-byte form (invalid)
  [0xe0, 0x9f, 0x80], // overlong boundary-adjacent (invalid)
  [0xf4, 0x90, 0x80, 0x80], // beyond U+10FFFF (invalid)
  [0xf5, 0x80, 0x80, 0x80], // out-of-range lead completing invalid
  [0xff, 0xfe], // non-lead bytes
  [0x80, 0x80], // stray continuations
  [0xc2, 0x41, 0x62], // interrupted two-byte sequence
  [0xe1, 0x80, 0x41], // interrupted three-byte sequence
  [0xf0, 0x90, 0x80, 0x41], // interrupted four-byte sequence
  [0xc3, 0xa9, 0x80, 0xc3, 0xa9], // stray continuation between valid sequences
  [0x61, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0x62], // mixed complete multibyte text
];

const onePassDecode = (data: Uint8Array) => new StringDecoder("utf8").write(Buffer.from(data));

const twoPassDecode = (data: Uint8Array, split: number) => {
  const first = new StringDecoder("utf8");
  const second = new StringDecoder("utf8");
  return (
    first.write(Buffer.from(data.subarray(0, split))) +
    second.write(Buffer.from(data.subarray(split)))
  );
};

/** Largest clean empty-decoder boundary at or before `stop` in the fed prefix. */
const committedHighWater = (data: Uint8Array, stop: number) => {
  const state = utf8ScanInitialState();
  const clean = scanUtf8CommitHighWater(data.subarray(0, stop), 0, state);
  return clean === -1 ? 0 : clean;
};

describe("committed boundary invariant", () => {
  for (const [index, hex] of corpus.entries()) {
    it(`corpus ${index} replays exactly from every stop position`, () => {
      const data = bytes(...hex);
      const expected = onePassDecode(data);
      for (let stop = 0; stop <= data.length; stop++) {
        // The stream was fed [0, stop): the scanner derives the committed
        // high-water H — the last position where the decoder was empty — and
        // replay retransmits [H, end). Concatenated decode must reproduce the
        // one-pass decode byte-exactly, even through interruption chains where
        // the hold-run start is not itself a clean boundary (e.g. a lead byte
        // that interrupted a previously held sequence).
        const highWater = committedHighWater(data, stop);
        expect(twoPassDecode(data, highWater)).toBe(expected);
      }
    });
  }

  it("interruption chains retreat the boundary behind the whole chain", () => {
    // A run of pure two-byte leads: each lead interrupts the previously held
    // one, so no interior position is clean and nothing may commit until a
    // resolving byte arrives.
    const chain = bytes(0xc2, 0xc2, 0xc2, 0xc2);
    for (let stop = 1; stop <= chain.length; stop++)
      expect(committedHighWater(chain, stop)).toBe(0);
    const resolved = bytes(0xc2, 0xc2, 0x41);
    expect(committedHighWater(resolved, 3)).toBe(3);
    expect(twoPassDecode(resolved, 3)).toBe(onePassDecode(resolved));
  });

  it("replays exactly across randomized byte streams", () => {
    let state = 0x2545f491;
    const random = () => {
      // Deterministic xorshift so failures reproduce exactly.
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) / 0x1_0000_0000;
    };
    for (let iteration = 0; iteration < 200; iteration++) {
      const length = 1 + Math.floor(random() * 11);
      const data = new Uint8Array(length).map(() => Math.floor(random() * 256));
      const expected = onePassDecode(data);
      for (let stop = 0; stop <= length; stop++) {
        const highWater = committedHighWater(data, stop);
        expect(twoPassDecode(data, highWater)).toBe(expected);
      }
    }
  });

  it("scanning frame-by-frame matches scanning the whole stream", () => {
    const data = bytes(0x61, 0xe2, 0x82, 0xac, 0xc2, 0xc2, 0xf0, 0x9f, 0x98, 0x80, 0x62);
    const whole = utf8ScanInitialState();
    const wholeResult = scanUtf8CommitHighWater(data, 0, whole);
    const framed = utf8ScanInitialState();
    let framedResult = -1;
    const frames: [number, number][] = [
      [0, 3],
      [3, 6],
      [6, data.length],
    ];
    for (const [from, to] of frames) {
      const found = scanUtf8CommitHighWater(data.subarray(from, to), from, framed);
      if (found !== -1) framedResult = found;
    }
    expect(framedResult).toBe(wholeResult);
    expect(wholeResult).toBe(data.length);
  });
});
