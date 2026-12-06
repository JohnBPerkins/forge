/**
 * Daily backups of state.db (Phase 4 task 10): one a day, at 03:30 by the
 * job schedule (or once when Forge starts after missing it), into
 * `backups/state-<day>.db`, keeping the newest 14. Each is a consistent copy
 * made by SQLite itself (VACUUM INTO), so it opens on its own.
 *
 * To restore one: stop Forge (`sudo systemctl stop forge`), copy it over
 * ~/.forge/state.db, remove state.db-wal and state.db-shm, and start Forge.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { localDayOf } from "./usage-time";

export const KEEP_BACKUPS = 14;
const FILE = /^state-(\d{4}-\d{2}-\d{2})\.db$/;

export const backupDir = (home: string) => join(home, "backups");

/** The backups there are, newest first. */
export function listBackups(home: string): string[] {
  const dir = backupDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => FILE.test(f))
    .sort()
    .reverse();
}

/** Back up today's state.db unless that's done, then keep only the newest KEEP_BACKUPS. Returns the file, or null if today's was there. */
export function backupState(db: Db, home: string, now: Date = new Date()): string | null {
  const dir = backupDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `state-${localDayOf(now.toISOString())}.db`);
  let made: string | null = null;
  if (!existsSync(file)) {
    db.run("VACUUM INTO ?", [file]);
    chmodSync(file, 0o600);
    made = file;
    recordEvent(db, { kind: "backup", data: { file } }, now);
  }
  for (const old of listBackups(home).slice(KEEP_BACKUPS)) rmSync(join(dir, old), { force: true });
  return made;
}
