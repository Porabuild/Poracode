import { existsSync } from "node:fs";
import { backup, DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

/**
 * Compatibility adapter over Node's built-in `node:sqlite` (`DatabaseSync`)
 * for offline test/script fixtures and legacy migration/custody harnesses.
 * Production database access uses `poracode-hostd` / `poracode-hostdb-writer`.
 */

export interface SqliteDatabaseOptions {
  readonly readonly?: boolean;
  readonly fileMustExist?: boolean;
  readonly timeout?: number;
  readonly verbose?: (message?: unknown, ...additionalArgs: unknown[]) => void;
  readonly nativeBinding?: string;
}

export interface SqlitePragmaOptions {
  readonly simple?: boolean;
}

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqliteColumnDefinition {
  name: string;
  column: string | null;
  table: string | null;
  database: string | null;
  type: string | null;
}

const PRIMARY_SQLITE_CODES: Readonly<Record<number, string>> = {
  1: "SQLITE_ERROR",
  2: "SQLITE_INTERNAL",
  3: "SQLITE_PERM",
  4: "SQLITE_ABORT",
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  7: "SQLITE_NOMEM",
  8: "SQLITE_READONLY",
  9: "SQLITE_INTERRUPT",
  10: "SQLITE_IOERR",
  11: "SQLITE_CORRUPT",
  12: "SQLITE_NOTFOUND",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  15: "SQLITE_PROTOCOL",
  16: "SQLITE_EMPTY",
  17: "SQLITE_SCHEMA",
  18: "SQLITE_TOOBIG",
  19: "SQLITE_CONSTRAINT",
  20: "SQLITE_MISMATCH",
  21: "SQLITE_MISUSE",
  22: "SQLITE_NOLFS",
  23: "SQLITE_AUTH",
  24: "SQLITE_FORMAT",
  25: "SQLITE_RANGE",
  26: "SQLITE_NOTADB",
  27: "SQLITE_NOTICE",
  28: "SQLITE_WARNING",
};

const EXTENDED_SQLITE_CODES: Readonly<Record<number, string>> = {
  261: "SQLITE_BUSY_RECOVERY",
  517: "SQLITE_BUSY_SNAPSHOT",
  262: "SQLITE_LOCKED_SHAREDCACHE",
  266: "SQLITE_IOERR_READ",
  522: "SQLITE_IOERR_SHORT_READ",
  778: "SQLITE_IOERR_WRITE",
  1034: "SQLITE_IOERR_FSYNC",
  275: "SQLITE_CONSTRAINT_CHECK",
  531: "SQLITE_CONSTRAINT_COMMITHOOK",
  787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1043: "SQLITE_CONSTRAINT_FUNCTION",
  1299: "SQLITE_CONSTRAINT_NOTNULL",
  1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  1811: "SQLITE_CONSTRAINT_TRIGGER",
  2067: "SQLITE_CONSTRAINT_UNIQUE",
  2323: "SQLITE_CONSTRAINT_VTAB",
  2579: "SQLITE_CONSTRAINT_ROWID",
  2835: "SQLITE_CONSTRAINT_PINNED",
  3091: "SQLITE_CONSTRAINT_DATATYPE",
  264: "SQLITE_READONLY_RECOVERY",
  520: "SQLITE_READONLY_CANTLOCK",
  776: "SQLITE_READONLY_ROLLBACK",
};

function sqliteCodeFromErrcode(errcode: number): string {
  // Preserve primary SQLite error names for BUSY/LOCKED/IOERR/CORRUPT/NOTADB so
  // `err.code === "SQLITE_BUSY"` checks match `better-sqlite3` semantics, while
  // mapping constraint extended codes specifically.
  const primary = errcode & 0xff;
  if (primary === 5 || primary === 6) {
    return PRIMARY_SQLITE_CODES[primary] ?? "SQLITE_ERROR";
  }
  return EXTENDED_SQLITE_CODES[errcode] ?? PRIMARY_SQLITE_CODES[primary] ?? "SQLITE_ERROR";
}

function normalizeSqliteError(error: unknown): never {
  if (error && typeof error === "object" && "errcode" in error) {
    const errcode = (error as { errcode?: unknown }).errcode;
    if (typeof errcode === "number") {
      (error as { code?: string }).code = sqliteCodeFromErrcode(errcode);
    }
  }
  throw error;
}

function normalizeValue(value: unknown): unknown {
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}

function normalizeRow(row: unknown, rawMode: boolean): unknown {
  if (row === null || row === undefined) return undefined;
  if (rawMode && Array.isArray(row)) {
    return row.map(normalizeValue);
  }
  if (typeof row === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
      result[key] = normalizeValue(value);
    }
    return result;
  }
  return normalizeValue(row);
}

function normalizeBindArgs(
  args: readonly unknown[],
): SQLInputValue[] | [Record<string, SQLInputValue>] {
  if (args.length === 0) return [];
  if (
    args.length === 1 &&
    args[0] !== null &&
    typeof args[0] === "object" &&
    !Array.isArray(args[0]) &&
    !(args[0] instanceof Uint8Array)
  ) {
    return [args[0] as Record<string, SQLInputValue>];
  }
  const flat: SQLInputValue[] = [];
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) {
        flat.push(item as SQLInputValue);
      }
    } else {
      flat.push(arg as SQLInputValue);
    }
  }
  return flat;
}

function invokeBind<T>(fn: (...args: never[]) => T, args: readonly unknown[]): T {
  const normalized = normalizeBindArgs(args);
  return (fn as (...params: unknown[]) => T)(...normalized);
}

function isReadOnlySql(sql: string): boolean {
  const withoutComments = sql
    .replace(/\/\*[\s\S]*?\*\//gu, " ")
    .replace(/--[^\r\n]*/gu, " ")
    .trimStart();
  if (!withoutComments) return true;
  const keywordMatch = /^([A-Za-z]+)/u.exec(withoutComments);
  const keyword = keywordMatch?.[1]?.toUpperCase();
  if (keyword === "SELECT" || keyword === "VALUES" || keyword === "EXPLAIN") {
    return true;
  }
  const withoutLiterals = withoutComments
    .replace(/'(?:''|[^'])*'/gu, "''")
    .replace(/"(?:""|[^"])*"/gu, '""');
  if (keyword === "WITH") {
    return !/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(withoutLiterals);
  }
  if (keyword === "PRAGMA") {
    return !withoutLiterals.includes("=");
  }
  return false;
}

export class SqliteStatement<BindParameters = unknown[], Result = unknown> {
  private plucked = false;
  private rawMode = false;
  private boundParams: readonly unknown[] | undefined;
  readonly readonly: boolean;

  constructor(
    readonly database: SqliteDatabase,
    private readonly stmt: StatementSync,
    private readonly sql: string,
    private readonly verbose?: (message?: unknown, ...additionalArgs: unknown[]) => void,
    defaultSafeIntegers = false,
  ) {
    this.readonly = isReadOnlySql(sql);
    if (defaultSafeIntegers) {
      this.stmt.setReadBigInts(true);
    }
  }

  pluck(toggle = true): this {
    this.plucked = toggle;
    if (toggle) {
      this.rawMode = false;
      this.stmt.setReturnArrays(true);
    } else {
      this.stmt.setReturnArrays(this.rawMode);
    }
    return this;
  }

  raw(toggle = true): this {
    this.rawMode = toggle;
    if (toggle) {
      this.plucked = false;
    }
    this.stmt.setReturnArrays(toggle || this.plucked);
    return this;
  }

  safeIntegers(toggle = true): this {
    this.stmt.setReadBigInts(toggle);
    return this;
  }

  bind(...params: BindParameters extends unknown[] ? BindParameters : [BindParameters]): this {
    this.boundParams = params;
    return this;
  }

  private effectiveArgs(args: readonly unknown[]): readonly unknown[] {
    if (args.length === 0 && this.boundParams !== undefined) {
      return this.boundParams;
    }
    return args;
  }

  run(
    ...params: BindParameters extends unknown[] ? BindParameters : [BindParameters]
  ): SqliteRunResult {
    this.verbose?.(this.sql);
    try {
      const result = invokeBind(
        this.stmt.run.bind(this.stmt) as (...args: never[]) => {
          changes: number | bigint;
          lastInsertRowid: number | bigint;
        },
        this.effectiveArgs(params),
      );
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      };
    } catch (error) {
      normalizeSqliteError(error);
    }
  }

  get(
    ...params: BindParameters extends unknown[] ? BindParameters : [BindParameters]
  ): Result | undefined {
    this.verbose?.(this.sql);
    try {
      const row = invokeBind(
        this.stmt.get.bind(this.stmt) as (...args: never[]) => unknown,
        this.effectiveArgs(params),
      );
      if (row === undefined) return undefined;
      if (this.plucked) {
        const arr = row as unknown[];
        return normalizeValue(arr[0]) as Result;
      }
      return normalizeRow(row, this.rawMode) as Result;
    } catch (error) {
      normalizeSqliteError(error);
    }
  }

  all(...params: BindParameters extends unknown[] ? BindParameters : [BindParameters]): Result[] {
    this.verbose?.(this.sql);
    try {
      const rows = invokeBind(
        this.stmt.all.bind(this.stmt) as (...args: never[]) => unknown[],
        this.effectiveArgs(params),
      );
      if (this.plucked) {
        return rows.map((row) => normalizeValue((row as unknown[])[0]) as Result);
      }
      return rows.map((row) => normalizeRow(row, this.rawMode) as Result);
    } catch (error) {
      normalizeSqliteError(error);
    }
  }

  *iterate(
    ...params: BindParameters extends unknown[] ? BindParameters : [BindParameters]
  ): IterableIterator<Result> {
    this.verbose?.(this.sql);
    let iterator: IterableIterator<unknown>;
    try {
      iterator = invokeBind(
        this.stmt.iterate.bind(this.stmt) as (...args: never[]) => IterableIterator<unknown>,
        this.effectiveArgs(params),
      );
    } catch (error) {
      normalizeSqliteError(error);
    }
    try {
      for (const row of iterator) {
        if (this.plucked) {
          yield normalizeValue((row as unknown[])[0]) as Result;
        } else {
          yield normalizeRow(row, this.rawMode) as Result;
        }
      }
    } catch (error) {
      normalizeSqliteError(error);
    }
  }

  columns(): SqliteColumnDefinition[] {
    return this.stmt.columns().map((col) => ({
      name: col.name,
      column: col.column,
      table: col.table,
      database: col.database,
      type: col.type,
    }));
  }
}

export interface SqliteTransaction<F extends (...args: never[]) => unknown> {
  (...args: Parameters<F>): ReturnType<F>;
  default(...args: Parameters<F>): ReturnType<F>;
  deferred(...args: Parameters<F>): ReturnType<F>;
  immediate(...args: Parameters<F>): ReturnType<F>;
  exclusive(...args: Parameters<F>): ReturnType<F>;
}

export class SqliteDatabase {
  private readonly inner: DatabaseSync;
  private readonly _readonly: boolean;
  private readonly _name: string;
  private readonly verbose: ((message?: unknown, ...additionalArgs: unknown[]) => void) | undefined;
  private safeIntegersDefault = false;
  private savepointCounter = 0;

  constructor(filename: string, options: SqliteDatabaseOptions = {}) {
    if (options.fileMustExist && filename !== ":memory:" && !existsSync(filename)) {
      const error = new Error(`SQLITE_CANTOPEN: unable to open database file: ${filename}`);
      (error as { code?: string }).code = "SQLITE_CANTOPEN";
      throw error;
    }
    this._readonly = options.readonly === true;
    this._name = filename;
    this.verbose = options.verbose;
    try {
      this.inner = new DatabaseSync(filename, {
        readOnly: this._readonly,
        ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
        allowUnknownNamedParameters: true,
      });
    } catch (error) {
      normalizeSqliteError(error);
    }
  }

  get open(): boolean {
    return this.inner.isOpen;
  }

  get inTransaction(): boolean {
    return this.inner.isTransaction;
  }

  get readonly(): boolean {
    return this._readonly;
  }

  get name(): string {
    return this._name;
  }

  get memory(): boolean {
    return this._name === ":memory:";
  }

  close(): this {
    try {
      this.inner.close();
    } catch (error) {
      normalizeSqliteError(error);
    }
    return this;
  }

  exec(sql: string): this {
    this.verbose?.(sql);
    try {
      this.inner.exec(sql);
    } catch (error) {
      normalizeSqliteError(error);
    }
    return this;
  }

  pragma(source: string, options?: SqlitePragmaOptions): unknown {
    const sql = `PRAGMA ${source}`;
    this.verbose?.(sql);
    try {
      const stmt = this.inner.prepare(sql);
      if (this.safeIntegersDefault) {
        stmt.setReadBigInts(true);
      }
      const rows = stmt.all().map((row) => normalizeRow(row, false) as Record<string, unknown>);
      if (options?.simple) {
        if (rows.length === 0) return undefined;
        const first = rows[0]!;
        const keys = Object.keys(first);
        return keys.length > 0 ? first[keys[0]!] : undefined;
      }
      return rows;
    } catch (error) {
      normalizeSqliteError(error);
    }
  }

  prepare<BindParameters = unknown[], Result = unknown>(
    sql: string,
  ): SqliteStatement<BindParameters, Result> {
    try {
      const stmt = this.inner.prepare(sql);
      return new SqliteStatement<BindParameters, Result>(
        this,
        stmt,
        sql,
        this.verbose,
        this.safeIntegersDefault,
      );
    } catch (error) {
      normalizeSqliteError(error);
    }
  }

  transaction<F extends (...args: never[]) => unknown>(fn: F): SqliteTransaction<F> {
    const runWith = (beginKeyword: string, args: Parameters<F>): ReturnType<F> => {
      const nested = this.inner.isTransaction;
      const savepoint = nested ? `sp_${++this.savepointCounter}` : null;
      this.exec(savepoint ? `SAVEPOINT ${savepoint}` : beginKeyword);
      try {
        const result = fn(...args) as ReturnType<F>;
        this.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
        return result;
      } catch (error) {
        try {
          if (savepoint) {
            this.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            this.exec(`RELEASE SAVEPOINT ${savepoint}`);
          } else if (this.inner.isTransaction) {
            this.exec("ROLLBACK");
          }
        } catch {
          // Preserve the original failure when rollback itself cannot run.
        }
        throw error;
      }
    };
    const wrapper = ((...args: Parameters<F>) => runWith("BEGIN", args)) as SqliteTransaction<F>;
    wrapper.default = (...args: Parameters<F>) => runWith("BEGIN", args);
    wrapper.deferred = (...args: Parameters<F>) => runWith("BEGIN DEFERRED", args);
    wrapper.immediate = (...args: Parameters<F>) => runWith("BEGIN IMMEDIATE", args);
    wrapper.exclusive = (...args: Parameters<F>) => runWith("BEGIN EXCLUSIVE", args);
    return wrapper;
  }

  defaultSafeIntegers(toggle = true): this {
    this.safeIntegersDefault = toggle;
    return this;
  }

  function<F extends (...args: never[]) => unknown>(
    name: string,
    optionsOrFn: F | { deterministic?: boolean; varargs?: boolean; directOnly?: boolean },
    maybeFn?: F,
  ): this {
    try {
      if (typeof optionsOrFn === "function") {
        this.inner.function(
          name,
          optionsOrFn as unknown as (...args: SQLInputValue[]) => SQLInputValue,
        );
      } else if (maybeFn) {
        this.inner.function(
          name,
          optionsOrFn,
          maybeFn as unknown as (...args: SQLInputValue[]) => SQLInputValue,
        );
      }
    } catch (error) {
      normalizeSqliteError(error);
    }
    return this;
  }

  serialize(options?: { attached?: string }): Buffer {
    try {
      const inner = this.inner as unknown as {
        serialize(dbName?: string): Uint8Array;
      };
      return Buffer.from(inner.serialize(options?.attached));
    } catch (error) {
      normalizeSqliteError(error);
    }
  }

  async backup(destination: string): Promise<{ totalPages: number; remainingPages: number }> {
    try {
      const totalPages = await backup(this.inner, destination);
      return { totalPages, remainingPages: 0 };
    } catch (error) {
      normalizeSqliteError(error);
    }
  }
}

export namespace SqliteDatabase {
  export type Database = SqliteDatabase;
  export type Statement<BindParameters = unknown[], Result = unknown> = SqliteStatement<
    BindParameters,
    Result
  >;
  export type RunResult = SqliteRunResult;
  export type Options = SqliteDatabaseOptions;
  export type ColumnDefinition = SqliteColumnDefinition;
}

export default SqliteDatabase;
