/** Audit events as lines people read, for the app's history. */
import { checkLine, type CheckResult } from "../checks/types";
import type { ForgeEvent } from "./events";

const s = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));
const money = (v: unknown): string | null => (typeof v === "number" ? `$${v.toFixed(2)}` : null);
const indent = (text: unknown): string[] =>
  typeof text === "string" && text.trim() !== "" ? text.trimEnd().split("\n").map((l) => `      ${l}`) : [];

/** One event as a line, plus any indented detail lines. */
export function describe(e: ForgeEvent): string[] {
  const d = e.data;
  switch (e.kind) {
    case "ticket.added":
      return [
        d.type === "idea"
          ? `idea added: ${s(d.title)}`
          : `added to ${s(d.project)}: ${s(d.title)}${Array.isArray(d.after) && d.after.length > 0 ? `, after ${d.after.map((x) => `#${s(x)}`).join(", ")}` : ""}`,
      ];
    case "ticket.edited":
      return [`edited by you: ${Array.isArray(d.changed) ? d.changed.map(s).join(", ") : ""}`];
    case "ticket.state":
      return [`${s(d.from)} -> ${s(d.to)}${d.reason !== null && d.reason !== undefined ? `: ${s(d.reason)}` : ""}`];
    case "ticket.claimed":
      return ["claimed"];
    case "ticket.sent_back":
      return [d.note !== null && d.note !== undefined ? `sent back with a note: ${s(d.note)}` : "sent back"];
    case "ticket.owner_step_answered":
      return [d.done === true ? "you did the step it asked for; it's back in the queue" : "you couldn't do the step it asked for; it's back in the queue"];
    case "network.granted":
      return [`its sandboxes may also reach ${(d.hosts as string[]).join(", ")}, granted with its plan`];
    case "artifact":
      return [`published the ${s(d.type)} "${s(d.title)}" (${s(d.name)}, version ${String(d.version)})`];
    case "quiz.graded":
      return [`quiz answered: ${String(d.score)} of ${String(d.total)} right`];
    case "ticket.deferred":
      return [`deferred until ${s(d.until)}: ${s(d.reason)}`];
    case "focus.reviewed":
      return [`you took ${Math.max(1, Math.round(Number(d.ms) / 60_000))} min over it in focus mode`];
    case "ticket.run_next":
      return ["moved to the front of the queue"];
    case "ticket.stop":
      return [`stop requested by ${s(d.by)}`];
    case "run.start":
      return [`started (${s(d.stage)})`];
    case "workspace":
      return (d.repos as string[]).length === 0 ? ["an empty run folder, no repos"] : [`cloned ${(d.repos as string[]).join(", ")} on ${s(d.branch)}`];
    case "problem":
      return [`problem #${s(d.problem)}: ${s(d.title)}${typeof d.count === "number" && d.count > 1 ? ` (seen ${d.count} times)` : ""}`];
    case "brief":
      return [`brief written${d.by === "code_review" ? " by the code review" : d.by === "epic" ? " from its tickets' briefs" : ""}: ${s(d.changed)}`];
    case "brief.failed":
      return [`no brief: ${s(d.reason)}`];
    case "job.fired":
      return [`queued by the ${s(d.job)} job${d.why !== undefined ? `, for ${s(d.why)}` : ""}`];
    case "job.suggested":
      return [`suggested the job "${s(d.name)}": ${s(d.why)}; it waits for your approval in Schedules`];
    case "job.suggestion_approved":
    case "job.suggestion_rejected":
      return [`the job "${s(d.name)}" it suggested was ${e.kind.endsWith("approved") ? "approved" : "rejected"} by ${s(d.by)}`];
    case "job.output":
      return [`${s(d.job)} found: ${s(d.summary)}${d.to === "backlog" ? " (added to the backlog)" : ""}`, ...indent(d.notes)];
    case "sweep.stuck":
      return [`stuck for ${s(d.minutes)} minutes; the nightly sweep restarted it`];
    case "sweep.waiting":
      return [`waiting on you for ${s(d.days)} days`];
    case "model.step_up":
      return [`stepping up to ${s(d.model)}: ${s(d.why)}`];
    case "epic.merged":
      return [`merged into epic #${s(d.epic)}'s branch in ${s(d.repo)} (${s(d.sha).slice(0, 12)})`];
    case "epic.conflict":
      return [`conflicts with epic #${s(d.epic)}'s branch in ${s(d.repo)}: ${(d.files as string[]).join(", ")}`];
    case "epic.pr_failed":
      return [`couldn't open the epic's pull request: ${s(d.error)}`];
    case "epic.approved":
      return [`approved by ${s(d.by)}: ${s(d.queued)} queued${typeof d.waiting === "number" && d.waiting > 0 ? `, ${d.waiting} waiting for you` : ""} (${(d.children as number[]).map((id) => `#${id}`).join(", ")})`];
    case "spec": {
      const np = d.new_project as { name: string; why: string } | null;
      return [np === null ? `spec for ${s(d.project)}: ${s(d.title)}` : `spec for a new project "${np.name}": ${s(d.title)}`];
    }
    case "sandbox.start":
    case "sandbox.stop":
      return [s(d.name)];
    case "sandbox.wait":
      return [`${s(d.name)} can't start yet, trying again in ${s(d.minutes)} min: ${s(d.error)}`];
    case "agent.start":
      return [`${s(d.tool)}, model ${s(d.model)}`];
    case "agent.exit":
      return [`exit ${s(d.code)}${d.stopped !== null && d.stopped !== undefined ? `, stopped (${s(d.stopped)})` : ""}`, ...indent(d.tail)];
    case "spend": {
      const parts = [`${s(d.calls)} model call${d.calls === 1 ? "" : "s"}`];
      const api = money(d.apiCostUsd);
      const reported = money(d.reportedCostUsd);
      if (api !== null) parts.push(`${api} API-equivalent`);
      if (reported !== null) parts.push(`${reported} reported by the agent`);
      if (typeof d.unpricedCalls === "number" && d.unpricedCalls > 0) parts.push(`${d.unpricedCalls} on unpriced models`);
      return [parts.join(", ")];
    }
    case "commits":
      return [Object.entries(d).map(([dir, n]) => `${dir}: ${s(n)}`).join(", ") || "none"];
    case "result":
      return Array.isArray(d.errors) ? [`invalid: ${(d.errors as string[]).join("; ")}`] : [`${s(d.outcome)}: ${s(d.summary)}`, ...indent(d.notes)];
    case "check":
      return [`${d.ok === true ? "pass" : "FAIL"} ${checkLine(d as unknown as CheckResult)}`, ...indent(d.detail)];
    case "push":
      return [`${s(d.repo)} ${s(d.branch)}`];
    case "pr":
      return [`${s(d.repo)} #${s(d.number)} ${s(d.url)}`];
    case "pr.state":
      return [`${s(d.repo)} #${s(d.number)} ${s(d.state)}`];
    case "pr.approved":
      return [`${s(d.repo)} #${s(d.number)} approved on GitHub by ${s(d.by)}`];
    case "run.end":
      return [`${s(d.state)}${d.reason !== null && d.reason !== undefined ? `: ${s(d.reason)}` : ""}`];
    case "repo.check": {
      const results = (d.results as { repo: string; ok: boolean; problems: { what: string }[] }[]) ?? [];
      return results.map((r) => (r.ok ? `${r.repo}: set up as Forge needs` : `${r.repo}: ${r.problems.map((p) => p.what).join("; ")}`));
    }
    case "control.updated":
      return [`control repo moved to ${s(d.to).slice(0, 12)}`];
    case "control.rejected":
      return [`control repo commit ${s(d.commit).slice(0, 12)} refused, keeping the last good copy:`, ...((d.problems as string[]) ?? []).map((p) => `      ${p}`)];
    case "pause":
      return [`${s(d.scope)} paused: ${s(d.reason)}`];
    case "resume":
      return [`${s(d.scope)} resumed by ${s(d.by)}`];
    case "cleanup.failed":
      return [`couldn't delete ${s(d.dir)}: ${s(d.error)}`];
    default:
      return [JSON.stringify(d)];
  }
}

/** `<date> <time>  [run N]  <kind>  <what>`, then any detail lines. */
export function formatEvent(e: ForgeEvent): string[] {
  const at = e.at.replace("T", " ").replace(/\.\d+Z$/, "Z");
  const run = e.run_id !== null ? `run ${e.run_id}` : "";
  const [first = "", ...rest] = describe(e);
  return [`${at}  ${run.padEnd(7)}  ${e.kind.padEnd(14)}  ${first}`, ...rest];
}
