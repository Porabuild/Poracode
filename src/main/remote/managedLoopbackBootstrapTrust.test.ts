import { describe, expect, it } from "vitest";
import { generateSelfSignedTlsMaterial } from "@/shared/host/remote/server/tlsMaterial";
import { buildPairingUrl, parsePairingCertFingerprint } from "@/shared/remote/pairingUrl";
import { installManagedLoopbackCertificatePin } from "./managedLoopbackCertificatePin";
import { hasRemoteCertificatePin, matchesRemoteCertificatePin } from "./remoteCertificatePins";

/**
 * TLS seam composition (V6 B.3 / E1): the host mints the managed loopback
 * renderer bootstrap (endpoint + one-time pairing URL) carrying the leaf
 * fingerprint in `#fp=sha256:…`, and Electron main installs that exact-origin
 * pin before handing the bootstrap to the renderer.
 */
function backendMintedBootstrap(tlsFingerprint?: string) {
  const protocol = tlsFingerprint ? "https" : "http";
  const endpoint = `${protocol}://127.0.0.1:49152`;
  return {
    endpoint,
    pairingUrl: buildPairingUrl({
      httpBaseUrl: endpoint,
      credential: "lc_pair_renderer",
      ...(tlsFingerprint ? { certFingerprint: tlsFingerprint } : {}),
    }),
  };
}

describe("managed loopback bootstrap trust seam", () => {
  it("pins the leaf the backend actually serves, taken from the minted pairing URL", () => {
    const material = generateSelfSignedTlsMaterial();
    const session = {};
    const bootstrap = backendMintedBootstrap(material.fingerprint);
    expect(bootstrap.pairingUrl).toContain("#token=lc_pair_renderer");
    expect(parsePairingCertFingerprint(bootstrap.pairingUrl)).toBe(material.fingerprint);
    expect(installManagedLoopbackCertificatePin(session, bootstrap)).toBe(
      "https://127.0.0.1:49152",
    );
    expect(matchesRemoteCertificatePin(session, "https://127.0.0.1:49152/", material.cert)).toBe(
      true,
    );
  });

  it("refuses a swapped leaf for the same endpoint even with a valid-looking bootstrap", () => {
    const served = generateSelfSignedTlsMaterial();
    const swapped = generateSelfSignedTlsMaterial();
    const session = {};
    installManagedLoopbackCertificatePin(session, backendMintedBootstrap(served.fingerprint));
    expect(matchesRemoteCertificatePin(session, "https://127.0.0.1:49152/", swapped.cert)).toBe(
      false,
    );
  });

  it("leaves a cleartext backend bootstrap unpinned", () => {
    const credential = backendMintedBootstrap();
    const session = {};
    expect(
      installManagedLoopbackCertificatePin(session, {
        endpoint: credential.endpoint,
        pairingUrl: credential.pairingUrl,
      }),
    ).toBeNull();
    expect(hasRemoteCertificatePin(session, "https://127.0.0.1:49152/")).toBe(false);
  });
});
