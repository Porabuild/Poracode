import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useNativeRemoteProfile as createNativeRemoteProfile } from "../nativeRemoteProfile.testFixtures";
import { generateSelfSignedTlsMaterial } from "./tlsMaterial";
import { loadManagedRemoteAccessTlsMaterial } from "./managedTlsMaterial";

const baseDir = createNativeRemoteProfile();
function tlsFiles(cert: string, key: string) {
  const certPath = join(baseDir(), "server.crt");
  const keyPath = join(baseDir(), "server.key");
  writeFileSync(certPath, cert);
  writeFileSync(keyPath, key, { mode: 0o600 });
  return {
    certPath,
    keyPath,
    env: { PORACODE_REMOTE_TLS_CERT: certPath, PORACODE_REMOTE_TLS_KEY: keyPath },
  };
}

describe("managed remote TLS material", () => {
  it("loads valid existing PEM without changing it and returns the DER fingerprint", async () => {
    const generated = generateSelfSignedTlsMaterial({ commonName: "managed-tls-test" });
    const otherKey = generateSelfSignedTlsMaterial().key;
    const paths = tlsFiles(generated.cert, otherKey);
    const material = await loadManagedRemoteAccessTlsMaterial(baseDir(), paths.env);
    expect(material).toEqual({
      fingerprint: generated.fingerprint,
      certPath: paths.certPath,
      keyPath: paths.keyPath,
    });
    expect(readFileSync(paths.certPath, "utf8")).toBe(generated.cert);
    expect(readFileSync(paths.keyPath, "utf8")).toBe(otherKey);
  });

  it("uses plaintext only when both TLS variables are absent and rejects partial configuration", async () => {
    expect(await loadManagedRemoteAccessTlsMaterial(baseDir(), {})).toBeNull();
    await expect(
      loadManagedRemoteAccessTlsMaterial(baseDir(), {
        PORACODE_REMOTE_TLS_CERT: join(baseDir(), "missing.crt"),
      }),
    ).rejects.toThrow(/PORACODE_REMOTE_TLS_KEY.*set together.*Refusing to start plaintext/);
  });

  it("fails closed for malformed PEM and missing configured files", async () => {
    const paths = tlsFiles(
      "-----BEGIN CERTIFICATE-----\ngarbage\n-----END CERTIFICATE-----\n",
      "key",
    );
    await expect(loadManagedRemoteAccessTlsMaterial(baseDir(), paths.env)).rejects.toThrow(
      /not a parsable PEM certificate/,
    );
    await expect(
      loadManagedRemoteAccessTlsMaterial(baseDir(), {
        ...paths.env,
        PORACODE_REMOTE_TLS_KEY: join(baseDir(), "missing.key"),
      }),
    ).rejects.toThrow(/PORACODE_REMOTE_TLS_KEY.*missing file/);
  });
});
