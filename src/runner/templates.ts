/**
 * Forge's sandbox templates (templates/): the images sbx starts agent and
 * check sandboxes from (Phase 2, task 7). The files are embedded in the
 * binary, and each template's tag is a hash of its files, so a build always
 * names exactly the images it was made with, and changing a template means a
 * new tag.
 */
import { createHash } from "node:crypto";
import agentDockerfile from "../../templates/forge-agent.dockerfile" with { type: "text" };
import checkDockerfile from "../../templates/forge-check.dockerfile" with { type: "text" };
import guard from "../../templates/guard.sh" with { type: "text" };
import managedSettings from "../../templates/managed-settings.json" with { type: "text" };
import noSudo from "../../templates/no-sudo.sh" with { type: "text" };
import tools from "../../templates/tools.sh" with { type: "text" };

export interface Template {
  /** Image name, e.g. `forge-agent`. */
  name: string;
  /**
   * `localhost/<name>:<hash of its files>`. Not a Docker Hub name, so sbx never
   * looks for it there, and a registry mirror (as CI uses) leaves it alone.
   */
  ref: string;
  /** The Dockerfile's name among `files`. */
  dockerfile: string;
  /** Build context: file name to contents. */
  files: Record<string, string>;
  /** The image it's built on, pinned by digest: Docker's kit for this kind of sandbox. */
  base: string;
}

function template(name: string, dockerfile: string, files: Record<string, string>): Template {
  const h = createHash("sha256");
  for (const f of Object.keys(files).sort()) h.update(`${f}\0${files[f]}\0`);
  const base = /^FROM\s+(\S+@sha256:[0-9a-f]{64})\s*$/m.exec(files[dockerfile] ?? "")?.[1];
  if (base === undefined) throw new Error(`templates/${dockerfile} must start FROM an image pinned by digest`);
  return { name, ref: `localhost/${name}:${h.digest("hex").slice(0, 12)}`, dockerfile, files, base };
}

// TypeScript types a .json import as the parsed object; with type "text", Bun gives the file's text.
const settingsText = managedSettings as unknown as string;
const shared = { "tools.sh": tools, "no-sudo.sh": noSudo };

/** One template per kind of sandbox. */
export const TEMPLATES = {
  agent: template("forge-agent", "forge-agent.dockerfile", {
    "forge-agent.dockerfile": agentDockerfile,
    "guard.sh": guard,
    "managed-settings.json": settingsText,
    ...shared,
  }),
  plain: template("forge-check", "forge-check.dockerfile", { "forge-check.dockerfile": checkDockerfile, ...shared }),
} as const;

/** The tar a template is saved as, and loaded from: `<name>-<hash>.tar`. */
export const templateFile = (t: Template): string => `${t.name}-${t.ref.split(":")[1]}.tar`;
