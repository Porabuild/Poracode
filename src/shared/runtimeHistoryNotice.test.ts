import { describe, expect, it } from "vitest";
import {
  RUNTIME_HISTORY_NOTICE_TOKEN_PREFIX,
  isRuntimeHistoryEpisodeId,
  parseRuntimeHistoryNoticeToken,
  runtimeHistoryNoticeExactToken,
  runtimeHistoryNoticeSuspectToken,
  runtimeHistoryNoticeTokensEqual,
} from "./runtimeHistoryNotice";

describe("runtime history notice tokens", () => {
  const episodeId = "11111111-1111-4111-8111-111111111111";
  const uppercaseEpisodeId = "ABCDEF12-1234-4567-89AB-CDEFABCDEF12";

  it("runtimeHistoryNoticeExactToken encodes an episode under the gap2:e prefix", () => {
    expect(runtimeHistoryNoticeExactToken(episodeId)).toBe(`gap2:e${episodeId}`);
  });

  it("runtimeHistoryNoticeSuspectToken encodes epoch 0 as gap2:s0", () => {
    expect(runtimeHistoryNoticeSuspectToken(0)).toBe("gap2:s0");
  });

  it("runtimeHistoryNoticeSuspectToken encodes epoch 41 as gap2:s41", () => {
    expect(runtimeHistoryNoticeSuspectToken(41)).toBe("gap2:s41");
  });

  it("runtimeHistoryNoticeExactToken carries the versioned notice prefix", () => {
    expect(runtimeHistoryNoticeExactToken(episodeId)).toContain(
      RUNTIME_HISTORY_NOTICE_TOKEN_PREFIX,
    );
  });

  it("round-trips a generated exact token", () => {
    expect(parseRuntimeHistoryNoticeToken(runtimeHistoryNoticeExactToken(episodeId))).toEqual({
      kind: "exact",
      episodeId,
    });
  });

  it("parseRuntimeHistoryNoticeToken reads a suspect token for epoch 7", () => {
    expect(parseRuntimeHistoryNoticeToken("gap2:s7")).toEqual({ kind: "suspect", epoch: 7 });
  });

  it("runtimeHistoryNoticeExactToken normalizes uppercase episode IDs", () => {
    expect(runtimeHistoryNoticeExactToken(uppercaseEpisodeId)).toBe(
      "gap2:eabcdef12-1234-4567-89ab-cdefabcdef12",
    );
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a number", 42],
    ["an empty string", ""],
    ["the previous prefix", "gap1:e" + episodeId],
    ["a future prefix", "gap3:e" + episodeId],
    ["a prefix without a kind", "gap2:"],
    ["an exact token without an episode ID", "gap2:e"],
    ["an exact token with a non-UUID episode ID", "gap2:ebanana"],
    ["a suspect token without an epoch", "gap2:s"],
    ["a suspect epoch with a leading zero", "gap2:s01"],
    ["a negative suspect epoch", "gap2:s-1"],
    ["a fractional suspect epoch", "gap2:s1.5"],
    ["an unknown token kind", "gap2:x1"],
  ])("parseRuntimeHistoryNoticeToken rejects %s", (_label, token) => {
    expect(parseRuntimeHistoryNoticeToken(token)).toBeNull();
  });

  it("isRuntimeHistoryEpisodeId accepts a UUID containing only digits", () => {
    expect(isRuntimeHistoryEpisodeId(episodeId)).toBe(true);
  });

  it("isRuntimeHistoryEpisodeId accepts an uppercase UUID", () => {
    expect(isRuntimeHistoryEpisodeId(uppercaseEpisodeId)).toBe(true);
  });

  it("isRuntimeHistoryEpisodeId rejects a non-UUID string", () => {
    expect(isRuntimeHistoryEpisodeId("not-a-uuid")).toBe(false);
  });

  it("isRuntimeHistoryEpisodeId rejects null", () => {
    expect(isRuntimeHistoryEpisodeId(null)).toBe(false);
  });

  it("runtimeHistoryNoticeExactToken rejects a non-UUID episode ID", () => {
    expect(() => runtimeHistoryNoticeExactToken("not-a-uuid")).toThrow(
      new Error('Runtime history episode identity is not a UUID: "not-a-uuid".'),
    );
  });

  it("runtimeHistoryNoticeSuspectToken rejects epoch -1", () => {
    expect(() => runtimeHistoryNoticeSuspectToken(-1)).toThrow(
      new Error("Runtime history suspect epoch is not a non-negative integer: -1."),
    );
  });

  it("runtimeHistoryNoticeTokensEqual accepts case-insensitive exact-token identity", () => {
    expect(
      runtimeHistoryNoticeTokensEqual(
        "gap2:eabcdef12-1234-4567-89ab-cdefabcdef12",
        `gap2:e${uppercaseEpisodeId}`,
      ),
    ).toBe(true);
  });

  it("runtimeHistoryNoticeTokensEqual accepts two identical suspect tokens", () => {
    expect(runtimeHistoryNoticeTokensEqual("gap2:s7", "gap2:s7")).toBe(true);
  });

  it("runtimeHistoryNoticeTokensEqual rejects different suspect epochs", () => {
    expect(runtimeHistoryNoticeTokensEqual("gap2:s7", "gap2:s8")).toBe(false);
  });

  it("runtimeHistoryNoticeTokensEqual rejects a mixed suspect and exact token pair", () => {
    expect(runtimeHistoryNoticeTokensEqual("gap2:s7", "gap2:e" + episodeId)).toBe(false);
  });

  it("runtimeHistoryNoticeTokensEqual rejects a malformed second token", () => {
    expect(runtimeHistoryNoticeTokensEqual("gap2:s7", "malformed")).toBe(false);
  });

  it("runtimeHistoryNoticeTokensEqual rejects an undefined first token", () => {
    expect(runtimeHistoryNoticeTokensEqual(undefined, "gap2:s7")).toBe(false);
  });
});
