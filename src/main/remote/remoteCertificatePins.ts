import { execFileSync } from "node:child_process";
import { z } from "zod";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

const MAX_PEM_CHARS = 64 * 1024;
const MAX_FINGERPRINT_CACHE_ENTRIES = 128;
const FINGERPRINT_TIMEOUT_MS = 5_000;
const MAX_REPLY_BYTES = 8 * 1024;

const fingerprintReplySchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.string(),
  }),
]);

const fingerprintCache = new Map<string, string>();

function tlsCertificateFingerprint(pem: string): string {
  if (typeof pem !== "string" || pem.trim().length === 0 || pem.length > MAX_PEM_CHARS) {
    throw new Error("Invalid TLS certificate PEM.");
  }
  const binary = tryResolveHostdBinary();
  if (!binary) {
    throw new Error("poracode-hostd is required for TLS certificate fingerprinting.");
  }
  const cacheKey = `${binary}\0${pem}`;
  const cached = fingerprintCache.get(cacheKey);
  if (cached !== undefined) {
    fingerprintCache.delete(cacheKey);
    fingerprintCache.set(cacheKey, cached);
    return cached;
  }
  const stdout = execFileSync(binary, ["--tls-probe-stdio"], {
    input: JSON.stringify({ op: "fingerprint", pem }),
    encoding: "utf8",
    maxBuffer: MAX_REPLY_BYTES,
    timeout: FINGERPRINT_TIMEOUT_MS,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const parsed = fingerprintReplySchema.safeParse(JSON.parse(stdout.trim()));
  if (!parsed.success || !parsed.data.ok) {
    throw new Error("poracode-hostd rejected TLS certificate PEM.");
  }
  fingerprintCache.set(cacheKey, parsed.data.fingerprint);
  while (fingerprintCache.size > MAX_FINGERPRINT_CACHE_ENTRIES) {
    const oldest = fingerprintCache.keys().next().value;
    if (oldest === undefined) break;
    fingerprintCache.delete(oldest);
  }
  return parsed.data.fingerprint;
}

/** Chromium's verification hook has no port. The certificate-error URL
 * lets us make the final exact-origin decision without cached trust bypasses. */
const pins = new WeakMap<object, Map<string, string>>();

function origin(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  if (parsed.protocol !== "https:") throw new Error("A certificate pin requires HTTPS.");
  return parsed.origin;
}

export function registerRemoteCertificatePin(
  session: object,
  url: string,
  fingerprint: string,
): void {
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Invalid certificate fingerprint.");
  let entries = pins.get(session);
  if (!entries) {
    entries = new Map();
    pins.set(session, entries);
  }
  entries.set(origin(url), fingerprint);
}

export function hasRemoteCertificatePinForHost(session: object, hostname: string): boolean {
  return [...(pins.get(session)?.keys() ?? [])].some(
    (url) => new URL(url).hostname === hostname.toLowerCase(),
  );
}

export function matchesRemoteCertificatePin(session: object, url: string, pem: string): boolean {
  try {
    const expected = pins.get(session)?.get(origin(url));
    return expected !== undefined && tlsCertificateFingerprint(pem) === expected;
  } catch {
    return false;
  }
}

export function removeRemoteCertificatePin(session: object, url: string): void {
  try {
    pins.get(session)?.delete(origin(url));
  } catch {
    /* Plaintext has no TLS pin. */
  }
}

const chainVerdicts = new WeakMap<object, Map<string, boolean>>();

/** Remember Chromium's original hostname-aware chain verdict. The verifier
 * always returns a certificate error, so cached successes can never skip the
 * later URL/port-aware pin decision. Unknown verdicts fail closed. */
export function recordChromiumCertificateVerdict(
  session: object,
  hostname: string,
  pem: string,
  trusted: boolean,
): void {
  try {
    let entries = chainVerdicts.get(session);
    if (!entries) {
      entries = new Map();
      chainVerdicts.set(session, entries);
    }
    const key = `${hostname.toLowerCase()}:${tlsCertificateFingerprint(pem)}`;
    entries.delete(key);
    entries.set(key, trusted);
    while (entries.size > 256) entries.delete(entries.keys().next().value!);
  } catch {
    /* Invalid certificates cannot gain default trust. */
  }
}

export function chromiumCertificateVerdict(session: object, url: string, pem: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return chainVerdicts.get(session)?.get(`${host}:${tlsCertificateFingerprint(pem)}`) === true;
  } catch {
    return false;
  }
}

export function hasRemoteCertificatePin(session: object, url: string): boolean {
  try {
    return pins.get(session)?.has(origin(url)) ?? false;
  } catch {
    return false;
  }
}
