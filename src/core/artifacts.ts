/**
 * Typed artifacts (Phase 4 task 7): what an agent publishes through Forge's
 * `publish_artifact` tool, as data that Forge's own templates draw. Two types
 * so far:
 *
 * - quiz: questions, each with options, the right one and why. Forge shuffles
 *   questions and options for each viewing, never sends the key before an
 *   answer, grades it, and keeps the result.
 * - report: sections of text, a table or a chart.
 *
 * An artifact is a ticket's, by name; publishing the same name again adds a
 * version, and old versions stay viewable. Contents are secret-scanned before
 * they're stored (the caller does that: it needs gitleaks).
 */
import { randomInt } from "node:crypto";
import type { Db } from "./db";
import { recordEvent } from "./events";

export type ArtifactType = "quiz" | "report";

export interface QuizQuestion {
  prompt: string;
  options: string[];
  /** Index into options. */
  answer: number;
  explanation: string;
  /** Code the question is about, which a missed answer offers to reread in the code viewer. */
  cites?: QuizCite[];
}
/** Lines of a repo of the project: `repo` is the manifest's `owner/name`, `path` from its root, `lines` 1-based and inclusive, `rev` a branch, tag or sha (the default branch when left out). */
export interface QuizCite {
  repo: string;
  path: string;
  lines?: [number, number];
  rev?: string;
}
export interface Quiz {
  questions: QuizQuestion[];
}

export interface ReportSection {
  heading: string;
  text?: string;
  table?: { columns: string[]; rows: (string | number)[][] };
  chart?: { kind: "bar" | "line"; labels: string[]; series: { name: string; values: number[] }[] };
}
export interface Report {
  sections: ReportSection[];
}

export interface ArtifactRow {
  id: number;
  ticket_id: number;
  run_id: number | null;
  project: string;
  name: string;
  version: number;
  type: ArtifactType;
  title: string;
  content: string;
  created_at: string;
}

export class ArtifactError extends Error {
  override name = "ArtifactError";
}

export const MAX_ARTIFACT_BYTES = 200_000;
const NAME = /^[a-z0-9][a-z0-9-]{0,59}$/;
const str = (v: unknown, max = 4000): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const MAX_CITES = 10;
const REV = /^[A-Za-z0-9._\/-]{1,200}$/;
const line = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 9_999_999;

/** Check a question's `cites`: at most MAX_CITES, each in one of the project's repos, at a relative path with no `..`. */
function parseCites(v: unknown, at: string, repos: readonly string[]): QuizCite[] {
  if (!Array.isArray(v) || v.length > MAX_CITES) throw new ArtifactError(`${at}.cites must be a list of at most ${MAX_CITES}`);
  return v.map((c, j): QuizCite => {
    const ca = `${at}.cites[${j}]`;
    if (!isObj(c) || typeof c.repo !== "string" || !repos.includes(c.repo)) throw new ArtifactError(`${ca}.repo must be one of the project's repos${repos.length > 0 ? `: ${repos.join(", ")}` : ""}`);
    const p = c.path;
    if (!str(p, 500) || p.startsWith("/") || p.includes("\\") || p.split("/").some((s) => s === "" || s === "." || s === "..")) throw new ArtifactError(`${ca}.path must be a path from the repo's root, without ..`);
    const out: QuizCite = { repo: c.repo, path: p };
    if (c.lines !== undefined) {
      const l = c.lines;
      if (!Array.isArray(l) || l.length !== 2 || !line(l[0]) || !line(l[1]) || l[0] > l[1]) throw new ArtifactError(`${ca}.lines must be [first, last], line numbers from 1`);
      out.lines = [l[0], l[1]];
    }
    if (c.rev !== undefined) {
      if (typeof c.rev !== "string" || !REV.test(c.rev) || c.rev.split("/").includes("..")) throw new ArtifactError(`${ca}.rev must be a branch, tag or commit`);
      out.rev = c.rev;
    }
    return out;
  });
}

/** Check a quiz's shape; throws ArtifactError naming the first problem. `repos` are the project's (its manifest's `owner/name`s), which `cites` must be in. */
export function parseQuiz(v: unknown, repos: readonly string[] = []): Quiz {
  if (!isObj(v) || !Array.isArray(v.questions) || v.questions.length < 1 || v.questions.length > 30) throw new ArtifactError(`a quiz needs "questions": 1 to 30 of them`);
  const questions = v.questions.map((q, i): QuizQuestion => {
    const at = `questions[${i}]`;
    if (!isObj(q) || !str(q.prompt)) throw new ArtifactError(`${at} needs a "prompt"`);
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 6 || !q.options.every((o) => str(o, 500))) throw new ArtifactError(`${at} needs 2 to 6 "options", each text`);
    if (new Set(q.options).size !== q.options.length) throw new ArtifactError(`${at} has the same option twice`);
    if (typeof q.answer !== "number" || !Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.options.length) throw new ArtifactError(`${at}.answer must be the index of the right option`);
    if (!str(q.explanation)) throw new ArtifactError(`${at} needs an "explanation" of the right answer`);
    const out: QuizQuestion = { prompt: q.prompt, options: q.options as string[], answer: q.answer, explanation: q.explanation };
    if (q.cites !== undefined) out.cites = parseCites(q.cites, at, repos);
    return out;
  });
  return { questions };
}

/** Check a report's shape; throws ArtifactError naming the first problem. */
export function parseReport(v: unknown): Report {
  if (!isObj(v) || !Array.isArray(v.sections) || v.sections.length < 1 || v.sections.length > 40) throw new ArtifactError(`a report needs "sections": 1 to 40 of them`);
  const sections = v.sections.map((s, i): ReportSection => {
    const at = `sections[${i}]`;
    if (!isObj(s) || !str(s.heading, 200)) throw new ArtifactError(`${at} needs a "heading"`);
    const out: ReportSection = { heading: s.heading };
    if (s.text !== undefined) {
      if (!str(s.text, 20_000)) throw new ArtifactError(`${at}.text must be text`);
      out.text = s.text;
    }
    if (s.table !== undefined) {
      const t = s.table;
      if (!isObj(t) || !Array.isArray(t.columns) || t.columns.length < 1 || !t.columns.every((c) => str(c, 200))) throw new ArtifactError(`${at}.table needs "columns"`);
      const cols = t.columns.length;
      if (!Array.isArray(t.rows) || t.rows.length > 500 || !t.rows.every((r) => Array.isArray(r) && r.length === cols && r.every((c) => typeof c === "number" || typeof c === "string"))) {
        throw new ArtifactError(`${at}.table's "rows" must each have ${cols} cells of text or numbers`);
      }
      out.table = { columns: t.columns as string[], rows: t.rows as (string | number)[][] };
    }
    if (s.chart !== undefined) {
      const c = s.chart;
      if (!isObj(c) || (c.kind !== "bar" && c.kind !== "line")) throw new ArtifactError(`${at}.chart.kind must be "bar" or "line"`);
      if (!Array.isArray(c.labels) || c.labels.length < 1 || c.labels.length > 100 || !c.labels.every((l) => str(l, 100))) throw new ArtifactError(`${at}.chart needs "labels"`);
      const n = c.labels.length;
      if (!Array.isArray(c.series) || c.series.length < 1 || c.series.length > 6) throw new ArtifactError(`${at}.chart needs 1 to 6 "series"`);
      const series = c.series.map((x, j) => {
        if (!isObj(x) || !str(x.name, 100) || !Array.isArray(x.values) || x.values.length !== n || !x.values.every((y) => typeof y === "number" && Number.isFinite(y))) {
          throw new ArtifactError(`${at}.chart.series[${j}] needs a "name" and ${n} number "values"`);
        }
        return { name: x.name, values: x.values as number[] };
      });
      out.chart = { kind: c.kind, labels: c.labels as string[], series };
    }
    if (out.text === undefined && out.table === undefined && out.chart === undefined) throw new ArtifactError(`${at} needs text, a table or a chart`);
    return out;
  });
  return { sections };
}

/** Validate an artifact before it's stored. Returns its content as JSON. `repos` are the project's, which a quiz's `cites` must be in. */
export function checkArtifact(name: unknown, type: unknown, title: unknown, content: unknown, repos: readonly string[] = []): { name: string; type: ArtifactType; title: string; json: string } {
  if (typeof name !== "string" || !NAME.test(name)) throw new ArtifactError(`"name" must be lowercase letters, digits and dashes, such as "auth-quiz"`);
  if (type !== "quiz" && type !== "report") throw new ArtifactError(`"type" must be "quiz" or "report"`);
  if (!str(title, 200)) throw new ArtifactError(`"title" must be text`);
  const parsed = type === "quiz" ? parseQuiz(content, repos) : parseReport(content);
  const json = JSON.stringify(parsed);
  if (json.length > MAX_ARTIFACT_BYTES) throw new ArtifactError(`it's ${json.length} bytes; the most is ${MAX_ARTIFACT_BYTES}`);
  return { name, type, title: title.trim(), json };
}

/** Store a checked artifact as the next version of its name on this ticket. */
export function storeArtifact(db: Db, a: { ticketId: number; runId: number | null; project: string; name: string; type: ArtifactType; title: string; json: string }, at: Date = new Date()): ArtifactRow {
  return db.transaction(() => {
    const last = db.query<{ v: number | null }, [number, string]>("SELECT MAX(version) AS v FROM artifacts WHERE ticket_id = ? AND name = ?").get(a.ticketId, a.name)?.v ?? 0;
    const row = db
      .query<ArtifactRow, [number, number | null, string, string, number, string, string, string, string]>(
        `INSERT INTO artifacts (ticket_id, run_id, project, name, version, type, title, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(a.ticketId, a.runId, a.project, a.name, last + 1, a.type, a.title, a.json, at.toISOString()) as ArtifactRow;
    recordEvent(db, { kind: "artifact", ticketId: a.ticketId, ...(a.runId !== null && { runId: a.runId }), data: { id: row.id, name: a.name, version: row.version, type: a.type, title: a.title } }, at);
    return row;
  })();
}

export const getArtifact = (db: Db, id: number): ArtifactRow | null => db.query<ArtifactRow, [number]>("SELECT * FROM artifacts WHERE id = ?").get(id);

/** A ticket's artifacts: the latest version of each name, newest first. */
export function ticketArtifacts(db: Db, ticketId: number): Omit<ArtifactRow, "content">[] {
  return db
    .query<Omit<ArtifactRow, "content">, [number]>(
      `SELECT id, ticket_id, run_id, project, name, version, type, title, created_at FROM artifacts a
       WHERE ticket_id = ? AND version = (SELECT MAX(version) FROM artifacts b WHERE b.ticket_id = a.ticket_id AND b.name = a.name)
       ORDER BY id DESC`,
    )
    .all(ticketId);
}

export const versionsOf = (db: Db, a: ArtifactRow) =>
  db.query<{ id: number; version: number; created_at: string }, [number, string]>("SELECT id, version, created_at FROM artifacts WHERE ticket_id = ? AND name = ? ORDER BY version DESC").all(a.ticket_id, a.name);

function shuffled<T>(xs: T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** What the app gets for a quiz: shuffled, with no answers and no explanations. Options keep their stored index as `id`; `cites` pass through. */
export interface QuizView {
  questions: { id: number; prompt: string; options: { id: number; text: string }[]; cites?: QuizCite[] }[];
}

export function quizView(q: Quiz): QuizView {
  return {
    questions: shuffled(q.questions.map((x, id) => ({ id, prompt: x.prompt, options: shuffled(x.options.map((text, oid) => ({ id: oid, text }))), ...(x.cites !== undefined && x.cites.length > 0 && { cites: x.cites }) }))),
  };
}

export interface QuizResult {
  score: number;
  total: number;
  /** Per question, by its stored index: the chosen option, the right one, and why. */
  questions: { id: number; prompt: string; chosen: number | null; answer: number; correct: boolean; explanation: string }[];
}

/** Grade answers (question id to option id) and keep the result. Unanswered questions count as wrong. */
export function gradeQuiz(db: Db, artifact: ArtifactRow, answers: Record<string, unknown>, by: string, at: Date = new Date()): QuizResult {
  if (artifact.type !== "quiz") throw new ArtifactError(`artifact ${artifact.id} isn't a quiz`);
  const q = JSON.parse(artifact.content) as Quiz;
  const questions = q.questions.map((x, id) => {
    const raw = answers[String(id)];
    const chosen = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw < x.options.length ? raw : null;
    return { id, prompt: x.prompt, chosen, answer: x.answer, correct: chosen === x.answer, explanation: x.explanation };
  });
  const result: QuizResult = { score: questions.filter((x) => x.correct).length, total: questions.length, questions };
  db.run("INSERT INTO quiz_results (artifact_id, by, answers, score, total, created_at) VALUES (?, ?, ?, ?, ?, ?)", [artifact.id, by, JSON.stringify(answers), result.score, result.total, at.toISOString()]);
  recordEvent(db, { kind: "quiz.graded", ticketId: artifact.ticket_id, data: { artifact: artifact.id, score: result.score, total: result.total } }, at);
  return result;
}

export const quizResults = (db: Db, artifactId: number) =>
  db.query<{ score: number; total: number; by: string; created_at: string }, [number]>("SELECT score, total, by, created_at FROM quiz_results WHERE artifact_id = ? ORDER BY id DESC").all(artifactId);
