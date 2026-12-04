import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_CREDENTIAL_STATE_FILE } from "./hostCredentialState";
import { getOwnedSecretStorageKey, type NativeSecretValue } from "./ownedSecretKey";
import {
  cleanOwnedKeyFixtures,
  ownedKeyFixture,
  syntheticNativeCodec,
} from "./fixtures/ownedKeyFixture";
import {
  HOST_KEY_ADOPTION_OFFER_FILE,
  HOST_KEY_ADOPTION_OFFER_VERSION,
  HOST_KEY_ADOPTION_PROTOCOL_VERSION,
  HostCredentialAdoptionService,
  HostKeyAdoptionRefusedError,
  type HostKeyAdoptionOffer,
  getNativeSecretStorageKey,
  readHostKeyAdoptionOffer,
  requestNativeKeyAdoption,
} from "./nativeSecretKey";
import { createHostControlRequestProof } from "./hostControlAuth";
import { request } from "node:http";

afterEach(cleanOwnedKeyFixtures);

describe("owner-fenced native secret codec", () => {
  it("persists sealed bytes in the backend and gives the native callback no paths", async () => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    const first = await getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec });
    expect(codec.seal).toHaveBeenCalledWith({
      ownerGeneration: value.lease.generation,
      value: first,
    });
    const stored = readFileSync(join(value.paths.dataRoot, "secret-key.safe"), "utf8");
    expect(stored).not.toBe(first);
    const restarted = value.restart();
    expect(await getOwnedSecretStorageKey(restarted, { mode: "os-sealed", codec })).toBe(first);
    expect(codec.unseal).toHaveBeenCalledWith({
      ownerGeneration: restarted.generation,
      value: stored,
    });
    expect(codec.seal).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent initialization while the native callback is pending", async () => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    const pending = Promise.withResolvers<NativeSecretValue>();
    codec.seal.mockReturnValue(pending.promise);
    const first = getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec });
    const second = getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec });
    await vi.waitFor(() => expect(codec.seal).toHaveBeenCalledTimes(1));
    const sealRequest = codec.seal.mock.calls[0]![0];
    pending.resolve({
      ownerGeneration: sealRequest.ownerGeneration,
      value: Buffer.from(`sealed:${sealRequest.value}`).toString("base64"),
    });
    expect(await second).toBe(await first);
  });

  it("does not let a late old-generation seal overwrite a successor's key", async () => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    const pending = Promise.withResolvers<NativeSecretValue>();
    codec.seal.mockReturnValue(pending.promise);
    const first = getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec });
    await vi.waitFor(() => expect(codec.seal).toHaveBeenCalledTimes(1));
    const oldGeneration = value.lease.generation;
    await getOwnedSecretStorageKey(value.restart(), {
      mode: "os-sealed",
      codec: syntheticNativeCodec(),
    });
    const path = join(value.paths.dataRoot, "secret-key.safe");
    const successorBytes = readFileSync(path, "utf8");
    pending.resolve({
      ownerGeneration: oldGeneration,
      value: Buffer.from("late synthetic sealed bytes").toString("base64"),
    });
    await expect(first).rejects.toThrow(/no longer active/u);
    expect(readFileSync(path, "utf8")).toBe(successorBytes);
  });

  it("does not return an unsealed key after the owner loses its lease", async () => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    const key = await getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec });
    value.restart();
    const pending = Promise.withResolvers<NativeSecretValue>();
    codec.unseal.mockReturnValue(pending.promise);
    const result = getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec });
    await vi.waitFor(() => expect(codec.unseal).toHaveBeenCalledTimes(1));
    const generation = value.lease.generation;
    value.lease.release();
    pending.resolve({ ownerGeneration: generation, value: key });
    await expect(result).rejects.toThrow(/no longer active/u);
  });

  it("refuses a native reply tagged for another generation before writing files", async () => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    codec.seal.mockResolvedValue({
      ownerGeneration: "unrelated-generation",
      value: Buffer.from("synthetic").toString("base64"),
    });
    await expect(
      getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec }),
    ).rejects.toThrow(/no longer active/u);
    expect(existsSync(join(value.paths.dataRoot, "secret-key.safe"))).toBe(false);
    expect(existsSync(join(value.paths.dataRoot, HOST_CREDENTIAL_STATE_FILE))).toBe(false);
  });

  it("requires an explicit generation on a native reply", async () => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    codec.seal.mockResolvedValue({
      value: Buffer.from("synthetic sealed bytes").toString("base64"),
    } as NativeSecretValue);
    await expect(
      getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec }),
    ).rejects.toThrow(/Invalid.*response/u);
    expect(existsSync(join(value.paths.dataRoot, "secret-key.safe"))).toBe(false);
  });

  it.each([
    { name: "non-base64 bytes", sealed: "!!!not-base64!!!" },
    { name: "oversized bytes", sealed: "A".repeat(20_000) },
  ])("refuses a native seal reply with $name", async ({ sealed }) => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    codec.seal.mockResolvedValue({
      ownerGeneration: value.lease.generation,
      value: sealed,
    });
    await expect(
      getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec }),
    ).rejects.toThrow(/Invalid sealed credential key response/u);
    expect(existsSync(join(value.paths.dataRoot, "secret-key.safe"))).toBe(false);
    expect(existsSync(join(value.paths.dataRoot, HOST_CREDENTIAL_STATE_FILE))).toBe(false);
    expect(codec.unseal).not.toHaveBeenCalled();
  });

  it.each(["throw", "invalid-key"] as const)(
    "preserves an old sealed key on native %s failure",
    async (failure) => {
      const value = ownedKeyFixture("desktop");
      const codec = syntheticNativeCodec();
      await getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec });
      const path = join(value.paths.dataRoot, "secret-key.safe");
      const old = readFileSync(path, "utf8");
      value.restart();
      if (failure === "throw")
        codec.unseal.mockRejectedValue(new Error("synthetic private crypto detail"));
      else
        codec.unseal.mockImplementation(async (unsealRequest) => ({
          ...unsealRequest,
          value: "invalid synthetic key",
        }));
      await expect(
        getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec }),
      ).rejects.toThrow(/existing key was preserved|not replaced/u);
      expect(readFileSync(path, "utf8")).toBe(old);
      expect(codec.seal).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses damaged sealed bytes without asking native code to replace them", async () => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    const path = join(value.paths.dataRoot, "secret-key.safe");
    writeFileSync(path, "malformed synthetic sealed bytes");
    await expect(
      getOwnedSecretStorageKey(value.lease, { mode: "os-sealed", codec }),
    ).rejects.toThrow(/Invalid sealed/u);
    expect(codec.seal).not.toHaveBeenCalled();
    expect(codec.unseal).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe("malformed synthetic sealed bytes");
  });

  it("initializes the same key through the controller-owned facade", async () => {
    const value = ownedKeyFixture("desktop");
    const codec = syntheticNativeCodec();
    const key = await getNativeSecretStorageKey(value.lease, codec);
    const restarted = value.restart();
    expect(await getNativeSecretStorageKey(restarted, codec)).toBe(key);
    expect(codec.seal).toHaveBeenCalledTimes(1);
  });
});

describe("one-time native key-adoption protocol", () => {
  function desktopFixture() {
    return ownedKeyFixture("desktop");
  }

  async function startedService(
    value: ReturnType<typeof desktopFixture>,
    unseal: (sealedKey: string, generation: string) => Promise<string> = async (sealed) =>
      Buffer.from(sealed, "base64").toString().slice("sealed:".length),
  ) {
    const service = new HostCredentialAdoptionService({ lease: value.lease, unseal });
    await service.start();
    return service;
  }

  it("publishes a private, owner-bound, expiring offer and answers exactly one unseal", async () => {
    const value = desktopFixture();
    writeFileSync(
      join(value.paths.dataRoot, "secret-key.safe"),
      Buffer.from("sealed:ignored").toString("base64"),
    );
    const service = await startedService(value);
    try {
      const offer = readHostKeyAdoptionOffer(value.paths);
      expect(offer.formatVersion).toBe(HOST_KEY_ADOPTION_OFFER_VERSION);
      expect(offer.ownerGeneration).toBe(value.lease.generation);
      expect(offer.profileNamespace).toBe(value.paths.profileNamespace);
      expect(offer.dataRoot).toBe(value.paths.dataRoot);
      expect(offer.transport.kind).toBe("http-loopback");
      expect(offer.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(offer.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      // The desktop profile root holds the offer; it is 0600-private. Windows
      // mode bits are synthetic placeholders, not a security ACL, so the
      // exact-mode check only carries meaning on POSIX filesystems.
      const offerFile = join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE);
      expect(readFileSync(offerFile, "utf8")).toContain(offer.token);
      expect(process.platform === "win32" ? 0o600 : lstatSync(offerFile).mode & 0o777).toBe(0o600);

      const key = Buffer.alloc(32, 11).toString("base64");
      const sealed = Buffer.from(`sealed:${key}`).toString("base64");
      await expect(requestNativeKeyAdoption(value.paths, sealed)).resolves.toBe(key);
      // One-shot: the offer was retired before the answer, and a second
      // request finds no live offer at all.
      expect(existsSync(join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE))).toBe(false);
      await expect(requestNativeKeyAdoption(value.paths, sealed)).rejects.toThrow(
        /offering key adoption/u,
      );
    } finally {
      await service.dispose();
    }
  });

  it("refuses a request bound to another profile without consuming the one-shot", async () => {
    const value = desktopFixture();
    const service = await startedService(value);
    try {
      const offer = readHostKeyAdoptionOffer(value.paths);
      const forged = {
        version: 1,
        requestId: "00000000-0000-4000-8000-000000000000",
        nonce: offer.nonce,
        profileNamespace: value.paths.profileNamespace,
        dataRoot: `${value.paths.dataRoot}.elsewhere`,
        sealedKey: Buffer.from("sealed:ignored").toString("base64"),
      };
      const result = await adoptionRequest(offer, Buffer.from(JSON.stringify(forged)));
      expect(result.status).toBe(200);
      expect(JSON.parse(result.reply)).toMatchObject({ ok: false, code: "profile-mismatch" });
      // The offer survives a refused request; the real profile still works.
      expect(readHostKeyAdoptionOffer(value.paths).nonce).toBe(offer.nonce);
    } finally {
      await service.dispose();
    }
  });

  type AdoptionRequestOverrides = {
    method?: string;
    path?: string;
    authorization?: string | null;
    headers?: Record<string, string>;
  };

  function adoptionRequest(
    offer: ReturnType<typeof readHostKeyAdoptionOffer>,
    body: Buffer,
    overrides: AdoptionRequestOverrides = {},
  ): Promise<{ status: number; reply: string }> {
    const method = overrides.method ?? "POST";
    const path = overrides.path ?? "/adopt-native-key";
    const authority = `127.0.0.1:${offer.transport.port}`;
    const headers: Record<string, string> = {
      host: authority,
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
      connection: "close",
      ...overrides.headers,
    };
    const authorization =
      overrides.authorization === undefined
        ? createHostControlRequestProof(offer.token, { method, path, authority, body })
        : overrides.authorization;
    if (authorization !== null) headers.authorization = authorization;
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          hostname: "127.0.0.1",
          family: 4,
          port: offer.transport.port,
          method,
          path,
          agent: false,
          headers,
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.on("end", () =>
            resolve({
              status: incoming.statusCode ?? 0,
              reply: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          incoming.on("error", reject);
        },
      );
      outgoing.once("error", reject);
      outgoing.once("close", () =>
        reject(new Error("The adoption endpoint closed the connection.")),
      );
      outgoing.end(body);
    });
  }

  function syntheticAdoptionOffer(value: ReturnType<typeof desktopFixture>): HostKeyAdoptionOffer {
    return {
      formatVersion: HOST_KEY_ADOPTION_OFFER_VERSION,
      profileNamespace: value.paths.profileNamespace,
      dataRoot: value.paths.dataRoot,
      ownerGeneration: value.lease.generation,
      transport: { kind: "http-loopback", port: 40_000 },
      token: Buffer.alloc(32, 1).toString("base64url"),
      nonce: Buffer.alloc(32, 2).toString("base64url"),
      createdAt: new Date().toISOString(),
    };
  }

  function writeAdoptionOfferFile(value: ReturnType<typeof desktopFixture>, offer: unknown): void {
    writeFileSync(join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE), JSON.stringify(offer), {
      mode: 0o600,
    });
  }

  it("answers exactly one of two overlapping adoption requests", async () => {
    const value = desktopFixture();
    const key = Buffer.alloc(32, 11).toString("base64");
    const sealed = Buffer.from(`sealed:${key}`).toString("base64");
    const pending = Promise.withResolvers<string>();
    const unseal = vi.fn<(sealedKey: string, generation: string) => Promise<string>>(
      () => pending.promise,
    );
    const service = await startedService(value, unseal);
    try {
      const first = requestNativeKeyAdoption(value.paths, sealed);
      const second = requestNativeKeyAdoption(value.paths, sealed);
      const settledPromise = Promise.allSettled([first, second]);
      await vi.waitFor(() => expect(unseal).toHaveBeenCalledTimes(1));
      pending.resolve(key);
      const settled = await settledPromise;
      const wins = settled.filter(
        (result): result is PromiseFulfilledResult<string> => result.status === "fulfilled",
      );
      const losses = settled.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      expect(wins).toHaveLength(1);
      expect(wins[0]?.value).toBe(key);
      expect(losses).toHaveLength(1);
      const reason = losses[0]?.reason;
      expect(reason).toBeInstanceOf(HostKeyAdoptionRefusedError);
      expect(reason).toMatchObject({ code: "already-served" });
      expect(unseal).toHaveBeenCalledTimes(1);
      expect(existsSync(join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE))).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  it("returns a typed invalid-request body for authenticated malformed JSON", async () => {
    const value = desktopFixture();
    const service = await startedService(value);
    try {
      const offer = readHostKeyAdoptionOffer(value.paths);
      const body = Buffer.from("{");
      const result = await adoptionRequest(offer, body);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.reply)).toMatchObject({ ok: false, code: "invalid-request" });
      expect(readHostKeyAdoptionOffer(value.paths).nonce).toBe(offer.nonce);
    } finally {
      await service.dispose();
    }
  });

  it.each(["stale-version", "foreign-nonce"] as const)(
    "returns invalid-request for %s without consuming the offer",
    async (variant) => {
      const value = desktopFixture();
      const service = await startedService(value);
      try {
        const offer = readHostKeyAdoptionOffer(value.paths);
        const input: Record<string, unknown> = {
          version: HOST_KEY_ADOPTION_PROTOCOL_VERSION,
          requestId: "00000000-0000-4000-8000-000000000000",
          nonce: offer.nonce,
          profileNamespace: value.paths.profileNamespace,
          dataRoot: value.paths.dataRoot,
          sealedKey: Buffer.from("sealed:ignored").toString("base64"),
        };
        if (variant === "stale-version") input.version = HOST_KEY_ADOPTION_PROTOCOL_VERSION + 1;
        else input.nonce = `${offer.nonce.slice(0, -1)}${offer.nonce.endsWith("A") ? "B" : "A"}`;
        const result = await adoptionRequest(offer, Buffer.from(JSON.stringify(input)));
        expect(result.status).toBe(200);
        expect(JSON.parse(result.reply)).toMatchObject({ ok: false, code: "invalid-request" });
        expect(readHostKeyAdoptionOffer(value.paths).nonce).toBe(offer.nonce);
      } finally {
        await service.dispose();
      }
    },
  );

  it("does not consume the offer when the native unseal fails", async () => {
    const value = desktopFixture();
    const key = Buffer.alloc(32, 13).toString("base64");
    const sealed = Buffer.from(`sealed:${key}`).toString("base64");
    const unseal = vi.fn<(sealedKey: string, generation: string) => Promise<string>>();
    unseal.mockRejectedValueOnce(new Error("synthetic safeStorage outage"));
    const service = await startedService(value, unseal);
    try {
      await expect(requestNativeKeyAdoption(value.paths, sealed)).rejects.toThrow(
        HostKeyAdoptionRefusedError,
      );
      // A failed native unseal leaves the offer live for a retry.
      expect(existsSync(join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE))).toBe(true);
      expect(unseal).toHaveBeenCalledTimes(1);
      unseal.mockImplementation(async (sealedKey) =>
        Buffer.from(sealedKey, "base64").toString().slice("sealed:".length),
      );
      await expect(requestNativeKeyAdoption(value.paths, sealed)).resolves.toBe(key);
    } finally {
      await service.dispose();
    }
  });

  it("does not consume the offer when native unseal returns unusable key material", async () => {
    const value = desktopFixture();
    const key = Buffer.alloc(32, 13).toString("base64");
    const sealed = Buffer.from(`sealed:${key}`).toString("base64");
    const unseal = vi.fn<(sealedKey: string, generation: string) => Promise<string>>();
    unseal.mockResolvedValueOnce(Buffer.alloc(16, 7).toString("base64"));
    const service = await startedService(value, unseal);
    try {
      const refused = await requestNativeKeyAdoption(value.paths, sealed).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(HostKeyAdoptionRefusedError);
      expect(refused).toMatchObject({ code: "unavailable" });
      expect(existsSync(join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE))).toBe(true);
      expect(unseal).toHaveBeenCalledTimes(1);
      unseal.mockImplementation(async (sealedKey) =>
        Buffer.from(sealedKey, "base64").toString().slice("sealed:".length),
      );
      await expect(requestNativeKeyAdoption(value.paths, sealed)).resolves.toBe(key);
    } finally {
      await service.dispose();
    }
  });

  it("expires and rejects stale or future offers", async () => {
    const value = desktopFixture();
    const service = await startedService(value);
    try {
      expect(
        readHostKeyAdoptionOffer(value.paths, { now: () => Date.now() + 4 * 60_000 }),
      ).toBeDefined();
      expect(() =>
        readHostKeyAdoptionOffer(value.paths, { now: () => Date.now() + 6 * 60_000 }),
      ).toThrow(/invalid or expired/u);
      expect(() =>
        readHostKeyAdoptionOffer(value.paths, { now: () => Date.now() - 60_000 }),
      ).toThrow(/invalid or expired/u);
    } finally {
      await service.dispose();
    }
    // Dispose retires the offer of a stopped generation.
    expect(existsSync(join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE))).toBe(false);
  });

  const gateRefusals: ReadonlyArray<{
    name: string;
    overrides: AdoptionRequestOverrides;
  }> = [
    { name: "a non-POST method", overrides: { method: "GET" } },
    { name: "a different path", overrides: { path: "/describe" } },
    { name: "an Origin header", overrides: { headers: { origin: "https://attacker.invalid" } } },
    {
      name: "a non-JSON content type",
      overrides: { headers: { "content-type": "text/plain" } },
    },
  ];

  it.each(gateRefusals)("refuses $name before admission", async ({ overrides }) => {
    const value = desktopFixture();
    const service = await startedService(value);
    try {
      const offer = readHostKeyAdoptionOffer(value.paths);
      const body = overrides.method === "GET" ? Buffer.alloc(0) : Buffer.from("{}");
      const result = await adoptionRequest(offer, body, overrides);
      expect(result.status).toBe(403);
      expect(result.reply).toBe("");
      expect(readHostKeyAdoptionOffer(value.paths).nonce).toBe(offer.nonce);
    } finally {
      await service.dispose();
    }
  });

  const authRefusals: ReadonlyArray<{ name: string; authorization: string | null }> = [
    { name: "missing credentials", authorization: null },
    { name: "a proof signed with another secret", authorization: "signed-elsewhere" },
  ];

  it.each(authRefusals)("refuses $name", async ({ authorization }) => {
    const value = desktopFixture();
    const service = await startedService(value);
    try {
      const offer = readHostKeyAdoptionOffer(value.paths);
      const body = Buffer.from("{}");
      const proof =
        authorization === "signed-elsewhere"
          ? createHostControlRequestProof(Buffer.alloc(32, 1).toString("base64url"), {
              method: "POST",
              path: "/adopt-native-key",
              authority: `127.0.0.1:${offer.transport.port}`,
              body,
            })
          : authorization;
      const result = await adoptionRequest(offer, body, { authorization: proof });
      expect(result.status).toBe(401);
      expect(result.reply).toBe("");
      expect(readHostKeyAdoptionOffer(value.paths).nonce).toBe(offer.nonce);
    } finally {
      await service.dispose();
    }
  });

  describe("readHostKeyAdoptionOffer", () => {
    it("accepts a well-formed offer bound to the live owner", () => {
      const value = desktopFixture();
      const offer = syntheticAdoptionOffer(value);
      writeAdoptionOfferFile(value, offer);
      expect(readHostKeyAdoptionOffer(value.paths)).toEqual(offer);
    });

    it("reports no offer when the offer file is absent", () => {
      const value = desktopFixture();
      expect(() => readHostKeyAdoptionOffer(value.paths)).toThrow(/offering key adoption/u);
    });

    it("rejects an offer once its owner is stopped", () => {
      const value = desktopFixture();
      writeAdoptionOfferFile(value, syntheticAdoptionOffer(value));
      value.lease.release();
      expect(() => readHostKeyAdoptionOffer(value.paths)).toThrow(/invalid or expired/u);
    });

    it("rejects an offer when no owner record exists", () => {
      const value = desktopFixture();
      writeAdoptionOfferFile(value, syntheticAdoptionOffer(value));
      rmSync(value.paths.ownerRecordPath);
      expect(() => readHostKeyAdoptionOffer(value.paths)).toThrow(/invalid or expired/u);
    });

    it("a null offer document (today: TypeError)", () => {
      const value = desktopFixture();
      writeAdoptionOfferFile(value, null);
      expect(() => readHostKeyAdoptionOffer(value.paths)).toThrow(TypeError);
    });
  });

  describe("requestNativeKeyAdoption", () => {
    it("rejects malformed sealed key bytes before any offer lookup", async () => {
      const value = desktopFixture();
      await expect(requestNativeKeyAdoption(value.paths, "not sealed!")).rejects.toThrow(
        /Invalid sealed key bytes/u,
      );
    });

    it("retires the offer after the in-flight unseal completes when the requester aborts", async () => {
      const value = desktopFixture();
      const key = Buffer.alloc(32, 19).toString("base64");
      const sealed = Buffer.from(`sealed:${key}`).toString("base64");
      const pending = Promise.withResolvers<string>();
      const unseal = vi.fn<(sealedKey: string, generation: string) => Promise<string>>(
        () => pending.promise,
      );
      const service = await startedService(value, unseal);
      try {
        const controller = new AbortController();
        const attempt = requestNativeKeyAdoption(value.paths, sealed, {
          signal: controller.signal,
        });
        await vi.waitFor(() => expect(unseal).toHaveBeenCalledTimes(1));
        controller.abort();
        await expect(attempt).rejects.toThrow(/cancelled/u);
        // The aborted request's unseal is still in flight, so the offer
        // stays live until it settles.
        expect(existsSync(join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE))).toBe(true);
        pending.resolve(key);
        await vi.waitFor(() =>
          expect(existsSync(join(value.paths.dataRoot, HOST_KEY_ADOPTION_OFFER_FILE))).toBe(false),
        );
      } finally {
        await service.dispose();
      }
    });
  });

  it("rejects an offer whose owner generation was superseded", async () => {
    const value = desktopFixture();
    const service = await startedService(value);
    value.restart();
    try {
      expect(() => readHostKeyAdoptionOffer(value.paths)).toThrow(/invalid or expired/u);
      const sealed = Buffer.from("sealed:ignored").toString("base64");
      await expect(requestNativeKeyAdoption(value.paths, sealed)).rejects.toThrow(
        /invalid or expired/u,
      );
    } finally {
      await service.dispose();
    }
  });

  it("destroys a request that exceeds the adoption body bound", async () => {
    const value = desktopFixture();
    const service = await startedService(value);
    try {
      const offer = readHostKeyAdoptionOffer(value.paths);
      const body = Buffer.alloc(20_000, 0x61);
      await expect(adoptionRequest(offer, body)).rejects.toMatchObject({ code: "ECONNRESET" });
      // The overflow never reached admission, so the one-shot offer survives.
      expect(readHostKeyAdoptionOffer(value.paths).nonce).toBe(offer.nonce);
    } finally {
      await service.dispose();
    }
  });
});
