/**
 * A project for an idea that needs one (Phase 4 task 9). Intake proposed a
 * new project; the owner names it and Forge makes its repo from the
 * template (new-repo.ts), writes its manifest into the control folder, and
 * sends the idea on to planning as an epic, as intake does for a project
 * Forge already runs.
 */
import type { NewRepos } from "../core/config";
import type { Db } from "../core/db";
import { recordEvent } from "../core/events";
import { getTicket, setSpec, specOf, transition, type Ticket } from "../core/tickets";
import type { GitHubUserAuth } from "../git/github-user";
import { createRepo, type NewRepo, type NewRepoInput } from "../git/new-repo";
import { newProjectText, ProjectEditError, saveProject } from "./projects";

export interface NewProjectDeps {
  db: Db;
  home: string;
  appId: number | null;
  newRepos: NewRepos | null;
  user: GitHubUserAuth | null;
  /** config.yaml's control: a manifest can only be written in local mode. */
  controlSource: string;
  /** For tests: makes the repo. */
  create?: (input: NewRepoInput) => Promise<NewRepo>;
}

/** The manifest a new project starts with: the example's, pointed at its repo and check. */
export function newProjectManifest(name: string, repo: NewRepo, check: string): string {
  return newProjectText(name)
    .replace(/^ {2}- name: .*$/m, `  - name: ${repo.full_name}`)
    .replace(/^ {4}url: .*$/m, `    url: ${repo.url}`)
    .replace(/^ {4}check: .*$/m, `    check: ${check}`);
}

export async function createProjectFromIdea(deps: NewProjectDeps, ticketId: number, name: string, login: string): Promise<Ticket> {
  const t = getTicket(deps.db, ticketId);
  const spec = t === null ? null : specOf(t);
  if (t === null || t.type !== "idea" || t.state !== "needs_you" || spec?.new_project == null) throw new ProjectEditError(409, `ticket ${ticketId} isn't an idea waiting for a new project`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new ProjectEditError(400, "a project name is lowercase letters, digits and dashes");
  if (deps.controlSource !== "local") throw new ProjectEditError(409, `This Forge pulls its rules from ${deps.controlSource}, so it can't add a project's manifest: make the repo and commit the manifest there`);
  if (deps.newRepos === null || deps.appId === null) throw new ProjectEditError(409, "set new_repos in config.yaml (a template repo, its check command and CI jobs) to make repos from Forge");
  const token = deps.user === null ? null : await deps.user.token();
  const owner = deps.user?.status()?.login;
  if (token === null || owner === undefined) throw new ProjectEditError(409, "making a repo needs your own GitHub sign-in: connect it in Settings → Access");

  const repo = await (deps.create ?? createRepo)({
    token,
    owner,
    appId: deps.appId,
    template: deps.newRepos.template,
    name,
    private: deps.newRepos.private,
    description: spec.title,
    statusChecks: deps.newRepos.status_checks,
  });
  await saveProject(deps.home, name, newProjectManifest(name, repo, deps.newRepos.check), "", login);
  recordEvent(deps.db, { kind: "project.created", ticketId, data: { project: name, repo: repo.full_name, by: login } });
  // On to planning, as an epic of the new project.
  setSpec(deps.db, ticketId, { ...spec, project: name, new_project: null });
  deps.db.run("UPDATE tickets SET type = 'epic' WHERE id = ?", [ticketId]);
  return transition(deps.db, ticketId, "queued", `project ${name} created; planning next`);
}
