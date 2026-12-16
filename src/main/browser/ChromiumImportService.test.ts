import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserCredentialInput } from "./BrowserCredentialStore";
import {
  BROWSER_IMPORT_ERROR_CODES,
  ChromiumImportService,
  type BrowserImportCookieDetails,
  type BrowserImportDatabase,
  type BrowserImportDatabaseFactory,
} from "./ChromiumImportService";

const browserRoots = {
  chrome: join("Google", "Chrome", "User Data"),
  edge: join("Microsoft", "Edge", "User Data"),
  brave: join("BraveSoftware", "Brave-Browser", "User Data"),
  chromium: join("Chromium", "User Data"),
} as const;

interface FixtureProfileOptions {
  browser: keyof typeof browserRoots;
  profile?: string;
  profileLabel?: string;
  passwords?: boolean;
  cookies?: boolean;
  encryptedKey?: Buffer;
  appBound?: boolean;
  wal?: boolean;
}

let fixtureRoot: string;

beforeEach(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), "poracode-chromium-import-test-"));
});

afterEach(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

describe("ChromiumImportService", () => {
  describe("listSources", () => {
    it("discovers Chrome, Edge, Brave, and Chromium profiles without exposing paths", async () => {
      await Promise.all(
        (Object.keys(browserRoots) as Array<keyof typeof browserRoots>).map((browser, index) =>
          createProfile({
            browser,
            profile: index === 0 ? "Default" : `Profile ${index}`,
            profileLabel: `${browser} profile`,
            passwords: true,
            cookies: true,
            appBound: browser === "chrome",
          }),
        ),
      );
      const { service } = createService({ databaseFactory: emptyDatabaseFactory() });

      const sources = await service.listSources();

      expect(sources.map((source) => source.browser).sort()).toEqual([
        "brave",
        "chrome",
        "chromium",
        "edge",
      ]);
      expect(sources.find((source) => source.browser === "chrome")).toMatchObject({
        profileLabel: "chrome profile",
        supportsPasswords: true,
        supportsCookies: true,
        hasAppBoundData: true,
      });
      for (const source of sources) {
        expect(source.id).toMatch(/^chromium-(brave|chrome|chromium|edge)-[a-f0-9]{20}$/u);
        expect(source.id).not.toContain("Default");
        expect(source).not.toHaveProperty("profilePath");
      }
    });
  });

  describe("importData", () => {
    it("imports v10/v11 passwords and cookies from read-only WAL snapshots", async () => {
      const key = randomBytes(32);
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      const wrappedKey = Buffer.from("wrapped-chromium-key");
      await createProfile({
        browser: "chrome",
        passwords: true,
        cookies: true,
        encryptedKey: Buffer.concat([Buffer.from("DPAPI"), wrappedKey]),
        wal: true,
      });
      const loginRows = [
        {
          origin_url: "https://example.test/login",
          action_url: "https://example.test/session",
          signon_realm: "https://example.test/",
          username_value: "alice",
          password_value: encryptChromiumValue("v10", key, Buffer.from("correct horse")),
          blacklisted_by_user: 0,
        },
      ];
      const cookieRows = [
        {
          host_key: ".example.test",
          name: "session",
          value: "",
          encrypted_value: encryptChromiumValue(
            "v11",
            key,
            Buffer.concat([
              createHash("sha256").update(".example.test").digest(),
              Buffer.from("cookie-value"),
            ]),
          ),
          path: "/account",
          expires_utc: 11_644_473_600_000_000 + expiresAt * 1_000_000,
          is_secure: 1,
          is_httponly: 1,
          samesite: 1,
        },
      ];
      const snapshotChecks: boolean[] = [];
      const databaseFactory = vi.fn<BrowserImportDatabaseFactory>((path, options) => {
        expect(options).toEqual({ readonly: true, fileMustExist: true });
        snapshotChecks.push(fileExistsSyncForTest(`${path}-wal`));
        return databaseFor(
          basename(path) === "Login Data" ? loginRows : cookieRows,
          basename(path) === "Cookies" ? 24 : undefined,
        );
      });
      const dpapiDecrypt = vi.fn<(encrypted: Buffer) => Promise<Buffer>>(async (encrypted) => {
        expect(encrypted).toEqual(wrappedKey);
        return key;
      });
      const { service, cookieSet, credentialUpsertMany } = createService({
        databaseFactory,
        dpapiDecrypt,
      });
      const [source] = await service.listSources();

      const result = await service.importData({
        sourceId: source!.id,
        passwords: true,
        cookies: true,
      });

      expect(result).toEqual({
        passwordsImported: 1,
        cookiesImported: 1,
        passwordsSkipped: 0,
        cookiesSkipped: 0,
        protectedItemsSkipped: 0,
        errors: [],
      });
      expect(dpapiDecrypt).toHaveBeenCalledOnce();
      expect(credentialUpsertMany).toHaveBeenCalledWith([
        {
          origin: "https://example.test/login",
          username: "alice",
          password: "correct horse",
          source: "Google Chrome — Default",
        },
      ]);
      expect(cookieSet).toHaveBeenCalledWith({
        url: "https://example.test/account",
        name: "session",
        value: "cookie-value",
        domain: ".example.test",
        path: "/account",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
        expirationDate: expiresAt,
      });
      expect(snapshotChecks).toEqual([true, true]);
      const snapshotParents = new Set(databaseFactory.mock.calls.map(([path]) => dirname(path)));
      expect(snapshotParents.size).toBe(1);
      for (const directory of snapshotParents) await expectPathMissing(directory);
    });

    it("skips expired source cookies so they cannot erase a current login", async () => {
      await createProfile({ browser: "chrome", cookies: true });
      const now = Math.floor(Date.now() / 1000);
      const row = {
        host_key: "example.test",
        name: "session",
        value: "source",
        encrypted_value: Buffer.alloc(0),
        path: "/",
        expires_utc: 0,
        is_secure: 1,
        is_httponly: 1,
        samesite: 1,
      };
      const { service, cookieSet } = createService({
        databaseFactory: () =>
          databaseFor([
            { ...row, expires_utc: 11_644_473_600_000_000 + (now - 60) * 1_000_000 },
            {
              ...row,
              name: "future",
              expires_utc: 11_644_473_600_000_000 + (now + 3600) * 1_000_000,
            },
            { ...row, name: "browser-session" },
          ]),
      });
      const [source] = await service.listSources();
      expect(
        await service.importData({ sourceId: source!.id, passwords: false, cookies: true }),
      ).toMatchObject({ cookiesImported: 2, cookiesSkipped: 1 });
      expect(cookieSet.mock.calls.map(([details]) => details.name)).toEqual([
        "future",
        "browser-session",
      ]);
    });

    it("reports a cookie flush failure without claiming a durable import", async () => {
      await createProfile({ browser: "chrome", cookies: true });
      const flushStore = vi
        .fn<() => Promise<void>>()
        .mockRejectedValue(new Error("Disk unavailable"));
      const { service, cookieSet } = createService({
        flushStore,
        databaseFactory: () =>
          databaseFor([
            {
              host_key: "example.test",
              name: "session",
              value: "source",
              expires_utc: 0,
              is_secure: 1,
            },
          ]),
      });
      const [source] = await service.listSources();
      expect(
        await service.importData({ sourceId: source!.id, passwords: false, cookies: true }),
      ).toMatchObject({
        cookiesImported: 0,
        cookiesSkipped: 1,
        errors: [BROWSER_IMPORT_ERROR_CODES.cookieWriteFailed],
      });
      expect(cookieSet).toHaveBeenCalledOnce();
      expect(flushStore).toHaveBeenCalledOnce();
    });

    it("reports a credential write failure without claiming a durable import", async () => {
      await createProfile({ browser: "chrome", passwords: true });
      const databaseFactory: BrowserImportDatabaseFactory = (path) =>
        databaseFor(
          basename(path) === "Login Data"
            ? [
                {
                  origin_url: "https://example.test/login",
                  username_value: "alice",
                  password_value: Buffer.from("legacy-dpapi-value"),
                  blacklisted_by_user: 0,
                },
              ]
            : [],
        );
      const dpapiDecrypt = vi.fn<(encrypted: Buffer) => Promise<Buffer>>(async () => {
        return Buffer.from("correct horse");
      });
      const { service, credentialUpsertMany } = createService({
        databaseFactory,
        dpapiDecrypt,
      });
      const [source] = await service.listSources();
      credentialUpsertMany.mockRejectedValue(new Error("Store unavailable"));

      const result = await service.importData({
        sourceId: source!.id,
        passwords: true,
        cookies: false,
      });

      expect(result).toEqual({
        passwordsImported: 0,
        cookiesImported: 0,
        passwordsSkipped: 1,
        cookiesSkipped: 0,
        protectedItemsSkipped: 0,
        errors: [BROWSER_IMPORT_ERROR_CODES.passwordWriteFailed],
      });
      expect(dpapiDecrypt).toHaveBeenCalledExactlyOnceWith(Buffer.from("legacy-dpapi-value"));
      expect(credentialUpsertMany).toHaveBeenCalledExactlyOnceWith([
        {
          origin: "https://example.test/login",
          username: "alice",
          password: "correct horse",
          source: "Google Chrome — Default",
        },
      ]);
    });

    it("preserves host-only Chromium cookies without broadening them to subdomains", async () => {
      await createProfile({ browser: "chromium", cookies: true });
      const databaseFactory: BrowserImportDatabaseFactory = () =>
        databaseFor([
          {
            host_key: "example.test",
            name: "host-only",
            value: "cookie-value",
            encrypted_value: Buffer.alloc(0),
            path: "/",
            expires_utc: 0,
            is_secure: 1,
            is_httponly: 0,
            samesite: 1,
          },
        ]);
      const { service, cookieSet } = createService({ databaseFactory });
      const [source] = await service.listSources();

      const result = await service.importData({
        sourceId: source!.id,
        passwords: false,
        cookies: true,
      });

      expect(result.cookiesImported).toBe(1);
      expect(cookieSet).toHaveBeenCalledWith({
        url: "https://example.test/",
        name: "host-only",
        value: "cookie-value",
        path: "/",
        secure: true,
        httpOnly: false,
        sameSite: "lax",
      });
    });

    it("skips partitioned Chromium cookies that Electron cannot preserve", async () => {
      await createProfile({ browser: "chrome", cookies: true });
      const databaseFactory: BrowserImportDatabaseFactory = (_path, _options) =>
        databaseFor(
          [
            {
              host_key: ".example.test",
              name: "partitioned",
              value: "cookie-value",
              encrypted_value: Buffer.alloc(0),
              path: "/",
              expires_utc: 0,
              is_secure: 1,
              is_httponly: 0,
              samesite: 0,
              top_frame_site_key: "https://top-level.test",
            },
          ],
          24,
        );
      const { service, cookieSet } = createService({ databaseFactory });
      const [source] = await service.listSources();

      const result = await service.importData({
        sourceId: source!.id,
        passwords: false,
        cookies: true,
      });

      expect(result.cookiesImported).toBe(0);
      expect(result.cookiesSkipped).toBe(1);
      expect(result.errors).toEqual([BROWSER_IMPORT_ERROR_CODES.partitionedCookieSkipped]);
      expect(cookieSet).not.toHaveBeenCalled();
    });

    it("counts v20 App-Bound values as protected without invoking DPAPI", async () => {
      await createProfile({
        browser: "edge",
        passwords: true,
        cookies: true,
        appBound: true,
      });
      const databaseFactory: BrowserImportDatabaseFactory = (path) =>
        databaseFor(
          basename(path) === "Login Data"
            ? [
                {
                  origin_url: "https://protected.test/",
                  username_value: "user",
                  password_value: Buffer.concat([Buffer.from("v20"), Buffer.alloc(32, 1)]),
                  blacklisted_by_user: 0,
                },
              ]
            : [
                {
                  host_key: ".protected.test",
                  name: "session",
                  value: "",
                  encrypted_value: Buffer.concat([Buffer.from("v20"), Buffer.alloc(32, 2)]),
                  path: "/",
                  expires_utc: 0,
                  is_secure: 1,
                  is_httponly: 1,
                  samesite: -1,
                },
              ],
        );
      const dpapiDecrypt = vi.fn<(encrypted: Buffer) => Promise<Buffer>>();
      const { service, cookieSet, credentialUpsertMany } = createService({
        databaseFactory,
        dpapiDecrypt,
      });
      const [source] = await service.listSources();

      const result = await service.importData({
        sourceId: source!.id,
        passwords: true,
        cookies: true,
      });

      expect(result).toEqual({
        passwordsImported: 0,
        cookiesImported: 0,
        passwordsSkipped: 1,
        cookiesSkipped: 1,
        protectedItemsSkipped: 2,
        errors: [BROWSER_IMPORT_ERROR_CODES.appBoundSkipped],
      });
      expect(dpapiDecrypt).not.toHaveBeenCalled();
      expect(credentialUpsertMany).not.toHaveBeenCalled();
      expect(cookieSet).not.toHaveBeenCalled();
    });

    it("skips secrets without calling DPAPI when key material is missing", async () => {
      await createProfile({ browser: "chrome", passwords: true, cookies: true });
      const key = randomBytes(32);
      const databaseFactory: BrowserImportDatabaseFactory = (path) =>
        databaseFor(
          basename(path) === "Login Data"
            ? [
                {
                  origin_url: "https://example.test/login",
                  username_value: "alice",
                  password_value: encryptChromiumValue("v10", key, Buffer.from("correct horse")),
                  blacklisted_by_user: 0,
                },
              ]
            : [
                {
                  host_key: ".example.test",
                  name: "session",
                  value: "",
                  encrypted_value: encryptChromiumValue("v11", key, Buffer.from("cookie-value")),
                  path: "/",
                  expires_utc: 0,
                  is_secure: 1,
                  is_httponly: 1,
                  samesite: 1,
                },
              ],
        );
      const dpapiDecrypt = vi.fn<(encrypted: Buffer) => Promise<Buffer>>();
      const { service, cookieSet, credentialUpsertMany } = createService({
        databaseFactory,
        dpapiDecrypt,
      });
      const [source] = await service.listSources();

      const result = await service.importData({
        sourceId: source!.id,
        passwords: true,
        cookies: true,
      });

      expect(result).toEqual({
        passwordsImported: 0,
        cookiesImported: 0,
        passwordsSkipped: 1,
        cookiesSkipped: 1,
        protectedItemsSkipped: 0,
        errors: [BROWSER_IMPORT_ERROR_CODES.legacyKeyFailed],
      });
      expect(dpapiDecrypt).not.toHaveBeenCalled();
      expect(credentialUpsertMany).not.toHaveBeenCalled();
      expect(cookieSet).not.toHaveBeenCalled();
    });

    it("rejects path-like source IDs instead of resolving caller-controlled paths", async () => {
      await createProfile({ browser: "brave", passwords: true, cookies: true });
      const databaseFactory = vi.fn<BrowserImportDatabaseFactory>();
      const { service, cookieSet, credentialUpsertMany } = createService({ databaseFactory });

      const result = await service.importData({
        sourceId: "../../Google/Chrome/User Data/Default",
        passwords: true,
        cookies: true,
      });

      expect(result.errors).toEqual([BROWSER_IMPORT_ERROR_CODES.sourceNotFound]);
      expect(databaseFactory).not.toHaveBeenCalled();
      expect(cookieSet).not.toHaveBeenCalled();
      expect(credentialUpsertMany).not.toHaveBeenCalled();
    });

    it("reports database errors cleanly when the native hostdb-writer binary fails", async () => {
      await createProfile({ browser: "chrome", passwords: true, cookies: true });
      const cookieSet = vi.fn<(details: BrowserImportCookieDetails) => Promise<void>>(
        async () => {},
      );
      const credentialUpsertMany = vi.fn<(inputs: readonly BrowserCredentialInput[]) => unknown>();
      const service = new ChromiumImportService(
        { cookies: { set: cookieSet, flushStore: async () => {} } },
        { upsertMany: credentialUpsertMany } as never,
        {
          localAppData: fixtureRoot,
          tempRoot: fixtureRoot,
          platform: "win32",
          hostDbWriterBinary: join(fixtureRoot, "missing-poracode-hostdb-writer"),
        },
      );
      const [source] = await service.listSources();

      const result = await service.importData({
        sourceId: source!.id,
        passwords: true,
        cookies: true,
      });

      expect(result).toEqual({
        passwordsImported: 0,
        cookiesImported: 0,
        passwordsSkipped: 0,
        cookiesSkipped: 0,
        protectedItemsSkipped: 0,
        errors: [
          BROWSER_IMPORT_ERROR_CODES.passwordDatabaseFailed,
          BROWSER_IMPORT_ERROR_CODES.cookieDatabaseFailed,
        ],
      });
      expect(cookieSet).not.toHaveBeenCalled();
      expect(credentialUpsertMany).not.toHaveBeenCalled();
    });
  });
});

async function createProfile(options: FixtureProfileOptions): Promise<void> {
  const profile = options.profile ?? "Default";
  const userDataPath = join(fixtureRoot, browserRoots[options.browser]);
  const profilePath = join(userDataPath, profile);
  await mkdir(join(profilePath, "Network"), { recursive: true });
  const localState = {
    profile: { info_cache: { [profile]: { name: options.profileLabel ?? profile } } },
    os_crypt: {
      ...(options.encryptedKey ? { encrypted_key: options.encryptedKey.toString("base64") } : {}),
      ...(options.appBound
        ? { app_bound_encrypted_key: Buffer.from("APPBprotected").toString("base64") }
        : {}),
    },
  };
  await writeFile(join(userDataPath, "Local State"), JSON.stringify(localState));
  if (options.passwords) {
    const path = join(profilePath, "Login Data");
    await writeFile(path, "fixture");
    if (options.wal) await writeFile(`${path}-wal`, "wal");
  }
  if (options.cookies) {
    const path = join(profilePath, "Network", "Cookies");
    await writeFile(path, "fixture");
    if (options.wal) await writeFile(`${path}-wal`, "wal");
  }
}

function createService(options: {
  databaseFactory: BrowserImportDatabaseFactory;
  dpapiDecrypt?: (encrypted: Buffer) => Promise<Buffer>;
  flushStore?: () => Promise<void>;
}) {
  const cookieSet = vi.fn<(details: BrowserImportCookieDetails) => Promise<void>>(async () => {});
  const credentialUpsertMany = vi.fn<(inputs: readonly BrowserCredentialInput[]) => unknown>(
    (inputs) => ({ saved: inputs.map(() => ({ id: "credential-id" })), failed: 0 }),
  );
  const service = new ChromiumImportService(
    { cookies: { set: cookieSet, flushStore: options.flushStore ?? (async () => {}) } },
    { upsertMany: credentialUpsertMany } as never,
    {
      localAppData: fixtureRoot,
      tempRoot: fixtureRoot,
      platform: "win32",
      databaseFactory: options.databaseFactory,
      ...(options.dpapiDecrypt ? { dpapiDecrypt: options.dpapiDecrypt } : {}),
    },
  );
  return { service, cookieSet, credentialUpsertMany };
}

function emptyDatabaseFactory(): BrowserImportDatabaseFactory {
  return () => databaseFor([]);
}

function databaseFor(rows: unknown[], version?: number): BrowserImportDatabase {
  return {
    prepare: (sql) => ({
      all: () => (sql.includes("FROM meta") && version !== undefined ? [{ value: version }] : rows),
    }),
    close: vi.fn<() => void>(),
  };
}

function encryptChromiumValue(version: "v10" | "v11", key: Buffer, plaintext: Buffer): Buffer {
  const nonce = Buffer.alloc(12, version === "v10" ? 10 : 11);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from(version), nonce, ciphertext, cipher.getAuthTag()]);
}

function fileExistsSyncForTest(path: string): boolean {
  return existsSync(path);
}

async function expectPathMissing(path: string): Promise<void> {
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
}
