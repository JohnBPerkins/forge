/**
 * A read-only job's run (Phase 3, task 11): the `job` stage reads the project
 * with the job's instructions, and its findings go where the job says: the
 * job's history, or the project's backlog. A read-write job's ticket goes
 * through the implement flow instead, and its changes become a PR.
 */
import { addToBacklog } from "./backlog";
import { recordEvent } from "./events";
import { runStage, SHUTDOWN_REASON, type FlowDeps, type FlowOutcome } from "./flow";
import { loadJobs } from "./jobs";
import { requeueOrFail } from "./resume";
import { getTicket, transition } from "./tickets";
import { reportProblem } from "./problems";

export async function runJob(deps: FlowDeps, ticketId: number): Promise<FlowOutcome> {
  const { db } = deps;
  const t = getTicket(db, ticketId);
  if (t === null || t.state !== "running" || t.type !== "job" || t.job === null) throw new Error(`ticket ${ticketId} isn't a running job`);
  const job = loadJobs(deps.home).jobs.find((j) => j.name === t.job);
  const out = await runStage(deps, ticketId, "job", `## The job: ${t.job}\n\n${t.body.trim()}\n`);
  const end = (state: "done" | "needs_you" | "failed", reason: string): FlowOutcome => {
    transition(db, ticketId, state, reason);
    return { runId: out.runId, state, reason, prs: [] };
  };
  if (!out.ok) {
    if (out.reason === SHUTDOWN_REASON) {
      const state = requeueOrFail(db, ticketId);
      return { runId: out.runId, state: state === "queued" ? "queued" : "failed", reason: getTicket(db, ticketId)?.reason ?? null, prs: [] };
    }
    return end(out.reason.startsWith("Forge error:") ? "failed" : "needs_you", out.reason);
  }
  const { summary, notes } = out.result;
  const to = job?.output === "backlog" || job?.output === "problem" || job?.output === "decision" ? job.output : "history";
  recordEvent(db, { kind: "job.output", ticketId, runId: out.runId, data: { job: t.job, to, summary, notes: notes ?? null } });
  if (to === "backlog") {
    const item = addToBacklog(db, t.project, `${t.job}: ${summary}${notes === undefined ? "" : `\n\n${notes}`}`, { why: `Found by the ${t.job} job` });
    return end("done", `added to ${t.project}'s backlog as #${item.id}: ${summary}`);
  }
  if (to === "problem") {
    const p = reportProblem(db, { kind: "job", project: t.project, title: `${t.job}: ${summary.split("\n")[0]!.slice(0, 120)}`, key: `${t.job} ${summary}`, ticketId, runId: out.runId, detail: notes ?? "" });
    return end("done", `recorded as problem #${p.id}: ${summary}`);
  }
  // One batch of findings for the owner to decide on, in the focus queue (Phase 4 task 8).
  if (to === "decision") return end("needs_you", summary);
  return end("done", summary);
}
