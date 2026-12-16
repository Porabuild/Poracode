import { DatabaseSync } from "node:sqlite";

let database;
try {
  database = new DatabaseSync(process.argv[2], { timeout: 0 });
  database.prepare("PRAGMA quick_check").all();
  console.log(JSON.stringify({ status: "readable" }));
} catch (error) {
  const code =
    error && typeof error === "object" && "errcode" in error && (error.errcode & 0xff) === 5
      ? "SQLITE_BUSY"
      : error && typeof error === "object" && "code" in error
        ? error.code
        : undefined;
  console.log(JSON.stringify({ status: "refused", code }));
} finally {
  database?.close();
}
