import Database from "better-sqlite3";
import { resolveBetterSqliteNativeBindingOptions } from "./nativeBinding";

/** A parked prefix could not be read; this is not a failure of the main database. */
export class RuntimeScratchReadError extends Error {
  constructor(cause: unknown) {
    super("Unable to read parked runtime text.", { cause });
    this.name = "RuntimeScratchReadError";
  }
}

/**
 * Private anonymous SQLite store, released when its final row leaves or on reset.
 * Parked rows are bounded by the queue event-count limit times the maximum
 * single-event size (at most twice its estimated UTF-8 bytes for UTF-16 text,
 * plus SQLite overhead), not by command length.
 * FULL auto-vacuum returns pages as rows leave; a failed cleanup disables puts.
 */
export class RuntimeWriteQueueSpill {
  private readonly db = new Database("", resolveBetterSqliteNativeBindingOptions());
  private readonly sizes = new Map<number, number>();
  private bytesValue = 0;
  private writable = true;

  get records(): number {
    return this.sizes.size;
  }
  get bytes(): number {
    return this.bytesValue;
  }

  constructor() {
    try {
      this.db.pragma("auto_vacuum = FULL");
      this.db.pragma("cache_size = -256");
      this.db.exec("CREATE TABLE stream_text (seq INTEGER PRIMARY KEY, text BLOB NOT NULL)");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  put(seq: number, text: string): void {
    if (!this.writable) throw new Error("Runtime scratch store is unavailable.");
    const data = Buffer.from(text, "utf16le");
    this.db.prepare("INSERT OR REPLACE INTO stream_text VALUES (?, ?)").run(seq, data);
    this.bytesValue += data.byteLength - (this.sizes.get(seq) ?? 0);
    this.sizes.set(seq, data.byteLength);
  }

  get(seq: number): string {
    const row = this.db.prepare("SELECT text FROM stream_text WHERE seq = ?").get(seq) as
      | { text: Buffer }
      | undefined;
    if (!row) throw new Error(`Missing spilled runtime text for sequence ${seq}.`);
    return row.text.toString("utf16le");
  }

  delete(seq: number): void {
    const size = this.sizes.get(seq);
    if (size === undefined) return;
    try {
      this.db.prepare("DELETE FROM stream_text WHERE seq = ?").run(seq);
    } catch {
      // Do not turn optional cleanup into a main database failure. Avoid adding
      // more rows to a store whose physical cleanup is no longer reliable.
      this.writable = false;
    }
    this.sizes.delete(seq);
    this.bytesValue -= size;
  }

  close(): void {
    this.db.close();
  }
}
