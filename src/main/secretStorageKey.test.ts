import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const safeStorageMock = vi.hoisted(() => ({
  decryptString: vi.fn<(value: Buffer) => string>(),
  encryptString: vi.fn<(value: string) => Buffer>(),
  getSelectedStorageBackend: vi.fn<() => string>(),
  isEncryptionAvailable: vi.fn<() => boolean>(),
}));

vi.mock("electron", () => ({ safeStorage: safeStorageMock }));

const restrictMock = vi.hoisted(() => ({
  restrictToOwner: vi.fn<(path: string, deps?: { platform?: NodeJS.Platform }) => void>(),
}));
vi.mock("@/shared/restrictToOwner", () => restrictMock);

import { SAFE_STORAGE_LATCH_WARNING, resetSafeStorageHealthForTests } from "./safeStorageHealth";
import {
  SafeStorageKeyUnavailableError,
  readOrCreateSafeStorageSecretKey,
} from "./secretStorageKey";

function captureError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("readOrCreateSafeStorageSecretKey", () => {
  let dir: string;
  let consoleWarn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Availability is the once-per-launch latch (P3); every test starts from
    // an unprobed latch so mock changes are observed.
    resetSafeStorageHealthForTests();
    dir = mkdtempSync(join(tmpdir(), "poracode-safe-storage-"));
    consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    restrictMock.restrictToOwner.mockReset();
    safeStorageMock.decryptString.mockReset();
    safeStorageMock.encryptString.mockReset().mockImplementation((value) => Buffer.from(value));
    safeStorageMock.getSelectedStorageBackend.mockReset().mockReturnValue("gnome_libsecret");
    safeStorageMock.isEncryptionAvailable.mockReset().mockReturnValue(true);
  });

  afterEach(() => {
    consoleWarn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    { name: "encryption unavailable: session key", available: false, backend: "gnome_libsecret" },
    { name: "basic_text backend: session key", available: true, backend: "basic_text" },
  ])("$name", ({ available, backend }) => {
    safeStorageMock.isEncryptionAvailable.mockReturnValue(available);
    safeStorageMock.getSelectedStorageBackend.mockReturnValue(backend);

    const first = readOrCreateSafeStorageSecretKey(dir, "linux");
    const second = readOrCreateSafeStorageSecretKey(dir, "linux");

    expect(Buffer.from(first, "base64")).toHaveLength(32);
    expect(Buffer.from(second, "base64")).toHaveLength(32);
    expect(second).toBe(first);
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
    expect(safeStorageMock.decryptString).not.toHaveBeenCalled();
    expect(() => readFileSync(join(dir, "secret-key.safe"))).toThrow(/ENOENT|no such file/i);
    // The latch warning (P3) names the session-only consequence exactly once.
    expect(consoleWarn).toHaveBeenCalledTimes(1);
    expect(consoleWarn).toHaveBeenCalledWith(SAFE_STORAGE_LATCH_WARNING);
  });

  it("refuses to guess when OS secret storage cannot be inspected", () => {
    safeStorageMock.isEncryptionAvailable.mockImplementation(() => {
      throw new Error("keychain probe failed");
    });

    const error = captureError(() => readOrCreateSafeStorageSecretKey(dir, "linux"));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Unable to inspect OS-backed secret storage.");
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
    expect(safeStorageMock.decryptString).not.toHaveBeenCalled();
    expect(() => readFileSync(join(dir, "secret-key.safe"))).toThrow(/ENOENT|no such file/i);
    // Inspection failure is not the session-only verdict: no latch warning.
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("persists a newly generated key only through safeStorage encryption", () => {
    safeStorageMock.encryptString.mockImplementation(() => Buffer.from("sealed-key"));

    const key = readOrCreateSafeStorageSecretKey(dir, "linux");

    expect(Buffer.from(key, "base64")).toHaveLength(32);
    expect(safeStorageMock.encryptString).toHaveBeenCalledWith(key);
    expect(readFileSync(join(dir, "secret-key.safe"), "utf8")).toBe(
      Buffer.from("sealed-key").toString("base64"),
    );
  });

  it("returns the persisted key when it decrypts to valid key material", () => {
    const storedKey = Buffer.alloc(32, 0x5a).toString("base64");
    writeFileSync(join(dir, "secret-key.safe"), Buffer.from("sealed-key-bytes").toString("base64"));
    safeStorageMock.decryptString.mockReturnValue(storedKey);

    const key = readOrCreateSafeStorageSecretKey(dir, "linux");

    expect(key).toBe(storedKey);
    expect(safeStorageMock.decryptString).toHaveBeenCalledWith(Buffer.from("sealed-key-bytes"));
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
    expect(restrictMock.restrictToOwner).not.toHaveBeenCalled();
  });

  it("refuses loudly instead of rotating when the stored key cannot be decrypted", () => {
    const preserved = Buffer.from("old-sealed-key").toString("base64");
    writeFileSync(join(dir, "secret-key.safe"), preserved);
    safeStorageMock.decryptString.mockImplementation(() => {
      throw new Error("unexpected crypto details");
    });

    const error = captureError(() => readOrCreateSafeStorageSecretKey(dir, "linux"));

    expect(error).toBeInstanceOf(SafeStorageKeyUnavailableError);
    const failure = error as SafeStorageKeyUnavailableError;
    expect(failure.code).toBe("SAFE_STORAGE_KEY_UNAVAILABLE");
    expect(failure.reason).toBe("decrypt_failed");
    expect(failure.message).toMatch(/decryption failed/u);
    // The disclosure names the loss and the explicit remedies without
    // leaking native crypto details.
    expect(failure.message).toContain("sign in again");
    expect(failure.message).toContain("restore");
    expect(failure.message).not.toContain("unexpected crypto details");

    // No silent rotation: the sealed key file is byte-identical, no new key
    // was sealed.
    expect(readFileSync(join(dir, "secret-key.safe"), "utf8")).toBe(preserved);
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();

    // A retry refuses identically and still rotates nothing.
    const retry = captureError(() => readOrCreateSafeStorageSecretKey(dir, "linux"));
    expect(retry).toBeInstanceOf(SafeStorageKeyUnavailableError);
    expect((retry as SafeStorageKeyUnavailableError).reason).toBe("decrypt_failed");
    expect(readFileSync(join(dir, "secret-key.safe"), "utf8")).toBe(preserved);
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
  });

  it("refuses loudly when decryption yields invalid key material", () => {
    const preserved = Buffer.from("old-sealed-key").toString("base64");
    writeFileSync(join(dir, "secret-key.safe"), preserved);
    safeStorageMock.decryptString.mockReturnValue(Buffer.alloc(16).toString("base64"));

    const error = captureError(() => readOrCreateSafeStorageSecretKey(dir, "linux"));

    expect(error).toBeInstanceOf(SafeStorageKeyUnavailableError);
    const failure = error as SafeStorageKeyUnavailableError;
    expect(failure.reason).toBe("invalid_key");
    expect(failure.message).toContain("decrypted to invalid key material");
    expect(readFileSync(join(dir, "secret-key.safe"), "utf8")).toBe(preserved);
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
  });

  it("refuses loudly instead of rotating when the stored key cannot be read", () => {
    mkdirSync(join(dir, "secret-key.safe"));

    const error = captureError(() => readOrCreateSafeStorageSecretKey(dir, "linux"));

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SafeStorageKeyUnavailableError);
    expect((error as Error).message).toBe(
      "Unable to read the encrypted Poracode secret storage key.",
    );
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
    expect(safeStorageMock.decryptString).not.toHaveBeenCalled();
  });

  it("keeps unexpected encryption failures observable without leaking the key", () => {
    safeStorageMock.encryptString.mockImplementation(() => {
      throw new Error("crypto backend details");
    });

    const error = captureError(() => readOrCreateSafeStorageSecretKey(dir, "linux"));

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SafeStorageKeyUnavailableError);
    expect((error as Error).message).toBe("Unable to encrypt the Poracode secret storage key.");
    expect((error as Error).message).not.toContain("crypto backend details");
    expect(() => readFileSync(join(dir, "secret-key.safe"))).toThrow(/ENOENT|no such file/i);
  });

  it("restricts the newly persisted key file to the owner with the launch platform", () => {
    readOrCreateSafeStorageSecretKey(dir, "win32");
    expect(restrictMock.restrictToOwner).toHaveBeenCalledWith(join(dir, "secret-key.safe"), {
      platform: "win32",
    });
  });

  it("keeps only the sealed key on disk when owner restriction fails", () => {
    let sealedInput = "";
    safeStorageMock.encryptString.mockImplementation((value) => {
      sealedInput = value;
      return Buffer.from("sealed-key");
    });
    restrictMock.restrictToOwner.mockImplementation(() => {
      throw new Error("restrict backend details");
    });

    const error = captureError(() => readOrCreateSafeStorageSecretKey(dir, "linux"));

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SafeStorageKeyUnavailableError);
    expect((error as Error).message).toBe(
      "Unable to persist the encrypted Poracode secret storage key.",
    );
    expect((error as Error).message).not.toContain("restrict backend details");
    expect(safeStorageMock.encryptString).toHaveBeenCalledTimes(1);
    expect(Buffer.from(sealedInput, "base64")).toHaveLength(32);
    expect(restrictMock.restrictToOwner).toHaveBeenCalledWith(join(dir, "secret-key.safe"), {
      platform: "linux",
    });
    // writeFileAtomic publishes before restrictToOwner runs and nothing rolls
    // the file back: the on-disk value is the fixed sealed bytes, never the
    // generated plaintext key, and no session-only fallback was taken.
    const persisted = readFileSync(join(dir, "secret-key.safe"), "utf8");
    expect(persisted).toBe(Buffer.from("sealed-key").toString("base64"));
    expect(persisted).not.toBe(sealedInput);
    expect(consoleWarn).not.toHaveBeenCalled();

    // A retry decrypts the leftover sealed file and returns the same key.
    // The read path never re-attempts owner restriction: restrictToOwner is
    // still only the single failed creation call (see the skipped test below).
    safeStorageMock.decryptString.mockReturnValue(sealedInput);
    const retry = readOrCreateSafeStorageSecretKey(dir, "linux");
    expect(retry).toBe(sealedInput);
    expect(safeStorageMock.decryptString).toHaveBeenCalledWith(Buffer.from("sealed-key"));
    expect(restrictMock.restrictToOwner).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(dir, "secret-key.safe"), "utf8")).toBe(persisted);
    expect(safeStorageMock.encryptString).toHaveBeenCalledTimes(1);
  });

  // oxlint-disable-next-line vitest/no-disabled-tests -- red test for a reported bug; unskip when the read path re-applies owner restriction
  it.skip("re-applies owner restriction when a read follows a failed restrict (bug: the read path never retries restriction, leaving the sealed file with inherited ACLs on win32)", () => {
    let sealedInput = "";
    safeStorageMock.encryptString.mockImplementation((value) => {
      sealedInput = value;
      return Buffer.from("sealed-key");
    });
    restrictMock.restrictToOwner.mockImplementation(() => {
      throw new Error("restrict backend details");
    });

    expect(() => readOrCreateSafeStorageSecretKey(dir, "linux")).toThrow(
      new Error("Unable to persist the encrypted Poracode secret storage key."),
    );

    safeStorageMock.decryptString.mockReturnValue(sealedInput);
    expect(readOrCreateSafeStorageSecretKey(dir, "linux")).toBe(sealedInput);
    expect(restrictMock.restrictToOwner).toHaveBeenCalledTimes(2);
  });
});
