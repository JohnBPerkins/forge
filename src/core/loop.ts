/**
 * The loop: claim queued tickets within the machine's `sandboxes` limit and
 * each project's `max_agents`, run each one, and repeat. On shutdown it stops
 * claiming and waits for running tickets, then stops whatever is left. On
 * start it cleans up after a Forge that crashed.
 */
import { backupState } from "./backup";
import { checkCache } from "./cache-check";
import { pollTriggers } from "./triggers";
import { sandboxesAtOnce } from "./settings";
import { backPressure } from "./focus";
import { writeSummary, type SummaryKind } from "./summaries";
import type { Runner } from "../runner/runner";
import { headroom, MACHINE, pauseAtCap, pauseOf, projectScope, type Headroom } from "./caps";
import type { Config } from "./config";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { OWNER_STOP, RESTART, runTicket, type FlowDeps, type FlowOutcome } from "./flow";
import { runJob } from "./job-run";
import { tickJobs } from "./jobs";
import { sweep } from "./sweep";
import { revisitDue } from "./backlog";
import { CRASH_REASON, requeueOrFail } from "./resume";
import { epicHold, runPlan } from "./epics";
import { queueOrder, writerHold } from "./scheduler";
import { runIntake } from "./intake";
import { loadManifest } from "./manifest";
import { endRun, type Run } from "./runs";
import { transition, type Ticket } from "./tickets";

/** How long a shutdown waits for running tickets before stopping them. */
export const DRAIN_MS = 30 * 60_000;
export { CRASH_REASON } from "./resume";

/**
 * Move the first queued ticket that may start to `running`, in one
 * transaction, trying them in the scheduler's order (src/core/scheduler.ts).
 * A ticket waits for its dependencies, its epic's money, its project's
 * `max_agents`, writers whose paths it overlaps, a
 * pause, or a spend cap (which pauses its project here, with the reason).
 * Nothing is claimed while the machine is paused or full. Null when nothing fits.
 */
export function claimNext(
  db: Db,
  config: Config,
  maxAgents: (project: string) => number,
  caps: (project: string) => Headroom[] = () => [],
  perEpic: (project: string) => number | null = () => null,
): Ticket | null {
  return db.transaction(() => {
    if (pauseOf(db, MACHINE) !== null) return null;
    const running = db.query<Ticket, []>("SELECT * FROM tickets WHERE state = 'running'").all();
    // Settings' sandboxes at once, else config.yaml's (Phase 4 task 1).
    if (running.length >= sandboxesAtOnce(db, config.sandboxes)) return null;
    const perProject = new Map<string, number>();
    for (const r of running) perProject.set(r.project, (perProject.get(r.project) ?? 0) + 1);
    const queued = queueOrder(db, db.query<Ticket, []>("SELECT * FROM tickets WHERE state = 'queued'").all());
    // Back-pressure (Phase 4 task 5): worked out once, and only if an epic is waiting to be planned.
    let pressure: string | null | undefined;
    for (const t of queued) {
      // Two writers on the same declared paths never run at once; readers aren't held.
      if (writerHold(t, running) !== null) continue;
      // A new epic waits while the owner has more decisions than their review budget covers; running work carries on.
      if (t.type === "epic" && t.plan === null && t.split === null) {
        pressure ??= backPressure(db, new Date(), sandboxesAtOnce(db, config.sandboxes));
        if (pressure !== null) continue;
      }
      // An epic's child waits for its dependencies, and for the owner once the epic's money is spent.
      const hold = epicHold(db, t, perEpic(t.project));
      if (hold !== null) {
        if ("needsYou" in hold) transition(db, t.id, "needs_you", hold.needsYou);
        continue;
      }
      if ((perProject.get(t.project) ?? 0) >= maxAgents(t.project)) continue;
      if (pauseOf(db, projectScope(t.project)) !== null) continue;
      if (pauseAtCap(db, caps(t.project)) !== null) {
        if (pauseOf(db, MACHINE) !== null) return null;
        continue;
      }
      db.run("UPDATE tickets SET unblocked_at = NULL WHERE id = ?", [t.id]);
      const claimed = transition(db, t.id, "running");
      recordEvent(db, { kind: "ticket.claimed", ticketId: t.id });
      return claimed;
    }
    return null;
  })();
}

/** What a claimed ticket runs: intake for an idea, the implement flow for a ticket. */
function work(t: Ticket): (deps: FlowDeps, id: number) => Promise<FlowOutcome> {
  return t.type === "idea" ? runIntake : t.type === "epic" ? runPlan : t.type === "job" ? runJob : runTicket;
}

/** The spend caps for a project's next run, from its manifest and config. None if the manifest won't load. */
export function manifestCaps(db: Db, home: string, config: Config): (project: string) => Headroom[] {
  return (project) => {
    try {
      return headroom(db, config, loadManifest(home, project));
    } catch {
      return [];
    }
  };
}

/** A project's `max_agents`. A project whose manifest won't load gets 1, so its ticket fails visibly. */
/** A project's `spend_per_epic_usd`, or null if its manifest won't load. */
export function manifestPerEpic(home: string): (project: string) => number | null {
  return (project) => {
    try {
      return loadManifest(home, project).limits.spend_per_epic_usd;
    } catch {
      return null;
    }
  };
}

export function manifestMaxAgents(home: string): (project: string) => number {
  return (project) => {
    try {
      return loadManifest(home, project).concurrency.max_agents;
    } catch {
      return 1;
    }
  };
}

/**
 * After a crash: destroy every Forge sandbox, fail the runs and tickets left
 * `running`, and log what was done. Only safe while holding the lock.
 */
export async function recover(db: Db, runner: Runner): Promise<{ sandboxes: string[]; tickets: number[] }> {
  const sandboxes = await runner.list();
  for (const name of sandboxes) await runner.stop(name);
  const runs = db.query<Run, []>("SELECT * FROM runs WHERE state = 'running'").all();
  for (const run of runs) endRun(db, run, "failed", CRASH_REASON);
  const tickets = db.query<{ id: number }, []>("SELECT id FROM tickets WHERE state = 'running' ORDER BY id").all().map((t) => t.id);
  // Interrupted by Forge, not by anything the ticket did: back to the queue, to resume from its last commit (task 10).
  for (const id of tickets) requeueOrFail(db, id);
  if (sandboxes.length > 0 || runs.length > 0 || tickets.length > 0) {
    recordEvent(db, { kind: "recovery", data: { sandboxes, runs: runs.map((r) => r.id), tickets } });
  }
  return { sandboxes, tickets };
}

export interface LoopOptions {
  pollMs?: number;
  log?: (line: string) => void;
}

export type LoopDeps = Omit<FlowDeps, "signal"> & { config: Config; maxAgents: (project: string) => number };

export class Loop {
  private readonly active = new Map<number, Promise<void>>();
  /** One per running ticket, so Stop in the app can stop just that one. */
  private readonly controllers = new Map<number, AbortController>();
  /** A job firing before this was missed while Forge was down. */
  private readonly startedAt = new Date();
  private readonly abort = new AbortController();
  private stopping = false;
  private wake: (() => void) | undefined;
  private readonly pollMs: number;
  private readonly log: (line: string) => void;

  constructor(
    private readonly deps: LoopDeps,
    opts: LoopOptions = {},
  ) {
    this.pollMs = opts.pollMs ?? 5_000;
    this.log = opts.log ?? (() => {});
  }

  /** The ticket's own signal, aborted by `stopTicket` or when Forge shuts down. */
  private flowDeps(ticketId: number): FlowDeps {
    const c = new AbortController();
    this.controllers.set(ticketId, c);
    const onShutdown = () => c.abort("shutdown");
    if (this.abort.signal.aborted) onShutdown();
    else this.abort.signal.addEventListener("abort", onShutdown, { once: true });
    return { ...this.deps, signal: c.signal };
  }

  private release(ticketId: number): void {
    this.controllers.delete(ticketId);
  }

  /** Stop one running ticket (Stop in the app). It then waits for the owner. Returns false if it isn't running here. */
  /** Fire the jobs that are due (src/core/jobs.ts), Forge's own among them. A failure is logged, never fatal. */
  private tickJobs(): void {
    const { db, home, config } = this.deps;
    try {
      tickJobs({
        db,
        home,
        timeZone: config.time_zone,
        now: new Date(),
        startedAt: this.startedAt,
        log: (l) => this.log(l),
        builtIn: {
          "nightly-sweep": () => {
            const r = sweep(db, home, config, new Date(), (id) => this.restartTicket(id));
            this.log(`nightly sweep: ${r.stuck.length} stuck ${r.stuck.length === 1 ? "run" : "runs"} restarted, ${r.waiting.length} waiting on you for over ${config.flag_waiting_days} days`);
          },
          "backlog-revisit": () => {
            for (const t of revisitDue(db)) this.log(`ticket ${t.id}: back from the backlog`);
          },
          // Phase 4 task 10: a copy of state.db a day, and the Docker Hub cache watched.
          "daily-backup": () => {
            const made = backupState(db, home);
            if (made !== null) this.log(`backed up state.db to ${made}`);
          },
          "cache-check": () => {
            void checkCache(db, config.registry_mirror).then((down) => {
              if (down !== null) this.log(down);
            });
          },
          // Phase 4 task 8: jobs that run on a merge, CI failing, or a problem coming back.
          triggers: () => {
            void pollTriggers(db, home, this.deps.github).then(
              (fired) => {
                for (const f of fired) this.log(`job ${f.job}: queued as ticket ${f.ticket}, for ${f.why}`);
                if (fired.length > 0) this.poke();
              },
              (e: unknown) => this.log(`triggers: ${(e as Error).message}`),
            );
          },
          // Phase 4 task 5: written only when something changed since the last one.
          "morning-brief": () => this.summary("morning"),
          "evening-summary": () => this.summary("evening"),
        },
      });
    } catch (e) {
      this.log(`jobs: ${(e as Error).message}`);
    }
  }

  /** Write the morning brief or evening summary, if anything changed since the last one. */
  private summary(kind: SummaryKind): void {
    const { db, config } = this.deps;
    const s = writeSummary(db, kind, new Date(), sandboxesAtOnce(db, config.sandboxes));
    this.log(s === null ? `${kind === "morning" ? "morning brief" : "evening summary"}: nothing changed, so none written` : `${kind === "morning" ? "morning brief" : "evening summary"} written`);
  }

  /** Stop a stuck run so its ticket goes back to the queue. False if this loop isn't running it. */
  restartTicket(ticketId: number): boolean {
    const c = this.controllers.get(ticketId);
    if (c === undefined) return false;
    c.abort(RESTART);
    return true;
  }

  stopTicket(ticketId: number): boolean {
    const c = this.controllers.get(ticketId);
    if (c === undefined) return false;
    c.abort(OWNER_STOP);
    return true;
  }

  /**
   * Stop all agents: stop every running ticket (each comes back to Needs you)
   * and then any Forge sandbox still there. The caller pauses the machine
   * first so nothing new starts.
   */
  async stopAll(): Promise<void> {
    for (const c of this.controllers.values()) c.abort(OWNER_STOP);
    await Promise.all(this.active.values());
    for (const name of await this.deps.runner.list()) await this.deps.runner.stop(name);
  }

  /** Look for work now rather than at the next poll. */
  poke(): void {
    this.wake?.();
  }

  private report(t: Ticket, o: FlowOutcome): void {
    const prs = o.prs.map((p) => ` ${p.pr.url}`).join("");
    this.log(`ticket ${t.id}: ${o.state}${o.reason !== null ? `: ${o.reason}` : ""}${prs}`);
  }

  /** Work the oldest queued ticket that fits, if any, and return its outcome. */
  async runOnce(): Promise<FlowOutcome | null> {
    const t = this.claim();
    if (t === null) return null;
    this.log(`ticket ${t.id}: claimed (${t.project}: ${t.title})`);
    try {
      const o = await work(t)(this.flowDeps(t.id), t.id);
      this.report(t, o);
      return o;
    } finally {
      this.release(t.id);
    }
  }

  /** Claim and run tickets until `stop()`, then wait for the running ones. */
  async run(): Promise<void> {
    while (!this.stopping) {
      this.tickJobs();
      for (let t = this.claim(); t !== null; t = this.claim()) this.launch(t);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.pollMs);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
    await Promise.all(this.active.values());
  }

  private claim(): Ticket | null {
    const { db, home, config } = this.deps;
    return this.stopping ? null : claimNext(db, config, this.deps.maxAgents, manifestCaps(db, home, config), manifestPerEpic(home));
  }

  private launch(t: Ticket): void {
    this.log(`ticket ${t.id}: claimed (${t.project}: ${t.title})`);
    const p = work(t)(this.flowDeps(t.id), t.id)
      .then((o) => this.report(t, o))
      .catch((e: unknown) => this.log(`ticket ${t.id}: Forge error: ${(e as Error).message}`))
      .finally(() => {
        this.active.delete(t.id);
        this.release(t.id);
        this.wake?.();
      });
    this.active.set(t.id, p);
  }

  get running(): number[] {
    return [...this.active.keys()];
  }

  /**
   * Stop claiming, wait up to `graceMs` for running tickets, then stop their
   * sandboxes; those tickets fail with the shutdown reason. Resolves once
   * every ticket has ended.
   */
  async stop(graceMs: number = DRAIN_MS): Promise<void> {
    this.stopping = true;
    this.wake?.();
    if (graceMs <= 0) {
      this.abort.abort();
      await Promise.all(this.active.values());
      return;
    }
    if (this.active.size > 0) this.log(`stopping: waiting up to ${Math.round(graceMs / 60_000)} min for ${this.active.size} running ticket(s)`);
    const timer = setTimeout(() => {
      this.log(`stopping: ${this.active.size} ticket(s) still running; stopping their sandboxes`);
      this.abort.abort();
    }, graceMs);
    await Promise.all(this.active.values());
    clearTimeout(timer);
  }
}
