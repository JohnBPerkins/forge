import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { MIGRATIONS, type Migration } from "./migrations";
import { paths } from "./paths";

export type Db = Database;

/** Open (creating if needed) and migrate `<home>/state.db`. */
export function openState(home: string): Db {
  return openDb(paths(home).state);
}

/** Open a SQLite file and bring its schema up to date. */
export function openDb(file: string, migrations: Migration[] = MIGRATIONS): Db {
  const db = new Database(file, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  migrate(db, file, migrations);
  return db;
}

/**
 * Apply migrations not yet recorded in the `migrations` table, each in its own
 * transaction. If the database already holds a schema, it is first copied to
 * `<file>.bak-<last applied id>` so a bad migration can be undone by hand.
 * Returns the ids applied.
 */
export function migrate(db: Db, file: string, migrations: Migration[]): number[] {
  db.run(`CREATE TABLE IF NOT EXISTS migrations (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(db.query<{ id: number }, []>("SELECT id FROM migrations").all().map((r) => r.id));
  const pending = [...migrations].sort((a, b) => a.id - b.id).filter((m) => !applied.has(m.id));
  if (pending.length === 0) return [];

  if (applied.size > 0) {
    const backup = `${file}.bak-${Math.max(...applied)}`;
    if (!existsSync(backup)) db.run("VACUUM INTO ?", [backup]);
  }

  const record = db.prepare("INSERT INTO migrations (id, name, applied_at) VALUES (?, ?, ?)");
  for (const m of pending) {
    // PRAGMA foreign_keys can't change inside a transaction.
    if (m.rebuilds === true) db.run("PRAGMA foreign_keys = OFF");
    try {
      db.transaction(() => {
        db.run(m.sql);
        if (m.rebuilds === true) {
          const broken = db.query("PRAGMA foreign_key_check").all();
          if (broken.length > 0) throw new Error(`migration ${m.id} would break foreign keys: ${JSON.stringify(broken)}`);
        }
        record.run(m.id, m.name, new Date().toISOString());
      })();
    } finally {
      if (m.rebuilds === true) db.run("PRAGMA foreign_keys = ON");
    }
  }
  return pending.map((m) => m.id);
}
