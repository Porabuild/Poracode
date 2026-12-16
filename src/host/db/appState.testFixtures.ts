import { getSqlite } from "./connection";
export function dbSetState(key: string, value: string): void {
  getSqlite()
    .prepare(
      "INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}
