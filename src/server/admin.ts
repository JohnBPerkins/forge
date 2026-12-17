/**
 * The admin API: what the app (and only the app) calls. It listens on
 * 127.0.0.1; on validator `tailscale serve` publishes it to the tailnet and
 * adds the caller's Tailscale login, which must be one of config's `owners`.
 * Sandboxes can't reach it: their egress is deny-all plus their manifest's
 * hosts, and manifests can't name this machine (see manifest.ts).
 *
 * Tailscale vouches for the device, not the page, so any web page the owner
 * opens could send requests here with the owner's identity attached. Writes
 * therefore need a JSON body, a custom header (which a cross-site page can't
 * send without a CORS preflight this API never grants) and, when the browser
 * sends one, an Origin matching the host.
 */
import type { Server } from "bun";
import app from "../app/index.html";
import { MACHINE, pause, pauseOf, projectScope, resume, spent } from "../core/caps";
import type { Db } from "../core/db";
import { eventsAfter, latestEventId, recordEvent } from "../core/events";
import { ManifestError, loadManifest, parseManifest } from "../core/manifest";
import { runLogAfter } from "../core/runlog";
import { addToBacklog, BacklogError, checkFields, editItem, park, promote } from "../core/backlog";
import { approveEpic, EpicError } from "../core/epics";
import { listProblems, noteProblem, occurrences, ProblemError, setProblemStatus, type ProblemStatus } from "../core/problems";
import { runHeads } from "../core/provenance";
import type { HealthMonitor } from "../core/health";
import { checkPassphrase, hasPassphrase, MAX_SANDBOXES, reviewBudget, sandboxesAtOnce, setPassphrase, setReviewBudget, setSandboxesAtOnce, SettingsError } from "../core/settings";
import { markSeen, unseenSummary } from "../core/summaries";
import { KeyError, listKeys, replaceKey } from "../core/keys";
import { ArtifactError, getArtifact, gradeQuiz, quizResults, quizView, versionsOf, type Quiz, type Report } from "../core/artifacts";
import { addJob, decideSuggestion, scheduleView, ScheduleError, STARTERS, waitingSuggestions } from "../core/schedules";
import { fireJob, loadJobs, setJobPaused } from "../core/jobs";
import { hostname } from "node:os";
import { loosens, StepUp, StepUpRequired } from "./step-up";
import { DeferError, deferDecision, focusQueue, isDecisionKind, recordReview } from "../core/focus";
import { addIdea, addTicket, answerOwnerStep, editQueued, getTicket, listTickets, ownerStepOf, planOf, runNext, sendBack, TicketEditError, transition, TransitionError } from "../core/tickets";
import { scanText } from "../checks/secret-scan";
import { checkProject } from "../checks/repo-check";
import type { GitHubClient } from "../git/github";
import type { Credentials } from "../git/credentials";
import { ReviewError, setViewed, ticketDiff } from "../core/review";
import { addDraft, decidePr, listDrafts, mergePrs, mergeReadiness, removeDraft, type OwnerComment } from "../core/pr-review";
import { refreshPrs, ticketPrs } from "../core/prs";
import { GitHubUserError, type DeviceCode, type GitHubUserAuth } from "../git/github-user";
import { GitHubError } from "../git/github";
import { createProjectFromIdea, type NewProjectDeps } from "./new-project";
import { NewRepoError } from "../git/new-repo";
import type { NewRepos } from "../core/config";
import { previewEdit, ProjectEditError, readProject, saveProject } from "./projects";
import { limitsResponse, savePlanPrice, UsageRequestError, usageResponse } from "./usage";
import { board, epics, history, ticketDetail } from "./views";
import { codeRoutes } from "./code";
import type { CodeGit } from "../core/code";
import { hostCodeGit } from "../git/code-git";

/** The header `tailscale serve` sets to the caller's login. */
export const OWNER_HEADER = "Tailscale-User-Login";
/** Every write must carry it; see the file comment. */
export const WRITE_HEADER = "X-Forge-Request";
const MAX_BODY = 256 * 1024;

/** What the running loop lets the app do. Absent when no loop runs in this process. */
export interface LoopControl {
  /** Stop one running ticket; false if it isn't running here. */
  stopTicket(ticketId: number): boolean;
  /** Look for queued work now. */
  poke(): void;
  /** Stop every running ticket and any Forge sandbox left. */
  stopAll(): Promise<void>;
}

export interface AdminDeps {
  db: Db;
  /** The control folder, for manifests. */
  home: string;
  owners: readonly string[];
  /** config.yaml's `sandboxes`, shown in the sidebar. */
  sandboxes: number;
  control?: LoopControl;
  /** config.yaml's `control`: in GitHub mode the app can't commit rules, only show the change. */
  control_source?: string;
  /** config.yaml's token_source, for the keys Settings lists. */
  token_source?: "file" | "github-app";
  /** config.yaml's time_zone, for jobs' next runs; the machine's when absent. */
  time_zone?: string;
  /** For the GitHub repo check on a project's page. */
  github?: GitHubClient;
  /** For fetching PR branches into the diff viewer's copy (Phase 4 task 6). */
  credentials?: Credentials;
  /** config.yaml's github_app_id and new_repos, for making a project's repo from an idea (Phase 4 task 9). */
  github_app_id?: number | null;
  new_repos?: NewRepos | null;
  /** For tests: makes the repo instead of GitHub. */
  createRepo?: NewProjectDeps["create"];
  /** The owner's own GitHub sign-in, for approving in Forge (Phase 4 task 6); absent without github_client_id. */
  user?: GitHubUserAuth;
  /** How often the event stream looks for new events. */
  pollMs?: number;
  /** The clock, for the Usage screen; tests fix it. */
  now?: () => Date;
  /** The startup health check, served at GET /healthz to this machine only (Phase 4 task 11). */
  health?: HealthMonitor;
  /** The gitleaks binary, for scanning what the owner pastes back to an agent. */
  gitleaks?: string;
  /** Git for the code viewer's mirrors; the host's by default. */
  codeGit?: CodeGit;
  /** Where the code viewer logs git's errors, which the app never sees; stderr by default. */
  log?: (line: string) => void;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

/** The least time between checks of open PRs the app asks for, so tabs coming back can't flood GitHub. */
const PR_REFRESH_GAP_MS = 5_000;
const refuse = (status: number, error: string, problems?: string[]) => json({ error, ...(problems !== undefined && { problems }) }, status);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly problems?: string[],
  ) {
    super(message);
  }
}

/** The request's owner login, or null if it has none or it isn't an owner. */
export function ownerOf(req: Request, owners: readonly string[]): string | null {
  const login = req.headers.get(OWNER_HEADER);
  return login !== null && owners.includes(login) ? login : null;
}

/** Refuses a write that a page on another site could have sent. */
function checkWrite(req: Request): void {
  if (req.headers.get(WRITE_HEADER) !== "1") throw new HttpError(403, `writes need the ${WRITE_HEADER} header`);
  if (!(req.headers.get("Content-Type") ?? "").startsWith("application/json")) throw new HttpError(415, "writes take a JSON body");
  const origin = req.headers.get("Origin");
  if (origin === null) return;
  // tailscale serve passes on the host the browser asked for, as Host and X-Forwarded-Host.
  const hosts = [req.headers.get("Host"), req.headers.get("X-Forwarded-Host"), new URL(req.url).host];
  if (!hosts.includes(URL.parse(origin)?.host ?? "")) throw new HttpError(403, `requests from ${origin} aren't allowed`);
}

async function body(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "request body is too large");
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new HttpError(400, "the body isn't valid JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new HttpError(400, "the body must be a JSON object");
  return v as Record<string, unknown>;
}

/** A string field. Optional fields may be absent, null or blank. */
function str(b: Record<string, unknown>, key: string, required: boolean): string | undefined {
  const v = b[key];
  if (v === undefined || v === null || (!required && typeof v === "string" && v.trim() === "")) {
    if (required) throw new HttpError(400, `"${key}" is required`);
    return undefined;
  }
  if (typeof v !== "string" || v.trim() === "") throw new HttpError(400, `"${key}" must be a non-empty string`);
  return v;
}

/** A string field that may be empty, or undefined when absent. */
function anyText(b: Record<string, unknown>, key: string): string | undefined {
  const v = b[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new HttpError(400, `"${key}" must be a string`);
  return v;
}

/** A list of ticket ids, or undefined when absent. */
function ids(b: Record<string, unknown>, key: string): number[] | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((x) => Number.isInteger(x) && (x as number) > 0)) throw new HttpError(400, `"${key}" must be a list of ticket numbers`);
  return v as number[];
}

type Handler = (req: Request, url: URL, login: string, m: RegExpExecArray, server?: Server<undefined>) => Response | Promise<Response>;

export function adminHandler(deps: AdminDeps): (req: Request, server?: Server<undefined>) => Promise<Response> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  // Signing in again before raising a limit or loosening a permission (Phase 4 task 1).
  const stepUp = new StepUp();
  const needsSignIn = (login: string, what: string) => stepUp.require(login, now().getTime(), what);
  // A GitHub sign-in the owner has started and not finished: its device code stays here, never in the app.
  const signingIn = new Map<string, DeviceCode>();
  const userAuth = () => {
    if (deps.user === undefined) throw new HttpError(409, "set github_client_id in config.yaml (the GitHub App's client ID) and restart Forge to sign in to GitHub");
    return deps.user;
  };
  const keyConfig = () => ({ token_source: deps.token_source ?? "github-app", control: (deps.control_source ?? "local") as "local" | `github:${string}` });
  const ticketOr404 = (id: string) => {
    const t = getTicket(db, Number(id));
    if (t === null) throw new HttpError(404, `no ticket ${id}`);
    return t;
  };
  const closeTicket = (id: string, why: string) => {
    const t = ticketOr404(id);
    return json({ ticket: transition(db, t.id, "closed", why) });
  };
  let lastPrRefresh = 0;

  const routes: [string, RegExp, Handler][] = [
    ["GET", /^\/api\/me$/, (_r, _u, login) => json({ login })],
    ["GET", /^\/api\/board$/, () => json(board(db, deps.home, sandboxesAtOnce(db, deps.sandboxes), deps.control_source))],
    ["GET", /^\/api\/tickets$/, () => json({ tickets: listTickets(db) })],
    // The code viewer (backlog Ticket 30).
    ...codeRoutes({ home: deps.home, db, credentials: deps.credentials, git: deps.codeGit ?? hostCodeGit, now, ...(deps.log !== undefined && { log: deps.log }) }),
    [
      "GET",
      /^\/api\/history$/,
      (_r, url) => {
        const offset = Number(url.searchParams.get("offset") ?? "0");
        return json(history(db, { project: url.searchParams.get("project") ?? "", q: url.searchParams.get("q") ?? "", offset: Number.isInteger(offset) && offset > 0 ? offset : 0 }));
      },
    ],
    ["GET", /^\/api\/epics$/, (_r, url) => json({ epics: epics(db, deps.home, url.searchParams.get("project") ?? "") })],
    [
      "GET",
      /^\/api\/tickets\/(\d+)$/,
      (_r, _u, _l, m) => {
        const d = ticketDetail(db, deps.home, Number(m[1]));
        return d === null ? refuse(404, `no ticket ${m[1]}`) : json(d);
      },
    ],
    [
      "GET",
      /^\/api\/runs\/(\d+)\/log$/,
      (_r, url, _l, m) => {
        const after = Number(url.searchParams.get("after") ?? "0");
        return json({ lines: runLogAfter(db, Number(m[1]), Number.isInteger(after) ? after : 0) });
      },
    ],
    [
      "GET",
      /^\/api\/events$/,
      (req, url, _l, _m, server) => {
        server?.timeout(req, 0);
        return eventStream(deps, req, url);
      },
    ],
    [
      "GET",
      /^\/api\/projects\/([^/]+)$/,
      async (_r, _u, _l, m) => {
        const name = decodeURIComponent(m[1]!);
        const p = await readProject(deps.home, name);
        return json({ ...p, spent: spent(db, name), paused: pauseOf(db, projectScope(name)) });
      },
    ],
    [
      "GET",
      /^\/api\/projects\/([^/]+)\/github-check$/,
      async (_r, _u, _l, m) => {
        if (deps.github === undefined) throw new HttpError(503, "Forge isn't running with a GitHub token here");
        return json({ results: await checkProject(deps.github, loadManifest(deps.home, decodeURIComponent(m[1]!))) });
      },
    ],
    [
      "POST",
      /^\/api\/stop-all$/,
      async (req, _u, login) => {
        await body(req);
        pause(db, MACHINE, `Stopped all agents (${login})`, login);
        await deps.control?.stopAll();
        return json({ stopped: true });
      },
    ],
    [
      "POST",
      /^\/api\/resume$/,
      async (req, _u, login) => {
        await body(req);
        resume(db, MACHINE, login);
        deps.control?.poke();
        return json({ resumed: true });
      },
    ],
    [
      "POST",
      /^\/api\/projects\/([^/]+)\/(pause|resume)$/,
      async (req, _u, login, m) => {
        await body(req);
        const name = decodeURIComponent(m[1]!);
        if (m[2] === "pause") pause(db, projectScope(name), `Paused by ${login}`, login);
        else {
          resume(db, projectScope(name), login);
          deps.control?.poke();
        }
        return json({ paused: pauseOf(db, projectScope(name)) });
      },
    ],
    [
      "POST",
      /^\/api\/tickets$/,
      async (req, _u, login) => {
        const b = await body(req);
        const project = str(b, "project", true)!;
        const title = str(b, "title", true)!;
        if (title.includes("\n")) throw new HttpError(400, "the title is one line");
        loadManifest(deps.home, project);
        const text = str(b, "body", false);
        const accept = str(b, "accept", false);
        // The owner allows this ticket to change CI, and says why (Phase 4 task 17).
        const ci = str(b, "ci", false);
        if (ci !== undefined) needsSignIn(login, "Letting a ticket change CI");
        const after = ids(b, "after");
        const t = addTicket(db, {
          project,
          title: title.trim(),
          ...(text !== undefined && { body: text.trim() }),
          ...(accept !== undefined && { accept: accept.trim() }),
          ...(ci !== undefined && { ci: ci.trim() }),
          ...(after !== undefined && { after }),
        });
        deps.control?.poke();
        return json({ ticket: t }, 201);
      },
    ],
    [
      "PUT",
      /^\/api\/tickets\/(\d+)$/,
      async (req, _u, _l, m) => {
        const b = await body(req);
        const t = ticketOr404(m[1]!);
        const title = anyText(b, "title");
        const what = anyText(b, "body");
        const accept = b.accept === null ? null : anyText(b, "accept");
        const after = ids(b, "after");
        const edited = editQueued(db, t.id, {
          ...(title !== undefined && { title }),
          ...(what !== undefined && { body: what }),
          ...(accept !== undefined && { accept }),
          ...(after !== undefined && { after }),
        });
        deps.control?.poke();
        return json({ ticket: edited });
      },
    ],
    [
      "POST",
      /^\/api\/ideas$/,
      async (req) => {
        const b = await body(req);
        const text = str(b, "text", true)!;
        if (text.trim() === "") throw new HttpError(400, "text: the idea is empty");
        const t = addIdea(db, text);
        deps.control?.poke();
        return json({ ticket: t }, 201);
      },
    ],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/send-back$/,
      async (req, _u, _l, m) => {
        const b = await body(req);
        const t = ticketOr404(m[1]!);
        const note = b.note ?? "";
        if (typeof note !== "string") throw new HttpError(400, `"note" must be a string`);
        const sent = sendBack(db, t.id, note);
        deps.control?.poke();
        return json({ ticket: sent });
      },
    ],
    [
      // The owner's answer to a step the agent stopped for (Phase 4 task 15): done with what they pasted back, or not with why.
      "POST",
      /^\/api\/tickets\/(\d+)\/owner-step$/,
      async (req, _u, _l, m) => {
        const b = await body(req);
        const t = ticketOr404(m[1]!);
        if (ownerStepOf(t) === null) throw new HttpError(409, `ticket ${t.id} isn't waiting on a step from you`);
        if (typeof b.done !== "boolean") throw new HttpError(400, `"done" must be true or false`);
        const text = str(b, "text", true)!;
        // It goes into the agent's prompt, inside its sandbox: never a secret.
        const found = await scanText(text, deps.gitleaks);
        if (found !== null) throw new HttpError(400, `that looks like it holds a secret (${found.join("; ")}); remove it and send the rest`);
        const answered = answerOwnerStep(db, t.id, { done: b.done, text });
        deps.control?.poke();
        return json({ ticket: answered });
      },
    ],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/approve$/,
      async (req, _u, login, m) => {
        await body(req);
        const t = ticketOr404(m[1]!);
        // A plan that gives a ticket more network or leave to change CI loosens a permission.
        if (planOf(t)?.some((c) => (c.hosts ?? []).length > 0 || (c.ci ?? null) !== null) === true) needsSignIn(login, "Approving a plan that grants hosts or CI changes");
        const children = approveEpic(db, deps.home, t.id, login);
        deps.control?.poke();
        return json({ ticket: getTicket(db, t.id), children });
      },
    ],
    // Settings (Phase 4 task 1): General, Keys and Access.
    [
      "GET",
      /^\/api\/settings$/,
      (_r, _u, login) => {
        const until = stepUp.until(login, now().getTime());
        return json({
          machine: { name: hostname(), sandboxes: sandboxesAtOnce(db, deps.sandboxes), max_sandboxes: MAX_SANDBOXES },
          keys: listKeys(deps.home, keyConfig()),
          access: { passphrase_set: hasPassphrase(db), signed_in_until: until === null ? null : new Date(until).toISOString() },
          review: reviewBudget(db),
        });
      },
    ],
    [
      // The daily review budget behind back-pressure (Phase 4 task 5); minutes null turns it off.
      "PUT",
      /^\/api\/settings\/review-budget$/,
      async (req) => {
        const b = await body(req);
        if ((b.minutes !== null && typeof b.minutes !== "number") || typeof b.days !== "number") throw new HttpError(400, `"minutes" (a number or null) and "days" are required`);
        setReviewBudget(db, b.minutes as number | null, b.days, now());
        deps.control?.poke();
        return json({ review: reviewBudget(db) });
      },
    ],
    // The morning brief and evening summary (Phase 4 task 5): the newest unseen one, and marking it read.
    ["GET", /^\/api\/summary$/, () => json({ summary: unseenSummary(db) })],
    [
      "POST",
      /^\/api\/summaries\/(\d+)\/seen$/,
      async (req, _u, _l, m) => {
        await body(req);
        markSeen(db, Number(m[1]), now());
        return json({ seen: true });
      },
    ],
    [
      "PUT",
      /^\/api\/settings\/sandboxes$/,
      async (req, _u, login) => {
        const b = await body(req);
        if (typeof b.n !== "number") throw new HttpError(400, `"n" must be a number`);
        if (b.n > sandboxesAtOnce(db, deps.sandboxes)) needsSignIn(login, "Raising sandboxes at once");
        setSandboxesAtOnce(db, b.n, now());
        deps.control?.poke();
        return json({ sandboxes: sandboxesAtOnce(db, deps.sandboxes) });
      },
    ],
    [
      "PUT",
      /^\/api\/keys\/([^/]+)$/,
      async (req, _u, login, m) => {
        const b = await body(req);
        needsSignIn(login, "Replacing a key");
        // The answer says whether it's set and its last four characters: never the key.
        return json({ key: replaceKey(deps.home, keyConfig(), decodeURIComponent(m[1]!), str(b, "value", true)!) });
      },
    ],
    [
      "POST",
      /^\/api\/access\/sign-in$/,
      async (req, _u, login) => {
        const b = await body(req);
        const pass = str(b, "passphrase", true)!;
        if (!hasPassphrase(db)) throw new HttpError(409, "set a passphrase first, in Settings → Access");
        const ok = stepUp.attempt(login, () => checkPassphrase(db, pass), now().getTime());
        if (ok === null) throw new HttpError(429, "too many wrong passphrases; wait a minute");
        if (!ok) throw new HttpError(401, "that passphrase is wrong");
        return json({ signed_in_until: new Date(stepUp.until(login, now().getTime())!).toISOString() });
      },
    ],
    [
      "PUT",
      /^\/api\/access\/passphrase$/,
      async (req) => {
        const b = await body(req);
        setPassphrase(db, str(b, "next", true)!, typeof b.current === "string" ? b.current : null, now());
        return json({ passphrase_set: true });
      },
    ],
    ["GET", /^\/api\/usage$/, (_r, url) => json(usageResponse(db, url, now()))],
    ["GET", /^\/api\/usage\/limits$/, () => json(limitsResponse(db, now()))],
    ["PUT", /^\/api\/settings\/plan-price$/, async (req) => json(savePlanPrice(db, await body(req), now()))],
    // The focus queue (Phase 4 task 4): Needs you in order, with why, estimates and what's deferred.
    ["GET", /^\/api\/focus$/, () => json(focusQueue(db, now(), sandboxesAtOnce(db, deps.sandboxes)))],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/defer$/,
      async (req, _u, _l, m) => {
        const b = await body(req);
        const t = deferDecision(db, ticketOr404(m[1]!).id, str(b, "until", true)!, str(b, "reason", true)!, now());
        return json({ ticket: t });
      },
    ],
    [
      "POST",
      /^\/api\/focus\/reviewed$/,
      async (req) => {
        const b = await body(req);
        if (typeof b.id !== "number" || typeof b.ms !== "number" || !isDecisionKind(b.kind)) throw new HttpError(400, `needs "id", "kind" and "ms"`);
        recordReview(db, b.id, b.kind, b.ms, now());
        return json({ ok: true });
      },
    ],
    // Typed artifacts (Phase 4 task 7): a quiz arrives shuffled and without its key; answering grades it.
    [
      "GET",
      /^\/api\/artifacts\/(\d+)$/,
      (_r, _u, _l, m) => {
        const a = getArtifact(db, Number(m[1]));
        if (a === null) throw new HttpError(404, `no artifact ${m[1]}`);
        const { content, ...meta } = a;
        const view = a.type === "quiz" ? quizView(JSON.parse(content) as Quiz) : (JSON.parse(content) as Report);
        return json({ artifact: meta, view, versions: versionsOf(db, a), results: a.type === "quiz" ? quizResults(db, a.id) : [] });
      },
    ],
    [
      "POST",
      /^\/api\/artifacts\/(\d+)\/answers$/,
      async (req, _u, login, m) => {
        const b = await body(req);
        const a = getArtifact(db, Number(m[1]));
        if (a === null) throw new HttpError(404, `no artifact ${m[1]}`);
        if (typeof b.answers !== "object" || b.answers === null || Array.isArray(b.answers)) throw new HttpError(400, `"answers" maps each question's id to an option's id`);
        return json(gradeQuiz(db, a, b.answers as Record<string, unknown>, login, now()));
      },
    ],
    // Schedules (Phase 4 task 8): jobs with their next run, last result and cost; starters; agents' suggestions.
    [
      "GET",
      /^\/api\/schedules$/,
      () =>
        json({
          ...scheduleView(db, deps.home, deps.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, now()),
          starters: STARTERS.map(({ name, title, about }) => ({ name, title, about })),
          suggestions: waitingSuggestions(db),
          control: deps.control_source ?? "local",
        }),
    ],
    [
      "POST",
      /^\/api\/jobs\/([a-z0-9-]+)\/(pause|resume|run)$/,
      async (req, _u, login, m) => {
        await body(req);
        const job = loadJobs(deps.home).jobs.find((j) => j.name === m[1]);
        if (job === undefined) throw new HttpError(404, `no job ${m[1]}`);
        if (m[2] !== "run") {
          setJobPaused(db, job.name, m[2] === "pause", now());
          return json({ paused: m[2] === "pause" });
        }
        const t = fireJob(db, deps.home, job, now(), `Run now, by ${login}`);
        if ("skipped" in t) throw new HttpError(409, `it didn't run: ${t.skipped}`);
        deps.control?.poke();
        return json({ ticket: t });
      },
    ],
    [
      "POST",
      /^\/api\/schedules\/starters\/([a-z0-9-]+)$/,
      async (req, _u, login, m) => {
        const b = await body(req);
        const starter = STARTERS.find((s) => s.name === m[1]);
        if (starter === undefined) throw new HttpError(404, `no starter job ${m[1]}`);
        const project = str(b, "project", true)!;
        loadManifest(deps.home, project);
        await addJob(deps.home, deps.control_source ?? "local", { name: starter.name, yaml: starter.yaml(project), prompt: starter.prompt }, login, "a starter job");
        return json({ added: starter.name }, 201);
      },
    ],
    [
      "POST",
      /^\/api\/schedules\/suggestions\/(\d+)\/(approve|reject)$/,
      async (req, _u, login, m) => {
        await body(req);
        const approve = m[2] === "approve";
        // A suggested job that changes code runs agents with write access on a schedule: sign in again first.
        if (approve && waitingSuggestions(db).some((s) => s.id === Number(m[1]) && /^access:\s*read-write\b/m.test(s.yaml))) needsSignIn(login, "Approving a job that changes code");
        return json({ suggestion: await decideSuggestion(db, deps.home, deps.control_source ?? "local", Number(m[1]), approve, login, now()) });
      },
    ],
    // The diff viewer (Phase 4 task 6): a ticket's PRs as one diff, all of it or since your last review; viewed marks.
    [
      "GET",
      /^\/api\/tickets\/(\d+)\/diff$/,
      async (_r, url, _l, m) => {
        if (deps.github === undefined) throw new HttpError(503, "this Forge has no GitHub client to read pull requests with");
        const t = ticketOr404(m[1]!);
        return json(await ticketDiff({ db, home: deps.home, github: deps.github, credentials: deps.credentials, now }, t.id, url.searchParams.get("since") === "review" ? "since" : "all"));
      },
    ],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/viewed$/,
      async (req, _u, _l, m) => {
        const b = await body(req);
        const t = ticketOr404(m[1]!);
        const repo = str(b, "repo", true)!;
        const path = str(b, "path", true)!;
        if (b.blob !== null && typeof b.blob !== "string") throw new HttpError(400, `"blob" is the file's blob id, or null to clear the mark`);
        setViewed(db, t.id, repo, path, b.blob as string | null, now());
        return json({ viewed: b.blob !== null });
      },
    ],
    [
      // Approve, Send back or Reject a ticket's PR from the diff viewer (Phase 4 task 6).
      "POST",
      /^\/api\/tickets\/(\d+)\/review$/,
      async (req, _u, login, m) => {
        if (deps.github === undefined) throw new HttpError(503, "this Forge has no GitHub client to review pull requests with");
        const b = await body(req);
        const t = ticketOr404(m[1]!);
        const action = str(b, "action", true)!;
        const note = typeof b.note === "string" ? b.note : "";
        if (!Array.isArray(b.comments ?? [])) throw new HttpError(400, `"comments" must be a list`);
        // The saved drafts, and any comments sent with the decision itself.
        const comments = [...listDrafts(db, t.id), ...((b.comments ?? []) as OwnerComment[])];
        // On a send-back it all goes into the agent's prompt, inside its sandbox: never a secret.
        const found = await scanText([note, ...comments.map((c) => String(c.body))].join("\n"), deps.gitleaks);
        if (found !== null) throw new HttpError(400, `that looks like it holds a secret (${found.join("; ")}); remove it and send the rest`);
        const heads = typeof b.heads === "object" && b.heads !== null ? (b.heads as Record<string, string>) : undefined;
        const ticket = await decidePr({ db, home: deps.home, github: deps.github, credentials: deps.credentials, user: deps.user ?? null, now }, t.id, { action: action as "approve", note, comments, ...(heads !== undefined && { heads }) }, login);
        deps.control?.poke();
        return json({ ticket });
      },
    ],
    // The Merge button: whether it's on, and merging as the owner.
    [
      "GET",
      /^\/api\/tickets\/(\d+)\/merge$/,
      async (_r, _u, _l, m) => {
        if (deps.github === undefined) throw new HttpError(503, "this Forge has no GitHub client to merge pull requests with");
        const prs = ticketPrs(db, ticketOr404(m[1]!).id).filter((p) => p.state === "open");
        if (prs.length === 0) return json({ ready: false, why: "no open pull request" });
        const { ready, why } = await mergeReadiness(deps.github, prs);
        return json({ ready, why });
      },
    ],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/merge$/,
      async (req, _u, login, m) => {
        if (deps.github === undefined) throw new HttpError(503, "this Forge has no GitHub client to merge pull requests with");
        await body(req);
        const ticket = await mergePrs({ db, home: deps.home, github: deps.github, credentials: deps.credentials, user: deps.user ?? null, now }, ticketOr404(m[1]!).id, login);
        // Tickets that waited on this one may start now.
        deps.control?.poke();
        return json({ ticket });
      },
    ],
    // The app came back into view: ask GitHub now about open PRs, at most every few seconds.
    [
      "POST",
      /^\/api\/prs\/refresh$/,
      async (req) => {
        await body(req);
        if (deps.github === undefined) return json({ changed: 0 });
        if (now().getTime() - lastPrRefresh < PR_REFRESH_GAP_MS) return json({ changed: 0 });
        lastPrRefresh = now().getTime();
        const r = await refreshPrs(db, deps.github, now());
        if (r.changed > 0) deps.control?.poke();
        return json({ changed: r.changed });
      },
    ],
    // Line comments not sent yet: kept on the server, so they survive a reload and show on every device.
    ["GET", /^\/api\/tickets\/(\d+)\/drafts$/, (_r, _u, _l, m) => json({ drafts: listDrafts(db, ticketOr404(m[1]!).id) })],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/drafts$/,
      async (req, _u, _l, m) => {
        const b = await body(req);
        const t = ticketOr404(m[1]!);
        const c: OwnerComment = {
          repo: str(b, "repo", true)!,
          path: str(b, "path", true)!,
          line: Number(b.line),
          ...(b.start_line !== undefined && b.start_line !== null && { start_line: Number(b.start_line) }),
          side: b.side as "LEFT" | "RIGHT",
          body: str(b, "body", true)!,
        };
        return json({ draft: addDraft(db, t.id, c, now()) }, 201);
      },
    ],
    [
      "DELETE",
      /^\/api\/tickets\/(\d+)\/drafts\/(\d+)$/,
      (_r, _u, _l, m) => {
        removeDraft(db, ticketOr404(m[1]!).id, Number(m[2]));
        return json({ removed: true });
      },
    ],
    [
      // A project for an idea that needs one (Phase 4 task 9): its repo from the template, its manifest, then planning.
      "POST",
      /^\/api\/tickets\/(\d+)\/create-project$/,
      async (req, _u, login, m) => {
        const b = await body(req);
        const t = ticketOr404(m[1]!);
        needsSignIn(login, "Making a new repo");
        const ticket = await createProjectFromIdea(
          {
            db,
            home: deps.home,
            appId: deps.github_app_id ?? null,
            newRepos: deps.new_repos ?? null,
            user: deps.user ?? null,
            controlSource: deps.control_source ?? "local",
            ...(deps.createRepo !== undefined && { create: deps.createRepo }),
          },
          t.id,
          str(b, "name", true)!,
          login,
        );
        deps.control?.poke();
        return json({ ticket }, 201);
      },
    ],
    // The owner's own GitHub sign-in, for approving in Forge (Phase 4 task 6), through GitHub's device flow.
    ["GET", /^\/api\/github\/user$/, () => json({ available: deps.user !== undefined, user: deps.user?.status() ?? null })],
    [
      "POST",
      /^\/api\/github\/user\/start$/,
      async (req, _u, login) => {
        await body(req);
        needsSignIn(login, "Signing Forge in to GitHub as you");
        const code = await userAuth().start(now());
        signingIn.set(login, code);
        return json({ user_code: code.user_code, verification_uri: code.verification_uri, interval: code.interval, expires_at: code.expires_at });
      },
    ],
    [
      "POST",
      /^\/api\/github\/user\/poll$/,
      async (req, _u, login) => {
        await body(req);
        const code = signingIn.get(login);
        if (code === undefined) throw new HttpError(409, "start signing in first");
        const r = await userAuth().poll(code.device_code, code.interval, now());
        if (r.status === "pending") code.interval = r.interval;
        else signingIn.delete(login);
        return json(r);
      },
    ],
    [
      "DELETE",
      /^\/api\/github\/user$/,
      () => {
        userAuth().signOut();
        return json({ user: null });
      },
    ],
    ["GET", /^\/api\/problems$/, () => json({ problems: listProblems(db) })],
    [
      "GET",
      /^\/api\/problems\/(\d+)$/,
      (_r, _u, _l, m) => {
        const p = listProblems(db).find((x) => x.id === Number(m[1]));
        if (p === undefined) throw new HttpError(404, "no such problem");
        // Each occurrence's run head per repo, when Forge pushed it, so citations in its detail open at that commit.
        return json({ problem: p, occurrences: occurrences(db, p.id).map((o) => ({ ...o, heads: o.run_id === null ? {} : runHeads(db, o.run_id) })) });
      },
    ],
    [
      "POST",
      /^\/api\/problems$/,
      async (req) => {
        const b = await body(req);
        const project = typeof b.project === "string" ? b.project : "";
        if (project !== "") loadManifest(deps.home, project);
        const detail = typeof b.detail === "string" ? b.detail : "";
        return json({ problem: noteProblem(db, project, String(b.title ?? ""), detail) }, 201);
      },
    ],
    [
      "POST",
      /^\/api\/problems\/(\d+)\/status$/,
      async (req, _u, login, m) => {
        const b = await body(req);
        return json({ problem: setProblemStatus(db, Number(m[1]), b.status as ProblemStatus, typeof b.note === "string" ? b.note : null, login) });
      },
    ],
    [
      "POST",
      /^\/api\/backlog$/,
      async (req) => {
        const { project, text, ...rest } = await body(req);
        if (typeof text !== "string" || text.trim() === "") throw new HttpError(400, "text: what the item is");
        if (typeof project !== "string") throw new HttpError(400, `project: a project's name, or "" for an idea without one`);
        if (project !== "") loadManifest(deps.home, project);
        return json({ ticket: addToBacklog(db, project, text, checkFields(rest)) }, 201);
      },
    ],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/park$/,
      async (req, _u, login, m) => {
        const fields = checkFields(await body(req));
        return json({ ticket: park(db, ticketOr404(m[1]!).id, fields, login) });
      },
    ],
    ["POST", /^\/api\/tickets\/(\d+)\/backlog$/, async (req, _u, _l, m) => json({ ticket: editItem(db, ticketOr404(m[1]!).id, checkFields(await body(req))) })],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/promote$/,
      async (req, _u, login, m) => {
        await body(req);
        const t = promote(db, ticketOr404(m[1]!).id, login);
        deps.control?.poke();
        return json({ ticket: t });
      },
    ],
    ["POST", /^\/api\/tickets\/(\d+)\/drop$/, async (req, _u, login, m) => (await body(req), closeTicket(m[1]!, `Dropped from the backlog by ${login}`))],
    ["POST", /^\/api\/tickets\/(\d+)\/reject$/, async (req, _u, login, m) => (await body(req), closeTicket(m[1]!, `Rejected by ${login}`))],
    ["POST", /^\/api\/tickets\/(\d+)\/remove$/, async (req, _u, login, m) => (await body(req), closeTicket(m[1]!, `Removed from the queue by ${login}`))],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/run-next$/,
      async (req, _u, _l, m) => {
        await body(req);
        const t = runNext(db, ticketOr404(m[1]!).id);
        deps.control?.poke();
        return json({ ticket: t });
      },
    ],
    [
      "POST",
      /^\/api\/tickets\/(\d+)\/stop$/,
      async (req, _u, login, m) => {
        await body(req);
        const t = ticketOr404(m[1]!);
        if (t.state !== "running") throw new HttpError(409, `ticket ${t.id} isn't running`);
        if (deps.control?.stopTicket(t.id) !== true) throw new HttpError(409, `ticket ${t.id} isn't running in this Forge`);
        recordEvent(db, { kind: "ticket.stop", ticketId: t.id, data: { by: login } });
        return json({ stopping: true }, 202);
      },
    ],
    [
      "POST",
      /^\/api\/projects\/([^/]+)\/preview$/,
      async (req, _u, _l, m) => {
        const text = str(await body(req), "text", true)!;
        return json(previewEdit(deps.home, decodeURIComponent(m[1]!), text));
      },
    ],
    [
      "PUT",
      /^\/api\/projects\/([^/]+)$/,
      async (req, _u, login, m) => {
        const b = await body(req);
        if (deps.control_source !== undefined && deps.control_source !== "local") {
          throw new HttpError(409, `This Forge pulls its rules from ${deps.control_source}: commit the change there, and Forge picks it up within a minute`);
        }
        const text = str(b, "text", true)!;
        const base = typeof b.base === "string" ? b.base : "";
        const name = decodeURIComponent(m[1]!);
        // An edit that raises a limit or loosens a permission needs signing in again; an invalid one is refused by saveProject.
        let after = null;
        try {
          after = parseManifest(text, `${name}.yaml`);
        } catch {}
        if (after !== null) {
          let before = null;
          try {
            before = loadManifest(deps.home, name);
          } catch {}
          const what = loosens(before, after);
          if (what.length > 0) needsSignIn(login, `This edit (${what.join("; ")})`);
        }
        return json(await saveProject(deps.home, name, text, base, login));
      },
    ],
  ];

  return async (req, server) => {
    // For `forge update` on this machine: tailscale serve adds an identity to everything from the tailnet, so a request without one came from here.
    if (req.method === "GET" && new URL(req.url).pathname === "/healthz" && req.headers.get(OWNER_HEADER) === null && deps.health !== undefined) {
      return json(deps.health.status());
    }
    const login = ownerOf(req, deps.owners);
    if (login === null) {
      const who = req.headers.get(OWNER_HEADER);
      const why = who !== null ? `${who} isn't one of Forge's owners (config.yaml "owners")` : "no Tailscale identity: open Forge through tailscale serve";
      return refuse(403, why);
    }
    const url = new URL(req.url);
    const matching = routes.map(([method, re, h]) => [method, re.exec(url.pathname), h] as const).filter(([, m]) => m !== null);
    if (matching.length === 0) return refuse(404, `no route ${url.pathname}`);
    const route = matching.find(([method]) => method === req.method);
    if (route === undefined) return refuse(405, `${req.method} isn't allowed here`);
    try {
      if (req.method !== "GET") checkWrite(req);
      return await route[2](req, url, login, route[1]!, server);
    } catch (e) {
      if (e instanceof HttpError) return refuse(e.status, e.message, e.problems);
      if (e instanceof UsageRequestError) return refuse(e.status, e.message);
      if (e instanceof SettingsError) return refuse(400, e.message);
      if (e instanceof StepUpRequired) return Response.json({ error: e.message, sign_in_again: true }, { status: 428 });
      if (e instanceof KeyError) return refuse(400, e.message);
      if (e instanceof ArtifactError) return refuse(400, e.message);
      if (e instanceof ScheduleError) return refuse(e.status, e.message);
      if (e instanceof ReviewError) return refuse(400, e.message);
      // GitHub refused or failed: say what it said, as a gateway error.
      if (e instanceof GitHubError || e instanceof GitHubUserError || e instanceof NewRepoError) return refuse(502, e.message);
      if (e instanceof DeferError) return refuse(e.message.includes("deferred") ? 409 : 400, e.message);
      if (e instanceof ProjectEditError) return refuse(e.status, e.message, e.problems);
      if (e instanceof TransitionError || e instanceof EpicError) return refuse(409, e.message);
      if (e instanceof TicketEditError) return refuse(e.message.includes("not queued") ? 409 : 400, e.message);
      if (e instanceof BacklogError) return refuse(e.message.includes("isn't in the backlog") ? 409 : 400, e.message);
      if (e instanceof ProblemError) return refuse(e.message.includes("not found") ? 404 : 400, e.message);
      if (e instanceof ManifestError) return refuse(422, e.message, e.problems);
      return refuse(500, `Forge error: ${(e as Error).message}`);
    }
  };
}

/**
 * Server-sent events: each new audit event as `id`, `event: forge` and JSON
 * `data`. Starts after `Last-Event-ID` or `?after=`, else at the newest event.
 */
function eventStream(deps: AdminDeps, req: Request, url: URL): Response {
  const from = req.headers.get("Last-Event-ID") ?? url.searchParams.get("after");
  let last = from !== null && /^\d+$/.test(from) ? Number(from) : latestEventId(deps.db);
  const pollMs = deps.pollMs ?? 500;
  const enc = new TextEncoder();
  let timer: Timer | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(": connected\n\n"));
      let quiet = 0;
      const tick = () => {
        const events = eventsAfter(deps.db, last);
        for (const e of events) {
          controller.enqueue(enc.encode(`id: ${e.id}\nevent: forge\ndata: ${JSON.stringify(e)}\n\n`));
          last = e.id;
        }
        // A comment now and then keeps proxies from closing a quiet stream.
        quiet = events.length > 0 ? 0 : quiet + pollMs;
        if (quiet >= 15_000) {
          controller.enqueue(enc.encode(": still here\n\n"));
          quiet = 0;
        }
      };
      timer = setInterval(tick, pollMs);
      req.signal.addEventListener("abort", () => {
        clearInterval(timer);
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
}

export interface AdminServer {
  url: string;
  stop: () => Promise<void>;
}

/**
 * Listen on 127.0.0.1 only. Port 0 picks a free one. `/` serves the app,
 * which `bun build --compile` embeds in the binary with its scripts and
 * styles. The app holds no data, so it's served to anyone who can connect;
 * everything under /api needs an owner.
 */
export function startAdminServer(deps: AdminDeps, port: number): AdminServer {
  const handle = adminHandler(deps);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    routes: { "/": app },
    fetch: (req, srv) => handle(req, srv),
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
