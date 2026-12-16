import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useNativeRemoteProfile as createNativeRemoteProfile } from "../nativeRemoteProfile.testFixtures";
import { FORWARD_ORIGIN_SECRET_FILE, readOrCreateForwardOriginSecret } from "./forwardOriginSecret";
import { deriveForwardOwner } from "./forwardOrigin";

const profileDir = createNativeRemoteProfile();

describe("managed forward origin secret", () => {
  it("provisions one canonical secret through hostd and converges concurrent callers", async () => {
    const baseDir = profileDir();
    const [first, concurrent] = await Promise.all([
      readOrCreateForwardOriginSecret(baseDir),
      readOrCreateForwardOriginSecret(baseDir),
    ]);
    expect(first).toBe(concurrent);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first, "base64url")).toHaveLength(32);
    expect(Buffer.from(first, "base64url").toString("base64url")).toBe(first);
    expect(await readOrCreateForwardOriginSecret(baseDir)).toBe(first);

    const path = join(baseDir, FORWARD_ORIGIN_SECRET_FILE);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 1, originSecret: first });
    expect(process.platform === "win32" ? 0o600 : statSync(path).mode & 0o777).toBe(0o600);
    expect(deriveForwardOwner(first, "host-a")).toBe(deriveForwardOwner(first, "host-a"));
    expect(deriveForwardOwner(first, "host-a")).not.toBe(deriveForwardOwner(first, "host-b"));
    expect(deriveForwardOwner(Buffer.alloc(32, 7).toString("base64url"), "host-a")).toBe(
      "dcb2e61b004a889d8d1bbe5b",
    );
  });

  it("refuses corrupt and future files without replacing their contents", async () => {
    const path = join(profileDir(), FORWARD_ORIGIN_SECRET_FILE);
    for (const [contents, message] of [
      ["{not json", /corrupt/],
      [JSON.stringify({ version: 99, originSecret: "future" }), /unsupported format/],
      [JSON.stringify({ version: 1, originSecret: "short" }), /unsupported format|canonical/],
    ] as const) {
      writeFileSync(path, contents, { mode: 0o600 });
      await expect(readOrCreateForwardOriginSecret(profileDir())).rejects.toThrow(message);
      expect(readFileSync(path, "utf8")).toBe(contents);
    }
  });

  it.skipIf(process.platform === "win32")("repairs permissive file mode on read", async () => {
    const baseDir = profileDir();
    const secret = await readOrCreateForwardOriginSecret(baseDir);
    const path = join(baseDir, FORWARD_ORIGIN_SECRET_FILE);
    chmodSync(path, 0o644);
    expect(await readOrCreateForwardOriginSecret(baseDir)).toBe(secret);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("derives ownership from the dedicated random secret rather than a weak password", async () => {
    const secret = await readOrCreateForwardOriginSecret(profileDir());
    const other = Buffer.alloc(32, 9).toString("base64url");
    const host = randomUUID();
    expect(deriveForwardOwner(secret, host)).not.toBe(deriveForwardOwner(other, host));
    expect(() => deriveForwardOwner("weak-operator-password", "host-a")).toThrow(
      /canonical 32-byte origin secret/,
    );
  });
});
