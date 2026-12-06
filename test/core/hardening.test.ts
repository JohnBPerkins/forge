import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backupDir, backupState, KEEP_BACKUPS, listBackups } from "../../src/core/backup";
import { checkCache, tcpConnect } from "../../src/core/cache-check";
import { openState } from "../../src/core/db";
import { listProblems } from "../../src/core/problems";
import { roomProblem } from "../../src/core/room";
import { addTicket } from "../../src/core/tickets";
import { tempDir } from "../helpers";

const DAY = new Date("2026-12-10T12:00:00.000Z");

describe("daily backups of state.db", () => {
  test("one a day, readable only by Forge's user, and restored cleanly", () => {
    const home = tempDir();
    const db = openState(home);
    addTicket(db, { project: "toy", title: "in the backup" });
    const file = backupState(db, home, DAY);
    expect(file).toBe(join(backupDir(home), "state-2026-12-10.db"));
    expect(statSync(file!).mode & 0o777).toBe(0o600);
    // Again the same day: nothing new.
    expect(backupState(db, home, new Date("2026-12-10T20:00:00.000Z"))).toBeNull();

    // Restore: the backup as another Forge's state.db opens, passes SQLite's integrity check, and holds the ticket.
    const restored = tempDir();
    copyFileSync(file!, join(restored, "state.db"));
    const back = openState(restored);
    expect(back.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(back.query("SELECT title FROM tickets").all()).toEqual([{ title: "in the backup" }]);
  });

  test("keeps the newest fourteen", () => {
    const home = tempDir();
    const db = openState(home);
    mkdirSync(backupDir(home), { recursive: true });
    for (let d = 1; d <= 20; d++) writeFileSync(join(backupDir(home), `state-2026-11-${String(d).padStart(2, "0")}.db`), "old");
    backupState(db, home, DAY);
    const kept = listBackups(home);
    expect(kept).toHaveLength(KEEP_BACKUPS);
    expect(kept[0]).toBe("state-2026-12-10.db");
    expect(kept.at(-1)).toBe("state-2026-11-08.db");
  });
});

describe("the Docker Hub cache", () => {
  test("a stopped cache shows as a problem in the app; a running one doesn't", async () => {
    const db = openState(tempDir());
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const mirror = `127.0.0.1:${server.port}`;
    expect(await checkCache(db, mirror, tcpConnect)).toBeNull();
    expect(listProblems(db)).toEqual([]);
    server.stop(true);
    const down = await checkCache(db, mirror, tcpConnect);
    expect(down).toContain(`the Docker Hub cache at ${mirror} is down`);
    expect(listProblems(db).map((p) => [p.kind, p.title])).toEqual([["setup", `The Docker Hub cache at ${mirror} is down`]]);
    // Down again: the same problem counts up, not a new one.
    await checkCache(db, mirror, tcpConnect);
    expect(listProblems(db)).toHaveLength(1);
  });

  test("with no cache set, there's nothing to check", async () => {
    expect(await checkCache(openState(tempDir()), null, async () => Promise.reject(new Error("never")))).toBeNull();
  });
});

describe("room for the machine's other services", () => {
  test("sandboxes at once times each one's share must leave memory and CPUs free", () => {
    const m = { cpus: 8, memoryGb: 32 };
    expect(roomProblem(3, { cpus: 2, memoryGb: 4 }, m)).toBeNull();
    expect(roomProblem(8, { cpus: 1, memoryGb: 4 }, m)).toContain("need 32 GB, but this machine has 32 GB and Forge keeps 4 GB");
    expect(roomProblem(5, { cpus: 2, memoryGb: 2 }, m)).toContain("need 10, but this machine has 8");
  });
});
