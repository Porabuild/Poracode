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
import { createHash, randomUUID } from "node:crypto";
import Database from "@/shared/sqliteCompat";
import { afterAll, describe, expect, it, vi } from "vitest";
import { restrictToOwner } from "@/shared/restrictToOwner";
import { LATEST_SCHEMA_VERSION } from "@/shared/host/db/databaseRegistry";
import { resolveHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import {
  SERVER_BACKUP_RECEIPT_FILE,
  SERVER_BACKUP_RECEIPT_VERSION,
  SERVER_BACKUP_CUSTODY_RECEIPT_VERSION,
  createHostDataBackup,
} from "./serverBackup";

vi.mock("@/shared/restrictToOwner", () => ({ restrictToOwner: vi.fn<(path: string) => void>() }));

const fixtures: string[] = [];
const writers: InstanceType<typeof Database>[] = [];

function openFixtureCustodyDatabase(dbPath: string) {
  const rootId = randomUUID();
  const authorityId = randomUUID();
  const ownerGen = randomUUID();
  const writerGen = randomUUID();
  const claimId = randomUUID();
  const digest = "a".repeat(64);
  const db = new Database(dbPath);
  writers.push(db);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE execution_authority (
      id INTEGER PRIMARY KEY CHECK (id = 1), root_id TEXT NOT NULL UNIQUE,
      root_epoch INTEGER NOT NULL CHECK (root_epoch > 0), authority_instance_id TEXT NOT NULL,
      owner_generation TEXT NOT NULL, writer_generation TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
    CREATE TABLE execution_epochs (
      root_epoch INTEGER PRIMARY KEY CHECK (root_epoch > 0),
      root_id TEXT NOT NULL REFERENCES execution_authority(root_id), authority_instance_id TEXT NOT NULL,
      owner_generation TEXT NOT NULL, writer_generation TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
    CREATE TRIGGER execution_epochs_no_update BEFORE UPDATE ON execution_epochs
      BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END;
    CREATE TRIGGER execution_epochs_no_delete BEFORE DELETE ON execution_epochs
      BEGIN SELECT RAISE(ABORT, 'epochs are append-only'); END;
    CREATE TABLE execution_claims (
      execution_generation_id TEXT PRIMARY KEY NOT NULL,
      root_id TEXT NOT NULL REFERENCES execution_authority(root_id),
      scope_kind TEXT NOT NULL CHECK (scope_kind = 'controlled-windows-terminal'),
      scope_key TEXT NOT NULL, launch_digest TEXT NOT NULL CHECK (length(launch_digest) = 64),
      launch_schema_version INTEGER NOT NULL CHECK (launch_schema_version = 1), lease_id TEXT,
      executor_instance_id TEXT, os_pid INTEGER, os_creation_time TEXT,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'dispatching', 'running', 'exit_observed', 'retiring', 'retired', 'reconciling', 'unresolved')),
      desired_state TEXT NOT NULL CHECK (desired_state IN ('run', 'retire')),
      stream_generation_id TEXT, output_byte_high_water INTEGER NOT NULL DEFAULT 0 CHECK (output_byte_high_water >= 0),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
    CREATE UNIQUE INDEX execution_claims_live_scope ON execution_claims(scope_kind, scope_key) WHERE state <> 'retired';
    CREATE TABLE execution_operations (
      operation_id TEXT PRIMARY KEY NOT NULL,
      execution_generation_id TEXT NOT NULL REFERENCES execution_claims(execution_generation_id),
      scope_kind TEXT NOT NULL CHECK (scope_kind = 'controlled-windows-terminal'), scope_key TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('launch', 'cancel', 'retire', 're-adopt')),
      request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
      state TEXT NOT NULL CHECK (state IN ('prepared', 'dispatching', 'acknowledged', 'ambiguous', 'completed', 'failed', 'rejected')),
      outcome TEXT CHECK (outcome IS NULL OR length(outcome) <= 256), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
    CREATE UNIQUE INDEX execution_operations_launch ON execution_operations(execution_generation_id) WHERE kind = 'launch';
    PRAGMA user_version = 1;
  `);
  db.prepare("INSERT INTO execution_authority VALUES (1, ?, 1, ?, ?, ?, 1, 1)").run(
    rootId,
    authorityId,
    ownerGen,
    writerGen,
  );
  db.prepare("INSERT INTO execution_epochs VALUES (1, ?, ?, ?, ?, 1)").run(
    rootId,
    authorityId,
    ownerGen,
    writerGen,
  );
  db.prepare(
    "INSERT INTO execution_claims (execution_generation_id, root_id, scope_kind, scope_key, launch_digest, launch_schema_version, state, desired_state, created_at, updated_at) VALUES (?, ?, 'controlled-windows-terminal', ?, ?, 1, 'prepared', 'run', 1, 1)",
  ).run(claimId, rootId, "live-thread", digest);
  return {
    rootId,
    close: () => {
      if (db.open) db.close();
    },
  };
}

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
  it("snapshots live WAL execution custody and records a v2 digest", async () => {
    const fixture = buildBackupFixture();
    const custody = openFixtureCustodyDatabase(join(fixture.dataRoot, "execution-custody.sqlite"));
    expect(existsSync(join(fixture.dataRoot, "execution-custody.sqlite-wal"))).toBe(true);
    const destination = join(fixture.root, "backup-custody");
    const receipt = await createHostDataBackup({
      profileNamespace: fixture.namespace,
      destination,
    });
    expect(receipt.formatVersion).toBe(SERVER_BACKUP_CUSTODY_RECEIPT_VERSION);
    const snapshotPath = join(destination, "execution-custody.sqlite");
    expect(receipt).toHaveProperty(
      "executionCustodySha256",
      createHash("sha256").update(readFileSync(snapshotPath)).digest("hex"),
    );
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      expect(existsSync(`${snapshotPath}${suffix}`)).toBe(false);
    }
    const snapshot = new Database(snapshotPath, { readonly: true });
    try {
      expect(snapshot.prepare("SELECT root_id FROM execution_authority").pluck().get()).toBe(
        custody.rootId,
      );
      expect(snapshot.prepare("SELECT root_epoch FROM execution_authority").pluck().get()).toBe(1);
      expect(snapshot.prepare("SELECT scope_key FROM execution_claims").pluck().get()).toBe(
        "live-thread",
      );
      expect(snapshot.pragma("journal_mode", { simple: true })).toBe("delete");
    } finally {
      snapshot.close();
    }
    expect(receipt.excludedFromInventory).toEqual(
      expect.arrayContaining([
        "execution-custody.sqlite",
        "execution-custody.sqlite-wal",
        "execution-custody.sqlite-shm",
        "execution-custody.sqlite-journal",
      ]),
    );
    expect(restrictToOwner).toHaveBeenCalledWith(snapshotPath);
    custody.close();
    fixture.writer.close();
  });

  it("keeps the previous receipt format and exclusions when custody is absent", async () => {
    const fixture = buildBackupFixture();
    const receipt = await createHostDataBackup({
      profileNamespace: fixture.namespace,
      destination: join(fixture.root, "backup-v1"),
    });
    expect(receipt.formatVersion).toBe(1);
    expect(receipt).not.toHaveProperty("executionCustodySha256");
    expect(receipt.excludedFromInventory).toEqual([
      "state.sqlite",
      "state.sqlite-shm",
      "state.sqlite-wal",
      "state.sqlite-journal",
      "host-control.json",
    ]);
    fixture.writer.close();
  });

  it.each(["future", "corrupt", "malformed"] as const)(
    "refuses a %s execution custody database without changing the source",
    async (kind) => {
      const fixture = buildBackupFixture();
      const path = join(fixture.dataRoot, "execution-custody.sqlite");
      if (kind === "future") {
        const database = new Database(path);
        database.exec("CREATE TABLE evidence (value TEXT); PRAGMA user_version = 999");
        database.close();
      } else if (kind === "corrupt") {
        writeFileSync(path, "not a SQLite database");
      } else {
        const database = new Database(path);
        database.exec("CREATE TABLE wrong (value TEXT); PRAGMA user_version = 1");
        database.close();
      }
      const before = readFileSync(path);
      const destination = join(fixture.root, `backup-${kind}`);
      await expect(
        createHostDataBackup({ profileNamespace: fixture.namespace, destination }),
      ).rejects.toThrow(
        kind === "future"
          ? /Unsupported execution custody schema/u
          : kind === "corrupt"
            ? /not a database/u
            : /Invalid execution custody schema/u,
      );
      expect(readFileSync(path)).toEqual(before);
      expect(existsSync(join(destination, SERVER_BACKUP_RECEIPT_FILE))).toBe(false);
      fixture.writer.close();
    },
  );

  it("refuses an orphaned custody WAL rather than silently dropping it", async () => {
    const fixture = buildBackupFixture();
    writeFileSync(join(fixture.dataRoot, "execution-custody.sqlite-wal"), "orphan");
    await expect(
      createHostDataBackup({
        profileNamespace: fixture.namespace,
        destination: join(fixture.root, "backup-orphan"),
      }),
    ).rejects.toThrow(/still contains/u);
    fixture.writer.close();
  });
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

  it("recognizes an OS-native-only root and preserves its custody metadata", async () => {
    const fixture = buildBackupFixture();
    // Convert the fixture to OS-native-only custody: no legacy key file, the
    // layout-2 fence, a native-only migration journal, os-sealed credential
    // state, and the sealed legacy archive named outside the secret-key scan.
    rmSync(join(fixture.dataRoot, "secret-key.headless"));
    writeFileSync(
      join(fixture.dataRoot, "host-root.json"),
      `${JSON.stringify({
        layoutVersion: 2,
        profileNamespace: fixture.namespace,
        dataRoot: fixture.dataRoot,
        createdAt: "2026-09-16T00:00:00.000Z",
        source: { kind: "empty", activation: "ready" },
      })}\n`,
    );
    writeFileSync(
      join(fixture.dataRoot, "credential-migration.json"),
      `${JSON.stringify({
        formatVersion: 1,
        operationId: "11111111-1111-4111-8111-111111111111",
        rootId: fixture.dataRoot,
        phase: "native-only",
        revision: 4,
        recordId: "22222222-2222-4222-8222-222222222222",
        backend: "macos-keychain",
        recordFormatVersion: 1,
        sourceSealedDigest: "a".repeat(64),
        createdAt: "2026-09-16T00:00:00.000Z",
        updatedAt: "2026-09-16T00:00:00.000Z",
      })}\n`,
    );
    writeFileSync(
      join(fixture.dataRoot, "host-credentials.json"),
      `${JSON.stringify({
        formatVersion: 1,
        profileNamespace: fixture.namespace,
        dataRoot: fixture.dataRoot,
        mode: "os-sealed",
        keyFingerprint: "b".repeat(64),
      })}\n`,
    );
    writeFileSync(
      join(fixture.dataRoot, "credential-legacy-archive-22222222.sealed"),
      "c2VhbGVkLWtleQ==\n",
    );
    const destination = join(fixture.root, "backup-native-only");
    const receipt = await createHostDataBackup({
      profileNamespace: fixture.namespace,
      destination,
    });
    expect(receipt.credentialMode).toBe("os-native-unverified");
    expect(existsSync(join(destination, "secret-key.headless"))).toBe(false);
    expect(existsSync(join(destination, "secret-key.safe"))).toBe(false);
    // Custody metadata is copied verbatim so a restore can recognize the
    // native-only root instead of mistaking it for a missing legacy key.
    expect(
      JSON.parse(readFileSync(join(destination, "host-root.json"), "utf8")).layoutVersion,
    ).toBe(2);
    expect(
      JSON.parse(readFileSync(join(destination, "credential-migration.json"), "utf8")).phase,
    ).toBe("native-only");
    expect(JSON.parse(readFileSync(join(destination, "host-credentials.json"), "utf8")).mode).toBe(
      "os-sealed",
    );
    expect(existsSync(join(destination, "credential-legacy-archive-22222222.sealed"))).toBe(true);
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
