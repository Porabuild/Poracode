# Support SHA-256 leaf-certificate pinning and peer leaf fingerprints in tls.Tls

[anomalyco/blood](https://github.com/anomalyco/blood/tree/c3b7430d145ebedb7248e0b92a86780d14c8c211) · `UPSTREAM(blood/tls-leaf-pinning)`

Version `0.0.30` · Platforms macOS, Linux and Windows · Status API gap ([#5896](https://github.com/anomalyco/blood/issues/5896), [comment](https://github.com/anomalyco/blood/issues/5896#issuecomment-8235226022), related: [#10561](https://github.com/anomalyco/blood/issues/10561), [#10317](https://github.com/anomalyco/blood/issues/10317))

[`pkg/tls/service.blood`](https://github.com/anomalyco/blood/blob/c3b7430d145ebedb7248e0b92a86780d14c8c211/pkg/tls/service.blood#L140) · [`pkg/tls/trust.blood`](https://github.com/anomalyco/blood/blob/c3b7430d145ebedb7248e0b92a86780d14c8c211/pkg/tls/trust.blood#L155) · [`pkg/tls/types.blood`](https://github.com/anomalyco/blood/blob/c3b7430d145ebedb7248e0b92a86780d14c8c211/pkg/tls/types.blood#L1010) · [`pkg/tls/awslc/tls_shim.c`](https://github.com/anomalyco/blood/blob/c3b7430d145ebedb7248e0b92a86780d14c8c211/pkg/tls/awslc/tls_shim.c#L1171)

## Root cause

`tls.Tls.open_client` accepts only `roots: std.sync.Shared<tls.TrustStore>`, which can only be populated with full X.509 DER or PEM certificates (`TrustStore.insert_der` / `TrustStore.from_pem`). `tls.awslc` enforces `SSL_VERIFY_PEER` plus SAN hostname matching against those anchors (an empty store fails closed with `CertError.UnknownIssuer`), and `tls.PeerInfo` returns `{ suite, group, scheme, alpn, chain_len, not_after }` without the peer leaf DER or its SHA-256 digest. Poracode pairing links carry only a 32-byte SHA-256 leaf fingerprint for self-signed remote hosts, must verify that exact pin before sending any HTTP/WebSocket bytes, and report the peer leaf SHA-256 hex digest from `Stream.fingerprint()`. In addition, `tls.awslc` is TLS 1.3-only (public HTTPS endpoints in `https_public` may negotiate TLS 1.2), marks its bindings early pre-alpha/unaudited, and `crypto.Crypto` omits plain SHA-256, SHA-1 (RFC 6455 handshake accept), and OS CSPRNG.

## Minimal repro

Attempt to connect to a self-signed TLS 1.3 server when the client has only its 32-byte SHA-256 leaf fingerprint: pass `TrustStore.new()` to `tls.Tls.open_client` under `tls.awslc.Live` and drive `Tls.step`. The handshake fails closed with `tls.Error.Cert { fault: .UnknownIssuer, depth: 0 }`, and even on an anchor-verified connection `tls.Step.Established { peer }` exposes no leaf DER or SHA-256 fingerprint on `tls.PeerInfo`.

## Proposed fix

Add an explicit opt-in leaf-pinning verification mode (for example a 32-byte SHA-256 leaf-pin target alongside `TrustStore` on `tls.Tls.open_client`) that checks leaf validity timestamps and constant-time SHA-256 equality before completing the handshake so zero application bytes are ever sent on pin mismatch. Expose `leaf_sha256: [u8; 32]` on `tls.PeerInfo`, and complete an independent security audit of `tls.awslc` and `crypto.awslc`.

## Poracode workarounds

<!-- sites -->

- [`packages/transport_native/stream.blood`](../../packages/transport_native/stream.blood) — transport_native retains audited OpenSSL/Schannel FFI for SHA-256 leaf-pinning and peer leaf fingerprints.

<!-- /sites -->

## Cleanup and verification

After Blood ships an audited `tls.awslc` / `tls.Tls` leaf-pinning API and exposes `PeerInfo.leaf_sha256`, migrate `blood/packages/transport_native` off its OpenSSL 3 and Schannel C shims, verify TLS 1.3 + WSS + zero-byte pin-mismatch rejection in `blood/tests/live`, and retire this note.
