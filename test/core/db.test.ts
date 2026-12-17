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
    expect(tables(db)).toEqual(["artifacts", "code_indexed", "code_symbols", "commit_origins", "diff_viewed", "events", "job_suggestions", "jobs", "limits", "migrations", "pauses", "problem_occurrences", "problems", "prs", "quiz_results", "review_drafts", "review_marks", "run_log", "runs", "settings", "spend", "summaries", "tickets"]);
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

  test("migration 3 rebuilds tickets keeping every row, id and reference", () => {
    const file = join(tempDir(), "state.db");
    const v2 = openDb(file, MIGRATIONS.filter((m) => m.id <= 2));
    v2.run("INSERT INTO tickets (project, title, state, reason, created_at, updated_at) VALUES ('p', 'a', 'needs_you', 'why', 'x', 'x')");
    v2.run("INSERT INTO tickets (project, title, state, created_at, updated_at) VALUES ('p', 'b', 'queued', 'x', 'x')");
    v2.run("INSERT INTO runs (ticket_id, stage, state, started_at) VALUES (1, 'implement', 'failed', 'x')");
    v2.run("INSERT INTO events (at, ticket_id, run_id, kind) VALUES ('x', 1, 1, 'run.start')");
    v2.close();

    const db = openDb(file);
    expect(appliedIds(db)).toEqual(ALL);
    expect(db.query("SELECT id, title, state, reason, note, priority FROM tickets ORDER BY id").all()).toEqual([
      { id: 1, title: "a", state: "needs_you", reason: "why", note: null, priority: 0 },
      { id: 2, title: "b", state: "queued", reason: null, note: null, priority: 0 },
    ]);
    expect(db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    // References still point at the rebuilt table, and new ids carry on.
    expect(() => db.run("INSERT INTO runs (ticket_id, stage, state, started_at) VALUES (99, 'implement', 'running', 'x')")).toThrow();
    db.run("INSERT INTO tickets (project, title, state, created_at, updated_at) VALUES ('p', 'c', 'closed', 'x', 'x')");
    expect(db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM tickets").get()?.id).toBe(3);
    db.close();
  });
});
