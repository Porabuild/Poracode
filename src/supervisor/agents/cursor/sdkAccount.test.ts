import { describe, expect, it } from "vitest";
import { probeCursorSdkAccountEmail, readCursorSdkAccountEmail } from "./sdkAccount";

describe("readCursorSdkAccountEmail", () => {
  it("reads Cursor.me() SDKUser.userEmail", () => {
    expect(readCursorSdkAccountEmail({ userEmail: " work@example.com " })).toBe("work@example.com");
  });

  it("falls back to email on auth.status-shaped payloads", () => {
    expect(readCursorSdkAccountEmail({ status: "logged-in", email: "me@cursor.com" })).toBe(
      "me@cursor.com",
    );
  });

  describe("ignores blank or non-object payloads", () => {
    it("undefined", () => {
      expect(readCursorSdkAccountEmail(undefined)).toBeUndefined();
    });

    it("object with userEmail", () => {
      expect(readCursorSdkAccountEmail({ userEmail: "  " })).toBeUndefined();
    });

    it("string (16 chars)", () => {
      expect(readCursorSdkAccountEmail("work@example.com")).toBeUndefined();
    });
  });
});

describe("probeCursorSdkAccountEmail", () => {
  it("calls Cursor.me with the same apiKey used for catalog reads", async () => {
    const seen: unknown[] = [];
    const email = await probeCursorSdkAccountEmail(
      {
        me: async (options: unknown) => {
          seen.push(options);
          return { userEmail: "work@example.com", apiKeyName: "cli" };
        },
      },
      "crsr_work",
    );
    expect(seen).toEqual([{ apiKey: "crsr_work" }]);
    expect(email).toBe("work@example.com");
  });

  it("probes a class-based Cursor namespace with its static receiver", async () => {
    class Cursor {
      static async me(options?: { apiKey: string }) {
        if (this !== Cursor || options?.apiKey !== "example-key") throw new Error("bad receiver");
        return { userEmail: "sdk@example.com" };
      }
    }

    await expect(probeCursorSdkAccountEmail(Cursor, "example-key")).resolves.toBe(
      "sdk@example.com",
    );
  });

  it("does not fail the probe when Cursor.me is missing or rejects", async () => {
    await expect(probeCursorSdkAccountEmail(undefined)).resolves.toBeUndefined();
    await expect(probeCursorSdkAccountEmail({})).resolves.toBeUndefined();
    await expect(
      probeCursorSdkAccountEmail({
        me: async () => {
          throw new Error("network");
        },
      }),
    ).resolves.toBeUndefined();
  });
});
