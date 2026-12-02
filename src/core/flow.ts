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
import type { GitHubClient } from "../git/github";
import { publish, type Published } from "../git/publish";
import { collectCommits, prepareWorkspace, type Workspace } from "../git/workspace";
import type { Runner } from "../runner/runner";
import type { Config } from "./config";
import type { Db } from "./db";
import { recordEvent } from "./events";
import { loadManifest, type Manifest } from "./manifest";
import { paths } from "./paths";
import { buildPrompt, loadPromptTemplate } from "./prompt";
import { parseResult, RESULT_PATH, type ParseResult } from "./result";
import { endRun, startRun, type Run, type RunState } from "./runs";
import { getTicket, transition } from "./tickets";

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
  /** For cloning private repos and the push. Never enters a sandbox. */
  token: string | undefined;
  gitleaks?: string;
}

export interface FlowOutcome {
  runId: number;
  state: "done" | "needs_you" | "failed";
  reason: string | null;
  prs: Published[];
}

interface AgentOutcome {
  code: number;
  timedOut: boolean;
  costUsd: number | null;
  tail: string[];
}

export async function runTicket(deps: FlowDeps, ticketId: number): Promise<FlowOutcome> {
  const { db } = deps;
  const ticket = getTicket(db, ticketId);
  if (ticket === null || ticket.state !== "running") throw new Error(`ticket ${ticketId} isn't running`);
  const run = startRun(db, ticketId, "implement");

  const end = (state: FlowOutcome["state"], runState: Exclude<RunState, "running">, reason: string | null, prs: Published[] = []): FlowOutcome => {
    endRun(db, run, runState, reason);
    transition(db, ticketId, state, reason ?? undefined);
    return { runId: run.id, state, reason, prs };
  };

  try {
    const manifest = loadManifest(deps.home, ticket.project);
    const ws = await prepareWorkspace({
      home: deps.home,
      runsDir: deps.config.runs_dir,
      runId: run.id,
      ticketId,
      repos: manifest.repos,
      ...(deps.token !== undefined && { token: deps.token }),
    });
    recordEvent(db, { kind: "workspace", ticketId, runId: run.id, data: { branch: ws.branch, repos: ws.repos.map((r) => r.name) } });

    mkdirSync(join(ws.root, ".forge"));
    writeFileSync(join(ws.root, PROMPT_PATH), buildPrompt(loadPromptTemplate(deps.home), ticket, manifest));

    const agent = await runAgent(deps, run, ws, manifest);
    const commits = await collectCommits(ws);
    const made = [...commits.values()].reduce((n, c) => n + c.length, 0);
    recordEvent(db, { kind: "commits", ticketId, runId: run.id, data: Object.fromEntries([...commits].map(([dir, cs]) => [dir, cs.length])) });

    if (agent.timedOut) return end("needs_you", "stopped", `stopped after the ${manifest.limits.minutes_per_run}-minute limit`);
    if (agent.code !== 0) return end("needs_you", "failed", `the agent exited with code ${agent.code}`);
    const result = readResult(ws.root);
    recordEvent(db, { kind: "result", ticketId, runId: run.id, data: result.ok ? { ...result.value } : { errors: result.errors } });
    if (!result.ok) return end("needs_you", "failed", `${RESULT_PATH} is invalid: ${result.errors.join("; ")}`);
    if (result.value.outcome !== "success") {
      const why = result.value.notes ?? result.value.summary;
      return end("needs_you", "failed", `the agent reported ${result.value.outcome}: ${why}`);
    }
    if (made === 0) return end("needs_you", "failed", "the agent made no commits");

    const checks = await runChecks({
      db,
      ticketId,
      runner: deps.runner,
      ws,
      commits,
      egress: manifest.egress,
      accept: ticket.accept,
      ...SANDBOX_CAPS,
      timeoutMs: CHECK_TIMEOUT_MS,
      ...(deps.gitleaks !== undefined && { gitleaks: deps.gitleaks }),
    });
    if (!checks.ok) {
      const failed = checks.results.find((r) => !r.ok);
      return end("needs_you", "failed", `check failed: ${failed?.name}${failed?.repo !== undefined ? ` (${failed.repo})` : ""}: ${failed?.summary}`);
    }

    const prs = await publish({ db, ticket, ws, commits, result: result.value, checks, spendUsd: agent.costUsd, token: deps.token, github: deps.github });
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
    return end("failed", "failed", `Forge error: ${(e as Error).message}`);
  }
}

/** Run the agent in a sandbox holding only the run folder, within the manifest's time limit. */
async function runAgent(deps: FlowDeps, run: Run, ws: Workspace, manifest: Manifest): Promise<AgentOutcome> {
  const { db, runner } = deps;
  const name = `forge-run-${run.id}`;
  const box = await runner.start({
    name,
    mount: ws.root,
    egress: manifest.egress,
    ...SANDBOX_CAPS,
    env: {},
    kind: deps.agent.sandboxKind,
  });
  recordEvent(db, { kind: "sandbox.start", ticketId: ws.ticketId, runId: run.id, data: { name } });

  const out: AgentOutcome = { code: -1, timedOut: false, costUsd: null, tail: [] };
  // On the time limit, destroy the whole sandbox rather than trusting a kill to reach inside it.
  let stopping: Promise<void> | undefined;
  const timer = setTimeout(() => {
    out.timedOut = true;
    stopping = runner.stop(name);
  }, manifest.limits.minutes_per_run * 60_000);
  try {
    const model = manifest.agents.implementer.model;
    recordEvent(db, { kind: "agent.start", ticketId: ws.ticketId, runId: run.id, data: { tool: manifest.agents.implementer.tool, model } });
    const agent = await deps.agent.run({ sandbox: box, promptFile: PROMPT_PATH, model });
    for await (const e of agent.events) {
      if (e.kind === "result") out.costUsd = e.costUsd;
      const line = e.kind === "text" ? e.text : e.kind === "tool" ? `[${e.name}]` : e.kind === "output" ? e.line : undefined;
      if (line === undefined) continue;
      out.tail.push(line);
      if (out.tail.length > TAIL_LINES) out.tail.shift();
    }
    out.code = await agent.exited;
  } finally {
    clearTimeout(timer);
    await (stopping ?? runner.stop(name));
    recordEvent(db, { kind: "sandbox.stop", ticketId: ws.ticketId, runId: run.id, data: { name } });
  }
  recordEvent(db, {
    kind: "agent.exit",
    ticketId: ws.ticketId,
    runId: run.id,
    data: { code: out.code, timedOut: out.timedOut, costUsd: out.costUsd, ...((out.code !== 0 || out.timedOut) && { tail: out.tail.join("\n") }) },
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

