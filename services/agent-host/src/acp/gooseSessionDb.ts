// goose's session DB, shared by every goose in this pod.

import { DatabaseSync } from "node:sqlite";
import { isAbsolute, join } from "node:path";

/** Rename goose's session row, replacing any row already using `targetId`. */
export function renameGooseSession(dbPath: string, generatedId: string, targetId: string): void {
  // Off so ids can move one table at a time.
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
  try {
    // Other conversations' goose processes write the same file.
    db.exec("PRAGMA busy_timeout = 5000");
    // Discovered, so tables goose adds later are handled too.
    const children = db
      .prepare(
        `SELECT m.name AS tbl, f."from" AS col FROM sqlite_master m, pragma_foreign_key_list(m.name) f
         WHERE m.type = 'table' AND f."table" = 'sessions'`,
      )
      .all() as Array<{ tbl: string; col: string }>;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const { tbl, col } of children) {
        db.prepare(`DELETE FROM "${tbl}" WHERE "${col}" = ?`).run(targetId);
      }
      db.prepare("DELETE FROM sessions WHERE id = ?").run(targetId);
      const renamed = db.prepare("UPDATE sessions SET id = ? WHERE id = ?").run(targetId, generatedId);
      if (renamed.changes !== 1) {
        throw new Error(`goose session ${generatedId} not found in ${dbPath}`);
      }
      for (const { tbl, col } of children) {
        db.prepare(`UPDATE "${tbl}" SET "${col}" = ? WHERE "${col}" = ?`).run(targetId, generatedId);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  } finally {
    db.close();
  }
}

/** goose's DB path: GOOSE_PATH_ROOT, else XDG_DATA_HOME, else HOME. */
export function gooseSessionDbPath(env: Record<string, string | undefined>): string {
  const absolute = (p: string | undefined) => (p && isAbsolute(p) ? p : undefined);
  const root = absolute(env.GOOSE_PATH_ROOT);
  const data = root
    ? join(root, "data")
    : join(absolute(env.XDG_DATA_HOME) ?? join(env.HOME ?? "", ".local", "share"), "goose");
  return join(data, "sessions", "sessions.db");
}
