/**
 * One ticket, start to finish: workspace, agent in a sandbox, Forge's checks,
 * push and PR. The ticket must already be `running` (the loop claims it).
 *
 * The agent's word decides nothing on its own: a run reaches `done` only when
 * the agent reports success, made commits, and every check passed.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "../agents/adapter";
import { needsReview, runChecks } from "../checks/index";
import { readSecret, tokenForUrl, type Credentials } from "../git/credentials";
import type { GitHubClient } from "../git/github";
import { publish, type Published } from "../git/publish";
import { collectCommits, prepareWorkspace, type Workspace } from "../git/workspace";
import { patientRunner } from "../runner/patient";
import { sandboxName, type Runner } from "../runner/runner";
import type { AgentAccess } from "../server/agent";
import type { Config } from "./config";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { loadManifest, type AgentSpec, type Manifest } from "./manifest";
import { paths } from "./paths";
import { buildPrompt, loadPromptTemplate, OWNER_STEP_STAGES } from "./prompt";
import { parseResult, RESULT_PATH, type ParseResult, type ResultFor, type ReviewResult } from "./result";
import { prReview, renderChange, returnOrWait } from "./reviews";
import { implementAgent } from "./step-up";
import { failingTest, reportProblem } from "./problems";
import { jobBudget } from "./jobs";
import { DRAINED_REASON, ownerStepReason, requeueOrFail, salvage, STUCK_REASON } from "./resume";
import { ticketPrs } from "./prs";
import { recordOrigins } from "./provenance";
import { openEpicPrIfDone } from "./epics";
import { mergeIntoEpic } from "../git/epic-branch";
import { epicBranch } from "../git/push";
import { agentFor, STAGES, type StageName } from "./stages";
import { endRun, startRun, type Run, type RunState } from "./runs";
import { getTicket, hostsOf, setOwnerStep, transition, type Ticket } from "./tickets";
import { headroom, pauseAtCap, type Headroom } from "./caps";
import { checkProject } from "../checks/repo-check";
import { agentEgress, checkEgress } from "./egress";
import { RunLog } from "./runlog";
import { recordLimits, setReportedCost, SpendRecorder } from "./usage";

/** Per sandbox, from the plan's sizing; tune from real runs. */
/** Each sandbox's CPUs and memory, from config.yaml (Phase 4 task 10). */
export const sandboxCaps = (config: Pick<Config, "sandbox_cpus" | "sandbox_memory_gb">) => ({ cpus: config.sandbox_cpus, memoryGb: config.sandbox_memory_gb });
/** Each check command's time limit. */
export const CHECK_TIMEOUT_MS = 15 * 60_000;
export const PROMPT_PATH = ".forge/prompt.md";
const MAX_RESULT_BYTES = 64 * 1024;
const TAIL_LINES = 30;

export interface FlowDeps {
  db: Db;
  home: string;
  config: Config;
  runner: Runner;
  agent: AgentAdapter;
  github: GitHubClient;
  /** GitHub tokens for cloning private repos and the push. Never enter a sandbox. */
  credentials?: Credentials;
  /** For pushing a change to CI the owner allowed (Phase 4 task 17); nothing else uses it. */
  ciCredentials?: Credentials;
  gitleaks?: string;
  /**
   * Aborted to stop the run: its sandbox is stopped. With reason OWNER_STOP
   * (Stop in the app) the ticket waits for the owner; otherwise Forge is
   * shutting down and the ticket fails with SHUTDOWN_REASON.
   */
  signal?: AbortSignal;
  /** How long to wait between tries when sandboxes can't start for now (tests shorten it). */
  busyDelaysMs?: readonly number[];
  /** The agent API, which gives each agent run its MCP tools; absent, runs get none. */
  agentApi?: AgentAccess;
}

export const SHUTDOWN_REASON = DRAINED_REASON;
/** The abort reason for Stop in the app. */
export const OWNER_STOP = "owner";
export const OWNER_STOP_REASON = "Stopped by you";
/** The abort reason for the nightly sweep restarting a stuck run. */
export const RESTART = "restart";

/** A function, not an inline check, so TypeScript doesn't assume it can't change across an await. */
export const aborted = (deps: FlowDeps): boolean => deps.signal?.aborted === true;

export interface FlowOutcome {
  runId: number;
  /** queued: a stage handed the ticket on to the next (intake to planning). */
  state: "done" | "needs_you" | "failed" | "queued";
  reason: string | null;
  prs: Published[];
}

export interface AgentOutcome {
  code: number;
  /** Why Forge stopped the sandbox early, if it did. */
  stopped: "time" | "spend" | "cap" | "shutdown" | null;
  /** The spend cap that stopped it, when `stopped` is "cap". */
  cap: Headroom | null;
  /** API-equivalent spend by Forge's count, or the agent's own report when it sent no usage. */
  spendUsd: number | null;
  tail: string[];
}

export async function runTicket(deps: FlowDeps, ticketId: number): Promise<FlowOutcome> {
  const { db } = deps;
  const ticket = getTicket(db, ticketId);
  if (ticket === null || ticket.state !== "running") throw new Error(`ticket ${ticketId} isn't running`);
  const run = startRun(db, ticketId, "implement");
  // On shutdown, also stop the check sandbox if the run is in its checks.
  const stopChecks = () => void deps.runner.stop(sandboxName(deps.config.instance, "check", run.id)).catch(() => {});
  deps.signal?.addEventListener("abort", stopChecks);
  try {
    return await runStages({ ...deps, runner: patient(deps, run) }, ticket, run);
  } finally {
    deps.signal?.removeEventListener("abort", stopChecks);
  }
}

/** The runner, waiting at Docker Hub's pull limit rather than failing (src/runner/patient.ts). */
export function patient(deps: FlowDeps, run: Run): Runner {
  return patientRunner(deps.runner, {
    ...(deps.signal !== undefined && { signal: deps.signal }),
    ...(deps.busyDelaysMs !== undefined && { delaysMs: deps.busyDelaysMs }),
    onWait: (spec, ms, e) =>
      recordEvent(deps.db, { kind: "sandbox.wait", ticketId: run.ticket_id, runId: run.id, data: { name: spec.name, minutes: ms / 60_000, error: e.message } }),
  });
}

export type StageOutcome<S extends StageName> =
  | { runId: number; ok: true; result: ResultFor<S> }
  | { runId: number; ok: false; reason: string };

/**
 * One run of a read-only stage (intake, planning, review) for a ticket: the
 * project's repos in a sandbox, the stage's prompt and model, and its
 * result.json, with `extra` (what it works on beyond the ticket) at the end of
 * its prompt. Forge never fetches, checks or pushes what such a run commits;
 * its folders are deleted when it ends. The ticket's state is the caller's to
 * change.
 */
export async function runStage<S extends StageName>(deps: FlowDeps, ticketId: number, stage: S, extra = ""): Promise<StageOutcome<S>> {
  if (STAGES[stage].access !== "read-only") throw new Error(`${stage} isn't a read-only stage; runTicket runs it`);
  const { db } = deps;
  const ticket = getTicket(db, ticketId);
  if (ticket === null) throw new Error(`ticket ${ticketId} doesn't exist`);
  const run = startRun(db, ticketId, stage);
  const fail = (state: "failed" | "stopped", reason: string): StageOutcome<S> => {
    endRun(db, run, state, reason);
    return { runId: run.id, ok: false, reason };
  };
  const folders: string[] = [join(paths(deps.home).repos, String(run.id))];
  try {
    const manifest = loadManifest(deps.home, ticket.project);
    const ws = await prepareWorkspace({
      home: deps.home,
      runsDir: deps.config.runs_dir,
      runId: run.id,
      ticketId,
      repos: manifest.repos,
      ...(deps.credentials !== undefined && { credentials: deps.credentials }),
    });
    folders.push(ws.root);
    recordEvent(db, { kind: "workspace", ticketId, runId: run.id, data: { branch: ws.branch, repos: ws.repos.map((r) => r.name) } });
    mkdirSync(join(ws.root, ".forge"));
    // `extra` is what the stage works on beyond the ticket: a plan to review, a diff.
    writeFileSync(join(ws.root, PROMPT_PATH), `${buildPrompt(loadPromptTemplate(deps.home, stage), ticket, manifest, stage)}${extra === "" ? "" : `\n${extra.trimEnd()}\n`}`);

    const plan = planFor(deps, ws, manifest, stage);
    const jobUsd = jobBudget(deps.home, ticket);
    const agent = await runAgent({ ...deps, runner: patient(deps, run) }, run, { ...plan, spendUsd: Math.min(plan.spendUsd, jobUsd ?? Infinity) });
    if (agent.stopped === "shutdown") return fail("stopped", deps.signal?.reason === OWNER_STOP ? OWNER_STOP_REASON : SHUTDOWN_REASON);
    if (agent.stopped === "time") return fail("stopped", `stopped after the ${manifest.limits.minutes_per_run}-minute limit`);
    if (agent.stopped === "cap") return fail("stopped", `stopped at ${agent.cap?.label}; work is paused until you resume it`);
    if (agent.stopped === "spend") return fail("stopped", `stopped at the $${manifest.limits.spend_per_run_usd} spend limit`);
    if (agent.code !== 0) return fail("failed", `the agent exited with code ${agent.code}`);
    const result = readResult(ws.root, stage);
    recordEvent(db, { kind: "result", ticketId, runId: run.id, data: result.ok ? { ...result.value } : { errors: result.errors } });
    if (!result.ok) return fail("failed", `${RESULT_PATH} is invalid: ${result.errors.join("; ")}`);
    const step = result.value.owner_step;
    if (step !== undefined && OWNER_STEP_STAGES.includes(stage)) {
      // The caller moves the ticket to Needs you with this reason; the step stays on it until the owner answers.
      setOwnerStep(db, ticketId, step);
      return fail("stopped", ownerStepReason(step.where));
    }
    if (result.value.outcome !== "success") return fail("failed", `the agent reported ${result.value.outcome}: ${result.value.notes ?? result.value.summary}`);
    endRun(db, run, "succeeded", null);
    return { runId: run.id, ok: true, result: result.value };
  } catch (e) {
    if (aborted(deps)) return fail("stopped", SHUTDOWN_REASON);
    return fail("failed", `Forge error: ${(e as Error).message}`);
  } finally {
    // Whatever the stage committed goes with its folders.
    for (const dir of folders) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        recordEvent(db, { kind: "cleanup.failed", ticketId, runId: run.id, data: { dir, error: (e as Error).message } });
      }
    }
  }
}

async function runStages(deps: FlowDeps, ticket: Ticket, run: Run): Promise<FlowOutcome> {
  const { db } = deps;
  const ticketId = ticket.id;

  const end = (state: FlowOutcome["state"], runState: Exclude<RunState, "running">, reason: string | null, prs: Published[] = []): FlowOutcome => {
    endRun(db, run, runState, reason);
    transition(db, ticketId, state, reason ?? undefined);
    return { runId: run.id, state, reason, prs };
  };
  // Stopped by the owner: it waits for them. Drained by Forge's own shutdown: it goes back to the queue and resumes (task 10).
  const stopped = (): FlowOutcome => {
    if (deps.signal?.reason === OWNER_STOP) return end("needs_you", "stopped", OWNER_STOP_REASON);
    endRun(db, run, "stopped", deps.signal?.reason === RESTART ? STUCK_REASON : SHUTDOWN_REASON);
    const state = requeueOrFail(db, ticketId);
    return { runId: run.id, state: state === "queued" ? "queued" : "failed", reason: getTicket(db, ticketId)?.reason ?? null, prs: [] };
  };

  try {
    const manifest = loadManifest(deps.home, ticket.project);
    // The repo check, before anything is cloned. A failure stops the run unless the manifest says github_check: warn.
    const repoChecks = await checkProject(deps.github, manifest);
    const failing = repoChecks.filter((r) => !r.ok);
    if (repoChecks.length > 0) recordEvent(db, { kind: "repo.check", ticketId, runId: run.id, data: { results: repoChecks } });
    if (failing.length > 0 && manifest.github_check === "enforce") {
      const first = failing[0]!;
      return end("needs_you", "failed", `GitHub repo check failed for ${first.repo}: ${first.problems.map((p) => p.what).join("; ")}. The project's page says how to fix it.`);
    }
    // An interrupted run's commits, so this one picks up where it left off (task 10).
    const resumed = await salvage(db, deps.home, deps.config.runs_dir, ticketId, manifest);
    const ws = await prepareWorkspace({
      home: deps.home,
      runsDir: deps.config.runs_dir,
      runId: run.id,
      ticketId,
      repos: manifest.repos,
      ...(deps.credentials !== undefined && { credentials: deps.credentials }),
      // An epic's child starts from the epic's branch, which holds the children already done (task 8).
      ...(ticket.parent_id !== null && { baseBranch: epicBranch(ticket.parent_id) }),
      ...(resumed !== null && { resume: resumed.repos }),
      // A PR the owner sent back carries on from its own commits, and the push updates the same PR (Phase 4 task 6).
      ...(resumed === null && ticketPrs(db, ticketId).some((p) => p.state === "open") && { continuePr: true }),
    });
    // Each repo's starting point, so a later run can rebuild this one's folder if it's interrupted.
    const base = Object.fromEntries(ws.repos.map((r) => [r.dir, { sha: r.baseSha, branch: r.baseBranch, default: r.defaultBranch }]));
    recordEvent(db, { kind: "workspace", ticketId, runId: run.id, data: { branch: ws.branch, repos: ws.repos.map((r) => r.name), from: ws.repos[0]?.baseBranch ?? null, base } });
    if (resumed !== null) {
      recordEvent(db, { kind: "run.resumed", ticketId, runId: run.id, data: { from: resumed.from, commits: resumed.commits } });
      for (const f of resumed.folders) rmSync(f, { recursive: true, force: true });
    }

    mkdirSync(join(ws.root, ".forge"));
    writeFileSync(join(ws.root, PROMPT_PATH), buildPrompt(loadPromptTemplate(deps.home, "implement"), ticket, manifest));

    // Step up to the larger model after repeated check failures, or for always-needs-you paths (task 9).
    const chosen = implementAgent(db, ticket, manifest);
    if (chosen.why !== null) recordEvent(db, { kind: "model.step_up", ticketId, runId: run.id, data: { model: chosen.agent.model, why: chosen.why } });
    // Hosts the owner granted this ticket with its plan (task 16), in its agent and check sandboxes alone.
    const granted = hostsOf(ticket).map((h) => h.host);
    if (granted.length > 0) recordEvent(db, { kind: "network.granted", ticketId, runId: run.id, data: { hosts: granted } });
    // A ticket the owner allowed to change CI (task 17): its guard hook lets it, and its checks flag the change.
    const allowCi = ticket.ci !== null;
    const plan = { ...planFor(deps, ws, manifest, "implement", granted), allowCi };
    // A job's ticket keeps to the job's own per-run budget, if that's lower.
    const jobUsd = jobBudget(deps.home, ticket);
    const agent = await runAgent(deps, run, { ...plan, agent: chosen.agent, spendUsd: Math.min(plan.spendUsd, jobUsd ?? Infinity) });
    const commits = await collectCommits(ws);
    // Blame's record of a pushed repo's commits (src/core/provenance.ts): only once Forge has pushed them, never on the agent's word.
    const recordPushed = (repo: Workspace["repos"][number]) =>
      recordOrigins(db, { repo: repo.name, shas: (commits.get(repo.dir) ?? []).map((c) => c.sha), ticketId, runId: run.id, kind: "agent" });
    const made = [...commits.values()].reduce((n, c) => n + c.length, 0);
    recordEvent(db, { kind: "commits", ticketId, runId: run.id, data: Object.fromEntries([...commits].map(([dir, cs]) => [dir, cs.length])) });

    if (agent.stopped === "shutdown") return stopped();
    // Problems (task 12): a limit hit, a blocker the agent reported, a failed check.
    const problem = (kind: "limit" | "blocker" | "check", title: string, key: string, detail = "") =>
      reportProblem(db, { kind, project: manifest.project, title, key, ticketId, runId: run.id, detail });
    if (agent.stopped !== null) {
      const which = agent.stopped === "cap" ? (agent.cap?.label ?? "a spend cap") : agent.stopped === "time" ? "the time limit" : "the spend limit";
      problem("limit", `Runs in ${manifest.project} hit ${which}`, `${agent.stopped} ${agent.stopped === "cap" ? which : ""}`, `#${ticketId} ${ticket.title}`);
    }
    if (agent.stopped === "time") return end("needs_you", "stopped", `stopped after the ${manifest.limits.minutes_per_run}-minute limit`);
    if (agent.stopped === "cap") return end("needs_you", "stopped", `stopped at ${agent.cap?.label}; work is paused until you resume it`);
    if (agent.stopped === "spend") {
      return end("needs_you", "stopped", `stopped at the $${manifest.limits.spend_per_run_usd} spend limit ($${agent.spendUsd?.toFixed(2)} so far)`);
    }
    if (agent.code !== 0) return end("needs_you", "failed", `the agent exited with code ${agent.code}`);
    const result = readResult(ws.root, "implement");
    recordEvent(db, { kind: "result", ticketId, runId: run.id, data: result.ok ? { ...result.value } : { errors: result.errors } });
    if (!result.ok) return end("needs_you", "failed", `${RESULT_PATH} is invalid: ${result.errors.join("; ")}`);
    const step = result.value.owner_step;
    if (step !== undefined) {
      // Its folder is kept: once the owner answers, the next run resumes from these commits (resume.ts).
      setOwnerStep(db, ticketId, step);
      return end("needs_you", "stopped", ownerStepReason(step.where));
    }
    if (result.value.outcome !== "success") {
      const why = result.value.notes ?? result.value.summary;
      problem("blocker", `An agent in ${manifest.project} was blocked: ${why.split("\n")[0]!.slice(0, 120)}`, why, `#${ticketId} ${ticket.title}`);
      return end("needs_you", "failed", `the agent reported ${result.value.outcome}: ${why}`);
    }
    if (made === 0) return end("needs_you", "failed", "the agent made no commits");
    if (aborted(deps)) return stopped();

    const checks = await runChecks({
      db,
      ticketId,
      runner: deps.runner,
      ws,
      commits,
      egress: checkEgress(manifest, granted),
      ciAllowed: allowCi,
      instance: deps.config.instance,
      paths: { never_touch: manifest.never_touch, always_needs_you: manifest.always_needs_you },
      accept: ticket.accept,
      ...sandboxCaps(deps.config),
      timeoutMs: CHECK_TIMEOUT_MS,
      ...(deps.gitleaks !== undefined && { gitleaks: deps.gitleaks }),
    });
    // A shutdown during the checks stops their sandbox, which would read as a failed check.
    if (aborted(deps)) return stopped();
    if (!checks.ok) {
      const failed = checks.results.find((r) => !r.ok);
      if (failed !== undefined) {
        // The same test failing again is the same problem, whatever else the output says.
        const test = failingTest(failed.detail ?? "");
        const where = `${failed.name}${failed.repo !== undefined ? ` in ${failed.repo}` : ""}`;
        problem("check", `${where} fails: ${test ?? failed.summary}`, `${failed.name} ${failed.repo ?? ""} ${test ?? failed.summary}`, failed.detail ?? "");
      }
      return end("needs_you", "failed", `check failed: ${failed?.name}${failed?.repo !== undefined ? ` (${failed.repo})` : ""}: ${failed?.summary}`);
    }

    const cleanUp = () => {
      for (const dir of [ws.root, join(paths(deps.home).repos, String(run.id))]) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch (e) {
          recordEvent(db, { kind: "cleanup.failed", ticketId, runId: run.id, data: { dir, error: (e as Error).message } });
        }
      }
    };

    // Code review (task 6), before anything is pushed: a rejected change goes back to the implementer once.
    let review: ReviewResult | null = null;
    let reviewTrouble: string | null = null;
    if (manifest.reviews.includes("code")) {
      const r = await runStage(deps, ticketId, "code_review", await renderChange(ws, commits));
      if (aborted(deps)) return stopped();
      if (!r.ok) reviewTrouble = `Forge's code review didn't finish: ${r.reason}`;
      else if (r.result.verdict === "reject") {
        endRun(db, run, "failed", "code review asked for changes");
        const back = returnOrWait(db, getTicket(db, ticketId)!, "code_review", r.result);
        cleanUp();
        return { runId: run.id, state: back.state, reason: back.reason, prs: [] };
      } else review = r.result;
    }

    // The owner's brief (Phase 4 task 5): from the code review when it wrote one, else from its own
    // read-only run when the manifest's reviews include "brief". One that won't come is logged, never a reason to hold the change back.
    let brief = review?.brief ?? null;
    let briefBy = "code_review";
    if (brief === null && manifest.reviews.includes("brief")) {
      const b = await runStage(deps, ticketId, "brief", await renderChange(ws, commits));
      if (aborted(deps)) return stopped();
      if (b.ok) brief = b.result.brief;
      else recordEvent(db, { kind: "brief.failed", ticketId, runId: run.id, data: { reason: b.reason } });
      briefBy = "brief";
    }
    if (brief !== null) recordEvent(db, { kind: "brief", ticketId, runId: run.id, data: { ...brief, by: briefBy } });

    // An epic's child is merged into the epic's branch instead of getting a PR; the epic gets one PR when they're all in.
    // One that touches an always-needs-you path (such as .forge/rules/) gets its own PR, which waits for the owner, even inside an epic.
    if (ticket.parent_id !== null && needsReview(checks).length === 0) {
      const epicId = ticket.parent_id;
      for (const repo of ws.repos.filter((x) => (commits.get(x.dir) ?? []).length > 0)) {
        const m = await mergeIntoEpic(repo, ws.branch, epicId, await tokenForUrl(deps.credentials, repo.url));
        if (!m.ok) {
          recordEvent(db, { kind: "epic.conflict", ticketId, runId: run.id, data: { epic: epicId, repo: repo.name, files: m.conflicts } });
          const files = [...m.conflicts].sort().join(" ");
          reportProblem(db, { kind: "conflict", project: manifest.project, title: `Epic #${epicId}'s work collides in ${repo.name}: ${files}`, key: `${epicId} ${repo.name} ${files}`, ticketId, runId: run.id });
          cleanUp();
          return end("needs_you", "failed", `it conflicts with epic #${epicId}'s branch in ${repo.name}: ${m.conflicts.join(", ")}`);
        }
        recordEvent(db, { kind: "epic.merged", ticketId, runId: run.id, data: { epic: epicId, repo: repo.name, defaultBranch: repo.defaultBranch, sha: m.sha } });
        // The merge pushed the child's commits to the epic's branch: they're recorded for the child, and so is the merge.
        recordPushed(repo);
        recordOrigins(db, { repo: repo.name, shas: [m.sha], ticketId, runId: run.id, kind: "epic_merge" });
      }
      cleanUp();
      const done = end("done", "succeeded", null);
      try {
        const prs = await openEpicPrIfDone(db, deps.github, epicId, run.id);
        return { ...done, prs };
      } catch (e) {
        recordEvent(db, { kind: "epic.pr_failed", ticketId: epicId, runId: run.id, data: { error: (e as Error).message } });
        return done;
      }
    }

    const prs = await publish({ db, ticket, ws, commits, result: result.value, checks, spendUsd: agent.spendUsd, credentials: deps.credentials, ciCredentials: deps.ciCredentials, github: deps.github, brief, onPushed: recordPushed });
    // The PRs exist now: a review that won't post, or a folder that won't delete, is logged, not a failed ticket.
    if (review !== null || reviewTrouble !== null) {
      for (const p of prs) {
        const dir = ws.repos.find((x) => x.name === p.repo)?.dir ?? "";
        const body = review === null ? { body: reviewTrouble!, comments: [] } : prReview(dir, review, null);
        try {
          await deps.github.commentReview(p.repo, p.pr.number, body);
          recordEvent(db, { kind: "review.posted", ticketId, runId: run.id, data: { repo: p.repo, number: p.pr.number, comments: body.comments.length } });
        } catch (e) {
          recordEvent(db, { kind: "review.post_failed", ticketId, runId: run.id, data: { repo: p.repo, number: p.pr.number, error: (e as Error).message } });
        }
      }
    }
    cleanUp();
    return end("done", "succeeded", null, prs);
  } catch (e) {
    if (aborted(deps)) return stopped();
    return end("failed", "failed", `Forge error: ${(e as Error).message}`);
  }
}

/** What one agent run gets: its folder, network, model and limits. */
export interface AgentPlan {
  /** The run folder, the sandbox's one mount. */
  root: string;
  ticketId: number;
  /** For spend rows; "" before an idea has a project. */
  project: string;
  egress: string[];
  agent: AgentSpec;
  minutes: number;
  spendUsd: number;
  /** The spend caps that apply, read again after each model call. */
  caps: () => Headroom[];
  /** The owner approved this ticket to change CI. */
  allowCi?: boolean;
  /** For a project with model_key: api, the Anthropic API key, which sbx gives the sandbox through its proxy (task 12). */
  modelKey?: string;
}

/** The file in secrets/ holding the Anthropic API key, for projects with model_key: api. */
export const MODEL_KEY_FILE = "anthropic-api-key";

/** A stage's plan from its project's manifest, with any hosts the owner granted the ticket. */
function planFor(deps: FlowDeps, ws: Workspace, manifest: Manifest, stage: StageName, granted: readonly string[] = []): AgentPlan {
  return {
    ...(manifest.model_key === "api" && { modelKey: readSecret(deps.home, MODEL_KEY_FILE, "an Anthropic API key, for projects with model_key: api") }),
    root: ws.root,
    ticketId: ws.ticketId,
    project: manifest.project,
    egress: agentEgress(manifest, deps.agent.hosts, granted),
    agent: agentFor(stage, manifest),
    minutes: manifest.limits.minutes_per_run,
    spendUsd: manifest.limits.spend_per_run_usd,
    caps: () => headroom(deps.db, deps.config, manifest),
  };
}

/** Run the agent in a sandbox holding only the run folder, within the plan's time and spend limits. */
export async function runAgent(deps: FlowDeps, run: Run, plan: AgentPlan): Promise<AgentOutcome> {
  // The agent API: a token for this run alone, and its port the only thing on the host the sandbox may reach.
  const api = deps.agentApi;
  const token = api?.register({ runId: run.id, ticketId: plan.ticketId, stage: run.stage as StageName });
  try {
    return await runAgentIn(deps, run, plan, api === undefined || token === undefined ? null : { port: api.port, token });
  } finally {
    if (token !== undefined) api?.unregister(token);
  }
}

async function runAgentIn(deps: FlowDeps, run: Run, plan: AgentPlan, mcp: { port: number; token: string } | null): Promise<AgentOutcome> {
  const { db, runner } = deps;
  const name = sandboxName(deps.config.instance, "run", run.id);
  const box = await runner.start({
    name,
    mount: plan.root,
    egress: mcp === null ? plan.egress : [...plan.egress, `localhost:${mcp.port}`],
    ...sandboxCaps(deps.config),
    env: {},
    kind: deps.agent.sandboxKind,
    ...(plan.modelKey !== undefined && { modelKey: plan.modelKey }),
  });
  recordEvent(db, { kind: "sandbox.start", ticketId: plan.ticketId, runId: run.id, data: { name, ...(plan.modelKey !== undefined && { model_key: "api" }) } });

  const out: AgentOutcome = { code: -1, stopped: null, cap: null, spendUsd: null, tail: [] };
  const spend = new SpendRecorder(db, { project: plan.project, ticketId: plan.ticketId, runId: run.id, stage: run.stage });
  const log = new RunLog(db, run.id);
  let reportedUsd: number | null = null;
  // At a limit, destroy the whole sandbox rather than trusting a kill to reach inside it.
  let stopping: Promise<void> | undefined;
  const stop = (why: "time" | "spend" | "cap" | "shutdown") => {
    if (stopping !== undefined) return;
    out.stopped = why;
    stopping = runner.stop(name);
  };
  const timer = setTimeout(() => stop("time"), plan.minutes * 60_000);
  const onShutdown = () => stop("shutdown");
  if (deps.signal?.aborted === true) onShutdown();
  deps.signal?.addEventListener("abort", onShutdown);
  try {
    const { tool, model } = plan.agent;
    db.run("UPDATE runs SET model = ? WHERE id = ?", [model, run.id]);
    recordEvent(db, { kind: "agent.start", ticketId: plan.ticketId, runId: run.id, data: { tool, model } });
    const agent = await deps.agent.run({
      sandbox: box,
      promptFile: PROMPT_PATH,
      model,
      ...(mcp !== null && { mcp: { url: `http://${runner.hostAlias ?? "127.0.0.1"}:${mcp.port}/mcp`, token: mcp.token } }),
      ...(plan.allowCi === true && { allowCi: true }),
    });
    for await (const e of agent.events) {
      if (e.kind === "usage") {
        spend.usage(e.messageId, e.model, e.usage);
        if (spend.totalUsd >= plan.spendUsd) stop("spend");
        else {
          // Spend rows are written as calls happen, so this counts the project's other runs too.
          const reached = plan.caps().find((r) => r.left <= 0);
          if (reached !== undefined) {
            out.cap = reached;
            stop("cap");
          }
        }
        continue;
      }
      if (e.kind === "limits") {
        recordLimits(db, run.id, e.reading);
        continue;
      }
      if (e.kind === "result") reportedUsd = e.costUsd;
      const line = e.kind === "text" ? e.text : e.kind === "tool" ? `[${e.name}]${e.detail !== undefined ? ` ${e.detail}` : ""}` : e.kind === "output" ? e.line : undefined;
      if (line === undefined) continue;
      log.add(e.kind === "text" ? "text" : e.kind === "tool" ? "tool" : "output", line);
      out.tail.push(line);
      if (out.tail.length > TAIL_LINES) out.tail.shift();
    }
    out.code = await agent.exited;
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onShutdown);
    await (stopping ?? runner.stop(name));
    recordEvent(db, { kind: "sandbox.stop", ticketId: plan.ticketId, runId: run.id, data: { name } });
  }
  if (reportedUsd !== null) setReportedCost(db, run.id, reportedUsd);
  // A cap this run reached pauses what it covers, so no other run starts over it.
  pauseAtCap(db, plan.caps());
  out.spendUsd = spend.callCount > 0 ? spend.totalUsd : reportedUsd;
  recordEvent(db, {
    kind: "spend",
    ticketId: plan.ticketId,
    runId: run.id,
    data: { calls: spend.callCount, apiCostUsd: spend.callCount > 0 ? spend.totalUsd : null, reportedCostUsd: reportedUsd, unpricedCalls: spend.unpriced },
  });
  recordEvent(db, {
    kind: "agent.exit",
    ticketId: plan.ticketId,
    runId: run.id,
    data: { code: out.code, stopped: out.stopped, ...((out.code !== 0 || out.stopped !== null) && { tail: out.tail.join("\n") }) },
  });
  return out;
}

/**
 * Read `.forge/result.json` from the run folder. The agent controls that
 * folder, so refuse anything that isn't a plain, small file: a symlink there
 * could point Forge at a file on the host.
 */
export function readResult<S extends StageName = "implement">(root: string, stage: S = "implement" as S): ParseResult<ResultFor<S>> {
  const dir = lstatSync(join(root, ".forge"), { throwIfNoEntry: false });
  if (dir === undefined || !dir.isDirectory()) return { ok: false, errors: [".forge is missing or not a folder"] };
  let fd: number;
  try {
    fd = openSync(join(root, RESULT_PATH), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, errors: [code === "ENOENT" ? "missing" : code === "ELOOP" ? "is a symlink" : `can't open it (${code})`] };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, errors: ["not a regular file"] };
    if (st.size > MAX_RESULT_BYTES) return { ok: false, errors: [`larger than ${MAX_RESULT_BYTES} bytes`] };
    return parseResult(readFileSync(fd, "utf8"), stage);
  } finally {
    closeSync(fd);
  }
}

