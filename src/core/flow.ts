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
import { runChecks } from "../checks/index";
import type { Credentials } from "../git/credentials";
import type { GitHubClient } from "../git/github";
import { publish, type Published } from "../git/publish";
import { collectCommits, prepareWorkspace, type Workspace } from "../git/workspace";
import { patientRunner } from "../runner/patient";
import type { Runner } from "../runner/runner";
import type { Config } from "./config";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { loadManifest, type Manifest } from "./manifest";
import { paths } from "./paths";
import { buildPrompt, loadPromptTemplate } from "./prompt";
import { parseResult, RESULT_PATH, type ParseResult } from "./result";
import { endRun, startRun, type Run, type RunState } from "./runs";
import { getTicket, transition, type Ticket } from "./tickets";
import { headroom, pauseAtCap, type Headroom } from "./caps";
import { checkProject } from "../checks/repo-check";
import { agentEgress, checkEgress } from "./egress";
import { RunLog } from "./runlog";
import { recordLimits, setReportedCost, SpendRecorder } from "./usage";

/** Per sandbox, from the plan's sizing; tune from real runs. */
export const SANDBOX_CAPS = { cpus: 2, memoryGb: 4 };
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
  gitleaks?: string;
  /**
   * Aborted to stop the run: its sandbox is stopped. With reason OWNER_STOP
   * (Stop in the app) the ticket waits for the owner; otherwise Forge is
   * shutting down and the ticket fails with SHUTDOWN_REASON.
   */
  signal?: AbortSignal;
  /** How long to wait between tries when sandboxes can't start for now (tests shorten it). */
  busyDelaysMs?: readonly number[];
}

export const SHUTDOWN_REASON = "Forge shut down before the run finished";
/** The abort reason for Stop in the app. */
export const OWNER_STOP = "owner";
export const OWNER_STOP_REASON = "Stopped by you";

/** A function, not an inline check, so TypeScript doesn't assume it can't change across an await. */
const aborted = (deps: FlowDeps): boolean => deps.signal?.aborted === true;

export interface FlowOutcome {
  runId: number;
  state: "done" | "needs_you" | "failed";
  reason: string | null;
  prs: Published[];
}

interface AgentOutcome {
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
  const stopChecks = () => void deps.runner.stop(`forge-check-${run.id}`).catch(() => {});
  deps.signal?.addEventListener("abort", stopChecks);
  // At Docker Hub's pull limit, wait for sandboxes rather than fail (src/runner/patient.ts).
  const runner = patientRunner(deps.runner, {
    ...(deps.signal !== undefined && { signal: deps.signal }),
    ...(deps.busyDelaysMs !== undefined && { delaysMs: deps.busyDelaysMs }),
    onWait: (spec, ms, e) =>
      recordEvent(db, { kind: "sandbox.wait", ticketId, runId: run.id, data: { name: spec.name, minutes: ms / 60_000, error: e.message } }),
  });
  try {
    return await runStages({ ...deps, runner }, ticket, run);
  } finally {
    deps.signal?.removeEventListener("abort", stopChecks);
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
  const stopped = (): FlowOutcome =>
    deps.signal?.reason === OWNER_STOP ? end("needs_you", "stopped", OWNER_STOP_REASON) : end("failed", "stopped", SHUTDOWN_REASON);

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
    const ws = await prepareWorkspace({
      home: deps.home,
      runsDir: deps.config.runs_dir,
      runId: run.id,
      ticketId,
      repos: manifest.repos,
      ...(deps.credentials !== undefined && { credentials: deps.credentials }),
    });
    recordEvent(db, { kind: "workspace", ticketId, runId: run.id, data: { branch: ws.branch, repos: ws.repos.map((r) => r.name) } });

    mkdirSync(join(ws.root, ".forge"));
    writeFileSync(join(ws.root, PROMPT_PATH), buildPrompt(loadPromptTemplate(deps.home), ticket, manifest));

    const agent = await runAgent(deps, run, ws, manifest);
    const commits = await collectCommits(ws);
    const made = [...commits.values()].reduce((n, c) => n + c.length, 0);
    recordEvent(db, { kind: "commits", ticketId, runId: run.id, data: Object.fromEntries([...commits].map(([dir, cs]) => [dir, cs.length])) });

    if (agent.stopped === "shutdown") return stopped();
    if (agent.stopped === "time") return end("needs_you", "stopped", `stopped after the ${manifest.limits.minutes_per_run}-minute limit`);
    if (agent.stopped === "cap") return end("needs_you", "stopped", `stopped at ${agent.cap?.label}; work is paused until you resume it`);
    if (agent.stopped === "spend") {
      return end("needs_you", "stopped", `stopped at the $${manifest.limits.spend_per_run_usd} spend limit ($${agent.spendUsd?.toFixed(2)} so far)`);
    }
    if (agent.code !== 0) return end("needs_you", "failed", `the agent exited with code ${agent.code}`);
    const result = readResult(ws.root);
    recordEvent(db, { kind: "result", ticketId, runId: run.id, data: result.ok ? { ...result.value } : { errors: result.errors } });
    if (!result.ok) return end("needs_you", "failed", `${RESULT_PATH} is invalid: ${result.errors.join("; ")}`);
    if (result.value.outcome !== "success") {
      const why = result.value.notes ?? result.value.summary;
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
      egress: checkEgress(manifest),
      paths: { never_touch: manifest.never_touch, always_needs_you: manifest.always_needs_you },
      accept: ticket.accept,
      ...SANDBOX_CAPS,
      timeoutMs: CHECK_TIMEOUT_MS,
      ...(deps.gitleaks !== undefined && { gitleaks: deps.gitleaks }),
    });
    // A shutdown during the checks stops their sandbox, which would read as a failed check.
    if (aborted(deps)) return stopped();
    if (!checks.ok) {
      const failed = checks.results.find((r) => !r.ok);
      return end("needs_you", "failed", `check failed: ${failed?.name}${failed?.repo !== undefined ? ` (${failed.repo})` : ""}: ${failed?.summary}`);
    }

    const prs = await publish({ db, ticket, ws, commits, result: result.value, checks, spendUsd: agent.spendUsd, credentials: deps.credentials, github: deps.github });
    // The PRs exist now, so a folder that won't delete is logged, not a failed ticket.
    for (const dir of [ws.root, join(paths(deps.home).repos, String(run.id))]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        recordEvent(db, { kind: "cleanup.failed", ticketId, runId: run.id, data: { dir, error: (e as Error).message } });
      }
    }
    return end("done", "succeeded", null, prs);
  } catch (e) {
    if (aborted(deps)) return stopped();
    return end("failed", "failed", `Forge error: ${(e as Error).message}`);
  }
}

/** Run the agent in a sandbox holding only the run folder, within the manifest's time and spend limits. */
async function runAgent(deps: FlowDeps, run: Run, ws: Workspace, manifest: Manifest): Promise<AgentOutcome> {
  const { db, runner } = deps;
  const name = `forge-run-${run.id}`;
  const box = await runner.start({
    name,
    mount: ws.root,
    egress: agentEgress(manifest, deps.agent.hosts),
    ...SANDBOX_CAPS,
    env: {},
    kind: deps.agent.sandboxKind,
  });
  recordEvent(db, { kind: "sandbox.start", ticketId: ws.ticketId, runId: run.id, data: { name } });

  const out: AgentOutcome = { code: -1, stopped: null, cap: null, spendUsd: null, tail: [] };
  const spend = new SpendRecorder(db, { project: manifest.project, ticketId: ws.ticketId, runId: run.id, stage: run.stage });
  const log = new RunLog(db, run.id);
  let reportedUsd: number | null = null;
  // At a limit, destroy the whole sandbox rather than trusting a kill to reach inside it.
  let stopping: Promise<void> | undefined;
  const stop = (why: "time" | "spend" | "cap" | "shutdown") => {
    if (stopping !== undefined) return;
    out.stopped = why;
    stopping = runner.stop(name);
  };
  const timer = setTimeout(() => stop("time"), manifest.limits.minutes_per_run * 60_000);
  const onShutdown = () => stop("shutdown");
  if (deps.signal?.aborted === true) onShutdown();
  deps.signal?.addEventListener("abort", onShutdown);
  try {
    const model = manifest.agents.implementer.model;
    recordEvent(db, { kind: "agent.start", ticketId: ws.ticketId, runId: run.id, data: { tool: manifest.agents.implementer.tool, model } });
    const agent = await deps.agent.run({ sandbox: box, promptFile: PROMPT_PATH, model });
    for await (const e of agent.events) {
      if (e.kind === "usage") {
        spend.usage(e.messageId, e.model, e.usage);
        if (spend.totalUsd >= manifest.limits.spend_per_run_usd) stop("spend");
        else {
          // Spend rows are written as calls happen, so this counts the project's other runs too.
          const reached = headroom(db, deps.config, manifest).find((r) => r.left <= 0);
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
    recordEvent(db, { kind: "sandbox.stop", ticketId: ws.ticketId, runId: run.id, data: { name } });
  }
  if (reportedUsd !== null) setReportedCost(db, run.id, reportedUsd);
  // A cap this run reached pauses what it covers, so no other run starts over it.
  pauseAtCap(db, headroom(db, deps.config, manifest));
  out.spendUsd = spend.callCount > 0 ? spend.totalUsd : reportedUsd;
  recordEvent(db, {
    kind: "spend",
    ticketId: ws.ticketId,
    runId: run.id,
    data: { calls: spend.callCount, apiCostUsd: spend.callCount > 0 ? spend.totalUsd : null, reportedCostUsd: reportedUsd, unpricedCalls: spend.unpriced },
  });
  recordEvent(db, {
    kind: "agent.exit",
    ticketId: ws.ticketId,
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
export function readResult(root: string): ParseResult {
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
    return parseResult(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

