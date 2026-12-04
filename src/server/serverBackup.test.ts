import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it, vi } from "vitest";
import { restrictToOwner } from "@/shared/restrictToOwner";
import { LATEST_SCHEMA_VERSION } from "@/host/db/migrations";
import { resolveHostRootPaths } from "@/backend/ownership/hostRootPaths";
import {
  SERVER_BACKUP_RECEIPT_FILE,
  SERVER_BACKUP_RECEIPT_VERSION,
  createHostDataBackup,
} from "./serverBackup";

vi.mock("@/shared/restrictToOwner", () => ({ restrictToOwner: vi.fn<(path: string) => void>() }));

const fixtures: string[] = [];
const writers: InstanceType<typeof Database>[] = [];

afterAll(() => {
  for (const writer of writers) if (writer.open) writer.close();
  for (const path of fixtures) rmSync(path, { recursive: true, force: true });
});

interface BackupFixture {
  readonly root: string;
  readonly namespace: string;
  readonly dataRoot: string;
  readonly secretKeyValue: string;
  readonly writer: InstanceType<typeof Database>;
}

/**
 * Build an owned-root-shaped fixture with a live WAL database (the writer
 * connection stays open) so the backup proves its online-snapshot behavior.
 */
function buildBackupFixture(): BackupFixture {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "poracode-backup-"));
  fixtures.push(root);
  const namespace = join(root, "profile");
  mkdirSync(namespace, { recursive: true, mode: 0o700 });
  const paths = resolveHostRootPaths(namespace);
  mkdirSync(paths.dataRoot, { recursive: true, mode: 0o700 });
  const secretKeyValue = Buffer.alloc(32, 11).toString("base64");

  const privateWrite = (path: string, content: string): void => {
    writeFileSync(path, content, "utf8");
    chmodSync(path, 0o600);
  };
  privateWrite(
    join(paths.dataRoot, "host-root.json"),
    `${JSON.stringify({
      layoutVersion: 1,
      profileNamespace: paths.profileNamespace,
      dataRoot: paths.dataRoot,
      createdAt: "2026-09-16T00:00:00.000Z",
      source: { kind: "empty", activation: "ready" },
    })}\n`,
  );
  privateWrite(join(paths.dataRoot, "settings.json"), `${JSON.stringify({ theme: "dark" })}\n`);
  privateWrite(join(paths.dataRoot, "secret-key.headless"), `${secretKeyValue}\n`);
  privateWrite(
    join(paths.dataRoot, "host-control.json"),
    `${JSON.stringify({
      formatVersion: 1,
      profileNamespace: paths.profileNamespace,
      dataRoot: paths.dataRoot,
      ownerGeneration: "00000000-0000-4000-8000-000000000000",
      transport: { kind: "http-loopback", port: 49200 },
      token: `${"B".repeat(42)}A`,
    })}\n`,
  );
  mkdirSync(join(paths.dataRoot, "attachments"), { recursive: true, mode: 0o700 });
  writeFileSync(join(paths.dataRoot, "attachments", "note.txt"), "attachment bytes\n");

  const database = new Database(join(paths.dataRoot, "state.sqlite"));
  writers.push(database);
  database.pragma("journal_mode = WAL");
  database.pragma("synchronous = NORMAL");
  database.exec("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT)");
  database
    .prepare("INSERT INTO app_state (key, value) VALUES ('schema_version', ?)")
    .run(String(LATEST_SCHEMA_VERSION));
  database.exec("CREATE TABLE demo (id INTEGER PRIMARY KEY, note TEXT)");
  const insert = database.prepare("INSERT INTO demo (note) VALUES (?)");
  const seed = database.transaction((count: number) => {
    for (let index = 0; index < count; index += 1) insert.run(`note-${index}`);
  });
  seed(50);
  // The writer deliberately stays open: the backup must snapshot the committed
  // WAL content without coordinating with any owner.
  return { root, namespace, dataRoot: paths.dataRoot, secretKeyValue, writer: database };
}

describe("createHostDataBackup", () => {
  it("captures an online snapshot plus a verified file inventory", async () => {
    const fixture = buildBackupFixture();
    const destination = join(fixture.root, "backup-01");
    const receipt = await createHostDataBackup({
      profileNamespace: fixture.namespace,
      destination,
    });

    expect(receipt.formatVersion).toBe(SERVER_BACKUP_RECEIPT_VERSION);
    expect(receipt.sourceDataRoot).toBe(fixture.dataRoot);
    expect(receipt.credentialMode).toBe("headless-file-unverified");
    expect(receipt.databaseSchemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(receipt.databaseSource).toBe("sqlite-backup-api-online-snapshot");
    expect(receipt.databaseSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(receipt.fileInventorySha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(receipt.files).toBeGreaterThan(3);
    expect(receipt.ownerGeneration).toBeNull();

    // The delivered backup directory is self-contained: no journal sidecars.
    expect(existsSync(join(destination, "state.sqlite-wal"))).toBe(false);
    expect(existsSync(join(destination, "state.sqlite-shm"))).toBe(false);

    // Snapshot is a consistent database including the committed WAL rows.
    const snapshot = new Database(join(destination, "state.sqlite"), { readonly: true });
    const count = snapshot
      .prepare<[], { total: number }>("SELECT COUNT(*) AS total FROM demo")
      .get();
    snapshot.close();
    expect(count?.total).toBe(50);

    // Other owned files copied; ephemeral control credentials excluded.
    expect(readFileSync(join(destination, "settings.json"), "utf8")).toContain("dark");
    expect(existsSync(join(destination, "attachments", "note.txt"))).toBe(true);
    expect(existsSync(join(destination, "host-control.json"))).toBe(false);

    // Snapshot file is owner-private and the receipt is written last.
    const mode = lstatSync(join(destination, "state.sqlite")).mode & 0o777;
    expect(restrictToOwner).toHaveBeenCalledWith(join(destination, "state.sqlite"));
    expect(mode).toBe(process.platform === "win32" ? 0o666 : 0o600);
    const storedReceipt = JSON.parse(
      readFileSync(join(destination, SERVER_BACKUP_RECEIPT_FILE), "utf8"),
    ) as Record<string, unknown>;
    expect(storedReceipt.formatVersion).toBe(SERVER_BACKUP_RECEIPT_VERSION);

    fixture.writer.close();
  });

  it("never captures secrets or credentials into the report", async () => {
    const fixture = buildBackupFixture();
    const destination = join(fixture.root, "backup-02");
    const receipt = await createHostDataBackup({
      profileNamespace: fixture.namespace,
      destination,
    });
    expect(JSON.stringify(receipt)).not.toContain(fixture.secretKeyValue);
    fixture.writer.close();
  });

  it("refuses an existing destination", async () => {
    const fixture = buildBackupFixture();
    const destination = join(fixture.root, "backup-existing");
    mkdirSync(destination);
    await expect(
      createHostDataBackup({ profileNamespace: fixture.namespace, destination }),
    ).rejects.toThrow(/already exists/u);
    expect(readdirSync(destination)).toEqual([]);
    fixture.writer.close();
  });

  it("refuses a destination inside the data root", async () => {
    const fixture = buildBackupFixture();
    const destination = join(fixture.dataRoot, "backup-inside");
    await expect(
      createHostDataBackup({ profileNamespace: fixture.namespace, destination }),
    ).rejects.toThrow(/overlaps the profile/u);
    expect(existsSync(destination)).toBe(false);
    fixture.writer.close();
  });

  it("refuses a destination enclosing the profile", async () => {
    const fixture = buildBackupFixture();
    await expect(
      createHostDataBackup({ profileNamespace: fixture.namespace, destination: fixture.root }),
    ).rejects.toThrow(/overlaps the profile/u);
    fixture.writer.close();
  });

  it("refuses a destination inside the profile namespace", async () => {
    const fixture = buildBackupFixture();
    const destination = join(fixture.namespace, "backup-inside-namespace");
    await expect(
      createHostDataBackup({ profileNamespace: fixture.namespace, destination }),
    ).rejects.toThrow(/overlaps the profile/u);
    expect(existsSync(destination)).toBe(false);
    fixture.writer.close();
  });

  it("refuses an unsafe symbolic link instead of following it", async () => {
    const fixture = buildBackupFixture();
    symlinkSync(join(fixture.dataRoot, "settings.json"), join(fixture.dataRoot, "settings-link"));
    const destination = join(fixture.root, "backup-04");
    await expect(
      createHostDataBackup({ profileNamespace: fixture.namespace, destination }),
    ).rejects.toThrow(/symbolic link/u);
    expect(existsSync(destination)).toBe(false);
    fixture.writer.close();
  });

  it.skipIf(process.platform === "win32")(
    "preserves a contained relative symlink without following it",
    async () => {
      const fixture = buildBackupFixture();
      mkdirSync(join(fixture.dataRoot, "runtime", "lib"), { recursive: true });
      mkdirSync(join(fixture.dataRoot, "runtime", "bin"), { recursive: true });
      writeFileSync(join(fixture.dataRoot, "runtime", "lib", "entry.js"), "entry\n");
      symlinkSync("../lib/entry.js", join(fixture.dataRoot, "runtime", "bin", "entry"));
      const destination = join(fixture.root, "backup-links");
      await createHostDataBackup({ profileNamespace: fixture.namespace, destination });
      const link = join(destination, "runtime", "bin", "entry");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe("../lib/entry.js");
      expect(readFileSync(link, "utf8")).toBe("entry\n");
      fixture.writer.close();
    },
  );

  it("refuses a profile that was never started", async () => {
    const root = mkdtempSync(join(tmpdir(), "poracode-backup-empty-"));
    fixtures.push(root);
    const namespace = join(root, "profile");
    mkdirSync(namespace, { recursive: true });
    await expect(
      createHostDataBackup({ profileNamespace: namespace, destination: join(root, "backup") }),
    ).rejects.toThrow(/nothing to back up/u);
  });

  it("honors a pre-aborted signal before touching anything", async () => {
    const fixture = buildBackupFixture();
    const controller = new AbortController();
    controller.abort();
    await expect(
      createHostDataBackup({
        profileNamespace: fixture.namespace,
        destination: join(fixture.root, "backup-06"),
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/i);
    expect(existsSync(join(fixture.root, "backup-06"))).toBe(false);
    fixture.writer.close();
  });

  it("leaves the source root unmodified except SQLite bookkeeping", async () => {
    const fixture = buildBackupFixture();
    const before = readdirSync(fixture.dataRoot).sort().join(",");
    await createHostDataBackup({
      profileNamespace: fixture.namespace,
      destination: join(fixture.root, "backup-07"),
    });
    const after = readdirSync(fixture.dataRoot).sort().join(",");
    // Only SQLite-managed journal bookkeeping may appear/disappear.
    expect(after.replace(/state\.sqlite-(wal|shm|journal),?/gu, "")).toBe(
      before.replace(/state\.sqlite-(wal|shm|journal),?/gu, ""),
    );
    fixture.writer.close();
  });

  it("restricts only the paths the backup created, never an existing parent directory", async () => {
    const fixture = buildBackupFixture();
    const parent = join(fixture.root, "existing-parent");
    mkdirSync(parent);
    const destination = join(realpathSync(parent), "backup-04");
    vi.mocked(restrictToOwner).mockClear();
    await createHostDataBackup({ profileNamespace: fixture.namespace, destination });
    const restricted = vi.mocked(restrictToOwner).mock.calls.map(([path]) => path);
    expect(restricted).toContain(destination);
    expect(restricted).not.toContain(realpathSync(parent));
    for (const path of restricted) {
      expect(path === destination || path.startsWith(`${destination}${sep}`)).toBe(true);
    }
    fixture.writer.close();
  });
});
