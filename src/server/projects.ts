/**
 * Projects in the app: their manifests, read from the control folder, and
 * edits to them. An edit is shown as a diff first and committed to the
 * control folder's git repo only when the owner confirms it, and only if the
 * new manifest is valid. Changes apply to runs that start afterwards.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ManifestError, parseManifest, PROJECT_NAME, type Manifest } from "../core/manifest";
import { paths } from "../core/paths";
import { EXAMPLE_MANIFEST } from "../core/templates";
import { git } from "../git/git";

export interface ProjectSummary {
  name: string;
  /** Why the manifest doesn't load, or null. */
  problem: string | null;
}

export interface ProjectDetail {
  name: string;
  /** Relative to the control folder. */
  file: string;
  exists: boolean;
  text: string;
  /** Of `text`; an edit must name the version it started from. */
  hash: string;
  manifest: Manifest | null;
  problems: string[];
  last_change: { at: string; subject: string; author: string } | null;
}

export interface DiffLine {
  op: " " | "+" | "-";
  text: string;
}

export class ProjectEditError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 422,
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
  }
}

export const hashText = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

const fileOf = (name: string) => `projects/${name}.yaml`;

function checkName(name: string): void {
  if (!PROJECT_NAME.test(name)) throw new ProjectEditError(400, "a project name is lowercase letters, digits and dashes");
}

/** Problems with a manifest's text, as `<field>: <problem>` lines; empty when it's valid. */
export function manifestProblems(text: string, name: string): string[] {
  try {
    parseManifest(text, `${name}.yaml`);
    return [];
  } catch (e) {
    if (e instanceof ManifestError) return e.problems;
    throw e;
  }
}

export function listProjects(home: string): ProjectSummary[] {
  const dir = paths(home).projects;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") && PROJECT_NAME.test(f.slice(0, -5)))
    .sort()
    .map((f) => {
      const name = f.slice(0, -5);
      const problems = manifestProblems(readFileSync(join(dir, f), "utf8"), name);
      return { name, problem: problems[0] ?? null };
    });
}

export async function readProject(home: string, name: string): Promise<ProjectDetail> {
  checkName(name);
  const full = join(paths(home).projects, `${name}.yaml`);
  const exists = existsSync(full);
  // A project that doesn't exist yet starts from the example, for New project.
  if (!exists) return { name, file: fileOf(name), exists, text: newProjectText(name), hash: "", manifest: null, problems: [], last_change: null };
  const text = readFileSync(full, "utf8");
  let manifest: Manifest | null = null;
  let problems: string[] = [];
  try {
    manifest = parseManifest(text, full);
  } catch (e) {
    if (!(e instanceof ManifestError)) throw e;
    problems = e.problems;
  }
  return { name, file: fileOf(name), exists, text, hash: hashText(text), manifest, problems, last_change: await lastChange(home, name) };
}

async function lastChange(home: string, name: string): Promise<ProjectDetail["last_change"]> {
  try {
    const out = (await git(paths(home).control, ["log", "-1", "--format=%aI%x00%s%x00%an", "--", fileOf(name)])).trim();
    if (out === "") return null;
    const [at = "", subject = "", author = ""] = out.split("\0");
    return { at, subject, author };
  } catch {
    return null;
  }
}

/** The starting text for a new project: the example manifest under the new name. */
export function newProjectText(name: string): string {
  return EXAMPLE_MANIFEST.replace(/^# Example project.*\n/, "").replace(/^project: example$/m, `project: ${name}`);
}

/** Line diff of two texts, every line marked kept, added or removed. Manifests are small, so plain LCS. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: " ", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: "-", text: a[i++]! });
    else out.push({ op: "+", text: b[j++]! });
  }
  while (i < a.length) out.push({ op: "-", text: a[i++]! });
  while (j < b.length) out.push({ op: "+", text: b[j++]! });
  return out;
}

function current(home: string, name: string): string {
  const full = join(paths(home).projects, `${name}.yaml`);
  return existsSync(full) ? readFileSync(full, "utf8") : "";
}

/** What an edit would change, and why it can't be saved if it can't. Saves nothing. */
export function previewEdit(home: string, name: string, text: string): { diff: DiffLine[]; problems: string[]; hash: string } {
  checkName(name);
  const before = current(home, name);
  return { diff: diffLines(before, text), problems: manifestProblems(text, name), hash: hashText(before) };
}

/**
 * Commit a manifest to the control folder. `base` is the hash of the text the
 * edit started from ("" for a new project), so an edit made against an older
 * version is refused rather than overwriting a newer one.
 */
export async function saveProject(home: string, name: string, text: string, base: string, login: string): Promise<{ hash: string }> {
  checkName(name);
  const full = join(paths(home).projects, `${name}.yaml`);
  const exists = existsSync(full);
  const before = current(home, name);
  if (exists ? base !== hashText(before) : base !== "") {
    throw new ProjectEditError(409, exists ? `${fileOf(name)} changed since you opened it; review the change again` : `${fileOf(name)} doesn't exist yet`);
  }
  if (exists && text === before) throw new ProjectEditError(400, "nothing changed");
  const problems = manifestProblems(text, name);
  if (problems.length > 0) throw new ProjectEditError(422, `${fileOf(name)} isn't valid`, problems);

  writeFileSync(full, text);
  const control = paths(home).control;
  await git(control, ["add", "--", fileOf(name)]);
  await git(control, [
    "commit",
    "-q",
    `--author=${login.replace(/[<>\n]/g, "")} <${login.replace(/[<>\n\s]/g, "")}>`,
    "-m",
    `${fileOf(name)}: ${exists ? "changed" : "added"} in the app by ${login}`,
    "--",
    fileOf(name),
  ]);
  return { hash: hashText(text) };
}
