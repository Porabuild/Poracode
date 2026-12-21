import { describe, expect, it } from "vitest";
import { parseAiStudioCents, parseAiStudioGcpCents, readAiStudioBalance } from "./aiStudioBalance";
import type { WebContents } from "electron";

describe("AI Studio prepaid balance", () => {
  it("parses only unambiguous USD amounts in cents", () => {
    expect(parseAiStudioCents("$12.34")).toBe("1234");
    expect(parseAiStudioCents("$0.00")).toBe("0");
    expect(parseAiStudioCents("$1,234.56")).toBe("123456");
    for (const value of [
      "$29.4",
      "€29.40",
      "$12.34 of $30.00",
      "$1,23.00",
      "$999999999999999999.00",
      null,
    ]) {
      expect(parseAiStudioCents(value)).toBeUndefined();
    }
  });

  it("parses only eligible GCP credit amounts", () => {
    expect(parseAiStudioGcpCents("$12.3 eligible GCP credits")).toBe("1230");
    expect(parseAiStudioGcpCents("$0 eligible GCP credits")).toBe("0");
    expect(parseAiStudioGcpCents("$1,234.56 eligible GCP credits")).toBe("123456");
    for (const value of [
      "$12.345 eligible GCP credits",
      "$12.34 credits",
      "$12.34 of $20.00 eligible GCP credits",
      null,
    ]) {
      expect(parseAiStudioGcpCents(value)).toBeUndefined();
    }
  });

  it("rejects other origins, missing accounts, and destroyed pages", async () => {
    for (const url of [
      "https://aistudio.google.com.evil.test/billing?billing=ABCDEF-123456-ABCDEF",
      "https://aistudio.google.com/billing",
      "http://aistudio.google.com/billing?billing=ABCDEF-123456-ABCDEF",
    ]) {
      const contents = { isDestroyed: () => false, getURL: () => url } as unknown as WebContents;
      expect(await readAiStudioBalance(contents)).toBeUndefined();
    }
    expect(await readAiStudioBalance({ isDestroyed: () => true } as WebContents)).toBeUndefined();
  });
});
