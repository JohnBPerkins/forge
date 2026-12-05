/**
 * A sandbox can fail to start for a while for a reason outside Forge, above
 * all Docker Hub's pull limit. The run then waits and tries again, keeping its
 * place, instead of failing: a failed run would free its slot, the loop would
 * claim the next ticket, that would fail the same way, and the queue would
 * empty in seconds. Waiting runs hold their slots, so nothing new starts either.
 */
import { RunnerBusyError, type Runner, type SandboxSpec } from "./runner";

/** About an hour in all, the length of Docker Hub's limit window. */
export const BUSY_DELAYS_MS: readonly number[] = [1, 2, 4, 8, 15, 15, 15].map((m) => m * 60_000);

export interface PatienceOptions {
  /** Aborting ends a wait at once; the start then fails with the busy error. */
  signal?: AbortSignal;
  /** Called before each wait. */
  onWait: (spec: SandboxSpec, waitMs: number, error: RunnerBusyError) => void;
  delaysMs?: readonly number[];
}

/** `inner`, but `start` waits and tries again while it throws RunnerBusyError. */
export function patientRunner(inner: Runner, opts: PatienceOptions): Runner {
  const delays = opts.delaysMs ?? BUSY_DELAYS_MS;
  // A function, so TypeScript doesn't assume the signal can't change across an await.
  const aborted = () => opts.signal?.aborted === true;
  return {
    ...(inner.hostAlias !== undefined && { hostAlias: inner.hostAlias }),
    async start(spec) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await inner.start(spec);
        } catch (e) {
          if (!(e instanceof RunnerBusyError) || aborted()) throw e;
          const wait = delays[attempt];
          if (wait === undefined) {
            const minutes = Math.round(delays.reduce((a, b) => a + b, 0) / 60_000);
            throw new RunnerBusyError(`still couldn't start a sandbox after waiting ${minutes} minutes: ${e.message}`);
          }
          opts.onWait(spec, wait, e);
          await sleep(wait, opts.signal);
          if (aborted()) throw e;
        }
      }
    },
    stop: (name) => inner.stop(name),
    list: () => inner.list(),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
