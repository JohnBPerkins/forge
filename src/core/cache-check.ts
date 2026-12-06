/**
 * Is the Docker Hub cache up (Phase 4 task 10)? With sbx set to pull through
 * a cache (docs/validator.md, "A Docker Hub cache"), no sandbox can start
 * while it's down. config.yaml's `registry_mirror` says where it is; every
 * five minutes Forge tries to connect, and a cache that doesn't answer is a
 * problem in the app until it does.
 */
import type { Db } from "./db";
import { reportProblem } from "./problems";

export type Connect = (host: string, port: number) => Promise<void>;

const TIMEOUT_MS = 5000;

/** Open a TCP connection and close it again, or throw. */
export const tcpConnect: Connect = (host, port) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${TIMEOUT_MS / 1000}s`)), TIMEOUT_MS);
    Bun.connect({
      hostname: host,
      port,
      socket: {
        open(s) {
          clearTimeout(timer);
          s.end();
          resolve();
        },
        error(_s, e) {
          clearTimeout(timer);
          reject(e);
        },
        data() {},
      },
    }).catch((e: unknown) => {
      clearTimeout(timer);
      reject(e as Error);
    });
  });

/** `host:port` into its parts, or null. */
export function parseMirror(mirror: string): { host: string; port: number } | null {
  const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(mirror);
  return m === null ? null : { host: m[1]!, port: Number(m[2]) };
}

/** Check the cache, and report it as a problem when it's down. Returns why it's down, or null when it's up or there's none. */
export async function checkCache(db: Db, mirror: string | null, connect: Connect = tcpConnect, at: Date = new Date()): Promise<string | null> {
  if (mirror === null) return null;
  const where = parseMirror(mirror);
  if (where === null) return null;
  try {
    await connect(where.host, where.port);
    return null;
  } catch (e) {
    const why = `the Docker Hub cache at ${mirror} is down (${(e as Error).message}): sandboxes can't start until it's back`;
    reportProblem(db, { kind: "setup", project: "", title: `The Docker Hub cache at ${mirror} is down`, key: `cache ${mirror}`, detail: why }, at);
    return why;
  }
}
