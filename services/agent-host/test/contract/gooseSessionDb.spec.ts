// renameGooseSession against a reduced copy of goose's schema.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { gooseSessionDbPath, renameGooseSession } from "../../src/acp/gooseSessionDb.js";

/** goose's sessions table plus two tables referencing it. */
function gooseDb(): { path: string; db: DatabaseSync } {
  const path = join(mkdtempSync(join(tmpdir(), "goose-db-")), "sessions.db");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', accumulated_input_tokens INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), body TEXT);
    CREATE TABLE session_tags (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, tag TEXT);
  `);
  return { path, db };
}

const ids = (db: DatabaseSync, sql: string) => (db.prepare(sql).all() as Array<Record<string, unknown>>);

describe("renameGooseSession", () => {
  it("renames the generated row to the target id", () => {
    const { path, db } = gooseDb();
    db.prepare("INSERT INTO sessions (id, name) VALUES (?, ?)").run("20261204_1", "fresh");

    renameGooseSession(path, "20261204_1", "conv-1");

    expect(ids(db, "SELECT id, name FROM sessions")).toEqual([{ id: "conv-1", name: "fresh" }]);
  });

  it("replaces an earlier row with the target id, and its child rows", () => {
    const { path, db } = gooseDb();
    db.prepare("INSERT INTO sessions (id, name) VALUES (?, ?)").run("conv-1", "old");
    db.prepare("INSERT INTO messages (session_id, body) VALUES (?, ?)").run("conv-1", "old message");
    db.prepare("INSERT INTO session_tags (session_id, tag) VALUES (?, ?)").run("conv-1", "old tag");
    db.prepare("INSERT INTO sessions (id, name) VALUES (?, ?)").run("20261204_2", "new");

    renameGooseSession(path, "20261204_2", "conv-1");

    expect(ids(db, "SELECT id, name FROM sessions")).toEqual([{ id: "conv-1", name: "new" }]);
    expect(ids(db, "SELECT * FROM messages")).toEqual([]);
    expect(ids(db, "SELECT * FROM session_tags")).toEqual([]);
  });

  it("moves the generated row's child rows with it", () => {
    const { path, db } = gooseDb();
    db.prepare("INSERT INTO sessions (id) VALUES (?)").run("20261204_1");
    db.prepare("INSERT INTO session_tags (session_id, tag) VALUES (?, ?)").run("20261204_1", "t");

    renameGooseSession(path, "20261204_1", "conv-1");

    expect(ids(db, "SELECT session_id, tag FROM session_tags")).toEqual([{ session_id: "conv-1", tag: "t" }]);
  });

  it("throws and changes nothing when the generated row is missing", () => {
    const { path, db } = gooseDb();
    db.prepare("INSERT INTO sessions (id, name) VALUES (?, ?)").run("conv-1", "old");

    expect(() => renameGooseSession(path, "20261204_9", "conv-1")).toThrow(/not found/);
    expect(ids(db, "SELECT id, name FROM sessions")).toEqual([{ id: "conv-1", name: "old" }]);
  });

  it("throws when goose's schema has no sessions table", () => {
    const path = join(mkdtempSync(join(tmpdir(), "goose-db-")), "sessions.db");
    new DatabaseSync(path).exec("CREATE TABLE other (id TEXT)");

    expect(() => renameGooseSession(path, "20261204_1", "conv-1")).toThrow();
  });
});

describe("gooseSessionDbPath", () => {
  it("follows goose: GOOSE_PATH_ROOT, then XDG_DATA_HOME, then HOME", () => {
    expect(gooseSessionDbPath({ GOOSE_PATH_ROOT: "/r", XDG_DATA_HOME: "/x", HOME: "/h" })).toBe(
      "/r/data/sessions/sessions.db",
    );
    expect(gooseSessionDbPath({ XDG_DATA_HOME: "/x", HOME: "/h" })).toBe("/x/goose/sessions/sessions.db");
    expect(gooseSessionDbPath({ HOME: "/h" })).toBe("/h/.local/share/goose/sessions/sessions.db");
  });

  it("ignores relative roots, as goose does", () => {
    expect(gooseSessionDbPath({ GOOSE_PATH_ROOT: "rel", XDG_DATA_HOME: "x", HOME: "/h" })).toBe(
      "/h/.local/share/goose/sessions/sessions.db",
    );
  });
});
