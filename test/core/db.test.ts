import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { migrate, openDb, openState } from "../../src/core/db";
import { MIGRATIONS, type Migration } from "../../src/core/migrations";
import { tempDir } from "../helpers";

function tables(db: Database): string[] {
  return db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
}

function appliedIds(db: Database): number[] {
  return db.query<{ id: number }, []>("SELECT id FROM migrations ORDER BY id").all().map((r) => r.id);
}

/** The newest shipped migration, and one more after it. */
const LAST = Math.max(...MIGRATIONS.map((m) => m.id));
const ALL = MIGRATIONS.map((m) => m.id);
const extra: Migration = { id: LAST + 1, name: "add notes", sql: "ALTER TABLE tickets ADD COLUMN notes TEXT" };

describe("state store", () => {
  test("a new state.db gets every table and records its migrations", () => {
    const home = tempDir();
    const db = openState(home);
    expect(tables(db)).toEqual(["events", "limits", "migrations", "runs", "spend", "tickets"]);
    expect(appliedIds(db)).toEqual(MIGRATIONS.map((m) => m.id));
    expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    db.close();
  });

  test("migrations are idempotent and a fresh database needs no backup", () => {
    const dir = tempDir();
    const file = join(dir, "state.db");
    openDb(file).close();
    const db = openDb(file);
    expect(migrate(db, file, MIGRATIONS)).toEqual([]);
    expect(appliedIds(db)).toEqual(MIGRATIONS.map((m) => m.id));
    expect(readdirSync(dir).filter((f) => f.includes(".bak"))).toEqual([]);
    db.close();
  });

  test("a backup holding the old schema is written before a new migration", () => {
    const dir = tempDir();
    const file = join(dir, "state.db");
    const db1 = openDb(file);
    db1.run("INSERT INTO tickets (project, title, state, created_at, updated_at) VALUES ('p', 't', 'queued', 'x', 'x')");
    db1.close();

    const db2 = openDb(file, [...MIGRATIONS, extra]);
    expect(appliedIds(db2)).toEqual([...ALL, LAST + 1]);
    db2.close();

    const backup = `${file}.bak-${LAST}`;
    expect(existsSync(backup)).toBe(true);
    const old = new Database(backup, { readonly: true });
    expect(appliedIds(old)).toEqual(ALL);
    expect(old.query("SELECT title FROM tickets").all()).toEqual([{ title: "t" }]);
    const cols = old.query<{ name: string }, []>("PRAGMA table_info(tickets)").all().map((c) => c.name);
    expect(cols).not.toContain("notes");
    old.close();
  });

  test("a failing migration is rolled back and not recorded", () => {
    const dir = tempDir();
    const file = join(dir, "state.db");
    openDb(file).close();
    const bad: Migration = { id: LAST + 1, name: "bad", sql: "CREATE TABLE half (x); SELECT * FROM missing_table;" };
    expect(() => openDb(file, [...MIGRATIONS, bad])).toThrow();
    const db = new Database(file);
    expect(appliedIds(db)).toEqual(ALL);
    expect(tables(db)).not.toContain("half");
    db.close();
  });

  test("migrations run in id order whatever order they're listed in", () => {
    const file = join(tempDir(), "state.db");
    const db = openDb(file, [extra, ...[...MIGRATIONS].reverse()]);
    expect(appliedIds(db)).toEqual([...ALL, LAST + 1]);
    db.close();
  });
});
