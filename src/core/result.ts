/**
 * The contract between an agent run and Forge.
 *
 * Every run writes `.forge/result.json` in its workspace before exiting.
 * Forge reads it, but never trusts it on its own: checks still run on the host.
 *
 * Version 2 names its stage and carries that stage's own fields: a spec from
 * intake, child tickets from the planner, a verdict from a reviewer, follow-up
 * ideas from the implementer. Version 1 (Phases 1 and 2) is still read, for the
 * implement stage only. Stage fields are required when the outcome is success.
 */
import type { StageName } from "./stages";

export const RESULT_PATH = ".forge/result.json";

export type Outcome = "success" | "failed" | "needs_input";

/**
 * Something the agent needs the owner to do outside Forge (Phase 4 task 15):
 * commands on a named machine, a setting on GitHub, a check on the phone.
 * Forge never does it; the run stops with outcome needs_input, and the owner's
 * answer goes into the next run's prompt.
 */
export interface OwnerStep {
  /** Where: "validator", "GitHub", "the phone". */
  where: string;
  /** What to do, in markdown: the exact commands or clicks. */
  do: string;
  /** What to paste back once it's done. */
  paste_back: string;
}

export interface ProposedTicket {
  title: string;
  body: string;
}

interface Common {
  version: 1 | 2;
  outcome: Outcome;
  /** Short summary for the PR description and the app. */
  summary: string;
  /** Anything the reviewer should know, e.g. what the agent couldn't finish. */
  notes?: string;
  /** With outcome needs_input: a step for the owner, after which the work carries on. */
  owner_step?: OwnerStep;
}

export interface ImplementResult extends Common {
  stage: "implement";
  /** Follow-up work the agent suggests. Forge decides whether to create it. */
  proposed_tickets: ProposedTicket[];
}

/** What intake makes of an idea: a spec for one project, or a proposed new project. */
export interface Spec {
  /** The project it belongs to, or null with `new_project` set. */
  project: string | null;
  new_project: { name: string; why: string } | null;
  title: string;
  body: string;
}

export interface IntakeResult extends Common {
  stage: "intake";
  spec: Spec | null;
}

/** One child ticket of a plan. `key` names it within the plan, for `depends_on`. */
export interface PlannedTicket {
  key: string;
  title: string;
  body: string;
  /** Paths it will change, from the run folder (`<repo dir>/…`). */
  paths: string[];
  accept: string | null;
  depends_on: string[];
  /** What the owner will be asked to do partway, or null; plan approval shows it. */
  owner_step: string | null;
  /** Hosts this ticket needs beyond the manifest's egress, each with why; approving the plan grants them to it alone. */
  hosts: TicketHost[];
  /** Why this ticket must change .github/workflows/, or null; approving the plan allows it for this ticket alone. */
  ci: string | null;
}

export interface TicketHost {
  host: string;
  why: string;
}

/**
 * One part of a spec too big for one epic (Phase 4 task 18). On approval each
 * becomes an epic of its own, planned once the parts it depends on have merged.
 */
export interface PlannedEpic {
  key: string;
  title: string;
  /** This part's spec: what changes, why, and how anyone will know it works. */
  body: string;
  depends_on: string[];
}

/** A plan is child tickets, or, for work too big for one epic, epics; never both. */
export interface PlanResult extends Common {
  stage: "plan";
  children: PlannedTicket[];
  epics: PlannedEpic[];
}

export interface ReviewComment {
  file: string | null;
  line: number | null;
  text: string;
}

/**
 * The brief beside a decision (Phase 4 task 5), for the owner, citing files
 * and lines as `path:line`. It never replaces the diff.
 */
export interface Brief {
  /** What changed and why. */
  changed: string;
  /** What could break. */
  risks: string;
  /** What the owner should look at. */
  check: string;
  /** The agent's recommendation, with its reason. */
  recommendation: string;
}

export interface ReviewResult extends Common {
  stage: "plan_review" | "code_review";
  verdict: "approve" | "reject" | null;
  comments: ReviewComment[];
  /** Code review writes the change's brief in the same run, when it runs. */
  brief?: Brief;
}

/** A read-only job's report: its summary and notes are the findings. */
export interface JobResult extends Common {
  stage: "job";
}

/** A change's brief, from its own read-only run when code review is off. */
export interface BriefResult extends Common {
  stage: "brief";
  brief: Brief | null;
}

export type ForgeResult = ImplementResult | IntakeResult | PlanResult | ReviewResult | JobResult | BriefResult;

export type ResultFor<S extends StageName> = S extends "implement"
  ? ImplementResult
  : S extends "intake"
    ? IntakeResult
    : S extends "plan"
      ? PlanResult
      : S extends "job"
        ? JobResult
        : S extends "brief"
          ? BriefResult
          : ReviewResult;

export type ParseResult<R extends ForgeResult = ForgeResult> = { ok: true; value: R } | { ok: false; errors: string[] };

const OUTCOMES: readonly Outcome[] = ["success", "failed", "needs_input"];
const COMMON_KEYS = ["version", "stage", "outcome", "summary", "notes", "owner_step"];
const STAGE_KEYS: Record<StageName, string[]> = {
  implement: ["proposed_tickets"],
  intake: ["spec"],
  plan: ["children", "epics"],
  plan_review: ["verdict", "comments"],
  code_review: ["verdict", "comments", "brief"],
  job: [],
  brief: ["brief"],
};
const MAX_SUMMARY = 4000;
const MAX_STEP = 8000;
const MAX_PROPOSED = 10;
const MAX_CHILDREN = 20;
const MAX_EPICS = 20;
const MAX_COMMENTS = 50;
const KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;

type Obj = Record<string, unknown>;

function isRecord(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Parse and validate the text of a result.json file written by a run of `stage`. */
export function parseResult<S extends StageName = "implement">(raw: string, stage: S = "implement" as S): ParseResult<ResultFor<S>> {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { ok: false, errors: [`not valid JSON: ${(e as Error).message}`] };
  }
  if (!isRecord(data)) return { ok: false, errors: ["must be a JSON object"] };

  const errors: string[] = [];
  const version = data.version;
  if (version !== 1 && version !== 2) errors.push(`"version" must be 2`);
  if (version === 1) {
    if (stage !== "implement") errors.push(`version 1 is only for the implement stage; write version 2 with "stage": "${stage}"`);
    if (data.stage !== undefined) errors.push(`"stage" is only in version 2`);
  }
  if (version === 2 && data.stage !== stage) errors.push(`"stage" must be "${stage}", the stage this run is`);

  const allowed = new Set([...COMMON_KEYS, ...STAGE_KEYS[stage]]);
  for (const key of Object.keys(data)) if (!allowed.has(key)) errors.push(`unknown field "${key}"`);

  if (typeof data.outcome !== "string" || !OUTCOMES.includes(data.outcome as Outcome)) {
    errors.push(`"outcome" must be one of ${OUTCOMES.join(", ")}`);
  }
  if (!text(data.summary)) errors.push(`"summary" must be a non-empty string`);
  else if (data.summary.length > MAX_SUMMARY) errors.push(`"summary" must be at most ${MAX_SUMMARY} characters`);
  if (data.notes !== undefined && typeof data.notes !== "string") errors.push(`"notes" must be a string`);
  const ownerStep = parseOwnerStep(data.owner_step, data.outcome, errors);

  const fields = STAGE_PARSERS[stage](data, data.outcome === "success", errors);
  if (errors.length > 0) return { ok: false, errors };

  const value = {
    version,
    stage,
    outcome: data.outcome,
    summary: (data.summary as string).trim(),
    ...(typeof data.notes === "string" && { notes: data.notes }),
    ...(ownerStep !== null && { owner_step: ownerStep }),
    ...fields,
  } as unknown as ResultFor<S>;
  return { ok: true, value };
}

function parseOwnerStep(v: unknown, outcome: unknown, errors: string[]): OwnerStep | null {
  if (v === undefined || v === null) return null;
  if (outcome !== "needs_input") errors.push(`"owner_step" goes with the outcome needs_input`);
  if (!isRecord(v)) {
    errors.push(`"owner_step" must be an object with "where", "do" and "paste_back"`);
    return null;
  }
  for (const k of Object.keys(v)) if (!["where", "do", "paste_back"].includes(k)) errors.push(`unknown field "owner_step.${k}"`);
  for (const k of ["where", "do", "paste_back"] as const) {
    if (!text(v[k])) errors.push(`"owner_step.${k}" must be a non-empty string`);
    else if (v[k].length > MAX_STEP) errors.push(`"owner_step.${k}" must be at most ${MAX_STEP} characters`);
  }
  return { where: String(v.where ?? "").trim(), do: String(v.do ?? "").trim(), paste_back: String(v.paste_back ?? "").trim() };
}

type StageParser = (d: Obj, success: boolean, errors: string[]) => Obj;

const STAGE_PARSERS: Record<StageName, StageParser> = {
  implement: (d, _success, errors) => {
    const proposed = d.proposed_tickets ?? [];
    if (!Array.isArray(proposed)) {
      errors.push(`"proposed_tickets" must be an array`);
      return {};
    }
    if (proposed.length > MAX_PROPOSED) errors.push(`"proposed_tickets" may hold at most ${MAX_PROPOSED} items`);
    proposed.forEach((t, i) => {
      if (!isRecord(t) || !text(t.title) || typeof t.body !== "string") errors.push(`"proposed_tickets[${i}]" needs a non-empty "title" and a "body" string`);
    });
    return { proposed_tickets: proposed.filter(isRecord).map((t) => ({ title: String(t.title).trim(), body: String(t.body) })) };
  },

  intake: (d, success, errors) => {
    if (d.spec === undefined || d.spec === null) {
      if (success) errors.push(`"spec" is required when the outcome is success`);
      return { spec: null };
    }
    const s = d.spec;
    if (!isRecord(s)) {
      errors.push(`"spec" must be an object`);
      return { spec: null };
    }
    for (const k of Object.keys(s)) if (!["project", "new_project", "title", "body"].includes(k)) errors.push(`unknown field "spec.${k}"`);
    const project = s.project ?? null;
    const np = s.new_project ?? null;
    if (project !== null && !text(project)) errors.push(`"spec.project" must be a project name or null`);
    if (np !== null && (!isRecord(np) || !text(np.name) || !text(np.why))) errors.push(`"spec.new_project" must be null or have a "name" and a "why"`);
    if ((project === null) === (np === null)) errors.push(`"spec" needs exactly one of "project" and "new_project"`);
    if (!text(s.title)) errors.push(`"spec.title" must be a non-empty string`);
    if (typeof s.body !== "string") errors.push(`"spec.body" must be a string`);
    const newProject = isRecord(np) ? { name: String(np.name).trim(), why: String(np.why) } : null;
    const spec: Spec = {
      project: typeof project === "string" ? project.trim() : null,
      new_project: newProject,
      title: String(s.title ?? "").trim(),
      body: String(s.body ?? ""),
    };
    return { spec };
  },

  plan: (d, success, errors) => {
    const children = d.children ?? [];
    if (!Array.isArray(children)) {
      errors.push(`"children" must be an array`);
      return { children: [] };
    }
    const epics = parseEpics(d.epics, errors);
    if (success && children.length === 0 && epics.length === 0) errors.push(`"children" must hold at least one ticket when the outcome is success, or "epics" at least one epic`);
    if (children.length > 0 && epics.length > 0) errors.push(`a plan is "children" or "epics", not both`);
    if (children.length > MAX_CHILDREN) errors.push(`"children" may hold at most ${MAX_CHILDREN} tickets`);
    const out: PlannedTicket[] = [];
    children.forEach((c, i) => {
      const f = `"children[${i}]`;
      if (!isRecord(c)) return void errors.push(`${f}" must be an object`);
      for (const k of Object.keys(c)) if (!["key", "title", "body", "paths", "accept", "depends_on", "owner_step", "hosts", "ci"].includes(k)) errors.push(`unknown field ${f}.${k}"`);
      if (typeof c.key !== "string" || !KEY.test(c.key)) errors.push(`${f}.key" must be lowercase letters, digits and dashes`);
      if (!text(c.title)) errors.push(`${f}.title" must be a non-empty string`);
      if (typeof c.body !== "string") errors.push(`${f}.body" must be a string`);
      const paths = c.paths;
      if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => !text(p) || p.startsWith("/") || p.split("/").includes(".."))) {
        errors.push(`${f}.paths" must be a non-empty list of paths from the run folder, without ".."`);
      }
      if (c.accept !== undefined && c.accept !== null && !text(c.accept)) errors.push(`${f}.accept" must be a command or null`);
      if (c.ci !== undefined && c.ci !== null && !text(c.ci)) errors.push(`${f}.ci" must say why the ticket has to change CI, or be null`);
      if (c.owner_step !== undefined && c.owner_step !== null && !text(c.owner_step)) errors.push(`${f}.owner_step" must say what the owner will be asked to do, or be null`);
      const deps = c.depends_on ?? [];
      if (!Array.isArray(deps) || deps.some((k) => typeof k !== "string")) errors.push(`${f}.depends_on" must be a list of keys`);
      const hosts = c.hosts ?? [];
      const hostsOk = Array.isArray(hosts) && hosts.every((h) => isRecord(h) && text(h.host) && text(h.why) && Object.keys(h).every((k) => k === "host" || k === "why"));
      if (!hostsOk) errors.push(`${f}.hosts" must be a list of { "host", "why" }`);
      out.push({
        key: String(c.key),
        title: String(c.title ?? "").trim(),
        body: String(c.body ?? ""),
        paths: Array.isArray(paths) ? paths.map(String) : [],
        accept: text(c.accept) ? c.accept : null,
        depends_on: Array.isArray(deps) ? deps.map(String) : [],
        owner_step: text(c.owner_step) ? c.owner_step.trim() : null,
        hosts: hostsOk ? (hosts as Obj[]).map((h) => ({ host: String(h.host).trim().toLowerCase(), why: String(h.why).trim() })) : [],
        ci: text(c.ci) ? c.ci.trim() : null,
      });
    });
    checkKeys(out, "children", errors);
    return { children: out, epics };
  },

  plan_review: (d, success, errors) => review(d, success, errors),
  code_review: (d, success, errors) => {
    const out = review(d, success, errors);
    const brief = d.brief === undefined || d.brief === null ? null : parseBrief(d.brief, errors);
    return brief === null ? out : { ...out, brief };
  },
  job: () => ({}),
  brief: (d, success, errors) => {
    if (d.brief === undefined || d.brief === null) {
      if (success) errors.push(`"brief" is required when the outcome is success`);
      return { brief: null };
    }
    return { brief: parseBrief(d.brief, errors) };
  },
};

const BRIEF_KEYS = ["changed", "risks", "check", "recommendation"] as const;

function parseBrief(v: unknown, errors: string[]): Brief | null {
  if (!isRecord(v)) {
    errors.push(`"brief" must be an object with ${BRIEF_KEYS.map((k) => `"${k}"`).join(", ")}`);
    return null;
  }
  for (const k of Object.keys(v)) if (!(BRIEF_KEYS as readonly string[]).includes(k)) errors.push(`unknown field "brief.${k}"`);
  for (const k of BRIEF_KEYS) {
    if (!text(v[k])) errors.push(`"brief.${k}" must be a non-empty string`);
    else if (v[k].length > MAX_SUMMARY) errors.push(`"brief.${k}" must be at most ${MAX_SUMMARY} characters`);
  }
  return { changed: String(v.changed ?? "").trim(), risks: String(v.risks ?? "").trim(), check: String(v.check ?? "").trim(), recommendation: String(v.recommendation ?? "").trim() };
}

function parseEpics(v: unknown, errors: string[]): PlannedEpic[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    errors.push(`"epics" must be an array`);
    return [];
  }
  if (v.length > MAX_EPICS) errors.push(`"epics" may hold at most ${MAX_EPICS} epics`);
  const out: PlannedEpic[] = [];
  v.forEach((e, i) => {
    const f = `"epics[${i}]`;
    if (!isRecord(e)) return void errors.push(`${f}" must be an object`);
    for (const k of Object.keys(e)) if (!["key", "title", "body", "depends_on"].includes(k)) errors.push(`unknown field ${f}.${k}"`);
    if (typeof e.key !== "string" || !KEY.test(e.key)) errors.push(`${f}.key" must be lowercase letters, digits and dashes`);
    if (!text(e.title)) errors.push(`${f}.title" must be a non-empty string`);
    if (!text(e.body)) errors.push(`${f}.body" must be this part's spec, a non-empty string`);
    const deps = e.depends_on ?? [];
    if (!Array.isArray(deps) || deps.some((k) => typeof k !== "string")) errors.push(`${f}.depends_on" must be a list of keys`);
    out.push({ key: String(e.key), title: String(e.title ?? "").trim(), body: String(e.body ?? ""), depends_on: Array.isArray(deps) ? deps.map(String) : [] });
  });
  checkKeys(out, "epics", errors);
  return out;
}

/** Keys used once, dependencies that name others in the same list, and no cycles. */
function checkKeys(items: Keyed[], field: string, errors: string[]): void {
  const keys = items.map((c) => c.key);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup !== undefined) errors.push(`"${field}": key "${dup}" is used twice`);
  for (const c of items) {
    for (const k of c.depends_on) {
      if (k === c.key) errors.push(`"${field}": "${c.key}" depends on itself`);
      else if (!keys.includes(k)) errors.push(`"${field}": "${c.key}" depends on "${k}", which isn't in the plan`);
    }
  }
  const cycle = findCycle(items);
  if (cycle !== null) errors.push(`"${field}": dependencies go round in a circle: ${cycle.join(" -> ")}`);
}

function review(d: Obj, success: boolean, errors: string[]): Obj {
  const verdict = d.verdict ?? null;
  if (verdict !== null && verdict !== "approve" && verdict !== "reject") errors.push(`"verdict" must be "approve" or "reject"`);
  if (success && verdict === null) errors.push(`"verdict" is required when the outcome is success`);
  const comments = d.comments ?? [];
  if (!Array.isArray(comments)) {
    errors.push(`"comments" must be an array`);
    return { verdict, comments: [] };
  }
  if (comments.length > MAX_COMMENTS) errors.push(`"comments" may hold at most ${MAX_COMMENTS} items`);
  const out: ReviewComment[] = [];
  comments.forEach((c, i) => {
    const f = `"comments[${i}]`;
    if (!isRecord(c) || !text(c.text)) return void errors.push(`${f}" needs a non-empty "text"`);
    for (const k of Object.keys(c)) if (!["file", "line", "text"].includes(k)) errors.push(`unknown field ${f}.${k}"`);
    const file = c.file ?? null;
    const line = c.line ?? null;
    if (file !== null && !text(file)) errors.push(`${f}.file" must be a path or null`);
    if (line !== null && !(typeof line === "number" && Number.isInteger(line) && line > 0)) errors.push(`${f}.line" must be a line number or null`);
    out.push({ file: typeof file === "string" ? file : null, line: typeof line === "number" ? line : null, text: c.text });
  });
  return { verdict, comments: out };
}

type Keyed = { key: string; depends_on: string[] };

/** A dependency cycle among planned tickets or epics, as the keys around it, or null. */
function findCycle(children: Keyed[]): string[] | null {
  const deps = new Map(children.map((c) => [c.key, c.depends_on]));
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];
  const visit = (k: string): string[] | null => {
    if (state.get(k) === "done") return null;
    if (state.get(k) === "visiting") return [...path.slice(path.indexOf(k)), k];
    state.set(k, "visiting");
    path.push(k);
    for (const d of deps.get(k) ?? []) {
      if (!deps.has(d) || d === k) continue;
      const found = visit(d);
      if (found !== null) return found;
    }
    path.pop();
    state.set(k, "done");
    return null;
  };
  for (const c of children) {
    const found = visit(c.key);
    if (found !== null) return found;
  }
  return null;
}
