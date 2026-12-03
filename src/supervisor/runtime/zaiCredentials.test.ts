import { describe, expect, it } from "vitest";
import { parseZaiEnv } from "./zaiCredentials";

describe("parseZaiEnv", () => {
  describe("returns undefined when no API key is set", () => {
    it("empty object", () => {
      expect(parseZaiEnv({})).toBeUndefined();
    });

    it("object (1 fields)", () => {
      expect(parseZaiEnv({ Z_AI_API_HOST: "open.bigmodel.cn" })).toBeUndefined();
    });
  });

  it("reads the API key and strips wrapping quotes/whitespace", () => {
    expect(parseZaiEnv({ Z_AI_API_KEY: '  "zai-key"  ' })).toEqual({ accessToken: "zai-key" });
  });

  describe("carries host overrides on raw without polluting it when absent", () => {
    it("API key with no host or quota override", () => {
      expect(parseZaiEnv({ Z_AI_API_KEY: "k" })).toEqual({ accessToken: "k" });
    });

    it("with Z_AI_API_HOST override", () => {
      expect(parseZaiEnv({ Z_AI_API_KEY: "k", Z_AI_API_HOST: "open.bigmodel.cn" })).toEqual({
        accessToken: "k",
        raw: { apiHost: "open.bigmodel.cn" },
      });
    });

    it("with Z_AI_QUOTA_URL override", () => {
      expect(parseZaiEnv({ Z_AI_API_KEY: "k", Z_AI_QUOTA_URL: "https://example.com/q" })).toEqual({
        accessToken: "k",
        raw: { quotaUrl: "https://example.com/q" },
      });
    });
  });
});
