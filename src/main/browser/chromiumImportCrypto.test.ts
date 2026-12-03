import { createCipheriv } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
const command = vi.hoisted(() => vi.fn<(...args: unknown[]) => void>());
vi.mock("node:child_process", () => ({ execFile: command }));
import {
  decryptChromiumCbc,
  decryptChromiumGcm,
  decryptChromiumLinuxCbc,
  deriveChromiumCbcKey,
  readChromiumKeychainPassword,
  readChromiumKeyringPassword,
} from "./chromiumImportCrypto";

beforeEach(() => {
  command.mockReset();
});
const chrome = {
  application: "chrome",
  walletFolder: "Chrome Keys",
  walletKey: "Chrome Safe Storage",
};

describe("Chromium native secret readers", () => {
  it("reads only the selected macOS service and preserves password whitespace", async () => {
    command.mockImplementation((_cmd, _args, _options, callback) => {
      (callback as (error: Error | null, result: string) => void)(null, " fixture-secret \n");
    });
    expect(await readChromiumKeychainPassword("Brave Safe Storage")).toBe(" fixture-secret ");
    expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
      "/usr/bin/security",
      ["find-generic-password", "-w", "-s", "Brave Safe Storage"],
    ]);
  });

  it("uses Secret Service without probing KWallet when it succeeds", async () => {
    command.mockImplementation((_cmd, _args, _options, callback) => {
      (callback as (error: Error | null, result: string) => void)(null, "fixture-secret\n");
    });
    expect(await readChromiumKeyringPassword(chrome)).toBe("fixture-secret");
    expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
      "secret-tool",
      ["lookup", "application", "chrome"],
    ]);
  });

  it("falls back to read-only KDE wallet queries without creating keys", async () => {
    command.mockImplementation((cmd, _args, _options, callback) => {
      const reply = callback as (error: Error | null, result: string) => void;
      if (cmd === "secret-tool") reply(new Error("Secret Service unavailable"), "");
      else reply(null, cmd === "dbus-send" ? "kdewallet\n" : "wallet-secret\n");
    });
    expect(await readChromiumKeyringPassword(chrome)).toBe("wallet-secret");
    expect(command.mock.calls.map((args) => args.slice(0, 2))).toEqual([
      ["secret-tool", ["lookup", "application", "chrome"]],
      [
        "dbus-send",
        [
          "--session",
          "--print-reply=literal",
          "--dest=org.kde.kwalletd6",
          "/modules/kwalletd6",
          "org.kde.KWallet.networkWallet",
        ],
      ],
      [
        "kwallet-query",
        ["--read-password", "Chrome Safe Storage", "--folder", "Chrome Keys", "kdewallet"],
      ],
    ]);
  });

  it("reports an unavailable key without disclosing native stderr", async () => {
    command.mockImplementation((_cmd, _args, _options, callback) => {
      (callback as (error: Error | null, result: string) => void)(
        new Error("private native details"),
        "",
      );
    });
    await expect(readChromiumKeyringPassword(chrome)).rejects.toThrow(
      "Browser safe-storage key is unavailable.",
    );
    expect(command).toHaveBeenCalledTimes(4);
  });

  it("retains Chromium's Linux empty-password compatibility key", () => {
    const key = Buffer.from("d0d0ec9c7d77d43ac54187fa4818d17f", "hex");
    expect(deriveChromiumCbcKey("", "linux")).toEqual(key);
    const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    const encrypted = Buffer.concat([cipher.update("legacy-value", "utf8"), cipher.final()]);
    expect(
      decryptChromiumLinuxCbc(encrypted, deriveChromiumCbcKey("wrong-key", "linux")).toString(),
    ).toBe("legacy-value");
    expect(decryptChromiumLinuxCbc(encrypted, null).toString()).toBe("legacy-value");
  });
});

describe("decryptChromiumGcm", () => {
  const key = Buffer.from(
    "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    "hex",
  );
  const nonce = Buffer.from("000102030405060708090a0b", "hex");

  function sealed(plaintext: string): Buffer {
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    return Buffer.concat([
      nonce,
      cipher.update(plaintext, "utf8"),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
  }

  it("decrypts a payload sealed with the same AES-256-GCM key and nonce", () => {
    expect(decryptChromiumGcm(sealed("synthetic-gcm-value"), key)).toEqual(
      Buffer.from("synthetic-gcm-value", "utf8"),
    );
  });

  it("decrypts an empty plaintext at the minimum payload size", () => {
    expect(decryptChromiumGcm(sealed(""), key)).toEqual(Buffer.alloc(0));
  });

  it("rejects a payload shorter than nonce plus tag", () => {
    const payload = sealed("synthetic-gcm-value");
    expect(() => decryptChromiumGcm(payload.subarray(0, 12 + 16 - 1), key)).toThrow(
      "Invalid Chromium AES-GCM payload",
    );
  });

  it("rejects a tampered authentication tag", () => {
    const payload = sealed("synthetic-gcm-value");
    payload[payload.length - 1] = (payload[payload.length - 1] ?? 0) ^ 0xff;
    expect(() => decryptChromiumGcm(payload, key)).toThrow(
      /unable to authenticate data|bad decrypt/i,
    );
  });
});

describe("decryptChromiumCbc", () => {
  it("rejects an empty payload", () => {
    expect(() => decryptChromiumCbc(Buffer.alloc(0), Buffer.alloc(16, 0x20))).toThrow(
      "Invalid Chromium CBC payload",
    );
  });

  it("rejects a payload that is not a whole number of AES blocks", () => {
    expect(() => decryptChromiumCbc(Buffer.alloc(20, 0x11), Buffer.alloc(16, 0x20))).toThrow(
      "Invalid Chromium CBC payload",
    );
  });
});
