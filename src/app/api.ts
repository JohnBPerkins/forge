/** The app's side of the admin API. */
import type { LogLine } from "../core/runlog";
import type { Ticket } from "../core/tickets";
import type { OwnerStep, PlannedEpic, PlannedTicket, Spec } from "../core/result";
import type { Occurrence, Problem, ProblemStatus } from "../core/problems";
import type { Pause, Spent } from "../core/caps";
import type { DiffLine, ProjectDetail as ProjectFile } from "../server/projects";
import type { Board, EpicPhase, EpicView, HistoryRow, Item, TicketDetail } from "../server/views";
import type { Decision, DecisionKind, FocusQueue } from "../core/focus";
import type { ArtifactRow, QuizResult, QuizView, Report } from "../core/artifacts";
import type { JobView, Suggestion } from "../core/schedules";
import type { Summary } from "../core/summaries";
import type { TicketDiff } from "../core/review";
import type { Draft, OwnerComment } from "../core/pr-review";
import type { BreakdownEntry, DailyEntry, LimitGauge, LimitStatus, MonthToDate, TopTicket, UsageReport, UsageSums, UsageTotals } from "../core/usage-report";
import type { Period } from "../core/usage-time";
import type { LimitsResponse, PlanPriceResponse, UsageResponse } from "../server/usage";
import type { CodeBlameResponse, CodeFileResponse, CodeRepo, CodeReposResponse, CodeSearchFile, CodeSearchRepo, CodeSearchResponse, CodeTreeResponse } from "../server/code";
import type { BlameRange, Ref, TreeEntry } from "../core/code";
import type { NavDefinition, NavSymbol } from "./code-nav";

export type { EpicPhase, EpicView, HistoryRow };
export type { Board, DiffLine, Item, LogLine, Occurrence, OwnerStep, Pause, PlannedEpic, PlannedTicket, Problem, ProblemStatus, Spec, Ticket, TicketDetail };
export type { Decision, DecisionKind, FocusQueue };
export type { ArtifactRow, QuizResult, QuizView, Report };
export type { JobView, Suggestion, Summary, TicketDiff };
export type { LimitsResponse };
export type { BlameRange, CodeBlameResponse, CodeFileResponse, CodeRepo, CodeReposResponse, CodeSearchFile, CodeSearchRepo, CodeSearchResponse, CodeTreeResponse, Ref, TreeEntry };
export type { BreakdownEntry, DailyEntry, LimitGauge, LimitStatus, MonthToDate, Period, PlanPriceResponse, TopTicket, UsageReport, UsageResponse, UsageSums, UsageTotals };
export type ProjectDetail = ProjectFile & { spent: Spent; paused: Pause | null };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
  }
}

/**
 * Asked when a change needs signing in again (428): shows the passphrase prompt
 * and resolves true once signed in, false if the owner cancels. The app sets it.
 */
let askToSignIn: (why: string) => Promise<boolean> = async () => false;
export const onSignInNeeded = (f: (why: string) => Promise<boolean>) => {
  askToSignIn = f;
};

async function call<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: {
      Accept: "application/json",
      // Writes must carry this header; a page on another site can't send it (see src/server/admin.ts).
      ...(method !== "GET" && { "X-Forge-Request": "1", "Content-Type": "application/json" }),
    },
    ...(method !== "GET" && { body: JSON.stringify(body ?? {}) }),
  });
  const json = (await r.json().catch(() => ({}))) as T & { error?: string; problems?: string[]; sign_in_again?: boolean };
  // Raising a limit or loosening a permission: sign in again, then try once more.
  if (r.status === 428 && json.sign_in_again === true && !retried && (await askToSignIn(json.error ?? ""))) return call<T>(method, path, body, true);
  if (!r.ok) throw new ApiError(r.status, json.error ?? `${path} answered ${r.status}`, json.problems ?? []);
  return json;
}

const get = <T,>(path: string) => call<T>("GET", path);
const post = <T,>(path: string, body?: unknown) => call<T>("POST", path, body);

export const me = () => get<{ login: string }>("/api/me");
export const board = () => get<Board>("/api/board");
export const ticket = (id: number) => get<TicketDetail>(`/api/tickets/${id}`);
const scoped = (project: string | null) => (project === null ? "" : `project=${encodeURIComponent(project)}`);
/** Every epic, or a project's, with its tickets in waves. */
export const epics = async (project: string | null) => (await get<{ epics: EpicView[] }>(`/api/epics?${scoped(project)}`)).epics;
/** Finished tickets, newest first, a page at a time. */
export const history = (project: string | null, q: string, offset: number) =>
  get<{ rows: HistoryRow[]; more: boolean }>(`/api/history?${scoped(project)}&q=${encodeURIComponent(q)}&offset=${offset}`);
export const runLog = async (runId: number, after: number) => (await get<{ lines: LogLine[] }>(`/api/runs/${runId}/log?after=${after}`)).lines;
export const project = (name: string) => get<ProjectDetail>(`/api/projects/${encodeURIComponent(name)}`);

export const addTicket = (t: { project: string; title: string; body?: string; accept?: string; ci?: string; after?: number[] }) => post<{ ticket: Ticket }>("/api/tickets", t);
/** Change a queued ticket: its title, what the agent reads, its acceptance command, what it starts after. */
export const editTicket = (id: number, f: { title?: string; body?: string; accept?: string | null; after?: number[] }) => call<{ ticket: Ticket }>("PUT", `/api/tickets/${id}`, f);
export const addIdea = (text: string) => post<{ ticket: Ticket }>("/api/ideas", { text });
export const sendBack = (id: number, note: string) => post(`/api/tickets/${id}/send-back`, { note });
/** Typed artifacts (Phase 4 task 7): a quiz comes shuffled and without its key. */
export interface ArtifactView {
  artifact: Omit<ArtifactRow, "content">;
  view: QuizView | Report;
  versions: { id: number; version: number; created_at: string }[];
  results: { score: number; total: number; by: string; created_at: string }[];
}
export const artifact = (id: number) => get<ArtifactView>(`/api/artifacts/${id}`);
export const answerQuiz = (id: number, answers: Record<number, number>) => post<QuizResult>(`/api/artifacts/${id}/answers`, { answers });

/** Schedules (Phase 4 task 8). */
export interface SchedulesView {
  jobs: JobView[];
  problems: string[];
  builtIn: { name: string; when: string; about: string; last_run: string | null }[];
  starters: { name: string; title: string; about: string }[];
  suggestions: Suggestion[];
  control: string;
}
export const schedules = () => get<SchedulesView>("/api/schedules");
export const jobAction = (name: string, action: "pause" | "resume" | "run") => post(`/api/jobs/${name}/${action}`);
export const addStarter = (name: string, project: string) => post(`/api/schedules/starters/${name}`, { project });
export const decideSuggestion = (id: number, approve: boolean) => post(`/api/schedules/suggestions/${id}/${approve ? "approve" : "reject"}`);

/** Settings (Phase 4 task 1). */
export interface SettingsView {
  machine: { name: string; sandboxes: number; max_sandboxes: number };
  keys: { name: string; label: string; use: string; set: boolean; tail: string | null }[];
  access: { passphrase_set: boolean; signed_in_until: string | null };
  /** The daily review budget behind back-pressure (Phase 4 task 5). */
  review: { minutes: number | null; days: number };
}
export const settings = () => get<SettingsView>("/api/settings");
const put = <T,>(path: string, body?: unknown) => call<T>("PUT", path, body);
export const setSandboxes = (n: number) => put<{ sandboxes: number }>("/api/settings/sandboxes", { n });
export const setReviewBudget = (minutes: number | null, days: number) => put("/api/settings/review-budget", { minutes, days });
/** The morning brief or evening summary you haven't read yet (Phase 4 task 5). */
export const summary = () => get<{ summary: Summary | null }>("/api/summary");
export const summarySeen = (id: number) => post(`/api/summaries/${id}/seen`);
/** The diff viewer (Phase 4 task 6): a ticket's PRs as one diff, and marking files viewed (null clears). */
export const diff = (id: number, mode: "all" | "since") => get<TicketDiff>(`/api/tickets/${id}/diff${mode === "since" ? "?since=review" : ""}`);
export const setViewed = (id: number, repo: string, path: string, blob: string | null) => post(`/api/tickets/${id}/viewed`, { repo, path, blob });
/** A comment on a line or range of the diff, as the viewer collects it. */
export type LineComment = OwnerComment;
export type { Draft };
/** Your comments not sent yet, kept on the server so they survive a reload and show on every device. */
export const drafts = async (id: number) => (await get<{ drafts: Draft[] }>(`/api/tickets/${id}/drafts`)).drafts;
export const addDraft = async (id: number, c: LineComment) => (await post<{ draft: Draft }>(`/api/tickets/${id}/drafts`, c)).draft;
export const removeDraft = (id: number, draft: number) => call("DELETE", `/api/tickets/${id}/drafts/${draft}`);
/** Approve, Send back or Reject a ticket's PR: it sends your saved comments with it, for the heads you saw. */
export const review = (id: number, action: "approve" | "send_back" | "reject", note: string, heads: Record<string, string>) => post<{ ticket: Ticket }>(`/api/tickets/${id}/review`, { action, note, heads });
export const mergeReady = (id: number) => get<{ ready: boolean; why: string }>(`/api/tickets/${id}/merge`);
export const merge = (id: number) => post<{ ticket: Ticket }>(`/api/tickets/${id}/merge`, {});
/** Ask Forge to check GitHub now; anything that changed arrives through the event stream. */
export const refreshPrs = () => post<{ changed: number }>("/api/prs/refresh", {});
/** The owner's own GitHub sign-in, through GitHub's device flow. */
export const githubUser = () => get<{ available: boolean; user: { login: string; until: string | null } | null }>("/api/github/user");
export const githubStart = () => post<{ user_code: string; verification_uri: string; interval: number; expires_at: string }>("/api/github/user/start");
export const githubPoll = () => post<{ status: "pending" | "done" | "denied" | "expired"; interval?: number; login?: string; message?: string }>("/api/github/user/poll");
export const githubSignOut = () => call("DELETE", "/api/github/user");
/** A project for an idea that needs one (Phase 4 task 9): its repo from the template, then planning. */
export const createProject = (id: number, name: string) => post<{ ticket: Ticket }>(`/api/tickets/${id}/create-project`, { name });
export const replaceKey = (name: string, value: string) => put(`/api/keys/${encodeURIComponent(name)}`, { value });
export const signIn = (passphrase: string) => post<{ signed_in_until: string }>("/api/access/sign-in", { passphrase });
export const setPassphrase = (next: string, current?: string) => put("/api/access/passphrase", { next, ...(current !== undefined && { current }) });

/** The focus queue (Phase 4 task 4). */
export const focus = () => get<FocusQueue>("/api/focus");
export const defer = (id: number, until: string, reason: string) => post(`/api/tickets/${id}/defer`, { until, reason });
export const reviewed = (id: number, kind: DecisionKind, ms: number) => post("/api/focus/reviewed", { id, kind, ms });
/** Answer the step a ticket's agent asked you for: done, with what you pasted back, or not, with why. */
export const answerStep = (id: number, done: boolean, text: string) => post(`/api/tickets/${id}/owner-step`, { done, text });
export const reject = (id: number) => post(`/api/tickets/${id}/reject`);
export const approve = (id: number) => post(`/api/tickets/${id}/approve`);
export const park = (id: number, why: string) => post(`/api/tickets/${id}/park`, why.trim() === "" ? {} : { why });
export const promote = (id: number) => post(`/api/tickets/${id}/promote`);
export const drop = (id: number) => post(`/api/tickets/${id}/drop`);
export const editBacklog = (id: number, f: { why?: string | null; size?: "S" | "M" | "L" | null; priority?: number; tags?: string[]; revisit_on?: string | null }) =>
  post<{ ticket: Ticket }>(`/api/tickets/${id}/backlog`, f);
export const problems = () => get<{ problems: Problem[] }>("/api/problems");
/** A problem and its occurrences; `heads` is each occurrence run's head per repo, when Forge pushed it. */
export const problem = (id: number) => get<{ problem: Problem; occurrences: (Occurrence & { heads: Record<string, string> })[] }>(`/api/problems/${id}`);
export const noteProblem = (project: string, title: string, detail: string) => post<{ problem: Problem }>("/api/problems", { project, title, detail });
export const problemStatus = (id: number, status: ProblemStatus, note: string | null) => post<{ problem: Problem }>(`/api/problems/${id}/status`, { status, note });
export const addToBacklog = (project: string, text: string) => post<{ ticket: Ticket }>("/api/backlog", { project, text });
export const remove = (id: number) => post(`/api/tickets/${id}/remove`);
export const runNext = (id: number) => post(`/api/tickets/${id}/run-next`);
export const stop = (id: number) => post(`/api/tickets/${id}/stop`);
export const stopAll = () => post("/api/stop-all");
export const githubCheck = async (name: string) =>
  (await get<{ results: { repo: string; ok: boolean; problems: { what: string; fix: string }[] }[] }>(`/api/projects/${encodeURIComponent(name)}/github-check`)).results;
export const resumeAll = () => post("/api/resume");
export const pauseProject = (name: string, on: boolean) => post(`/api/projects/${encodeURIComponent(name)}/${on ? "pause" : "resume"}`);

export const previewProject = (name: string, text: string) =>
  post<{ diff: DiffLine[]; problems: string[]; hash: string }>(`/api/projects/${encodeURIComponent(name)}/preview`, { text });
export const saveProject = (name: string, text: string, base: string) =>
  call<{ hash: string }>("PUT", `/api/projects/${encodeURIComponent(name)}`, { text, base });

/** The code viewer (backlog Ticket 30). `repo` is the manifest's `owner/name`. */
const codeRepoPath = (project: string, repo: string, what: string, q: Record<string, string | undefined>) => {
  const qs = new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => e[1] !== undefined && e[1] !== "")).toString();
  return `/api/code/${encodeURIComponent(project)}/${encodeURIComponent(repo)}/${what}${qs === "" ? "" : `?${qs}`}`;
};
export const codeRepos = (project: string) => get<CodeReposResponse>(`/api/code/${encodeURIComponent(project)}`);
export const codeRefresh = (project: string) => post<CodeReposResponse>(`/api/code/${encodeURIComponent(project)}/refresh`);
/** One level of `dir` ("" for the root) at `rev`, the default branch when absent. */
export const codeTree = (project: string, repo: string, rev?: string, dir?: string) => get<CodeTreeResponse>(codeRepoPath(project, repo, "tree", { rev, dir }));
export const codeFile = (project: string, repo: string, rev: string | undefined, path: string) => get<CodeFileResponse>(codeRepoPath(project, repo, "file", { rev, path }));
export const codeBlame = (project: string, repo: string, rev: string | undefined, path: string) => get<CodeBlameResponse>(codeRepoPath(project, repo, "blame", { rev, path }));
export interface CodeSearchQuery {
  q: string;
  regex?: boolean;
  caseSensitive?: boolean;
  glob?: string;
  /** The rev to search in each repo, by `owner/name`; others are searched at their default branch. */
  revs?: Record<string, string>;
}
export const codeSearch = (project: string, s: CodeSearchQuery) => {
  const qs = new URLSearchParams({ q: s.q });
  if (s.regex === true) qs.set("regex", "1");
  if (s.caseSensitive === true) qs.set("case", "1");
  if (s.glob !== undefined && s.glob !== "") qs.set("glob", s.glob);
  for (const [repo, rev] of Object.entries(s.revs ?? {})) qs.set(`rev.${repo}`, rev);
  return get<CodeSearchResponse>(`/api/code/${encodeURIComponent(project)}/search?${qs.toString()}`);
};
/** Navigation (Ticket 33's routes): while the commit is still being indexed, each answers `{ indexing: true, sha }`; ask again. */
export interface CodeIndexing {
  indexing: true;
  sha: string;
}
export type CodeSymbolsResponse = { sha: string; path: string; blob: string | null; symbols: NavSymbol[] } | CodeIndexing;
export type CodeDefinitionResponse = { sha: string; name: string; definitions: NavDefinition[]; truncated: boolean; partial: boolean; pending: string[] } | CodeIndexing;
export type CodeReferencesResponse = { sha: string; name: string; files: { path: string; references: NavSymbol[] }[]; truncated: boolean; partial: boolean } | CodeIndexing;
/** A file's symbols, or only those under `line`:`col` (1-based). */
export const codeSymbols = (project: string, repo: string, rev: string | undefined, path: string, line?: number, col?: number) =>
  get<CodeSymbolsResponse>(codeRepoPath(project, repo, "symbols", { rev, path, line: line?.toString(), col: col?.toString() }));
/** Definitions of `name`, best first; `path` is the file asking, which ranks its own and its imports' first. */
export const codeDefinition = (project: string, repo: string, rev: string | undefined, name: string, path?: string) =>
  get<CodeDefinitionResponse>(codeRepoPath(project, repo, "definition", { rev, name, path }));
export const codeReferences = (project: string, repo: string, rev: string | undefined, name: string) => get<CodeReferencesResponse>(codeRepoPath(project, repo, "references", { rev, name }));
export const limits = () => get<LimitsResponse>("/api/usage/limits");
export const usage = (period: Period, project?: string) =>
  get<UsageResponse>(`/api/usage?period=${period}${project !== undefined && project !== "" ? `&project=${encodeURIComponent(project)}` : ""}`);
export const setPlanPrice = (usd: number | null) => call<PlanPriceResponse>("PUT", "/api/settings/plan-price", { usd });

/** Calls `onEvent` with each new audit event's ticket id. The browser reconnects by itself, resuming after the last one. */
export function watchEvents(onEvent: (ticketId: number | null) => void): () => void {
  const source = new EventSource("/api/events");
  // EventSource reconnects by itself after a drop (sleep, a restart, a proxy),
  // but some events may be lost by then, so look again on every (re)connect.
  source.addEventListener("open", () => onEvent(null));
  source.addEventListener("forge", (e) => {
    try {
      onEvent((JSON.parse((e as MessageEvent<string>).data) as { ticket_id: number | null }).ticket_id);
    } catch {
      onEvent(null);
    }
  });
  return () => source.close();
}
