import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeTlsCertificateFingerprint } from "./certFingerprintProbe";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("probeTlsCertificateFingerprint", () => {
  it("returns null for non-https or invalid URLs without invoking hostd", async () => {
    vi.stubEnv("PORACODE_HOSTD_BIN", join(tmpdir(), "missing-hostd-binary"));
    await expect(probeTlsCertificateFingerprint("http://127.0.0.1:49152/")).resolves.toBeNull();
    await expect(probeTlsCertificateFingerprint("not-a-valid-url")).resolves.toBeNull();
    await expect(probeTlsCertificateFingerprint("https://127.0.0.1:0/")).resolves.toBeNull();
  });

  it("refuses to fall back to Node TLS when poracode-hostd is unavailable", async () => {
    vi.stubEnv("PORACODE_HOSTD_BIN", join(tmpdir(), "missing-hostd-binary"));
    await expect(probeTlsCertificateFingerprint("https://127.0.0.1:49152/")).rejects.toThrow(
      /poracode-hostd is required/,
    );
  });
});
