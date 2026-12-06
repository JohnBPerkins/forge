/**
 * Room for the machine's other services (Phase 4 task 10): sandboxes at once
 * times each one's CPUs and memory should leave a share of the machine free.
 * Forge says so when it starts, as a problem in the app, rather than refusing.
 */
import { cpus, totalmem } from "node:os";
import type { Db } from "./db";
import { reportProblem } from "./problems";

/** Memory kept free for everything else, in GB. */
export const RESERVE_GB = 4;

export interface Machine {
  cpus: number;
  memoryGb: number;
}

export const thisMachine = (): Machine => ({ cpus: cpus().length, memoryGb: Math.floor(totalmem() / 1024 ** 3) });

/** Why these sandboxes don't leave room, or null when they do. */
export function roomProblem(sandboxes: number, each: { cpus: number; memoryGb: number }, m: Machine): string | null {
  const memory = sandboxes * each.memoryGb;
  const cores = sandboxes * each.cpus;
  const free = m.memoryGb - RESERVE_GB;
  if (memory > free) return `${sandboxes} sandboxes at ${each.memoryGb} GB need ${memory} GB, but this machine has ${m.memoryGb} GB and Forge keeps ${RESERVE_GB} GB for its other services; lower sandboxes at once or config.yaml's sandbox_memory_gb`;
  if (cores > m.cpus) return `${sandboxes} sandboxes at ${each.cpus} CPUs need ${cores}, but this machine has ${m.cpus}; lower sandboxes at once or config.yaml's sandbox_cpus`;
  return null;
}

/** Check and, if there's no room, report it as a problem. Returns the problem text, or null. */
export function checkRoom(db: Db, sandboxes: number, each: { cpus: number; memoryGb: number }, m: Machine = thisMachine()): string | null {
  const why = roomProblem(sandboxes, each, m);
  if (why !== null) reportProblem(db, { kind: "setup", project: "", title: "Sandboxes leave too little room on this machine", key: "room", detail: why });
  return why;
}
