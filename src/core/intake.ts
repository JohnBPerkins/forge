/**
 * Intake (Phase 3, task 2): an idea becomes a spec for one of Forge's
 * projects, or a proposed new project waiting for the owner.
 *
 * An idea has no project yet, so intake has no manifest to run under. It runs
 * in an empty run folder, with every project and its repos listed in its
 * prompt, reaching only the model API, on config.yaml's `intake_agent`, within
 * INTAKE_LIMITS and the machine's spend cap. It's a read-only stage: nothing in
 * its folder is kept but `result.json`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { machineHeadroom } from "./caps";
import { recordEvent } from "./events";
import { aborted, OWNER_STOP, OWNER_STOP_REASON, patient, PROMPT_PATH, readResult, runAgent, SHUTDOWN_REASON, type FlowDeps, type FlowOutcome } from "./flow";
import { loadManifests, type Manifest } from "./manifest";
import { loadPromptTemplate } from "./prompt";
import { RESULT_PATH } from "./result";
import { endRun, startRun, type RunState } from "./runs";
import { getTicket, setSpec, transition, type Ticket } from "./tickets";
import { requeueOrFail } from "./resume";

/** Intake reads and writes a page; it needs far less than an implement run. */
export const INTAKE_LIMITS = { minutes: 15, spendUsd: 2 };

/** The intake prompt: the template, the idea, any note from the owner, and the projects to choose from. */
export function buildIntakePrompt(template: string, idea: Ticket, projects: Manifest[]): string {
  const lines = [template.trimEnd(), "", `# Idea ${idea.id}`, "", idea.body.trim(), ""];
  if (idea.note !== null && idea.note.trim() !== "") {
    lines.push("## Note from the owner", "", "An earlier spec for this idea was sent back with this note. Read it before you start.", "", idea.note.trim(), "");
  }
  lines.push("## Projects", "");
  if (projects.length === 0) lines.push("Forge runs no projects yet, so this idea needs a new one.");
  for (const p of projects) lines.push(`- \`${p.project}\`: ${p.repos.map((r) => r.name).join(", ")}`);
  return `${lines.join("\n")}\n`;
}

/** Run intake for a claimed idea and move it to Needs you with its spec, or with why there isn't one. */
export async function runIntake(deps: FlowDeps, ticketId: number): Promise<FlowOutcome> {
  const { db } = deps;
  const idea = getTicket(db, ticketId);
  if (idea === null || idea.state !== "running" || idea.type !== "idea") throw new Error(`ticket ${ticketId} isn't a running idea`);
  const run = startRun(db, ticketId, "intake");
  const end = (state: FlowOutcome["state"], runState: Exclude<RunState, "running">, reason: string | null): FlowOutcome => {
    endRun(db, run, runState, reason);
    transition(db, ticketId, state, reason ?? undefined);
    return { runId: run.id, state, reason, prs: [] };
  };
  // Drained by Forge's shutdown: back to the queue to run again (task 10); intake keeps nothing to resume from.
  const stopped = (): FlowOutcome => {
    if (deps.signal?.reason === OWNER_STOP) return end("needs_you", "stopped", OWNER_STOP_REASON);
    endRun(db, run, "stopped", SHUTDOWN_REASON);
    const state = requeueOrFail(db, ticketId);
    return { runId: run.id, state: state === "queued" ? "queued" : "failed", reason: getTicket(db, ticketId)?.reason ?? null, prs: [] };
  };

  const root = join(deps.config.runs_dir, String(run.id));
  try {
    const projects = loadManifests(deps.home);
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeFileSync(join(root, PROMPT_PATH), buildIntakePrompt(loadPromptTemplate(deps.home, "intake"), idea, projects));
    recordEvent(db, { kind: "workspace", ticketId, runId: run.id, data: { branch: null, repos: [] } });

    const agent = await runAgent({ ...deps, runner: patient(deps, run) }, run, {
      root,
      ticketId,
      project: idea.project,
      egress: [...deps.agent.hosts],
      agent: deps.config.intake_agent,
      minutes: INTAKE_LIMITS.minutes,
      spendUsd: INTAKE_LIMITS.spendUsd,
      caps: () => machineHeadroom(db, deps.config),
    });
    if (agent.stopped === "shutdown") return stopped();
    if (agent.stopped === "time") return end("needs_you", "stopped", `stopped after intake's ${INTAKE_LIMITS.minutes}-minute limit`);
    if (agent.stopped === "cap") return end("needs_you", "stopped", `stopped at ${agent.cap?.label}; work is paused until you resume it`);
    if (agent.stopped === "spend") return end("needs_you", "stopped", `stopped at intake's $${INTAKE_LIMITS.spendUsd} spend limit`);
    if (agent.code !== 0) return end("needs_you", "failed", `the agent exited with code ${agent.code}`);

    const result = readResult(root, "intake");
    recordEvent(db, { kind: "result", ticketId, runId: run.id, data: result.ok ? { ...result.value } : { errors: result.errors } });
    if (!result.ok) return end("needs_you", "failed", `${RESULT_PATH} is invalid: ${result.errors.join("; ")}`);
    if (result.value.outcome !== "success") return end("needs_you", "failed", `the agent reported ${result.value.outcome}: ${result.value.notes ?? result.value.summary}`);
    const spec = result.value.spec!;
    if (spec.project !== null && !projects.some((p) => p.project === spec.project)) {
      return end("needs_you", "failed", `intake chose the project "${spec.project}", which Forge doesn't run`);
    }
    setSpec(db, ticketId, spec);
    if (spec.new_project !== null) return end("needs_you", "succeeded", `proposes a new project "${spec.new_project.name}": ${spec.new_project.why}`);
    // A spec for a project Forge runs goes straight on to planning, as an epic (task 4).
    db.run("UPDATE tickets SET type = 'epic' WHERE id = ?", [ticketId]);
    return end("queued", "succeeded", `spec ready for ${spec.project}; planning next`);
  } catch (e) {
    if (aborted(deps)) return stopped();
    return end("failed", "failed", `Forge error: ${(e as Error).message}`);
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (e) {
      recordEvent(db, { kind: "cleanup.failed", ticketId, runId: run.id, data: { dir: root, error: (e as Error).message } });
    }
  }
}
