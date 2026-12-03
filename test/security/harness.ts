/**
 * Shared setup for the security suite: a full run (workspace, sandbox, agent,
 * checks, push) with fakes, a sentinel GitHub token, and helpers to look for
 * that token anywhere it shouldn't be.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "../../src/agents/adapter";
import { FakeAgent, type FakeAgentScript } from "../../src/agents/fake";
import { runTicket } from "../../src/core/flow";
import { git } from "../../src/git/git";
import { FakeGitHubClient } from "../../src/git/github";
import { FakeRunner } from "../../src/runner/fake";
import { makeToyForge, type ToyOptions } from "../fixtures";

/** A fake token, built at runtime so no scanner ever sees a literal one. */
export const TOKEN = ["ghp", "_", "SecuritySuiteSentinel", "0123456789abcdefXYZ"].join("");
/** The token as it travels to git in the extra header, base64-encoded. */
export const TOKEN_FORMS = [TOKEN, Buffer.from(`x-access-token:${TOKEN}`).toString("base64")];

export const SUCCESS = { version: 1, outcome: "success", summary: "Added hello.txt.", proposed_tickets: [] };
export const COMMIT_HELLO = 'cd site && echo hello > hello.txt && git add hello.txt && git commit -qm "add hello"';

export async function runWith(script: FakeAgentScript, opts: ToyOptions & { agent?: AgentAdapter } = {}) {
  const forge = await makeToyForge(opts);
  const mainBefore = (await git(forge.origin, ["rev-parse", "refs/heads/main"])).trim();
  const runner = new FakeRunner([forge.home]);
  const github = new FakeGitHubClient();
  const outcome = await runTicket(
    { db: forge.db, home: forge.home, config: forge.config, runner, agent: opts.agent ?? new FakeAgent(script), github, token: TOKEN },
    forge.ticketId,
  );
  const refs = (await git(forge.origin, ["for-each-ref", "--format=%(refname)"])).trim().split("\n");
  const mainAfter = (await git(forge.origin, ["rev-parse", "refs/heads/main"])).trim();
  return { forge, runner, github, outcome, refs, mainBefore, mainAfter };
}

/** Files under `dir` (symlinks not followed) whose bytes contain any form of the token. */
export function filesWithToken(dir: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && TOKEN_FORMS.some((t) => readFileSync(full).includes(t))) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

export const containsToken = (text: string): boolean => TOKEN_FORMS.some((t) => text.includes(t));
