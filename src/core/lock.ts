/**
 * One Forge process per control folder. Crash recovery stops every Forge
 * sandbox it finds, so a second process would kill the first one's runs.
 */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class LockError extends Error {
  override name = "LockError";
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Take `<home>/forge.pid`, replacing it if the process that wrote it is gone. Returns the release function. */
export function acquireLock(home: string): () => void {
  const file = join(home, "forge.pid");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      return () => {
        try {
          if (readFileSync(file, "utf8").trim() === String(process.pid)) unlinkSync(file);
        } catch {
          // already gone
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(readFileSync(file, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) throw new LockError(`Forge is already running (pid ${pid})`);
      unlinkSync(file); // left by a Forge that crashed
    }
  }
  throw new LockError(`couldn't take ${file}`);
}
