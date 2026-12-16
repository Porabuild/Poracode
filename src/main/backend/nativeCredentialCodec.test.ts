import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeSecretValue } from "@/shared/hostCredentialProtocol";
import type { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { resetSafeStorageHealthForTests } from "../safeStorageHealth";
import {
  createNativeCredentialUnsealer,
  resolveNativeCredentialMode,
  transformNativeCredentialKey,
} from "./nativeCredentialCodec";

const native = vi.hoisted(() => ({
  available: vi.fn<() => boolean>(),
  backend: vi.fn<() => string>(),
  seal: vi.fn<(value: string) => Buffer>(),
  unseal: vi.fn<(value: Buffer) => string>(),
}));
vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: native.available,
    getSelectedStorageBackend: native.backend,
    encryptString: native.seal,
    decryptString: native.unseal,
  },
}));

const key = Buffer.alloc(32, 7).toString("base64");
const sealed = Buffer.from("synthetic-sealed-key");
const generation = "synthetic-owner-generation";

beforeEach(() => {
  // The availability verdict is latched once per process (P3); every test
  // starts from an unprobed latch so mock changes are observed.
  resetSafeStorageHealthForTests();
  native.available.mockReset().mockReturnValue(true);
  native.backend.mockReset().mockReturnValue("gnome_libsecret");
  native.seal.mockReset().mockReturnValue(sealed);
  native.unseal.mockReset().mockReturnValue(key);
});

describe("native credential byte codec", () => {
  it("rejects an unknown callback operation before using native storage", () => {
    expect(() =>
      transformNativeCredentialKey(
        "unknown" as "seal",
        { ownerGeneration: generation, value: key },
        generation,
      ),
    ).toThrow("Unknown credential callback operation");
    expect(native.unseal).not.toHaveBeenCalled();
    expect(native.seal).not.toHaveBeenCalled();
  });

  it("round-trips only bytes and the same generation through the native boundary", () => {
    const result = transformNativeCredentialKey(
      "seal",
      { ownerGeneration: generation, value: key },
      generation,
      "darwin",
    );
    expect(result).toEqual({ ownerGeneration: generation, value: sealed.toString("base64") });
    expect(native.seal).toHaveBeenCalledExactlyOnceWith(key);
    expect(transformNativeCredentialKey("unseal", result, generation, "darwin")).toEqual({
      ownerGeneration: generation,
      value: key,
    });
    expect(native.unseal).toHaveBeenCalledExactlyOnceWith(sealed);
  });

  it.each([undefined, "", "another-generation"])(
    "rejects generation %s before using the OS store",
    (ownerGeneration) => {
      const request = { ownerGeneration, value: key } as NativeSecretValue;
      expect(() => transformNativeCredentialKey("seal", request, generation)).toThrow(
        "another owner generation",
      );
      expect(native.available).not.toHaveBeenCalled();
      expect(native.seal).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "rejects empty unsealed key bytes", value: "" },
    { name: "rejects non-base64 unsealed key bytes", value: "not-base64" },
    { name: "rejects a short decoded unsealed key", value: Buffer.alloc(31).toString("base64") },
  ])("$name", ({ value }) => {
    expect(() =>
      transformNativeCredentialKey("seal", { ownerGeneration: generation, value }, generation),
    ).toThrow("Invalid credential callback bytes");
    expect(native.seal).not.toHaveBeenCalled();
  });

  it("does not use Linux basic_text as persistent OS encryption", () => {
    native.backend.mockReturnValue("basic_text");
    expect(resolveNativeCredentialMode("linux")).toBe("session-only");
    expect(() =>
      transformNativeCredentialKey(
        "seal",
        { ownerGeneration: generation, value: key },
        generation,
        "linux",
      ),
    ).toThrow("unavailable");
    expect(native.seal).not.toHaveBeenCalled();
  });

  it("reports unavailable storage as session-only, and inspection failure as an error", () => {
    native.available.mockReturnValue(false);
    expect(resolveNativeCredentialMode()).toBe("session-only");
    // The latch holds the verdict for the whole launch, so a changed backend
    // is only observed after an explicit reset (as at process start).
    resetSafeStorageHealthForTests();
    native.available.mockImplementation(() => {
      throw new Error("synthetic keychain error");
    });
    expect(() => resolveNativeCredentialMode()).toThrow("Unable to inspect");
  });

  it("refuses malformed unseal output without generating a replacement", () => {
    native.unseal.mockReturnValue("invalid");
    expect(() =>
      transformNativeCredentialKey(
        "unseal",
        { ownerGeneration: generation, value: sealed.toString("base64") },
        generation,
      ),
    ).toThrow("Invalid OS-backed credential key result");
    expect(native.seal).not.toHaveBeenCalled();
  });

  it("contains native errors without echoing key material", () => {
    native.unseal.mockImplementation(() => {
      throw new Error(`synthetic diagnostic with ${key}`);
    });
    expect(() =>
      transformNativeCredentialKey(
        "unseal",
        { ownerGeneration: generation, value: sealed.toString("base64") },
        generation,
      ),
    ).toThrow(/^OS-backed credential key operation failed\.$/);
    expect(native.seal).not.toHaveBeenCalled();
  });

  describe("createNativeCredentialUnsealer", () => {
    function stubLease() {
      const assertedGenerations: string[] = [];
      const lease = {
        generation,
        assertActive(expected: string = generation) {
          assertedGenerations.push(expected);
          if (expected !== generation) {
            throw new Error("The Poracode owner generation is no longer active.");
          }
        },
      } as unknown as HostOwnerLease;
      return { lease, assertedGenerations };
    }

    it("unseals a staged key for the owning generation", async () => {
      const { lease, assertedGenerations } = stubLease();
      const unseal = createNativeCredentialUnsealer(lease, "darwin");

      await expect(unseal(sealed.toString("base64"), generation)).resolves.toBe(key);

      expect(native.unseal).toHaveBeenCalledExactlyOnceWith(sealed);
      expect(assertedGenerations).toEqual([generation, generation]);
    });

    it("refuses a staged key tagged for another owner generation", async () => {
      const { lease } = stubLease();
      const unseal = createNativeCredentialUnsealer(lease, "darwin");

      await expect(unseal(sealed.toString("base64"), "another-generation")).rejects.toThrow(
        "The credential callback belongs to another owner generation.",
      );

      expect(native.unseal).not.toHaveBeenCalled();
    });
  });
});
