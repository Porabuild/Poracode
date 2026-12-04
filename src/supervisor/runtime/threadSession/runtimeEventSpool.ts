import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import type { RuntimeEvent } from "@/shared/contracts";
import {
  captureRuntimePayloadOrigin,
  serializeRuntimePayloadOrigins,
} from "@/shared/runtimePayloadOriginProtocol";

const require = createRequire(import.meta.url);

/** A private FIFO backed by an OS-managed temporary SQLite database. */
export class RuntimeEventSpool {
  private readonly db: Database.Database;
  private readAfter = 0;
  records = 0;
  bytes = 0;

  constructor() {
    // Load only when spilling, so a missing native module does not prevent
    // unrelated supervisor sessions from starting. Honor the host override.
    const Sqlite = require("better-sqlite3") as typeof Database;
    const nativeBinding = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING?.trim();
    this.db = new Sqlite("", nativeBinding ? { nativeBinding } : undefined);
    try {
      // SQLite unlinks/deletes anonymous temp files even after process death.
      // FULL vacuum also returns freed pages while traffic remains steady.
      this.db.pragma("auto_vacuum = FULL");
      this.db.pragma("journal_mode = MEMORY");
      this.db.pragma("cache_size = -256");
      this.db.exec(
        "CREATE TABLE events (id INTEGER PRIMARY KEY, event BLOB NOT NULL, origin TEXT, bytes REAL NOT NULL)",
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  append(threadId: string, event: RuntimeEvent, bytes: number): void {
    // Extract the producer symbol, never origin fields forged in event JSON.
    const envelope = serializeRuntimePayloadOrigins(
      { type: "thread-runtime-event", threadId, event },
      "spool",
    ) as {
      event: RuntimeEvent;
      runtimePayloadOrigins?: { entries: Array<[number, number, string]> };
    };
    const data = Buffer.from(JSON.stringify(envelope.event), "utf8");
    this.db
      .prepare("INSERT INTO events (event, origin, bytes) VALUES (?, ?, ?)")
      .run(data, envelope.runtimePayloadOrigins?.entries[0]?.[2] ?? null, bytes);
    this.records += 1;
    this.bytes += bytes;
  }

  nextBytes(): number {
    const row = this.db
      .prepare("SELECT bytes FROM events WHERE id > ? ORDER BY id LIMIT 1")
      .get(this.readAfter) as { bytes: number } | undefined;
    if (!row) throw new Error("Runtime event spool is empty");
    return row.bytes;
  }

  peek(): { event: RuntimeEvent; bytes: number } {
    const row = this.db
      .prepare("SELECT event, origin, bytes FROM events WHERE id > ? ORDER BY id LIMIT 1")
      .get(this.readAfter) as { event: Buffer; origin: string | null; bytes: number } | undefined;
    if (!row) throw new Error("Runtime event spool is empty");
    const event = JSON.parse(row.event.toString("utf8")) as RuntimeEvent;
    return {
      event: row.origin ? captureRuntimePayloadOrigin(event, row.origin) : event,
      bytes: row.bytes,
    };
  }

  /** Commit delivery even when SQLite cannot reclaim the delivered row. */
  consume(): unknown {
    const row = this.db
      .prepare("SELECT id, bytes FROM events WHERE id > ? ORDER BY id LIMIT 1")
      .get(this.readAfter) as { id: number; bytes: number } | undefined;
    if (!row) throw new Error("Runtime event spool is empty");
    this.records -= 1;
    this.bytes -= row.bytes;
    try {
      this.db.prepare("DELETE FROM events WHERE id = ?").run(row.id);
      return undefined;
    } catch (error) {
      this.readAfter = row.id;
      return error;
    }
  }

  shift(): { event: RuntimeEvent; bytes: number } {
    const record = this.peek();
    this.consume();
    return record;
  }

  close(): void {
    this.db.close();
  }
}
